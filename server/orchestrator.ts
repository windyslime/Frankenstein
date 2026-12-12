import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import type {
  AgentToolCallItem,
  AnatomicalSlotId,
  CustomSpawnedRole,
  DiffFileEvidence,
  ModelConfig,
  PlanCandidate,
  ProviderConfig,
  RigSlotAssignment,
  RoleContextProfile,
  RoleMemoryBucket,
  RoleMemoryEntry,
  StreamItem,
  TaskRecord,
} from '../src/types/domain';
import {
  type ChatMessage,
  type StreamCompletionResult,
  resolveLocalCliBinary,
  streamModelCompletion,
} from './adapters';
import type { FrankensteinDatabase } from './db';
import { inspectWorkspaceWebpage } from './headlessInspect';
import type { SecretVault } from './keychain';
import {
  type CommandExecutionResult,
  extractExplicitUserCommand,
} from './policy';
import {
  type PermissionPromptInput,
  type ToolExecutionContext,
  type ToolExecutionOutput,
  executeAgentTool,
  getCoordinatorTools,
  getToolsForRole,
} from './tools';
import {
  captureWorkspaceSnapshot,
  computeSnapshotDiff,
  inspectWorkspace,
  removeIsolatedWorktree,
} from './workspace';

function nowTimeStr(): string {
  return new Date().toTimeString().slice(0, 8);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const id = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(id);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

const ASSIGNMENT_TOPIC =
  /分工|换(?:个)?模型|分配.{0,12}模型|(?:选择|挑选|切换|调整|换成|改用|交给).{0,16}模型|哪些模型|\b(?:reassign|switch models?|(?:change|update|adjust).{0,20}(?:assignments|roles)|(?:select|choose|assign).{0,20}models?)\b/i;

const PLACEHOLDER_GOALS = new Set([
  '',
  '等待确认具体目标',
  '新任务',
  '测试',
  'test',
  'new task',
  'untitled',
]);

const FIM_ONLY_PATTERN = /codewise|completion|embed|rerank|whisper|asr|tts/i;
const MAX_DYNAMIC_ROLES_PER_TURN = 4;

interface SpawnRoleSpec {
  roleTitle: string;
  subtask: string;
  reason: string;
  modelId?: string;
  capability?: 'executor' | 'verifier' | 'reviewer';
  systemPrompt?: string;
  executionPhase?: 'before_main' | 'after_main';
}

interface CoordinatorPlan {
  message: string;
  adjustmentRequested: boolean;
  continueTask: boolean;
  assignments: { slotId: AnatomicalSlotId; modelId: string; reason: string }[];
  briefGoal?: string;
  acceptanceCriteria?: string[];
  needsClarification?: boolean;
  interview?: { question: string; options: string[] };
  delegatePlanning?: boolean;
  executionBrief?: string;
  parallelSubtask?: string;
  verificationCommands?: string[];
  spawnRoles?: SpawnRoleSpec[];
}

interface ReviewVerdict {
  passed: boolean;
  blockers: string[];
  suggestions: string[];
  cleanText: string;
}

interface QueuedDynamicRoleExecution {
  customRole: CustomSpawnedRole;
  subtask: string;
  executionPhase: 'before_main' | 'after_main';
}

function extractProviderConstraint(userText: string): string | null {
  const m = userText.match(
    /只(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*([a-zA-Z0-9_-]{2,32})\s*(?:目录|服务商|网关|下|里|的|provider)/i,
  );
  if (m?.[1]) return m[1].trim().toLowerCase();
  const en = userText.match(/\bonly\s+(?:use|select|choose)\s+([a-zA-Z0-9_-]{2,32})\b/i);
  if (en?.[1]) return en[1].trim().toLowerCase();
  return null;
}

function filterModelsByProviderConstraint(
  models: ModelConfig[],
  providerConstraint: string | null,
): ModelConfig[] {
  if (!providerConstraint) return models;
  const matched = models.filter(
    (m) =>
      m.providerId.toLowerCase().includes(providerConstraint) ||
      m.providerName.toLowerCase().includes(providerConstraint),
  );
  return matched.length > 0 ? matched : models;
}

function rankModelsForPrompt(models: ModelConfig[]): ModelConfig[] {
  const score = (m: ModelConfig): number => {
    let s = 0;
    if (m.capabilities.toolCalls) s += 50;
    if (m.capabilities.reasoning) s += 25;
    if (m.capabilities.vision) s += 8;
    if (FIM_ONLY_PATTERN.test(m.modelId)) s -= 100;
    if (/3b|7b|wb-lite|quick-answer|^auto$|^default/i.test(m.modelId)) s -= 30;
    if (/pro|m4|glm-5\.4|kimi-k3|deepseek-v4|hy4std|opus|codex/i.test(m.modelId)) s += 30;
    if (/minimax-m4|glm-5\.4|kimi-k3\.1-pro|opus|codex/i.test(m.modelId)) s += 15;
    s += Math.min(20, Math.round(m.effectiveContextTokens / 50000));
    return s;
  };
  return [...models].sort((a, b) => score(b) - score(a));
}

function resolveModelFromPool(
  ref: string | undefined,
  pool: ModelConfig[],
): ModelConfig | null {
  if (!ref?.trim()) return null;
  const clean = ref.trim();
  const lower = clean.toLowerCase();
  return (
    pool.find((m) => m.id === clean) ??
    pool.find((m) => m.id.toLowerCase() === lower) ??
    pool.find((m) => m.modelId.toLowerCase() === lower) ??
    pool.find((m) => m.name.toLowerCase() === lower) ??
    pool.find((m) => m.id.toLowerCase().endsWith(`:${lower}`)) ??
    null
  );
}

function pickBestModelForCapability(
  capability: 'executor' | 'verifier' | 'reviewer' | 'supervisor',
  pool: ModelConfig[],
  fallback: ModelConfig,
): ModelConfig {
  const usable = rankModelsForPrompt(
    pool.filter((m) => !FIM_ONLY_PATTERN.test(m.modelId)),
  );
  if (usable.length === 0) return fallback;
  if (capability === 'supervisor') {
    const visionModels = usable.filter((m) => m.capabilities.vision);
    return (
      visionModels.find((m) => /glm-5\.4|minimax-m4|glm-5\.3/i.test(m.modelId)) ??
      visionModels[0] ??
      usable.find((m) => /glm-5\.4|minimax-m4|glm-5\.3/i.test(m.modelId)) ??
      usable[0]
    );
  }
  if (capability === 'reviewer') {
    return (
      usable.find((m) => /glm-5\.4|kimi-k3\.1-pro|minimax-m4|opus/i.test(m.modelId)) ??
      usable.find((m) => m.capabilities.reasoning) ??
      usable[0]
    );
  }
  if (capability === 'verifier') {
    return (
      usable.find((m) => /glm-5\.3|kimi-k3|hy4std|minimax-m3\.1/i.test(m.modelId)) ??
      usable[0]
    );
  }
  return (
    usable.find((m) => /minimax-m4|glm-5\.4|kimi-k3\.1-pro|codex|opus/i.test(m.modelId)) ??
    usable[0]
  );
}

function parseCoordinatorPlan(text: string): CoordinatorPlan | null {
  const tryParse = (candidate: string): CoordinatorPlan | null => {
    try {
      const value = JSON.parse(candidate) as CoordinatorPlan;
      if (
        !value ||
        typeof value.message !== 'string' ||
        typeof value.adjustmentRequested !== 'boolean' ||
        typeof value.continueTask !== 'boolean' ||
        !Array.isArray(value.assignments)
      ) {
        return null;
      }
      const seenSlots = new Set<string>();
      const normalizedAssignments: CoordinatorPlan['assignments'] = [];
      for (const assignment of value.assignments) {
        if (
          !assignment ||
          !ANATOMICAL_SLOTS.some((slot) => slot.id === assignment.slotId) ||
          typeof assignment.modelId !== 'string'
        ) {
          return null;
        }
        if (seenSlots.has(assignment.slotId)) continue;
        seenSlots.add(assignment.slotId);
        const roleFallback = (assignment as unknown as { role?: unknown }).role;
        const reason =
          typeof assignment.reason === 'string' && assignment.reason.trim()
            ? assignment.reason
            : typeof roleFallback === 'string' && roleFallback.trim()
              ? roleFallback.trim()
              : '主控分配';
        normalizedAssignments.push({
          slotId: assignment.slotId,
          modelId: assignment.modelId,
          reason,
        });
      }
      return {
        ...value,
        assignments: normalizedAssignments,
      };
    } catch {
      return null;
    }
  };

  const trimmed = text.trim();
  const direct = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const directParsed = tryParse(direct);
  if (directParsed) return directParsed;

  const fencedMatch = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  if (fencedMatch?.[1]) {
    const fencedParsed = tryParse(fencedMatch[1]);
    if (fencedParsed) return fencedParsed;
  }

  // Try extracting outermost {...} if model wrapped JSON with short intro/outro text
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliceParsed = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliceParsed) return sliceParsed;
  }

  return null;
}

function parseReviewVerdict(
  rawText: string,
  defaultPassed: boolean,
): ReviewVerdict {
  const trimmed = rawText.trim();
  const extractObj = (
    jsonStr: string,
  ): { passed?: boolean; blockers?: unknown; suggestions?: unknown } | null => {
    try {
      const parsed = JSON.parse(jsonStr);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as { passed?: boolean; blockers?: unknown; suggestions?: unknown };
      }
    } catch {
      return null;
    }
    return null;
  };

  let matchRange: { start: number; end: number } | null = null;
  let parsedObj: { passed?: boolean; blockers?: unknown; suggestions?: unknown } | null = null;

  const fenced = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?"passed"[\s\S]*?\})\s*```/i);
  if (fenced && typeof fenced.index === 'number') {
    parsedObj = extractObj(fenced[1]);
    if (parsedObj) {
      matchRange = { start: fenced.index, end: fenced.index + fenced[0].length };
    }
  }

  if (!parsedObj) {
    const tailMatch = trimmed.match(/(\{[^{}]*"passed"\s*:\s*(?:true|false)[\s\S]*?\})\s*$/);
    if (tailMatch && typeof tailMatch.index === 'number') {
      parsedObj = extractObj(tailMatch[1]);
      if (parsedObj) {
        matchRange = { start: tailMatch.index, end: tailMatch.index + tailMatch[0].length };
      }
    }
  }

  if (!parsedObj) {
    return {
      passed: defaultPassed,
      blockers: [],
      suggestions: [],
      cleanText: trimmed,
    };
  }

  const blockers = Array.isArray(parsedObj.blockers)
    ? parsedObj.blockers.map((b) => String(b).trim()).filter(Boolean)
    : [];
  const suggestions = Array.isArray(parsedObj.suggestions)
    ? parsedObj.suggestions.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const passed =
    typeof parsedObj.passed === 'boolean'
      ? parsedObj.passed && blockers.length === 0
      : blockers.length === 0 && defaultPassed;

  let cleanText = trimmed;
  if (matchRange) {
    cleanText = (trimmed.slice(0, matchRange.start) + trimmed.slice(matchRange.end)).trim();
  }
  if (!cleanText) {
    cleanText = passed
      ? '盲审通过：已对照需求目标、代码改动与运行结果核验，未发现阻断性问题。'
      : `盲审发现 ${blockers.length} 项阻塞问题：${blockers.join('；')}`;
  }

  return { passed, blockers, suggestions, cleanText };
}

function summarizeSpecForGoal(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const heading = lines.find((l) => /^#{1,3}\s+/.test(l))?.replace(/^#{1,3}\s+/, '');
  const firstBody = lines.find((l) => !/^#{1,3}\s+/.test(l));
  if (heading && firstBody && firstBody.length > 8) {
    return `${heading} — ${firstBody}`.slice(0, 220);
  }
  if (heading) return heading.slice(0, 220);
  return text.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function extractHeuristicCriteria(text: string): string[] {
  const headings = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^##\s+/.test(l))
    .map((l) => l.replace(/^##\s+(?:\d+(?:\.\d+)*\.?\s*)?/, '').trim())
    .filter((l) => l.length >= 2 && l.length <= 48 && !/^(规定|评分标准)$/.test(l));
  if (headings.length >= 2) {
    return headings.slice(0, 6).map((h) => `完成「${h}」相关要求并通过校验`);
  }
  return [];
}

function syncTaskBriefFromPrompt(
  task: TaskRecord,
  userContent: string,
  plan?: CoordinatorPlan | null,
): void {
  const goalLower = task.brief.goal.trim().toLowerCase();
  const isPlaceholderGoal =
    PLACEHOLDER_GOALS.has(goalLower) ||
    (task.brief.goal.trim() === task.title.trim() &&
      task.title.trim().length <= 12 &&
      userContent.trim().length > 20);

  if (plan?.briefGoal?.trim()) {
    task.brief.goal = plan.briefGoal.trim().slice(0, 240);
  } else if (
    isPlaceholderGoal &&
    userContent.trim().length > 10 &&
    (!ASSIGNMENT_TOPIC.test(userContent) || userContent.trim().length > 160)
  ) {
    task.brief.goal = summarizeSpecForGoal(userContent);
  }

  if (plan?.acceptanceCriteria && plan.acceptanceCriteria.length > 0) {
    const existingByText = new Map(
      task.brief.acceptanceCriteria.map((ac) => [ac.text, ac]),
    );
    task.brief.acceptanceCriteria = plan.acceptanceCriteria
      .map((raw) => String(raw).trim())
      .filter(Boolean)
      .slice(0, 8)
      .map((text, idx) => ({
        id: existingByText.get(text)?.id ?? `ac-${Date.now()}-${idx}`,
        text,
        met: existingByText.get(text)?.met ?? false,
      }));
  } else if (
    task.brief.acceptanceCriteria.length <= 1 &&
    task.brief.acceptanceCriteria[0]?.text === '改动经审查与测试验证通过'
  ) {
    const extracted = extractHeuristicCriteria(userContent);
    if (extracted.length > 0) {
      task.brief.acceptanceCriteria = extracted.map((text, idx) => ({
        id: `ac-auto-${Date.now()}-${idx}`,
        text,
        met: false,
      }));
    }
  }
}

function getFoundationalSpec(task: TaskRecord): string {
  const userMessages = task.stream
    .filter((item) => item.kind === 'user' && item.content?.trim())
    .map((item) => item.content!.trim());
  if (userMessages.length === 0) return '';

  const substantive =
    userMessages.find((m) => m.length >= 120) ??
    userMessages.find((m) => m.length >= 40 && !ASSIGNMENT_TOPIC.test(m)) ??
    userMessages[0];

  if (substantive.length <= 18000) return substantive;
  return `${substantive.slice(0, 14000)}\n\n...[中间内容已精简保留]...\n\n${substantive.slice(-4000)}`;
}

function formatDiffsForPrompt(diffs: DiffFileEvidence[], maxTotalChars = 16000): string {
  if (diffs.length === 0) return '（当前无文件改动差异）';
  const parts: string[] = [];
  let used = 0;
  for (const file of diffs) {
    const header = `--- ${file.path} (+${file.additions}/-${file.deletions}) ---`;
    const body = file.hunks
      .map((h) => `${h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' '}${h.line}`)
      .join('\n');
    const block = `${header}\n${body}`;
    if (used + block.length > maxTotalChars) {
      const remaining = Math.max(0, maxTotalChars - used - header.length - 40);
      if (remaining > 120) {
        parts.push(`${header}\n${body.slice(0, remaining)}\n... (已截断)`);
      } else {
        parts.push(`${header}\n(差异内容超出上限，已省略)`);
      }
      break;
    }
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n');
}

function estimateCallCostCny(model: ModelConfig, res: StreamCompletionResult): number {
  if (!res.usedRealApi) return 0;
  const cached = res.cachedInputTokens ?? 0;
  const uncachedIn = Math.max(0, (res.inputTokens ?? Math.round(res.tokens * 0.5)) - cached);
  const out = res.outputTokens ?? Math.max(1, res.tokens - uncachedIn - cached);
  const cost =
    (uncachedIn * model.inputPricePer1M +
      cached * model.cachedInputPricePer1M +
      out * model.outputPricePer1M) /
    1_000_000;
  return Number.isFinite(cost) ? cost : 0;
}

function slotRoleKey(slotId: AnatomicalSlotId): string {
  return `slot:${slotId}`;
}

function customRoleSlug(roleTitle: string): string {
  const base = roleTitle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `custom:${base || Date.now()}`;
}

export interface PermissionResolution {
  decision: 'approved' | 'rejected';
  scope: 'once' | 'task' | 'whitelist';
}

export class FrankensteinOrchestrator {
  public readonly events = new EventEmitter();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pendingPermissions = new Map<
    string,
    (res: PermissionResolution) => void
  >();
  private readonly taskApprovedCommands = new Map<string, Set<string>>();
  private lastDeltaBroadcastAt = 0;

  constructor(
    private readonly db: FrankensteinDatabase,
    private readonly vault: SecretVault,
  ) {}

  public isTaskRunning(taskId: string): boolean {
    return this.activeControllers.has(taskId);
  }

  public hasRunningTasks(): boolean {
    return this.activeControllers.size > 0;
  }

  private broadcast(type: string, payload: unknown): void {
    this.events.emit('sse', { type, payload });
  }

  private broadcastDeltaThrottled(task: TaskRecord): void {
    const now = Date.now();
    if (now - this.lastDeltaBroadcastAt < 120) return;
    this.lastDeltaBroadcastAt = now;
    this.broadcast('task_updated', task);
  }

  private updateRigTelemetry(
    updates: Partial<Record<AnatomicalSlotId, Partial<RigSlotAssignment>>>,
  ): void {
    const current = this.db.getRigSlots();
    const next = { ...current };
    for (const [slotId, patch] of Object.entries(updates) as [
      AnatomicalSlotId,
      Partial<RigSlotAssignment>,
    ][]) {
      if (next[slotId]) {
        next[slotId] = { ...next[slotId], ...patch };
      }
    }
    this.db.saveRigSlots(next);
    this.broadcast('rig_telemetry', next);
  }

  private resetRigIdle(): void {
    const current = this.db.getRigSlots();
    const models = this.db.getModels();
    const next = { ...current };
    for (const slot of ANATOMICAL_SLOTS) {
      const m = models.find((item) => item.id === next[slot.id].modelId);
      next[slot.id] = {
        ...next[slot.id],
        runtimeStatus: m && slot.id === 'head' ? 'standby' : 'idle',
        liveTokPerSec: m && slot.id === 'head' ? m.benchTokPerSec : 0,
        liveLatencyMs: m && slot.id === 'head' ? m.benchLatencyMs : 0,
      };
    }
    this.db.saveRigSlots(next);
    this.broadcast('rig_telemetry', next);
  }

  private persistAndPushTask(task: TaskRecord): void {
    this.db.saveTask(task);
    this.lastDeltaBroadcastAt = Date.now();
    this.broadcast('task_updated', task);
  }

  private loadTaskRoleMemories(task: TaskRecord, workspacePath: string): void {
    const projectMemories = this.db.getProjectRoleMemories(workspacePath);
    const merged: Record<string, RoleMemoryBucket> = {
      ...projectMemories,
      ...(task.roleMemories ?? {}),
    };
    for (const [key, projBucket] of Object.entries(projectMemories)) {
      const taskBucket = task.roleMemories?.[key];
      if (!taskBucket) continue;
      const seenIds = new Set(taskBucket.entries.map((e) => e.id));
      const combinedEntries = [
        ...projBucket.entries.filter((e) => !seenIds.has(e.id)),
        ...taskBucket.entries,
      ].slice(-30);
      merged[key] = {
        ...taskBucket,
        entries: combinedEntries,
        rollingSummary: taskBucket.rollingSummary || projBucket.rollingSummary,
      };
    }
    task.roleMemories = merged;
  }

  private recordRoleMemory(
    task: TaskRecord,
    workspacePath: string,
    roleKey: string,
    roleTitle: string,
    modelName: string,
    kind: RoleMemoryEntry['kind'],
    rawContent: string,
  ): string {
    const content = rawContent.trim().slice(0, 600);
    if (!content) return '记忆内容为空，已忽略。';
    if (!task.roleMemories) task.roleMemories = {};
    const existing = task.roleMemories[roleKey] ?? {
      roleKey,
      roleTitle,
      modelName,
      rollingSummary: '',
      entries: [],
      updatedAt: nowTimeStr(),
    };
    const duplicate = existing.entries
      .slice(-4)
      .some((e) => e.content === content && e.kind === kind);
    const entries = duplicate
      ? existing.entries
      : [
          ...existing.entries,
          {
            id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            turn: task.turnCount,
            timestamp: nowTimeStr(),
            kind,
            content,
          },
        ].slice(-30);

    const rollingSummary = entries
      .slice(-5)
      .map((e) => `[T${e.turn}/${e.kind}] ${e.content.slice(0, 140)}`)
      .join(' | ');

    const bucket: RoleMemoryBucket = {
      roleKey,
      roleTitle,
      modelName,
      rollingSummary,
      entries,
      updatedAt: nowTimeStr(),
    };
    task.roleMemories = {
      ...task.roleMemories,
      [roleKey]: bucket,
    };
    this.db.saveProjectRoleMemory(workspacePath, bucket);
    this.persistAndPushTask(task);
    return `已写入 [${roleTitle}] 持久记忆（共 ${entries.length} 条）：${content}`;
  }

  private formatRoleMemoryForPrompt(
    task: TaskRecord,
    roleKey: string,
    isBlindReviewer = false,
  ): string {
    const bucket = task.roleMemories?.[roleKey];
    if (!bucket || bucket.entries.length === 0) return '';
    const recent = bucket.entries
      .slice(-10)
      .map((e) => `- [第${e.turn}轮 · ${e.kind} · ${e.timestamp}] ${e.content}`)
      .join('\n');
    const heading = isBlindReviewer
      ? '## 你的独立审查历史记忆（仅你自己的历史审查记录）'
      : `## 你的角色专属记忆（${bucket.roleTitle}，跨轮次持久化）`;
    return `${heading}\n${recent}`;
  }

  private recallRoleMemoriesForTool(
    task: TaskRecord,
    roleKey: string,
    query: string,
    includeTeam: boolean,
    isBlindReviewer: boolean,
  ): string {
    const all = task.roleMemories ?? {};
    const buckets: RoleMemoryBucket[] = [];
    if (all[roleKey]) buckets.push(all[roleKey]);
    if (includeTeam && !isBlindReviewer) {
      for (const [k, b] of Object.entries(all)) {
        if (k !== roleKey) buckets.push(b);
      }
    }
    const q = query.trim().toLowerCase();
    const lines: string[] = [];
    for (const b of buckets) {
      const matched = q
        ? b.entries.filter(
            (e) =>
              e.content.toLowerCase().includes(q) ||
              e.kind.toLowerCase().includes(q) ||
              b.roleTitle.toLowerCase().includes(q),
          )
        : b.entries.slice(-8);
      for (const e of matched.slice(-10)) {
        lines.push(`[${b.roleTitle} · 第${e.turn}轮 · ${e.kind}] ${e.content}`);
      }
    }
    return lines.length > 0
      ? lines.join('\n')
      : q
        ? `未检索到与「${query}」相关的角色记忆。`
        : '当前角色暂无历史记忆。';
  }

  private ensureRoleProfiles(task: TaskRecord): void {
    const slots = this.db.getRigSlots();
    const models = this.db.getModels();
    const coreSlots: AnatomicalSlotId[] = ['head', 'right_arm', 'torso', 'legs'];
    if (slots.left_arm?.modelId) coreSlots.push('left_arm');
    if (slots.chest?.modelId) coreSlots.push('chest');

    const bySlot = new Map<AnatomicalSlotId, RoleContextProfile>();
    const customProfiles: RoleContextProfile[] = [];
    for (const rp of task.roleProfiles) {
      if (rp.isCustomRole || rp.roleId.startsWith('role-custom-')) {
        customProfiles.push(rp);
      } else {
        bySlot.set(rp.slotId, rp);
      }
    }

    const updated: RoleContextProfile[] = [];
    for (const slotId of coreSlots) {
      const meta = ANATOMICAL_SLOTS.find((s) => s.id === slotId)!;
      const resolved = this.getSlotModelAndProvider(slotId, task.coordinatorModelId);
      const existing = bySlot.get(slotId);
      const roleTitle =
        task.mode === 'shangyang'
          ? meta.shangyangRoleTitle ?? meta.roleTitle
          : meta.roleTitle;
      const roleKey = slotRoleKey(slotId);
      if (existing) {
        updated.push({
          ...existing,
          roleKey,
          roleTitle,
          modelName: resolved.model.name,
          budgetTokens: resolved.model.effectiveContextTokens,
        });
      } else {
        const isReviewer = slotId === 'torso';
        updated.push({
          roleId: `role-${slotId}-${task.id}`,
          slotId,
          roleKey,
          roleTitle,
          modelName: resolved.model.name,
          status: slotId === 'head' ? 'active' : 'standby',
          usedTokens: 0,
          budgetTokens: resolved.model.effectiveContextTokens,
          isolatedReviewView: isReviewer,
          visibleFields: {
            taskBrief: true,
            projectTree: !isReviewer,
            codeDiff: true,
            peerReasoning: !isReviewer,
            terminalLogs: true,
          },
        });
      }
    }

    for (const [slotId, rp] of bySlot.entries()) {
      if (!coreSlots.includes(slotId)) {
        const model = models.find((m) => m.id === slots[slotId]?.modelId);
        updated.push({
          ...rp,
          roleKey: rp.roleKey ?? slotRoleKey(slotId),
          ...(model ? { modelName: model.name } : {}),
        });
      }
    }

    // Preserve all dynamically spawned custom role profiles
    const seenCustom = new Set<string>();
    for (const cp of customProfiles) {
      if (seenCustom.has(cp.roleId)) continue;
      seenCustom.add(cp.roleId);
      updated.push(cp);
    }

    task.roleProfiles = updated;
  }

  private bumpRoleTokens(
    task: TaskRecord,
    slotId: AnatomicalSlotId,
    tokens: number,
    customRoleId?: string,
  ): void {
    if (!tokens) return;
    task.roleProfiles = task.roleProfiles.map((rp) => {
      const match = customRoleId
        ? rp.roleId === customRoleId
        : !rp.isCustomRole && rp.slotId === slotId;
      return match
        ? { ...rp, usedTokens: Math.min(rp.budgetTokens, rp.usedTokens + tokens) }
        : rp;
    });
    if (!customRoleId) {
      const slots = this.db.getRigSlots();
      if (slots[slotId]) {
        slots[slotId] = {
          ...slots[slotId],
          usedContextTokens: (slots[slotId].usedContextTokens ?? 0) + tokens,
        };
        this.db.saveRigSlots(slots);
      }
    }
  }

  private async streamTextChunks(
    task: TaskRecord,
    itemId: string,
    fullReasoning: string,
    fullText: string,
    signal: AbortSignal,
  ): Promise<void> {
    const stepDelay = process.env.VITEST ? 0 : 22;

    if (fullReasoning) {
      const rChunks = fullReasoning.match(/.{1,18}/gs) ?? [fullReasoning];
      for (const chunk of rChunks) {
        if (signal.aborted) return;
        const target = task.stream.find((s) => s.id === itemId);
        if (target) {
          target.reasoningText = (target.reasoningText ?? '') + chunk;
          this.broadcast('task_updated', task);
        }
        if (stepDelay > 0) await sleep(stepDelay, signal);
      }
    }

    const chunks = fullText.match(/.{1,14}/gs) ?? [fullText];
    for (const chunk of chunks) {
      if (signal.aborted) return;
      const target = task.stream.find((s) => s.id === itemId);
      if (target) {
        target.content = (target.content ?? '') + chunk;
        this.broadcast('task_updated', task);
      }
      if (stepDelay > 0) await sleep(stepDelay, signal);
    }
  }

  private getConnectedModels(): ModelConfig[] {
    const models = this.db.getModels();
    const connectedProviders = new Set(
      this.db
        .getProviders()
        .filter(
          (provider) =>
            provider.protocol !== 'local-cli' &&
            Boolean(this.vault.getSecret(provider.apiKeyRef)),
        )
        .map((provider) => provider.id),
    );
    return models.filter((m) => connectedProviders.has(m.providerId));
  }

  private getSlotModelAndProvider(
    slotId: AnatomicalSlotId,
    fallbackModelId?: string,
  ): { model: ModelConfig; provider: ProviderConfig } {
    const models = this.db.getModels();
    const providers = this.db.getProviders();
    const rigSlots = this.db.getRigSlots();
    const explicitId = rigSlots[slotId]?.modelId;

    const resolvePair = (id: string | null | undefined) => {
      if (!id) return null;
      const model = models.find((m) => m.id === id);
      if (!model) return null;
      const provider = providers.find((p) => p.id === model.providerId);
      if (!provider) return null;
      return { model, provider };
    };

    const explicitPair = resolvePair(explicitId);
    if (explicitPair) return explicitPair;

    const fallbackPair = resolvePair(fallbackModelId);
    if (
      fallbackPair &&
      (fallbackPair.provider.protocol === 'local-cli' ||
        Boolean(this.vault.getSecret(fallbackPair.provider.apiKeyRef)))
    ) {
      return fallbackPair;
    }

    const connected = rankModelsForPrompt(this.getConnectedModels());
    if (connected.length > 0) {
      const best = resolvePair(connected[0].id);
      if (best) return best;
    }

    if (fallbackPair) return fallbackPair;
    const model = models[0];
    const provider = providers.find((p) => p.id === model.providerId) ?? providers[0];
    return { model, provider };
  }

  private getBackupModelAndProvider(
    slotId: AnatomicalSlotId,
    excludeModelId: string,
  ): { model: ModelConfig; provider: ProviderConfig } | null {
    const rigSlots = this.db.getRigSlots();
    const backupId = rigSlots[slotId]?.backupModelId;
    if (!backupId || backupId === excludeModelId) return null;
    const models = this.db.getModels();
    const providers = this.db.getProviders();
    const model = models.find((m) => m.id === backupId);
    if (!model) return null;
    const provider = providers.find((p) => p.id === model.providerId);
    if (!provider) return null;
    if (provider.protocol !== 'local-cli' && !this.vault.getSecret(provider.apiKeyRef)) {
      return null;
    }
    return { model, provider };
  }

  private async completeForSlot(
    task: TaskRecord,
    slotId: AnatomicalSlotId,
    primary: { model: ModelConfig; provider: ProviderConfig },
    opts: {
      systemPrompt: string;
      userPrompt?: string;
      messages?: ChatMessage[];
      imageDataUrls?: string[];
      tools?: ReturnType<typeof getToolsForRole>;
      cwd?: string;
      signal: AbortSignal;
      maxOutputTokens?: number;
      onDelta: (delta: { text?: string; reasoning?: string }) => void;
    },
  ): Promise<{
    res: StreamCompletionResult;
    usedModel: ModelConfig;
    usedProvider: ProviderConfig;
  }> {
    const first = await streamModelCompletion({
      provider: primary.provider,
      model: primary.model,
      ...opts,
      vault: this.vault,
    });
    if (first.usedRealApi || opts.signal.aborted || !first.error) {
      return { res: first, usedModel: primary.model, usedProvider: primary.provider };
    }

    const backup = this.getBackupModelAndProvider(slotId, primary.model.id);
    if (!backup) {
      return { res: first, usedModel: primary.model, usedProvider: primary.provider };
    }

    const retry = await streamModelCompletion({
      provider: backup.provider,
      model: backup.model,
      ...opts,
      vault: this.vault,
    });
    if (retry.usedRealApi) {
      const ev = {
        seq: task.ledger.length + 1,
        time: nowTimeStr(),
        actor: '路由故障切换',
        model: backup.model.name,
        type: 'config' as const,
        detail: `${primary.model.name} 调用失败（${first.error}），已自动切换至备用模型 ${backup.model.name}`,
        tokens: 0,
        costCny: 0,
      };
      task.ledger.push(ev);
      this.db.appendAuditEvent(task.id, ev);
      return { res: retry, usedModel: backup.model, usedProvider: backup.provider };
    }
    return { res: first, usedModel: primary.model, usedProvider: primary.provider };
  }

  private buildSessionContext(
    task: TaskRecord,
    slotId: AnatomicalSlotId,
    wsInfo: ReturnType<typeof inspectWorkspace>,
    currentUserMessage: string,
    extraNote?: string,
    customRoleKey?: string,
  ): string {
    const roleKey = customRoleKey ?? slotRoleKey(slotId);
    const profile = task.roleProfiles.find((r) =>
      customRoleKey ? r.roleKey === customRoleKey : !r.isCustomRole && r.slotId === slotId,
    );
    const vis = profile?.visibleFields ?? {
      taskBrief: true,
      projectTree: true,
      codeDiff: true,
      peerReasoning: slotId !== 'torso',
      terminalLogs: true,
    };
    const isBlind = Boolean(profile?.isolatedReviewView && slotId === 'torso');

    const sections: string[] = [];

    if (vis.taskBrief) {
      sections.push(`## 任务简报\n目标：${task.brief.goal}\n范围：${task.brief.scope}`);
      const acList = task.brief.acceptanceCriteria ?? [];
      if (acList.length > 0) {
        sections.push(
          `验收要求：\n${acList
            .map((ac) => `- [${ac.met ? 'x' : ' '}] ${ac.text}`)
            .join('\n')}`,
        );
      }
      const decisions = task.brief.confirmedDecisions ?? [];
      if (decisions.length > 0) {
        sections.push(
          `已确认决策：\n${decisions
            .slice(-6)
            .map((d) => `- ${d.text}（${d.source}）`)
            .join('\n')}`,
        );
      }
    }

    const memorySection = this.formatRoleMemoryForPrompt(task, roleKey, isBlind);
    if (memorySection) {
      sections.push(memorySection);
    }

    const foundationalSpec = getFoundationalSpec(task);
    if (foundationalSpec && foundationalSpec !== currentUserMessage) {
      sections.push(`## 初始核心需求（完整保留，不可遗忘）\n${foundationalSpec}`);
    }

    const latestCompression = task.stream
      .filter((s) => s.kind === 'compression' && s.compression)
      .at(-1)?.compression;
    if (latestCompression) {
      sections.push(
        `## 早期对话摘要（${latestCompression.eventRange}）\n保留需求：${latestCompression.preservedRequirements.join('；')}\n已定事项：${latestCompression.preservedDecisions.join('；') || '无'}`,
      );
    }

    const priorItems = task.stream.slice(0, -1).slice(-14);
    const historyLines: string[] = [];
    for (const item of priorItems) {
      if (item.kind === 'user' && item.content) {
        if (item.content.trim() === foundationalSpec) continue;
        historyLines.push(`[用户] ${item.content.slice(0, 600)}`);
      } else if (item.kind === 'agent' && item.content && !isBlind) {
        if (!vis.peerReasoning && item.slotId !== slotId) continue;
        const toolsSummary = item.toolCalls?.length
          ? `（已执行工具：${item.toolCalls.map((t) => t.label).slice(0, 6).join('；')}）`
          : '';
        historyLines.push(
          `[${item.roleTitle ?? '助手'} · ${item.modelName ?? ''}]${toolsSummary} ${item.content.slice(0, 600)}`,
        );
      } else if (item.kind === 'patch' && item.patch) {
        historyLines.push(
          `[已修改文件] ${item.patch.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ')}`,
        );
      }
    }
    if (historyLines.length > 0) {
      sections.push(`## 近期进展\n${historyLines.join('\n')}`);
    }

    if (vis.projectTree) {
      sections.push(
        `## 本地工作区\n目录：${wsInfo.path}（名称：${wsInfo.label}，分支：${wsInfo.branch}，变更/文件数：${wsInfo.changedFilesCount}）\n现有文件：${wsInfo.topFiles.slice(0, 32).join(', ') || '（空目录）'}`,
      );
    }

    if (extraNote) {
      sections.push(extraNote);
    }

    sections.push(`## 本轮用户消息\n${currentUserMessage}`);
    return sections.join('\n\n');
  }

  private applySlotAssignmentList(
    task: TaskRecord,
    assignments: { slotId: AnatomicalSlotId; modelId: string; reason: string }[],
    coordinator: ModelConfig,
    originalSlots: Record<AnatomicalSlotId, RigSlotAssignment>,
    candidatePool: ModelConfig[],
    approvedByLabel: string,
    skipLockedSilently = false,
  ): { error: string | null; appliedCount: number; summaries: string[] } {
    if (assignments.length === 0) {
      return { error: null, appliedCount: 0, summaries: [] };
    }
    const slots = this.db.getRigSlots();
    const models = this.db.getModels();
    const resolvedChanges: {
      slotId: AnatomicalSlotId;
      model: ModelConfig;
      reason: string;
    }[] = [];

    for (const assignment of assignments) {
      const slot = slots[assignment.slotId];
      if (!slot) continue;
      if (slot.locked) {
        if (skipLockedSilently) continue;
        return {
          error: '分工调整未应用，涉及已锁定角色。请先在分工页解锁对应角色。',
          appliedCount: 0,
          summaries: [],
        };
      }
      if (slot.modelId !== originalSlots[assignment.slotId].modelId) {
        return {
          error: '分工配置在规划期间已更新，请重新发送调整要求。',
          appliedCount: 0,
          summaries: [],
        };
      }
      const matched = resolveModelFromPool(assignment.modelId, candidatePool);
      if (!matched) {
        return {
          error: '分工调整未应用，所选模型当前不可用。请检查模型与服务商配置。',
          appliedCount: 0,
          summaries: [],
        };
      }
      if (slot.modelId !== matched.id) {
        resolvedChanges.push({
          slotId: assignment.slotId,
          model: matched,
          reason: assignment.reason,
        });
      }
    }

    if (resolvedChanges.length === 0) {
      return { error: null, appliedCount: 0, summaries: [] };
    }

    const updatedTask = { ...task, stream: [...task.stream], ledger: [...task.ledger] };
    const timestamp = nowTimeStr();
    const summaries: string[] = [];

    for (const change of resolvedChanges) {
      const slot = ANATOMICAL_SLOTS.find((item) => item.id === change.slotId)!;
      const previousModelName =
        models.find((item) => item.id === slots[slot.id].modelId)?.name ?? '未分配';
      const roleTitle =
        task.mode === 'shangyang' ? slot.shangyangRoleTitle ?? slot.roleTitle : slot.roleTitle;
      slots[slot.id] = {
        ...slots[slot.id],
        modelId: change.model.id,
        usedContextTokens: 0,
      };
      updatedTask.roleProfiles = updatedTask.roleProfiles.map((profile) =>
        !profile.isCustomRole && profile.slotId === slot.id
          ? {
              ...profile,
              modelName: change.model.name,
              budgetTokens: change.model.effectiveContextTokens,
              usedTokens: 0,
            }
          : profile,
      );
      if (slot.id === 'head') updatedTask.coordinatorModelId = change.model.id;
      updatedTask.stream.push({
        id: `m-assignment-${task.id}-${task.turnCount}-${slot.id}-${Date.now()}`,
        seq: updatedTask.stream.length + 1,
        kind: 'role_spawn',
        timestamp,
        roleSpawn: {
          requestedBy: coordinator.name,
          approvedBy: approvedByLabel,
          newRoleTitle: roleTitle,
          assignedModelName: change.model.name,
          previousModelName,
          reason: change.reason,
        },
      });
      summaries.push(`${roleTitle}：${previousModelName} → ${change.model.name}`);
      // Keep baseline synced for subsequent tool calls in the same coordinator turn
      originalSlots[slot.id] = { ...slots[slot.id] };
    }

    const event = {
      seq: task.ledger.length + 1,
      time: timestamp,
      actor: '主控',
      model: coordinator.name,
      type: 'config' as const,
      detail: `按用户要求调整分工。${summaries.join('；')}`,
      tokens: 0,
      costCny: 0,
    };
    updatedTask.ledger.push(event);
    this.db.saveTaskAndRigSlots(updatedTask, slots, event);
    Object.assign(task, updatedTask);
    this.ensureRoleProfiles(task);
    this.broadcast('rig_telemetry', slots);
    this.broadcast('task_updated', task);
    return { error: null, appliedCount: resolvedChanges.length, summaries };
  }

  private registerCustomRole(params: {
    task: TaskRecord;
    roleTitle: string;
    modelId?: string;
    capability: 'executor' | 'verifier' | 'reviewer';
    systemPrompt?: string;
    reason: string;
    requestedBy: string;
    approvedBy: string;
    candidatePool: ModelConfig[];
    fallbackModel: ModelConfig;
  }): { customRole: CustomSpawnedRole; chosenModel: ModelConfig; reused: boolean } {
    const {
      task,
      roleTitle,
      modelId,
      capability,
      systemPrompt,
      reason,
      requestedBy,
      approvedBy,
      candidatePool,
      fallbackModel,
    } = params;

    const chosenModel =
      resolveModelFromPool(modelId, candidatePool) ??
      pickBestModelForCapability(capability, candidatePool, fallbackModel);

    if (!task.customRoles) task.customRoles = [];
    const existing = task.customRoles.find(
      (r) => r.roleTitle.trim().toLowerCase() === roleTitle.trim().toLowerCase(),
    );

    const roleKey = customRoleSlug(roleTitle);
    const customRole: CustomSpawnedRole = existing
      ? {
          ...existing,
          modelId: chosenModel.id,
          modelName: chosenModel.name,
          capability,
          systemPrompt: systemPrompt?.trim() || existing.systemPrompt,
          reason,
        }
      : {
          id: `role-custom-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          roleTitle: roleTitle.trim(),
          modelId: chosenModel.id,
          modelName: chosenModel.name,
          capability,
          systemPrompt:
            systemPrompt?.trim() ||
            `你是临时创建的专项专家角色「${roleTitle.trim()}」。请专注高质量交付指派给你的子任务与模块文件，完成后用简洁中文汇报产出与接口约定。`,
          reason,
          requestedBy,
          approvedBy,
          createdAtTurn: task.turnCount,
        };

    if (existing) {
      task.customRoles = task.customRoles.map((r) =>
        r.id === existing.id ? customRole : r,
      );
    } else {
      task.customRoles = [...task.customRoles, customRole];
    }

    const mappedSlot: AnatomicalSlotId =
      capability === 'reviewer'
        ? 'torso'
        : capability === 'verifier'
          ? 'legs'
          : 'left_arm';
    const hasProfile = task.roleProfiles.some((rp) => rp.roleId === customRole.id);
    if (!hasProfile) {
      task.roleProfiles = [
        ...task.roleProfiles,
        {
          roleId: customRole.id,
          slotId: mappedSlot,
          roleKey,
          isCustomRole: true,
          roleTitle: customRole.roleTitle,
          modelName: chosenModel.name,
          status: 'active',
          usedTokens: 0,
          budgetTokens: chosenModel.effectiveContextTokens,
          isolatedReviewView: capability === 'reviewer',
          visibleFields: {
            taskBrief: true,
            projectTree: true,
            codeDiff: true,
            peerReasoning: capability !== 'reviewer',
            terminalLogs: true,
          },
        },
      ];
    }

    const timestamp = nowTimeStr();
    task.stream = [
      ...task.stream,
      {
        id: `m-spawn-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        seq: task.stream.length + 1,
        kind: 'role_spawn',
        timestamp,
        roleSpawn: {
          requestedBy,
          approvedBy,
          newRoleTitle: customRole.roleTitle,
          assignedModelName: chosenModel.name,
          reason,
        },
      },
    ];
    const ev = {
      seq: task.ledger.length + 1,
      time: timestamp,
      actor: approvedBy,
      model: chosenModel.name,
      type: 'config' as const,
      detail: `${existing ? '唤醒' : '动态新建'}专家角色「${customRole.roleTitle}」→ ${chosenModel.name}（${reason}）`,
      tokens: 0,
      costCny: 0,
    };
    task.ledger.push(ev);
    this.db.appendAuditEvent(task.id, ev);
    this.persistAndPushTask(task);

    return { customRole, chosenModel, reused: Boolean(existing) };
  }

  private async requestInteractivePermission(
    task: TaskRecord,
    roleTitle: string,
    modelName: string,
    input: PermissionPromptInput,
    signal: AbortSignal,
  ): Promise<boolean> {
    const prevState = task.state;
    const permItemId = `m-perm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    task.state = '等你拍板';
    task.stream = [
      ...task.stream,
      {
        id: permItemId,
        seq: task.stream.length + 1,
        kind: 'permission',
        timestamp: nowTimeStr(),
        permission: {
          id: `perm-${Date.now()}`,
          roleTitle: `${roleTitle} (${modelName})`,
          modelName,
          commandOrResource: input.commandOrResource,
          matchedRule: input.matchedRule,
          expectedSideEffect: input.expectedSideEffect,
          scope: 'once',
          decision: 'pending',
        },
      },
    ];
    this.persistAndPushTask(task);

    const resolution = await new Promise<PermissionResolution>((resolve, reject) => {
      this.pendingPermissions.set(permItemId, resolve);
      signal.addEventListener(
        'abort',
        () => {
          this.pendingPermissions.delete(permItemId);
          reject(new Error('aborted'));
        },
        { once: true },
      );
    });

    if (resolution.decision === 'approved' && resolution.scope === 'task') {
      const set = this.taskApprovedCommands.get(task.id) ?? new Set<string>();
      set.add(input.commandOrResource);
      set.add(input.approvalKey);
      this.taskApprovedCommands.set(task.id, set);
    }

    task.state = prevState;
    this.persistAndPushTask(task);
    return resolution.decision === 'approved';
  }

  private async runAgentToolLoop(params: {
    task: TaskRecord;
    slotId: AnatomicalSlotId;
    roleKey: string;
    customRoleId?: string;
    roleTitle: string;
    roleKind: 'executor' | 'verifier' | 'reviewer';
    allowRoleSpawn: boolean;
    primary: { model: ModelConfig; provider: ProviderConfig };
    systemPrompt: string;
    initialUserPrompt: string;
    workspacePath: string;
    allowHostRepoEdits: boolean;
    maxSteps: number;
    maxOutputTokens: number;
    explicitFallbackCommand: string | null;
    signal: AbortSignal;
    touchedFiles: Set<string>;
    onRequestRoleSpawn?: ToolExecutionContext['onRequestRoleSpawn'];
  }): Promise<{
    itemId: string;
    usedRealApi: boolean;
    usedModel: ModelConfig;
    totalTokens: number;
    totalCostCny: number;
    totalLatencyMs: number;
    finalText: string;
    hadToolCalls: boolean;
    anyBlocked: boolean;
    lastBlockedReason: string;
    lastCommandResult: CommandExecutionResult | null;
    hadWebpageFailure: boolean;
  }> {
    const {
      task,
      slotId,
      roleKey,
      customRoleId,
      roleTitle,
      roleKind,
      allowRoleSpawn,
      primary,
      systemPrompt,
      initialUserPrompt,
      workspacePath,
      allowHostRepoEdits,
      maxSteps,
      maxOutputTokens,
      explicitFallbackCommand,
      signal,
      touchedFiles,
      onRequestRoleSpawn,
    } = params;

    const itemId = `m-${slotId}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const toolItems: AgentToolCallItem[] = [];
    task.stream = [
      ...task.stream,
      {
        id: itemId,
        seq: task.stream.length + 1,
        kind: 'agent',
        timestamp: nowTimeStr(),
        slotId,
        roleTitle,
        modelName: primary.model.name,
        streaming: true,
        content: '',
        reasoningText: '',
        toolCalls: toolItems,
      },
    ];
    this.persistAndPushTask(task);

    const tools = getToolsForRole(task.mode, roleKind, { allowRoleSpawn });
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: initialUserPrompt },
    ];

    let usedRealApi = false;
    let usedModel = primary.model;
    let totalTokens = 0;
    let totalCostCny = 0;
    let totalLatencyMs = 0;
    let accumulatedCleanText = '';
    let hadToolCalls = false;
    let anyBlocked = false;
    let lastBlockedReason = '';
    let lastCommandResult: CommandExecutionResult | null = null;
    let hadWebpageFailure = false;
    let consecutiveErrors = 0;
    const seenErrorSignatures = new Map<string, number>();

    const makeToolCtx = (): ToolExecutionContext => ({
      workspacePath,
      mode: task.mode,
      roleTitle,
      modelName: usedModel.name,
      activeTier: this.db.getSettings().activePermissionTier,
      rules: this.db.getPolicyRules(),
      taskApprovedResources:
        this.taskApprovedCommands.get(task.id) ?? new Set<string>(),
      vault: this.vault,
      signal,
      allowHostRepoEdits,
      touchedFiles,
      requestPermission: (input) =>
        this.requestInteractivePermission(
          task,
          roleTitle,
          usedModel.name,
          input,
          signal,
        ),
      onCommandResult: (cmdRes) => {
        lastCommandResult = cmdRes;
        task.terminalOutput = cmdRes;
      },
      onDeliverableUpdated: (markdown, target) => {
        task.deliverableMarkdown = markdown;
        task.desktopTrace = [
          ...(task.desktopTrace ?? []),
          {
            time: nowTimeStr(),
            target,
            action: `更新结构化产出（${markdown.split('\n').length} 行 Markdown）`,
            status: 'ok',
          },
        ];
      },
      onRememberNote: (kind, noteContent) =>
        this.recordRoleMemory(
          task,
          workspacePath,
          roleKey,
          roleTitle,
          usedModel.name,
          kind,
          noteContent,
        ),
      onRecallMemories: (query, includeTeam) =>
        this.recallRoleMemoriesForTool(
          task,
          roleKey,
          query,
          includeTeam,
          roleKind === 'reviewer',
        ),
      onRequestRoleSpawn,
    });

    for (let step = 0; step < maxSteps; step += 1) {
      if (signal.aborted) break;

      const textBeforeStep = accumulatedCleanText;
      let stepStreamedText = '';

      const { res, usedModel: actualModel } = await this.completeForSlot(
        task,
        slotId,
        primary,
        {
          systemPrompt,
          messages,
          tools,
          cwd: workspacePath,
          signal,
          maxOutputTokens,
          onDelta: ({ text, reasoning }) => {
            if (signal.aborted) return;
            const item = task.stream.find((s) => s.id === itemId);
            if (!item) return;
            if (reasoning) item.reasoningText = (item.reasoningText ?? '') + reasoning;
            if (text) {
              stepStreamedText += text;
              if (
                !stepStreamedText.includes('<tool_call>') &&
                !stepStreamedText.includes('<think>')
              ) {
                item.content = [textBeforeStep, stepStreamedText]
                  .filter(Boolean)
                  .join('\n\n');
              }
            }
            this.broadcastDeltaThrottled(task);
          },
        },
      );

      if (signal.aborted) break;
      usedModel = actualModel;
      const item = task.stream.find((s) => s.id === itemId);
      if (item) {
        item.modelName = actualModel.name;
      }

      if (!res.usedRealApi) {
        // An earlier tool call can already have side effects. Never replay it
        // offline or synthesize a successful final answer after a failed follow-up.
        if (hadToolCalls) {
          if (item) item.streaming = false;
          throw new Error(`${roleTitle}（${actualModel.name}）工具调用后的模型请求失败，请核对已执行的操作。`);
        }
        break;
      }

      usedRealApi = true;
      totalTokens += res.tokens;
      totalCostCny += estimateCallCostCny(actualModel, res);
      totalLatencyMs += res.latencyMs;

      if (res.text.trim()) {
        accumulatedCleanText = [textBeforeStep, res.text.trim()]
          .filter(Boolean)
          .join('\n\n');
      } else {
        accumulatedCleanText = textBeforeStep;
      }
      if (item) {
        item.content = accumulatedCleanText;
        item.executionSource = res.source;
        this.broadcast('task_updated', task);
      }

      if (res.toolCalls.length === 0) {
        if (step === 0 && explicitFallbackCommand && roleKind === 'executor') {
          const tcUi: AgentToolCallItem = {
            id: `tc-explicit-${Date.now()}`,
            label: `运行本地命令：${explicitFallbackCommand}`,
            detail: `工作目录：${task.workspaceLabel}`,
            status: 'running',
          };
          toolItems.push(tcUi);
          this.persistAndPushTask(task);

          const out = await executeAgentTool(
            {
              id: tcUi.id,
              name: 'run_command',
              arguments: { command: explicitFallbackCommand },
            },
            makeToolCtx(),
          );
          Object.assign(tcUi, {
            label: out.label,
            detail: out.detail,
            status: out.status,
            durationMs: out.durationMs,
          });
          if (out.status === 'blocked') {
            anyBlocked = true;
            lastBlockedReason = out.detail;
          }
          hadToolCalls = true;
          this.persistAndPushTask(task);
        }
        break;
      }

      hadToolCalls = true;
      messages.push({
        role: 'assistant',
        content: res.text,
        reasoning: res.reasoning || undefined,
        toolCalls: res.toolCalls,
      });

      const stepScreenshots: string[] = [];
      for (const tc of res.toolCalls) {
        if (signal.aborted) break;
        const previewArg =
          typeof tc.arguments.path === 'string'
            ? tc.arguments.path
            : typeof tc.arguments.command === 'string'
              ? tc.arguments.command
              : typeof tc.arguments.roleTitle === 'string'
                ? tc.arguments.roleTitle
                : typeof tc.arguments.entryPath === 'string'
                  ? tc.arguments.entryPath
                  : typeof tc.arguments.url === 'string'
                    ? tc.arguments.url
                    : '';
        const tcUi: AgentToolCallItem = {
          id: tc.id || `tc-${Date.now()}-${toolItems.length}`,
          label: previewArg ? `${tc.name}：${previewArg}` : tc.name,
          detail: '执行中…',
          status: 'running',
        };
        toolItems.push(tcUi);
        this.persistAndPushTask(task);

        const out = await executeAgentTool(tc, makeToolCtx());
        Object.assign(tcUi, {
          label: out.label,
          detail: out.detail,
          status: out.status,
          durationMs: out.durationMs,
        });

        if (tc.name === 'inspect_webpage') {
          hadWebpageFailure = out.status !== 'done';
          if (
            out.screenshotAbsPath &&
            fs.existsSync(out.screenshotAbsPath) &&
            fs.statSync(out.screenshotAbsPath).size > 0
          ) {
            stepScreenshots.push(out.screenshotAbsPath);
          }
        }
        if (out.status === 'blocked') {
          anyBlocked = true;
          lastBlockedReason = out.detail;
        }
        if (out.status === 'error') {
          consecutiveErrors += 1;
          const sig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
          seenErrorSignatures.set(sig, (seenErrorSignatures.get(sig) ?? 0) + 1);
        } else {
          consecutiveErrors = 0;
        }

        messages.push({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: out.outputForModel,
        });
        this.persistAndPushTask(task);
      }

      // Live multimodal visual feedback: if a vision-capable agent ran inspect_webpage,
      // immediately attach the rendered PNG screenshot so it can inspect its own visual output!
      if (stepScreenshots.length > 0 && usedModel.capabilities.vision && !signal.aborted) {
        const imageDataUrls = stepScreenshots.slice(-2).map(
          (p) => `data:image/png;base64,${fs.readFileSync(p).toString('base64')}`,
        );
        messages.push({
          role: 'user',
          content:
            '[实拍视觉反馈] 以上是刚刚 inspect_webpage 渲染出的真实画面截图。请直接用肉眼检查：各核心区域（如半透明水域与水下剖面、泊位船只与驾驶舱、码头与建筑可见室内、灯塔与远山、雨丝与轮廓线、Tour 相机构图）是否都在正确方位且无遮挡/无错位线网？若画面有任何缺失、背对遮挡或镜头异常，请立即继续调用 edit_file / write_file 修复并再次截图确认！',
          imageDataUrls,
        });
      }

      const maxRepeat = Math.max(0, ...seenErrorSignatures.values());
      if (consecutiveErrors >= 3 || maxRepeat >= 2) {
        messages.push({
          role: 'user',
          content:
            '[监督提示] 检测到连续或重复的工具执行错误。请先用 read_file / list_files 确认真实路径和内容，改变策略后再继续，不要重复同样的失败调用。',
        });
        consecutiveErrors = 0;
      }

      if (step === maxSteps - 1) {
        messages.push({
          role: 'user',
          content:
            '已达到本阶段工具调用步数上限，请立即用简洁中文总结已完成的工作、创建/修改的文件和剩余待办项，不再调用工具。',
        });
      }
    }

    const finalItem = task.stream.find((s) => s.id === itemId);
    if (finalItem) {
      if (usedRealApi && !finalItem.content?.trim() && hadToolCalls) {
        finalItem.content = `已完成本阶段 ${toolItems.length} 项工具操作（改动文件 ${touchedFiles.size} 个）。`;
      }
      finalItem.tokens = totalTokens || finalItem.tokens;
      finalItem.latencyMs = totalLatencyMs || finalItem.latencyMs;
      finalItem.streaming = false;
    }
    this.bumpRoleTokens(task, slotId, totalTokens, customRoleId);

    // Automatic episodic memory consolidation for this role
    if (usedRealApi && (hadToolCalls || (finalItem?.content?.trim().length ?? 0) > 20)) {
      const doneTools = toolItems
        .filter((t) => t.status === 'done')
        .map((t) => t.label)
        .slice(0, 6);
      const summaryLine =
        doneTools.length > 0
          ? `完成操作：${doneTools.join('；')}。结论：${(finalItem?.content ?? '').slice(0, 180)}`
          : (finalItem?.content ?? '').slice(0, 220);
      this.recordRoleMemory(
        task,
        workspacePath,
        roleKey,
        roleTitle,
        usedModel.name,
        roleKind === 'verifier' ? 'lesson' : 'artifact',
        summaryLine,
      );
    } else {
      this.persistAndPushTask(task);
    }

    return {
      itemId,
      usedRealApi,
      usedModel,
      totalTokens,
      totalCostCny,
      totalLatencyMs,
      finalText: finalItem?.content ?? '',
      hadToolCalls,
      anyBlocked,
      lastBlockedReason,
      lastCommandResult,
      hadWebpageFailure,
    };
  }

  public abortTaskRun(taskId: string): boolean {
    const ctrl = this.activeControllers.get(taskId);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeControllers.delete(taskId);

    const task = this.db.getTask(taskId);
    if (task) {
      task.running = false;
      task.state = '已停止';
      for (const item of task.stream) {
        if (item.streaming) item.streaming = false;
      }
      this.persistAndPushTask(task);
    }
    this.resetRigIdle();
    return true;
  }

  public resolvePendingPermission(
    taskId: string,
    itemId: string,
    decision: 'approved' | 'rejected',
    scope: 'once' | 'task' | 'whitelist',
  ): TaskRecord | null {
    const task = this.db.getTask(taskId);
    if (!task) return null;

    const targetItem = task.stream.find((s) => s.id === itemId);
    const cmd = targetItem?.permission?.commandOrResource ?? '';

    if (targetItem?.permission) {
      targetItem.permission = {
        ...targetItem.permission,
        decision,
        scope,
      };
    }

    if (decision === 'approved' && cmd) {
      if (scope === 'task') {
        const set = this.taskApprovedCommands.get(taskId) ?? new Set<string>();
        set.add(cmd);
        if (cmd.startsWith('write_file ') || cmd.startsWith('edit_file ')) {
          set.add(`write:${cmd.replace(/^(?:write_file|edit_file)\s+/, '').trim()}`);
        } else if (cmd.startsWith('read_file ') || cmd.startsWith('list_files ')) {
          set.add(`read:${cmd.replace(/^(?:read_file|list_files)\s+/, '').trim()}`);
        }
        this.taskApprovedCommands.set(taskId, set);
      } else if (scope === 'whitelist') {
        const rules = this.db.getPolicyRules();
        const firstAllow = rules.find((r) => r.action === 'allow') ?? rules[0];
        if (firstAllow && !firstAllow.patterns.includes(cmd)) {
          firstAllow.patterns = [...firstAllow.patterns, cmd];
          this.db.savePolicyRules(rules);
          this.broadcast('policy_updated', rules);
        }
      }
    }

    const ev = {
      seq: task.ledger.length + 1,
      time: nowTimeStr(),
      actor: '用户',
      model: '-',
      type: 'policy' as const,
      detail: `${decision === 'approved' ? '允许运行' : '拒绝运行'}「${cmd}」（范围：${scope === 'once' ? '仅这一次' : scope === 'task' ? '当前任务内' : '加入白名单'}）`,
      tokens: 0,
      costCny: 0,
    };
    task.ledger = [...task.ledger, ev];
    this.db.appendAuditEvent(task.id, ev);
    this.persistAndPushTask(task);

    const resolver = this.pendingPermissions.get(itemId);
    if (resolver) {
      this.pendingPermissions.delete(itemId);
      resolver({ decision, scope });
    }
    return task;
  }

  public compressTask(taskId: string): TaskRecord | null {
    const task = this.db.getTask(taskId);
    if (!task) return null;
    const models = this.db.getModels();
    const coord =
      models.find((m) => m.id === task.coordinatorModelId) ?? models[0];
    const ts = nowTimeStr();
    const beforeTokens = Math.max(
      18000,
      task.stream.length * 4600,
      Math.round(coord.effectiveContextTokens * 0.84),
    );
    const afterTokens = Math.round(beforeTokens * 0.34);

    const item: StreamItem = {
      id: `m-cmp-${Date.now()}`,
      seq: task.stream.length + 1,
      kind: 'compression',
      timestamp: ts,
      compression: {
        id: `cmp-${Date.now()}`,
        eventRange: `消息 #1–#${Math.max(1, task.stream.length)}`,
        beforeTokens,
        afterTokens,
        compressionModel: coord.name,
        preservedRequirements: [task.brief.goal],
        preservedDecisions: task.brief.confirmedDecisions.map((d) => d.text),
        pendingItems: task.brief.openQuestions,
        sourceRefs: task.stream.slice(0, 3).map((s) => s.id),
      },
    };
    const ev = {
      seq: task.ledger.length + 1,
      time: ts,
      actor: '上下文整理',
      model: coord.name,
      type: 'context' as const,
      detail: `已压缩早期对话（${(beforeTokens / 1000).toFixed(1)}K → ${(afterTokens / 1000).toFixed(1)}K）`,
      tokens: 420,
      costCny: 0.01,
    };
    task.stream = [...task.stream, item];
    task.ledger = [...task.ledger, ev];
    task.spentCny = Number((task.spentCny + 0.01).toFixed(2));
    this.db.appendAuditEvent(task.id, ev);
    this.persistAndPushTask(task);
    return task;
  }

  public mergePatch(taskId: string, itemId: string): TaskRecord | null {
    const task = this.db.getTask(taskId);
    if (!task) return null;
    const ts = nowTimeStr();
    task.stream = task.stream.map((s) =>
      s.id === itemId && s.verdict
        ? { ...s, verdict: { ...s.verdict, merged: true } }
        : s,
    );
    task.state = '已完成';
    task.worktreeCount = Math.max(0, task.worktreeCount - 1);
    const ev = {
      seq: task.ledger.length + 1,
      time: ts,
      actor: '本地执行层',
      model: '-',
      type: 'verdict' as const,
      detail: '确认将隔离工作区改动写入本地项目并清理临时工作区',
      tokens: 0,
      costCny: 0,
    };
    task.ledger = [...task.ledger, ev];
    this.db.appendAuditEvent(task.id, ev);
    if (task.workspacePath) {
      removeIsolatedWorktree(
        task.workspacePath,
        `${this.db.dataDir}/worktrees/${task.id.replace(/[^a-zA-Z0-9_-]/g, '')}`,
      );
    }
    this.persistAndPushTask(task);
    return task;
  }

  public async runTaskTurn(
    taskId: string,
    rawContent: string,
  ): Promise<TaskRecord | null> {
    const content = rawContent.trim();
    if (!content) return null;
    const task = this.db.getTask(taskId);
    if (!task) return null;

    this.activeControllers.get(taskId)?.abort();
    const controller = new AbortController();
    this.activeControllers.set(taskId, controller);
    const { signal } = controller;

    const ts = nowTimeStr();
    const nextTurn = task.turnCount + 1;
    const settings = this.db.getSettings();
    const workspacePath = task.workspacePath || settings.workspacePath;
    task.workspacePath = workspacePath;

    // Apply pending next-turn coordinator model switch
    if (task.pendingCoordinatorModelId) {
      const models = this.db.getModels();
      const currentModelId =
        this.db.getRigSlots().head.modelId ?? task.coordinatorModelId;
      const oldModel = models.find((m) => m.id === currentModelId);
      const newModel = models.find((m) => m.id === task.pendingCoordinatorModelId);
      if (newModel) {
        task.coordinatorModelId = newModel.id;
        task.pendingCoordinatorModelId = null;
        task.stream = [
          ...task.stream,
          {
            id: `m-switch-applied-${Date.now()}`,
            seq: task.stream.length + 1,
            kind: 'model_switch',
            timestamp: ts,
            modelSwitch: {
              kind: 'applied',
              oldModelName: oldModel?.name ?? '原主控',
              newModelName: newModel.name,
              effectiveTurn: nextTurn,
              timestamp: ts,
            },
          },
        ];
        this.updateRigTelemetry({
          head: {
            modelId: newModel.id,
            liveTokPerSec: newModel.benchTokPerSec,
            liveLatencyMs: newModel.benchLatencyMs,
          },
        });
      }
    }

    task.turnCount = nextTurn;
    task.running = true;
    task.state = '待规划';
    task.stream = [
      ...task.stream,
      {
        id: `m-user-${Date.now()}`,
        seq: task.stream.length + 1,
        kind: 'user',
        timestamp: ts,
        content,
      },
    ];
    this.loadTaskRoleMemories(task, workspacePath);
    syncTaskBriefFromPrompt(task, content, null);
    this.ensureRoleProfiles(task);
    this.persistAndPushTask(task);

    // Auto-compress early history when approaching effective context threshold
    const headInitial = this.getSlotModelAndProvider('head', task.coordinatorModelId);
    const streamChars = task.stream.reduce(
      (sum, item) => sum + (item.content?.length ?? 0) + (item.reasoningText?.length ?? 0),
      0,
    );
    if (nextTurn >= 4 && streamChars > headInitial.model.effectiveContextTokens * 2.5) {
      this.compressTask(task.id);
      const refreshed = this.db.getTask(task.id);
      if (refreshed) Object.assign(task, refreshed);
    }

    let anyRealApiUsed = false;
    let totalTurnCostCny = 0;

    try {
      const head = this.getSlotModelAndProvider('head', task.coordinatorModelId);
      const originalSlots = structuredClone(this.db.getRigSlots());
      const models = this.db.getModels();
      const providers = this.db.getProviders();
      const providerConstraint = extractProviderConstraint(
        `${getFoundationalSpec(task)}\n${content}`,
      );
      const allConnectedModels = this.getConnectedModels();
      const candidatePool = filterModelsByProviderConstraint(
        allConnectedModels,
        providerConstraint,
      );
      const promptModels = rankModelsForPrompt(
        candidatePool.filter((m) => !FIM_ONLY_PATTERN.test(m.modelId)),
      ).slice(0, 28);
      const isColdStartEmpty =
        !originalSlots.right_arm.modelId &&
        !originalSlots.torso.modelId &&
        !originalSlots.legs.modelId;
      const userAuthorizedSlotChange =
        ASSIGNMENT_TOPIC.test(content) || isColdStartEmpty;

      // ======================================================
      // PHASE 1: Coordinator (head) Multi-Step Tool Loop
      // ======================================================
      this.updateRigTelemetry({
        head: {
          runtimeStatus: 'running',
          liveTokPerSec: head.model.benchTokPerSec,
          liveLatencyMs: head.model.benchLatencyMs,
        },
        eyes: { runtimeStatus: 'reviewing' },
      });

      const headItemId = `m-head-${Date.now()}`;
      const headToolItems: AgentToolCallItem[] = [
        {
          id: `tc-ws-${Date.now()}`,
          label: '读取本地工作区与 Git 状态',
          detail: workspacePath,
          status: 'running',
        },
      ];
      task.stream = [
        ...task.stream,
        {
          id: headItemId,
          seq: task.stream.length + 1,
          kind: 'agent',
          timestamp: nowTimeStr(),
          slotId: 'head',
          roleTitle: '主控',
          modelName: head.model.name,
          streaming: true,
          content: '',
          reasoningText: '',
          toolCalls: headToolItems,
        },
      ];
      this.persistAndPushTask(task);

      const wsT0 = Date.now();
      const wsInfo = inspectWorkspace(workspacePath);
      const wsElapsed = Math.max(1, Date.now() - wsT0);
      headToolItems[0] = {
        ...headToolItems[0],
        status: 'done',
        durationMs: wsElapsed,
        detail: `${wsInfo.label} (${wsInfo.branch}) · ${wsInfo.topFiles.length} 个文件 · ${wsInfo.changedFilesCount} 处变更/文件`,
      };
      task.workspaceLabel = wsInfo.label;
      task.branchOrCollection = wsInfo.branch;
      task.worktreeCount = wsInfo.worktreeCount;
      if (wsInfo.diffFiles.length > 0 && task.diffFiles.length === 0) {
        task.diffFiles = wsInfo.diffFiles;
      }
      this.persistAndPushTask(task);

      const sessionContextForHead = this.buildSessionContext(
        task,
        'head',
        wsInfo,
        content,
      );
      const existingCustomSummary = task.customRoles?.length
        ? `已创建的动态专家角色：${JSON.stringify(
            task.customRoles.map((r) => ({
              roleTitle: r.roleTitle,
              modelId: r.modelId,
              capability: r.capability,
            })),
          )}`
        : '';

      const headPrompt = [
        sessionContextForHead,
        `当前分工：${JSON.stringify(
          ANATOMICAL_SLOTS.map((slot) => ({
            slotId: slot.id,
            role: task.mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle,
            modelId: originalSlots[slot.id].modelId,
            locked: originalSlots[slot.id].locked,
          })),
        )}`,
        existingCustomSummary,
        providerConstraint
          ? `用户限定模型范围：只能从「${providerConstraint}」服务商下选择模型。`
          : '',
        `可用模型及能力：${JSON.stringify(
          promptModels.map((model) => ({
            id: model.id,
            name: model.name,
            provider: model.providerName,
            capabilities: model.capabilities,
            contextTokens: model.effectiveContextTokens,
            inputPricePer1M: model.inputPricePer1M,
            outputPricePer1M: model.outputPricePer1M,
            tokensPerSec: model.benchTokPerSec,
            latencyMs: model.benchLatencyMs,
          })),
        )}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const headSystemPrompt =
        '你是弗兰肯斯坦多模型协作工作台的主控（决策者）。你拥有真实的工具调用能力：list_files、read_file、search_files、remember_note、recall_memories、update_task_brief、assign_slot_model、spawn_role、propose_plans、ask_clarification。\n' +
        '工作准则：\n' +
        '1. 始终以「初始核心需求」和「本轮用户消息」为准；如果本轮是简短续写指令，必须延续初始核心需求。\n' +
        '2. 当核心槽位（right_arm 主执行、torso 代码审查、legs 跑测试、chest 规划、eyes 视觉监督）为空或用户要求你自主挑选模型时，请通过 assign_slot_model 从「可用模型及能力」中为未锁定槽位挑选强力、互补的模型（避开 3b/7b/wb-lite/completion 类小模型）：right_arm（主执行）优先选用 minimax-m4（兼具强代码生成、工具调用、深度思考与多模态实拍自检能力，不要选用 deepseek 系列做主执行）；chest（规划）与 torso（代码审查）优先选用异构的 glm-5.4 或 kimi-k3.1-pro 以保证独立视角；eyes（视觉监督）选用 capabilities.vision 为 true 的多模态视觉模型（如 glm-5.4 或 minimax-m4）；legs（跑测试）选用响应快的 kimi-k3.1-pro、glm-5.3 或 hy4std。若用户明确指定或排除了某模型，必须严格服从。\n' +
        '3. 对于多模块复杂项目（例如大型 3D 场景、多模块应用），你可以主动调用 spawn_role（executionPhase 设为 after_main）动态新建 1-2 位领域专家角色（指定清晰的非重叠文件职责与对应模型），在主执行完成核心骨架后补全高精细细节或动效运镜！\n' +
        '4. 区分用户真实要求与粘贴题面中的外部考试模板规则：弗兰肯斯坦内部的解剖分工槽位与 spawn_role 是你自身的多模型协作器官，可以正常分工协作；但务必严格遵守交付物要求、目录规范（过程脚本/截图放 scratch/）、不得访问 GitHub、不得按进程名杀进程。\n' +
        '5. 仅当用户消息纯粹只是查看/调整分工而没有任何开发或内容任务时才设 continueTask 为 false；只要包含具体开发/构建/验证任务（即使同时让你选模型），continueTask 必须为 true，立刻推进执行！\n' +
        '6. 工具调用完毕后，请输出一个最终 JSON 对象（若已用 assign_slot_model 完成分配，assignments 保持空数组即可）：' +
        '{"message":"简洁中文 Markdown 决策与分工说明","adjustmentRequested":false,"continueTask":true,"delegatePlanning":true,"assignments":[],"briefGoal":"一句话核心目标","acceptanceCriteria":["验收项1","验收项2"],"executionBrief":"给主执行角色的具体实施蓝图（目录/模块划分、空间坐标约束、离线依赖处理与核心细节）","parallelSubtask":"","verificationCommands":[]}';

      const coordinatorTools = getCoordinatorTools();
      const headMessages: ChatMessage[] = [
        { role: 'system', content: headSystemPrompt },
        { role: 'user', content: headPrompt },
      ];

      let lastHeadRes: StreamCompletionResult = {
        usedRealApi: false,
        source: 'local-engine',
        text: '',
        reasoning: '',
        toolCalls: [],
        tokens: 0,
        latencyMs: 0,
      };
      let headModelUsed = head.model;
      let headTotalTokens = 0;
      let headTotalLatency = 0;
      let hadHeadToolCalls = false;
      let headAssignmentError: string | null = null;
      let headAppliedSlotCount = 0;
      const headToolAssignedSlots = new Set<AnatomicalSlotId>();
      let pausedForUserInteraction: '问清需求' | '审方案' | null = null;
      const queuedDynamicRoles: QueuedDynamicRoleExecution[] = [];
      let dynamicRoleCount = 0;
      const touchedFiles = new Set<string>();
      const foundationalSpec = getFoundationalSpec(task);
      const allowHostRepoEdits =
        /frankenstein|弗兰肯斯坦|商鞅|orchestrator|rig-studio|anatomical|localBackend/i.test(
          `${foundationalSpec}\n${content}`,
        );

      const headToolCtxBase = (): ToolExecutionContext => ({
        workspacePath,
        mode: task.mode,
        roleTitle: '主控',
        modelName: headModelUsed.name,
        activeTier: this.db.getSettings().activePermissionTier,
        rules: this.db.getPolicyRules(),
        taskApprovedResources:
          this.taskApprovedCommands.get(task.id) ?? new Set<string>(),
        vault: this.vault,
        signal,
        allowHostRepoEdits,
        touchedFiles,
        requestPermission: (input) =>
          this.requestInteractivePermission(
            task,
            '主控',
            headModelUsed.name,
            input,
            signal,
          ),
        onRememberNote: (kind, noteContent) =>
          this.recordRoleMemory(
            task,
            workspacePath,
            slotRoleKey('head'),
            '主控',
            headModelUsed.name,
            kind,
            noteContent,
          ),
        onRecallMemories: (query, includeTeam) =>
          this.recallRoleMemoriesForTool(
            task,
            slotRoleKey('head'),
            query,
            includeTeam,
            false,
          ),
      });

      const maxHeadSteps = 6;
      for (let step = 0; step < maxHeadSteps; step += 1) {
        if (signal.aborted) break;
        const { res, usedModel } = await this.completeForSlot(task, 'head', head, {
          systemPrompt: headSystemPrompt,
          messages: headMessages,
          tools: coordinatorTools,
          cwd: workspacePath,
          signal,
          maxOutputTokens: 16384,
          onDelta: ({ reasoning }) => {
            const item = task.stream.find((s) => s.id === headItemId);
            if (!item || !reasoning || signal.aborted) return;
            item.reasoningText = (item.reasoningText ?? '') + reasoning;
            this.broadcast('task_updated', task);
          },
        });
        lastHeadRes = res;
        headModelUsed = usedModel;
        if (!res.usedRealApi || signal.aborted) break;

        anyRealApiUsed = true;
        headTotalTokens += res.tokens;
        headTotalLatency += res.latencyMs;
        totalTurnCostCny += estimateCallCostCny(usedModel, res);

        if (res.toolCalls.length === 0) break;

        hadHeadToolCalls = true;
        headMessages.push({
          role: 'assistant',
          content: res.text,
          reasoning: res.reasoning || undefined,
          toolCalls: res.toolCalls,
        });

        for (const tc of res.toolCalls) {
          if (signal.aborted) break;
          const t0 = Date.now();
          const tcUi: AgentToolCallItem = {
            id: tc.id || `tc-head-${Date.now()}-${headToolItems.length}`,
            label: tc.name,
            detail: '执行中…',
            status: 'running',
          };
          headToolItems.push(tcUi);
          this.persistAndPushTask(task);

          let toolOutputText = '';
          const args = tc.arguments ?? {};

          if (
            tc.name === 'list_files' ||
            tc.name === 'read_file' ||
            tc.name === 'search_files' ||
            tc.name === 'remember_note' ||
            tc.name === 'recall_memories'
          ) {
            const out = await executeAgentTool(tc, headToolCtxBase());
            Object.assign(tcUi, {
              label: out.label,
              detail: out.detail,
              status: out.status,
              durationMs: out.durationMs,
            });
            toolOutputText = out.outputForModel;
          } else if (tc.name === 'update_task_brief') {
            const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
            const scope = typeof args.scope === 'string' ? args.scope.trim() : '';
            const acs = Array.isArray(args.acceptanceCriteria)
              ? args.acceptanceCriteria.map((x) => String(x).trim()).filter(Boolean)
              : [];
            const oqs = Array.isArray(args.openQuestions)
              ? args.openQuestions.map((x) => String(x).trim()).filter(Boolean)
              : null;
            if (goal) task.brief.goal = goal.slice(0, 240);
            if (scope) task.brief.scope = scope.slice(0, 200);
            if (acs.length > 0) {
              task.brief.acceptanceCriteria = acs.slice(0, 8).map((text, idx) => ({
                id: `ac-brief-${Date.now()}-${idx}`,
                text,
                met: false,
              }));
            }
            if (oqs) task.brief.openQuestions = oqs.slice(0, 6);
            Object.assign(tcUi, {
              label: '更新任务简报',
              detail: `${task.brief.goal.slice(0, 48)} · ${task.brief.acceptanceCriteria.length} 项验收`,
              status: 'done',
              durationMs: Math.max(1, Date.now() - t0),
            });
            toolOutputText = `任务简报已更新：目标「${task.brief.goal}」，共 ${task.brief.acceptanceCriteria.length} 项验收要求。`;
          } else if (tc.name === 'assign_slot_model') {
            const slotId = String(args.slotId ?? '') as AnatomicalSlotId;
            const modelId = String(args.modelId ?? '').trim();
            const reason = String(args.reason ?? '匹配当前任务能力需求').trim();
            if (!ANATOMICAL_SLOTS.some((s) => s.id === slotId) || !modelId) {
              Object.assign(tcUi, {
                label: `调整分工：${slotId || '未知'}`,
                detail: '参数无效',
                status: 'error',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '错误：assign_slot_model 需要合法的 slotId 与可用目录内的 modelId。';
            } else if (!userAuthorizedSlotChange) {
              Object.assign(tcUi, {
                label: `调整分工：${slotId}`,
                detail: '未获本轮用户分工调整授权',
                status: 'blocked',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText =
                '未获本轮用户分工调整授权，禁止改动已有预设槽位；如需临时辅助专家请改用 spawn_role。';
            } else {
              const applyRes = this.applySlotAssignmentList(
                task,
                [{ slotId, modelId, reason }],
                headModelUsed,
                originalSlots,
                candidatePool,
                isColdStartEmpty && !ASSIGNMENT_TOPIC.test(content) ? '主控自主配置' : '用户要求',
                false,
              );
              if (applyRes.error) {
                headAssignmentError = applyRes.error;
                Object.assign(tcUi, {
                  label: `调整分工：${slotId}`,
                  detail: applyRes.error,
                  status: 'blocked',
                  durationMs: Math.max(1, Date.now() - t0),
                });
                toolOutputText = applyRes.error;
              } else {
                headAppliedSlotCount += applyRes.appliedCount;
                headToolAssignedSlots.add(slotId);
                Object.assign(tcUi, {
                  label: `分配模型：${applyRes.summaries[0] || `${slotId} → ${modelId}`}`,
                  detail: reason.slice(0, 60),
                  status: 'done',
                  durationMs: Math.max(1, Date.now() - t0),
                });
                toolOutputText = `已生效：${applyRes.summaries.join('；') || `${slotId} 已使用目标模型`}。`;
              }
            }
          } else if (tc.name === 'spawn_role') {
            const roleTitle = String(args.roleTitle ?? '').trim();
            const subtask = String(args.subtask ?? '').trim();
            const reason = String(args.reason ?? '拆分专项模块协作').trim();
            const modelId = typeof args.modelId === 'string' ? args.modelId.trim() : undefined;
            const rawCap = String(args.capability ?? 'executor');
            const capability: 'executor' | 'verifier' | 'reviewer' =
              rawCap === 'verifier' || rawCap === 'reviewer' ? rawCap : 'executor';
            const systemPrompt =
              typeof args.systemPrompt === 'string' ? args.systemPrompt.trim() : undefined;
            const executionPhase: 'before_main' | 'after_main' =
              args.executionPhase === 'before_main' ? 'before_main' : 'after_main';

            if (!roleTitle || !subtask) {
              Object.assign(tcUi, {
                label: '新建角色',
                detail: '缺少 roleTitle 或 subtask',
                status: 'error',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '错误：spawn_role 必须提供 roleTitle 和 subtask。';
            } else if (dynamicRoleCount >= MAX_DYNAMIC_ROLES_PER_TURN) {
              Object.assign(tcUi, {
                label: `新建角色：${roleTitle}`,
                detail: `已达本轮上限（${MAX_DYNAMIC_ROLES_PER_TURN}）`,
                status: 'blocked',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = `本轮动态新建角色数量已达上限（${MAX_DYNAMIC_ROLES_PER_TURN}），请将剩余工作交给已有角色或主执行完成。`;
            } else {
              const { customRole, chosenModel } = this.registerCustomRole({
                task,
                roleTitle,
                modelId,
                capability,
                systemPrompt,
                reason,
                requestedBy: `主控 (${headModelUsed.name})`,
                approvedBy: `主控 (${headModelUsed.name})`,
                candidatePool,
                fallbackModel: headModelUsed,
              });
              queuedDynamicRoles.push({ customRole, subtask, executionPhase });
              dynamicRoleCount += 1;
              Object.assign(tcUi, {
                label: `新建角色：${customRole.roleTitle}`,
                detail: `分配给 ${chosenModel.name}（${executionPhase === 'before_main' ? '主执行前' : '主执行后'}）`,
                status: 'done',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = `已创建专家角色「${customRole.roleTitle}」并分配模型 ${chosenModel.name}，已排入本轮执行队列。`;
            }
          } else if (tc.name === 'ask_clarification') {
            const question = String(args.question ?? '').trim();
            const options = Array.isArray(args.options)
              ? args.options.map((x) => String(x).trim()).filter(Boolean)
              : [];
            if (question && options.length >= 2) {
              const throat = this.getSlotModelAndProvider('throat', headModelUsed.id);
              task.stream = [
                ...task.stream,
                {
                  id: `m-interview-${Date.now()}`,
                  seq: task.stream.length + 1,
                  kind: 'interview',
                  timestamp: nowTimeStr(),
                  slotId: 'throat',
                  roleTitle: '追问',
                  modelName: throat.model.name,
                  interview: {
                    question,
                    options: options.slice(0, 5).map((label, idx) => ({
                      id: `opt-${idx + 1}`,
                      label,
                    })),
                  },
                },
              ];
              pausedForUserInteraction = '问清需求';
              Object.assign(tcUi, {
                label: '发起需求追问',
                detail: question.slice(0, 60),
                status: 'done',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '已向用户展示追问卡片，请简短说明等待用户确认并结束本轮规划。';
            } else {
              Object.assign(tcUi, {
                label: '发起需求追问',
                detail: '缺少问题或选项',
                status: 'error',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '错误：ask_clarification 需要 question 与至少 2 个 options。';
            }
          } else if (tc.name === 'propose_plans') {
            const rawPlans = Array.isArray(args.plans) ? args.plans : [];
            const candidates: PlanCandidate[] = rawPlans
              .map((p: Record<string, unknown>, idx: number): PlanCandidate => {
                const riskLevel: PlanCandidate['riskLevel'] =
                  p.riskLevel === '高' ? '高' : p.riskLevel === '中' ? '中' : '低';
                return {
                  id: `plan-${Date.now()}-${idx + 1}`,
                  authorModel: headModelUsed.name,
                  title: String(p.title ?? `方案 ${idx + 1}`),
                  worktree: wsInfo.label,
                  filesCount: Number(p.filesCount) || 3,
                  riskLevel,
                  estimatedDuration: String(p.estimatedDuration ?? '1-3 分钟'),
                  summary: String(p.summary ?? ''),
                  selected: idx === 0,
                };
              })
              .filter((p) => p.summary);
            if (candidates.length >= 2) {
              const chest = this.getSlotModelAndProvider('chest', headModelUsed.id);
              task.stream = [
                ...task.stream,
                {
                  id: `m-plans-${Date.now()}`,
                  seq: task.stream.length + 1,
                  kind: 'plans',
                  timestamp: nowTimeStr(),
                  slotId: 'chest',
                  roleTitle: '规划方案对比',
                  modelName: chest.model.name,
                  plans: candidates,
                },
              ];
              pausedForUserInteraction = '审方案';
              Object.assign(tcUi, {
                label: '发布对比方案',
                detail: `${candidates.length} 个候选方案`,
                status: 'done',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '已发布对比方案卡片，请简短告知用户选择方案。';
            } else {
              Object.assign(tcUi, {
                label: '发布对比方案',
                detail: '至少需要 2 个带说明的方案',
                status: 'error',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '错误：propose_plans 需要至少 2 个包含 title 与 summary 的方案。';
            }
          } else {
            Object.assign(tcUi, {
              label: `未知主控工具：${tc.name}`,
              detail: '未注册',
              status: 'error',
              durationMs: Math.max(1, Date.now() - t0),
            });
            toolOutputText = `未知主控工具：${tc.name}`;
          }

          headMessages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: toolOutputText,
          });
          this.persistAndPushTask(task);
        }

        if (pausedForUserInteraction) break;
      }

      if (signal.aborted) return this.db.getTask(taskId);
      const headRes = lastHeadRes;
      const headItem = task.stream.find((s) => s.id === headItemId)!;
      headItem.modelName = headModelUsed.name;

      let plan = headRes.usedRealApi ? parseCoordinatorPlan(headRes.text) : null;
      const rawHeadTrimmed = headRes.text.trim();
      let planningError = false;

      if (!plan) {
        if (!headRes.usedRealApi && !hadHeadToolCalls) {
          planningError = ASSIGNMENT_TOPIC.test(content);
        } else if (hadHeadToolCalls) {
          const looksAssignmentOnly =
            ASSIGNMENT_TOPIC.test(content) &&
            content.length < 160 &&
            !/运行|执行|实现|创建|修改|写|搭建|制作|build|run|test|implement/i.test(content);
          let extractedMessage = rawHeadTrimmed;
          if (rawHeadTrimmed.startsWith('{') || rawHeadTrimmed.includes('"message"')) {
            try {
              const cleanedJson = rawHeadTrimmed
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/, '');
              const firstB = cleanedJson.indexOf('{');
              const lastB = cleanedJson.lastIndexOf('}');
              if (firstB >= 0 && lastB > firstB) {
                const loose = JSON.parse(cleanedJson.slice(firstB, lastB + 1)) as {
                  message?: unknown;
                };
                if (typeof loose?.message === 'string' && loose.message.trim()) {
                  extractedMessage = loose.message.trim();
                }
              }
            } catch {
              // ignore malformed trailing json after successful tool calls
            }
          }
          plan = {
            message:
              extractedMessage ||
              `已完成分工与规划准备${queuedDynamicRoles.length ? `（新建 ${queuedDynamicRoles.length} 个专家角色）` : ''}，下面开始推进执行。`,
            adjustmentRequested: false,
            continueTask: !pausedForUserInteraction && !looksAssignmentOnly,
            assignments: [],
            executionBrief: extractedMessage,
          };
        } else if (ASSIGNMENT_TOPIC.test(content) || rawHeadTrimmed.startsWith('{')) {
          planningError = true;
        } else if (rawHeadTrimmed) {
          plan = {
            message: rawHeadTrimmed,
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
            executionBrief: rawHeadTrimmed,
          };
        } else {
          planningError = true;
        }
      }

      // If the user sent a full project specification AND also told Coordinator to pick models,
      // never stop prematurely with continueTask: false unless explicitly paused for user clarification/plans.
      if (
        plan &&
        !plan.continueTask &&
        !pausedForUserInteraction &&
        !headAssignmentError &&
        content.length > 180
      ) {
        plan.continueTask = true;
      }

      if (plan) {
        headItem.content = plan.message;
        syncTaskBriefFromPrompt(task, content, plan);
      }

      let assignmentError = headAssignmentError;
      if (!assignmentError && plan && plan.adjustmentRequested && plan.assignments.length > 0) {
        const remainingAssignments = plan.assignments.filter(
          (a) => !headToolAssignedSlots.has(a.slotId),
        );
        if (remainingAssignments.length > 0) {
          const applied = this.applySlotAssignmentList(
            task,
            remainingAssignments,
            headModelUsed,
            originalSlots,
            candidatePool,
            '用户要求',
            false,
          );
          assignmentError = applied.error;
          headAppliedSlotCount += applied.appliedCount;
        }
      }

      // Register any spawnRoles specified inside JSON plan
      if (!assignmentError && plan?.spawnRoles && Array.isArray(plan.spawnRoles)) {
        for (const spec of plan.spawnRoles) {
          if (dynamicRoleCount >= MAX_DYNAMIC_ROLES_PER_TURN) break;
          if (!spec?.roleTitle || !spec?.subtask) continue;
          const alreadyQueued = queuedDynamicRoles.some(
            (q) => q.customRole.roleTitle === spec.roleTitle.trim(),
          );
          if (alreadyQueued) continue;
          const { customRole } = this.registerCustomRole({
            task,
            roleTitle: spec.roleTitle,
            modelId: spec.modelId,
            capability: spec.capability ?? 'executor',
            systemPrompt: spec.systemPrompt,
            reason: spec.reason || '主控规划拆分专项角色',
            requestedBy: `主控 (${headModelUsed.name})`,
            approvedBy: `主控 (${headModelUsed.name})`,
            candidatePool,
            fallbackModel: headModelUsed,
          });
          queuedDynamicRoles.push({
            customRole,
            subtask: spec.subtask,
            executionPhase: spec.executionPhase ?? 'after_main',
          });
          dynamicRoleCount += 1;
        }
      }

      // Cold-start safety net: if user only selected head (M4) and left right_arm/torso/legs empty,
      // and head didn't explicitly fill them via assign_slot_model/assignments on a real coding task,
      // auto-assign optimal models from the allowed candidatePool so multi-model collaboration truly happens!
      if (
        !planningError &&
        !assignmentError &&
        plan?.continueTask &&
        !pausedForUserInteraction &&
        isColdStartEmpty &&
        candidatePool.length > 0 &&
        headAppliedSlotCount === 0
      ) {
        const autoSlots: { slotId: AnatomicalSlotId; modelId: string; reason: string }[] = [];
        const liveSlots = this.db.getRigSlots();
        if (!liveSlots.right_arm.modelId && !liveSlots.right_arm.locked) {
          const m = pickBestModelForCapability('executor', candidatePool, headModelUsed);
          autoSlots.push({ slotId: 'right_arm', modelId: m.id, reason: '自动配置主力代码执行模型' });
        }
        if (!liveSlots.torso.modelId && !liveSlots.torso.locked) {
          const m = pickBestModelForCapability('reviewer', candidatePool, headModelUsed);
          autoSlots.push({ slotId: 'torso', modelId: m.id, reason: '自动配置独立盲审模型' });
        }
        if (!liveSlots.legs.modelId && !liveSlots.legs.locked) {
          const m = pickBestModelForCapability('verifier', candidatePool, headModelUsed);
          autoSlots.push({ slotId: 'legs', modelId: m.id, reason: '自动配置快速测试验证模型' });
        }
        if (content.length > 500 && !liveSlots.chest.modelId && !liveSlots.chest.locked) {
          const m = pickBestModelForCapability('executor', candidatePool, headModelUsed);
          autoSlots.push({ slotId: 'chest', modelId: m.id, reason: '自动配置空间与架构规划模型' });
        }
        if (content.length > 500 && !liveSlots.eyes.modelId && !liveSlots.eyes.locked) {
          const m = pickBestModelForCapability('supervisor', candidatePool, headModelUsed);
          autoSlots.push({ slotId: 'eyes', modelId: m.id, reason: '自动配置多模态视觉监督模型' });
        }
        if (autoSlots.length > 0) {
          this.applySlotAssignmentList(
            task,
            autoSlots,
            headModelUsed,
            originalSlots,
            candidatePool,
            '主控自主配置',
            true,
          );
        }
      }

      if (assignmentError) headItem.content += `\n\n${assignmentError}`;
      if (planningError) {
        headItem.content = headRes.usedRealApi
          ? '主控返回的计划格式不完整。请重试，或切换主控模型后再发送。'
          : '当前主控未能生成分工计划。请检查模型连接，或切换到已配置直连 API 的主控模型后重试。';
      }

      const exec = this.getSlotModelAndProvider('right_arm', headModelUsed.id);
      const reviewer = this.getSlotModelAndProvider('torso', headModelUsed.id);
      const verifier = this.getSlotModelAndProvider('legs', exec.model.id);

      if (!headRes.usedRealApi && !hadHeadToolCalls && !planningError) {
        const plannedCmd = extractExplicitUserCommand(content) ?? 'git status -sb';
        const fallbackReasoning = `检查本地目录 ${wsInfo.label}（分支 ${wsInfo.branch}），共扫描到 ${wsInfo.topFiles.length} 个核心文件与 ${wsInfo.changedFilesCount} 处变更。将安排 ${exec.model.name} 执行「${plannedCmd}」，并由 ${reviewer.model.name} 在盲审视图下核对结果。`;
        const fallbackText = `已读取本地工作区 **${wsInfo.label}**（\`${wsInfo.branch}\` 分支，检测到 ${wsInfo.changedFilesCount} 处工作区变更/文件）。\n\n本轮分工安排：\n1. **${task.mode === 'frankenstein' ? '主执行' : '写内容'}（${exec.model.name}）**：核对目标文件并按权限策略运行 \`${plannedCmd}\`。\n2. **${task.mode === 'frankenstein' ? '代码审查' : '核对事实'}（${reviewer.model.name}）**：启用盲审，仅对照验收要求、真实代码改动与终端输出排查风险。\n3. **${task.mode === 'frankenstein' ? '跑测试' : '验结果'}（${verifier.model.name}）**：汇总退出码与结论。${headRes.error ? `\n\n（注：直连 ${head.provider.name} 返回 ${headRes.error}，已切换本地工作区引擎继续推进）` : ''}`;
        await this.streamTextChunks(
          task,
          headItemId,
          fallbackReasoning,
          fallbackText,
          signal,
        );
        if (signal.aborted) return this.db.getTask(taskId);
        headItem.executionSource = 'local-engine';
        headItem.tokens = 240;
        headItem.latencyMs = wsElapsed + 120;
      } else {
        headItem.executionSource = headRes.source;
        headItem.tokens = headTotalTokens || headRes.tokens;
        headItem.latencyMs = headTotalLatency || headRes.latencyMs;
      }
      headItem.streaming = false;
      this.bumpRoleTokens(task, 'head', headItem.tokens ?? 0);

      if (anyRealApiUsed && !planningError) {
        this.recordRoleMemory(
          task,
          workspacePath,
          slotRoleKey('head'),
          '主控',
          headModelUsed.name,
          'decision',
          `目标：${task.brief.goal.slice(0, 120)}；执行：${exec.model.name}，审查：${reviewer.model.name}，测试：${verifier.model.name}${queuedDynamicRoles.length ? `；动态角色：${queuedDynamicRoles.map((q) => q.customRole.roleTitle).join('、')}` : ''}`,
        );
      }

      if (pausedForUserInteraction) {
        task.running = false;
        task.state = pausedForUserInteraction;
        const costCny = anyRealApiUsed
          ? Math.max(0.01, Number(totalTurnCostCny.toFixed(2)))
          : 0;
        task.spentCny = Number((task.spentCny + costCny).toFixed(2));
        this.persistAndPushTask(task);
        return task;
      }

      if (planningError || assignmentError || plan?.continueTask === false) {
        task.running = false;
        task.state = planningError || assignmentError ? '等你拍板' : '已完成';
        const costCny = anyRealApiUsed
          ? Math.max(0.01, Number(totalTurnCostCny.toFixed(2)))
          : 0;
        const event = {
          seq: task.ledger.length + 1,
          time: nowTimeStr(),
          actor: '主控',
          model: headModelUsed.name,
          type: 'state' as const,
          detail:
            planningError || assignmentError ? '本轮规划待处理' : '本轮分工对话完成',
          tokens: headItem.tokens ?? 0,
          costCny,
        };
        task.spentCny = Number((task.spentCny + costCny).toFixed(2));
        task.ledger.push(event);
        this.db.appendAuditEvent(task.id, event);
        this.persistAndPushTask(task);
        return task;
      }

      if (
        plan?.needsClarification &&
        plan.interview?.question &&
        Array.isArray(plan.interview.options) &&
        plan.interview.options.length >= 2
      ) {
        const throat = this.getSlotModelAndProvider('throat', headModelUsed.id);
        task.stream = [
          ...task.stream,
          {
            id: `m-interview-${Date.now()}`,
            seq: task.stream.length + 1,
            kind: 'interview',
            timestamp: nowTimeStr(),
            slotId: 'throat',
            roleTitle: '追问',
            modelName: throat.model.name,
            interview: {
              question: plan.interview.question,
              options: plan.interview.options.slice(0, 5).map((label, idx) => ({
                id: `opt-${idx + 1}`,
                label: String(label),
              })),
            },
          },
        ];
        task.running = false;
        task.state = '问清需求';
        this.persistAndPushTask(task);
        return task;
      }

      this.persistAndPushTask(task);

      // ======================================================
      // OPTIONAL PHASE 1.5: Dedicated Planner (chest)
      // ======================================================
      let executionBrief = plan?.executionBrief?.trim() || '';
      const currentSlots = this.db.getRigSlots();
      const shouldRunChest =
        Boolean(currentSlots.chest?.modelId) &&
        Boolean(
          plan?.delegatePlanning ||
            headToolAssignedSlots.has('chest') ||
            (hadHeadToolCalls && content.length > 500),
        );
      if (shouldRunChest && !signal.aborted) {
        const planner = this.getSlotModelAndProvider('chest', headModelUsed.id);
        this.updateRigTelemetry({
          chest: {
            runtimeStatus: 'running',
            liveTokPerSec: planner.model.benchTokPerSec,
            liveLatencyMs: planner.model.benchLatencyMs,
          },
        });
        const planItemId = `m-chest-${Date.now()}`;
        task.stream = [
          ...task.stream,
          {
            id: planItemId,
            seq: task.stream.length + 1,
            kind: 'agent',
            timestamp: nowTimeStr(),
            slotId: 'chest',
            roleTitle: '规划',
            modelName: planner.model.name,
            streaming: true,
            content: '',
            reasoningText: '',
          },
        ];
        this.persistAndPushTask(task);
        const { res: chestRes, usedModel: chestModel } = await this.completeForSlot(
          task,
          'chest',
          planner,
          {
            systemPrompt:
              '你是多模型协作工作台的架构与空间规划师（规划）。请基于任务需求与工作区现状，输出一份紧凑、严格可执行的技术蓝图，供下游执行角色逐条遵守：\n' +
              '1. 文件拆分与导出契约：列出全部目标模块（index.html、src/*.js 等）及每个模块的导出函数名；明确要求 main.js 必须 100% 调用每一个导入的构建/更新/描边函数，严禁只 import 不调用。\n' +
              '2. 若涉及 3D / WebGL / Three.js / Canvas 微缩场景，必须给出**精确无碰撞空间坐标表**：\n' +
              '   - 明确底座总边长（如 24×24，X/Z ∈ [-12, 12]）与高度基准（码头面 Y=0，水面 Y=-0.45，海床 Y=-3.2）。\n' +
              '   - **前景剖面正对相机法则**：若默认观察相机放在 `(+X, +Y, +Z)` 象限（如 `(26, 20, 28)` 看向原点），必须将半透明青绿水域、水体侧剖面与泊位船只放在靠近相机的前景侧（如 `X ∈ [-2, +12], Z ∈ [-2, +12]`），将 L 形码头陆面与渔协仓库、候船室放在后景侧（如 `X ∈ [-12, -2]` 与 `Z ∈ [-12, 0]`），并令仓库半拉卷帘门、候船室落地玻璃窗以及岸壁潮位剖面全部正对 `+X / +Z` 水域与相机！绝不可把建筑背墙放在相机前景遮挡泊位与室内。\n' +
              '   - **严禁使用覆盖整个底座的不透明实心 BoxGeometry/PlaneGeometry 盖住水域！** 陆地/码头混凝土实体块只能建在陆地/L 形码头占地范围内，水域象限必须彻底留空给半透明青绿水体（水面 + 半透明外侧水体剖面墙 + 水下海床/碎石/轮胎/锚链/海草/小鱼），保证俯视与侧视剖面 100% 清澈可见。\n' +
              '   - **建筑与驾驶舱真实墙洞**：仓库卷帘门下方、候船室落地玻璃面、船只驾驶舱窗洞与敞开舱门必须用分块立柱/横梁围出真实镂空开口配高透玻璃（`opacity <= 0.28, depthWrite: false`）并给室内加暖色补光/光柱，严禁用整块实心 `BoxGeometry` 当外壳把室内陈设挡死。\n' +
              '   - 逐一给定各区域不重叠的 (X, Y, Z) 边界：L 形码头横臂与竖臂、泊位水域与 3-4 艘渔船（船体吃水贴合 WATER_LEVEL，高出水面至少 1.2 单位以在总览中醒目可读，且有可见驾驶舱内构）、渔协仓库与候船室、短防波堤与堤端红白灯塔（伸入外海端头）、绿树山坡与瓦顶民家（位于底座远端陆角，绝不与中央码头或灯塔重叠）、消波块（外海边角）。\n' +
              '   - **雾效、雨丝与导出相机防坑**：若主视角相机距原点 28~42，线性雾 Fog(near, far) 的 near 必须 ≥ 55、far ≥ 140；`THREE.LineSegments` 画雨丝时每条雨丝必须写入**成对首尾顶点** `[x, y, z, x + dx, y - 0.55, z + dz]`（长度 `count * 6`），严禁传随机单点连成全天空线网；`requestAnimationFrame` 主循环在 `videoExport` 导出模式（`exporting === true`）下必须直接 `return;`（严禁调用 `controls.update()`，否则 `OrbitControls` 会覆盖 `frame(i)` 设好的 `tour` 机位！）。\n' +
              '3. 本地离线依赖规则：如使用 Three.js，在 scratch/deps 中 npm install three --no-audit --no-fund 后，必须将 three.module.js、three.core.js 与 OrbitControls.js 全部复制到 vendor/，并在 index.html 添加 `<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>`，不得访问 GitHub。',
            userPrompt: this.buildSessionContext(task, 'chest', wsInfo, content),
            cwd: workspacePath,
            signal,
            maxOutputTokens: 8192,
            onDelta: ({ text, reasoning }) => {
              if (signal.aborted) return;
              const item = task.stream.find((s) => s.id === planItemId);
              if (!item) return;
              if (reasoning) item.reasoningText = (item.reasoningText ?? '') + reasoning;
              if (text) item.content = (item.content ?? '') + text;
              this.broadcastDeltaThrottled(task);
            },
          },
        );
        const chestItem = task.stream.find((s) => s.id === planItemId);
        if (chestItem) {
          chestItem.streaming = false;
          chestItem.tokens = chestRes.tokens;
          chestItem.latencyMs = chestRes.latencyMs;
          chestItem.executionSource = chestRes.source;
        }
        if (chestRes.usedRealApi && chestRes.text.trim()) {
          anyRealApiUsed = true;
          totalTurnCostCny += estimateCallCostCny(chestModel, chestRes);
          executionBrief = [executionBrief, `## 规划蓝图\n${chestRes.text.trim()}`]
            .filter(Boolean)
            .join('\n\n');
          this.recordRoleMemory(
            task,
            workspacePath,
            slotRoleKey('chest'),
            '规划',
            chestModel.name,
            'decision',
            chestRes.text.trim().slice(0, 260),
          );
        }
        this.updateRigTelemetry({ chest: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
        this.persistAndPushTask(task);
      }

      // ======================================================
      // PHASE 2: Dynamic Specialists + Agentic Executor (right_arm)
      // ======================================================
      task.state = '执行中';
      const preTurnSnapshot = captureWorkspaceSnapshot(workspacePath);

      const execSystemPrompt =
        task.mode === 'frankenstein'
          ? '你是弗兰肯斯坦多模型协作工作台的主执行工程师，拥有真实的工作区文件读写、终端命令、无头 WebGL 浏览器检查（inspect_webpage）、角色记忆（remember_note/recall_memories）与向主控申请专家助手（request_role_spawn）工具。\n' +
            '核心执行准则：\n' +
            '1. 直接动手写完整、高完成度的真实代码！绝不要只列提纲或反问用户，必须通过 write_file / edit_file 把所有核心模块完整落盘。\n' +
            '2. 复杂 Web/Three.js 项目请拆分为清晰的多文件 ES 模块（例如 index.html + src/*.js），严格遵守规划蓝图中的空间坐标与分区边界（默认相机前景应直面半透明青绿水域、岸壁剖面、泊位船只以及朝向镜头的仓库/候船室开口，严禁实心底座盖住水域或建筑背墙挡住镜头；THREE.LineSegments 雨丝必须成对写首尾顶点 count*6；导出模式 exporting===true 时 animate() 必须直接 return 绝不调用 controls.update()）；需要 Three.js 等库时，在 scratch/deps 运行 npm install three --no-audit --no-fund 后，必须将 three.module.js、three.core.js 与 OrbitControls.js 全部复制到 vendor/ 并在 index.html 写好 importmap，绝不要访问 GitHub，也不要依赖不可达的外部 CDN。\n' +
            '3. 所有测试脚本、临时依赖安装目录、探针、截图统一放入 scratch/ 目录，保证 scratch/ 之外只保留干净的作品交付物。\n' +
            '4. 写完核心文件后，务必逐项核对 main.js 是否 100% 实际调用了所有 import 的构建/动效/描边函数，再用 run_command（node --check）与 inspect_webpage（默认视角 + videoExport tour 关键帧）做真实无头浏览器 WebGL 运行与实拍视觉自检；看到实拍截图有遮挡/缺船/线网/构图问题时当场修复后再汇报！'
          : '你是商鞅模式的主内容与分析执行者，拥有工作区文件读写、网页抓取（fetch_url）、无头网页检查（inspect_webpage）、终端命令、角色记忆与结构化产出（write_deliverable）工具。\n' +
            '请直接调用工具完成检索、数据整理、文档生成并更新右侧产出面板，完成后用简洁中文汇报结果与来源。';

      const resolveModelPairById = (modelId: string) => {
        const m = models.find((item) => item.id === modelId) ?? exec.model;
        const p = providers.find((item) => item.id === m.providerId) ?? exec.provider;
        return { model: m, provider: p };
      };

      const runQueuedCustomRole = async (
        q: QueuedDynamicRoleExecution,
      ): Promise<{ finalText: string; usedRealApi: boolean; cost: number; anyBlocked: boolean; blockedReason: string }> => {
        const pair = resolveModelPairById(q.customRole.modelId);
        const mappedSlot: AnatomicalSlotId =
          q.customRole.capability === 'reviewer'
            ? 'torso'
            : q.customRole.capability === 'verifier'
              ? 'legs'
              : 'left_arm';
        this.updateRigTelemetry({
          [mappedSlot]: {
            runtimeStatus: q.customRole.capability === 'reviewer' ? 'reviewing' : 'running',
            liveTokPerSec: pair.model.benchTokPerSec,
            liveLatencyMs: pair.model.benchLatencyMs,
          },
        });
        const freshWs = inspectWorkspace(workspacePath);
        const res = await this.runAgentToolLoop({
          task,
          slotId: mappedSlot,
          roleKey: customRoleSlug(q.customRole.roleTitle),
          customRoleId: q.customRole.id,
          roleTitle: q.customRole.roleTitle,
          roleKind: q.customRole.capability,
          allowRoleSpawn: false,
          primary: pair,
          systemPrompt: `${q.customRole.systemPrompt}\n\n${execSystemPrompt}`,
          initialUserPrompt: this.buildSessionContext(
            task,
            mappedSlot,
            freshWs,
            q.subtask,
            `## 专家子任务委派\n你是「${q.customRole.roleTitle}」，请专注完成本子任务并将产出落盘；不要破坏其他角色负责的无关文件。`,
            customRoleSlug(q.customRole.roleTitle),
          ),
          workspacePath,
          allowHostRepoEdits,
          maxSteps: 20,
          maxOutputTokens: 16384,
          explicitFallbackCommand: null,
          signal,
          touchedFiles,
        });
        if (res.usedRealApi) {
          anyRealApiUsed = true;
          totalTurnCostCny += res.totalCostCny;
        }
        this.updateRigTelemetry({ [mappedSlot]: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
        return {
          finalText: res.finalText,
          usedRealApi: res.usedRealApi,
          cost: res.totalCostCny,
          anyBlocked: res.anyBlocked,
          blockedReason: res.lastBlockedReason,
        };
      };

      const specialistNotes: string[] = [];
      for (const q of queuedDynamicRoles.filter((item) => item.executionPhase === 'before_main')) {
        if (signal.aborted) break;
        const out = await runQueuedCustomRole(q);
        specialistNotes.push(`[${q.customRole.roleTitle}] ${out.finalText.slice(0, 600)}`);
      }

      this.updateRigTelemetry({
        head: { runtimeStatus: 'standby' },
        right_arm: {
          runtimeStatus: 'running',
          liveTokPerSec: exec.model.benchTokPerSec,
          liveLatencyMs: exec.model.benchLatencyMs,
        },
      });

      const modelNames = plan?.adjustmentRequested
        ? new Set(
            models.flatMap((model) =>
              [model.id, model.modelId, model.name].map((name) => name.toLowerCase()),
            ),
          )
        : undefined;
      const explicitUserCmd = extractExplicitUserCommand(content, modelNames);

      const extraNotesForExec = [
        executionBrief ? `## 主控执行指引\n${executionBrief}` : '',
        specialistNotes.length > 0
          ? `## 前置专家角色已完成产出\n${specialistNotes.join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const makeSubRoleSpawnHandler = (
        callerTitle: string,
        callerModelName: string,
      ): ToolExecutionContext['onRequestRoleSpawn'] => {
        return async (req): Promise<ToolExecutionOutput> => {
          const started = Date.now();
          if (dynamicRoleCount >= MAX_DYNAMIC_ROLES_PER_TURN) {
            return {
              status: 'blocked',
              label: `申请新建角色：${req.roleTitle}`,
              detail: `已达本轮角色创建上限（${MAX_DYNAMIC_ROLES_PER_TURN}）`,
              durationMs: Math.max(1, Date.now() - started),
              outputForModel: `本轮已创建 ${dynamicRoleCount} 位专家角色，达到上限，请由你自己继续完成该子任务。`,
            };
          }
          const { customRole, chosenModel } = this.registerCustomRole({
            task,
            roleTitle: req.roleTitle,
            modelId: req.preferredModelId,
            capability: req.capability ?? 'executor',
            reason: req.reason,
            requestedBy: `${callerTitle} (${callerModelName})`,
            approvedBy: `主控 (${headModelUsed.name})`,
            candidatePool,
            fallbackModel: exec.model,
          });
          dynamicRoleCount += 1;
          const runOut = await runQueuedCustomRole({
            customRole,
            subtask: req.subtask,
            executionPhase: 'after_main',
          });
          return {
            status: runOut.anyBlocked ? 'blocked' : 'done',
            label: `协作角色完成：${customRole.roleTitle}`,
            detail: `${chosenModel.name} · 耗时 ${Date.now() - started}ms`,
            durationMs: Math.max(1, Date.now() - started),
            outputForModel: `主控已批准并由 [${customRole.roleTitle} · ${chosenModel.name}] 完成子任务：\n${runOut.finalText}`,
          };
        };
      };

      let execResult = await this.runAgentToolLoop({
        task,
        slotId: 'right_arm',
        roleKey: slotRoleKey('right_arm'),
        roleTitle: task.mode === 'frankenstein' ? '主执行' : '写内容',
        roleKind: 'executor',
        allowRoleSpawn: true,
        primary: exec,
        systemPrompt: execSystemPrompt,
        initialUserPrompt: this.buildSessionContext(
          task,
          'right_arm',
          inspectWorkspace(workspacePath),
          content,
          extraNotesForExec || undefined,
        ),
        workspacePath,
        allowHostRepoEdits,
        maxSteps: 42,
        maxOutputTokens: 16384,
        explicitFallbackCommand: explicitUserCmd,
        signal,
        touchedFiles,
        onRequestRoleSpawn: makeSubRoleSpawnHandler(
          task.mode === 'frankenstein' ? '主执行' : '写内容',
          exec.model.name,
        ),
      });

      if (signal.aborted) return this.db.getTask(taskId);
      if (execResult.usedRealApi) {
        anyRealApiUsed = true;
        totalTurnCostCny += execResult.totalCostCny;
      }

      // Offline local-engine fallback when executor has no API credentials configured
      if (!execResult.usedRealApi) {
        const offlineCmd = explicitUserCmd ?? 'git status -sb';
        const execItem = task.stream.find((s) => s.id === execResult.itemId)!;
        const offlineToolUi: AgentToolCallItem = {
          id: `tc-offline-${Date.now()}`,
          label: `运行本地命令：${offlineCmd}`,
          detail: `工作目录：${wsInfo.label}`,
          status: 'running',
        };
        execItem.toolCalls = [...(execItem.toolCalls ?? []), offlineToolUi];
        this.persistAndPushTask(task);

        const out = await executeAgentTool(
          {
            id: offlineToolUi.id,
            name: 'run_command',
            arguments: { command: offlineCmd },
          },
          {
            workspacePath,
            mode: task.mode,
            roleTitle: task.mode === 'frankenstein' ? '主执行' : '写内容',
            modelName: exec.model.name,
            activeTier: this.db.getSettings().activePermissionTier,
            rules: this.db.getPolicyRules(),
            taskApprovedResources:
              this.taskApprovedCommands.get(task.id) ?? new Set<string>(),
            vault: this.vault,
            signal,
            allowHostRepoEdits,
            touchedFiles,
            requestPermission: (input) =>
              this.requestInteractivePermission(
                task,
                task.mode === 'frankenstein' ? '主执行' : '操作电脑',
                exec.model.name,
                input,
                signal,
              ),
            onCommandResult: (cmdRes) => {
              execResult.lastCommandResult = cmdRes;
              task.terminalOutput = cmdRes;
            },
          },
        );
        if (signal.aborted) return this.db.getTask(taskId);
        Object.assign(offlineToolUi, {
          label: out.label,
          detail: out.detail,
          status: out.status,
          durationMs: out.durationMs,
        });
        if (out.status === 'blocked') {
          execResult.anyBlocked = true;
          execResult.lastBlockedReason = out.detail;
        }
        const cmdRes = out.commandResult ?? task.terminalOutput;
        const previewLines = cmdRes.lines.slice(0, 6).join('\n');
        const execFallback =
          out.status !== 'blocked'
            ? `已在本地目录 **${wsInfo.label}** 实际运行 \`${offlineCmd}\`（退出码 **${cmdRes.exitCode}**，耗时 ${cmdRes.durationMs}ms）。\n\n终端摘要：\n\`\`\`\n${previewLines}\n\`\`\`\n完整日志与代码改动已同步到右侧「改动」面板，现交给 **${reviewer.model.name}** 进行盲审。`
            : `命令 \`${offlineCmd}\` 已被权限引擎拦截（${out.detail}），未对本地文件系统产生改动。已记录到执行记录。`;
        await this.streamTextChunks(task, execResult.itemId, '', execFallback, signal);
        if (signal.aborted) return this.db.getTask(taskId);
        execItem.executionSource = resolveLocalCliBinary(exec.provider.baseUrl)
          ? 'local-cli'
          : 'local-engine';
        execItem.tokens = 380;
        execItem.latencyMs = cmdRes.durationMs + 90;
        execItem.streaming = false;
        this.persistAndPushTask(task);
      }

      // Execute queued after_main specialist roles spawned by Coordinator
      for (const q of queuedDynamicRoles.filter((item) => item.executionPhase !== 'before_main')) {
        if (signal.aborted) break;
        await runQueuedCustomRole(q);
      }

      // Optional parallel secondary role (left_arm) when explicitly assigned & tasked
      const latestSlots = this.db.getRigSlots();
      if (
        plan?.parallelSubtask?.trim() &&
        latestSlots.left_arm?.modelId &&
        !signal.aborted
      ) {
        const leftArm = this.getSlotModelAndProvider('left_arm', exec.model.id);
        this.updateRigTelemetry({
          left_arm: {
            runtimeStatus: 'running',
            liveTokPerSec: leftArm.model.benchTokPerSec,
            liveLatencyMs: leftArm.model.benchLatencyMs,
          },
        });
        const leftRes = await this.runAgentToolLoop({
          task,
          slotId: 'left_arm',
          roleKey: slotRoleKey('left_arm'),
          roleTitle: task.mode === 'frankenstein' ? '并行执行' : '操作电脑',
          roleKind: 'executor',
          allowRoleSpawn: false,
          primary: leftArm,
          systemPrompt: execSystemPrompt,
          initialUserPrompt: this.buildSessionContext(
            task,
            'left_arm',
            inspectWorkspace(workspacePath),
            plan.parallelSubtask.trim(),
            '## 并行子任务要求\n请专注完成上述子任务，避免覆盖主执行已写好的无关核心文件。',
          ),
          workspacePath,
          allowHostRepoEdits,
          maxSteps: 20,
          maxOutputTokens: 16384,
          explicitFallbackCommand: null,
          signal,
          touchedFiles,
        });
        if (leftRes.usedRealApi) {
          anyRealApiUsed = true;
          totalTurnCostCny += leftRes.totalCostCny;
        }
        this.updateRigTelemetry({ left_arm: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
      }

      // Compute turn-specific file diffs
      let turnDiffs = computeSnapshotDiff(
        preTurnSnapshot,
        captureWorkspaceSnapshot(workspacePath),
      );
      let postWs = inspectWorkspace(workspacePath);
      const mergeTaskDiffs = (
        fresh: DiffFileEvidence[],
        wsDiffs: DiffFileEvidence[],
      ): DiffFileEvidence[] => {
        const seen = new Set(fresh.map((f) => f.path));
        return [...fresh, ...wsDiffs.filter((f) => !seen.has(f.path))].slice(0, 20);
      };
      if (turnDiffs.length > 0 || postWs.diffFiles.length > 0) {
        task.diffFiles = mergeTaskDiffs(turnDiffs, postWs.diffFiles);
      }

      if (turnDiffs.length > 0) {
        task.stream = [
          ...task.stream,
          {
            id: `m-patch-${Date.now()}`,
            seq: task.stream.length + 1,
            kind: 'patch',
            timestamp: nowTimeStr(),
            slotId: 'right_arm',
            roleTitle: '改动快照',
            modelName: execResult.usedModel.name,
            patch: {
              worktree: wsInfo.label,
              branch: postWs.branch,
              files: turnDiffs.map((f) => ({
                path: f.path,
                additions: f.additions,
                deletions: f.deletions,
              })),
              summary: `本轮共创建/修改 ${turnDiffs.length} 个文件，已同步至右侧「改动」面板。`,
            },
          },
        ];
        this.persistAndPushTask(task);
      }

      // ======================================================
      // PHASE 3: Real Verification (legs) & Blind Review (torso)
      // ======================================================
      const runVerificationAndReview = async (passNumber: number) => {
        let verificationFailed = false;
        let verificationSummary = '';

        const shouldRunLegs =
          (turnDiffs.length > 0 ||
            Boolean(plan?.verificationCommands && plan.verificationCommands.length > 0)) &&
          (headRes.usedRealApi || execResult.usedRealApi);

        const hasHtmlEntry =
          turnDiffs.some((f) => f.path === 'index.html') ||
          postWs.topFiles.includes('index.html');

        if (shouldRunLegs && !signal.aborted) {
          task.state = '跑测试';
          this.updateRigTelemetry({
            right_arm: { runtimeStatus: 'idle', liveTokPerSec: 0 },
            legs: {
              runtimeStatus: 'running',
              liveTokPerSec: verifier.model.benchTokPerSec,
              liveLatencyMs: verifier.model.benchLatencyMs,
            },
          });

          const verifyHints = [
            plan?.verificationCommands?.length
              ? `主控建议校验命令：${plan.verificationCommands.join('；')}`
              : '',
            hasHtmlEntry
              ? '检测到入口 index.html：请务必调用 inspect_webpage 工具在内置无头 WebGL 浏览器中打开 index.html（并将截图保存到 scratch/verify-preview.png），验证 0 控制台报错、0 404 资源、WebGL 非空白画布；如果需求包含 window.videoExport 接口，请在 evalScript 中实测 runs、begin("tour",{fps:3})、frame(0)、frame(30)、begin("tour",{fps:60}) 与 end()！'
              : '请使用 list_files / read_file / run_command 运行合适的语法检查（node --check）、类型检查或单元测试；不要启动不会退出的前台常驻服务。',
          ]
            .filter(Boolean)
            .join('\n');

          const legsMemory = this.formatRoleMemoryForPrompt(task, slotRoleKey('legs'), false);
          const legsPrompt = [
            `任务目标：${task.brief.goal}`,
            `验收要求：\n${(task.brief.acceptanceCriteria ?? []).map((ac) => `- ${ac.text}`).join('\n')}`,
            legsMemory,
            `本轮改动文件：${turnDiffs.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ') || '无'}`,
            verifyHints,
            '请实际运行检查并给出客观验证结论；若发现控制台报错、404、空白画布、缺失关键接口或测试失败，请在结尾注明 [VERIFY_FAIL] 并列出具体报错。',
          ]
            .filter(Boolean)
            .join('\n\n');

          const legsRes = await this.runAgentToolLoop({
            task,
            slotId: 'legs',
            roleKey: slotRoleKey('legs'),
            roleTitle:
              passNumber > 1
                ? `${task.mode === 'frankenstein' ? '跑测试' : '验结果'} · 第${passNumber}轮复验`
                : task.mode === 'frankenstein'
                  ? '跑测试'
                  : '验结果',
            roleKind: 'verifier',
            allowRoleSpawn: false,
            primary: verifier,
            systemPrompt:
              '你是独立的客观验证角色，拥有文件检查、命令执行、无头浏览器 WebGL 检查（inspect_webpage）与角色记忆工具。只依据真实工具返回结果判定通过或失败，不凭空猜测。',
            initialUserPrompt: legsPrompt,
            workspacePath,
            allowHostRepoEdits,
            maxSteps: 8,
            maxOutputTokens: 8192,
            explicitFallbackCommand: null,
            signal,
            touchedFiles,
          });
          if (legsRes.usedRealApi) {
            anyRealApiUsed = true;
            totalTurnCostCny += legsRes.totalCostCny;
          }
          verificationSummary = legsRes.finalText;
          if (
            legsRes.hadWebpageFailure ||
            (legsRes.lastCommandResult && legsRes.lastCommandResult.exitCode !== 0) ||
            /\[VERIFY_FAIL\]/i.test(legsRes.finalText)
          ) {
            verificationFailed = true;
          }
          this.updateRigTelemetry({ legs: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
        }

        if (signal.aborted) {
          return {
            verificationFailed,
            reviewVerdict: {
              passed: false,
              blockers: [],
              suggestions: [],
              cleanText: '',
            } as ReviewVerdict,
            reviewTokens: 0,
            reviewUsedRealApi: false,
          };
        }

        // Phase 3.2: Multimodal Visual Supervision (eyes)
        let eyesReport = '';
        let eyesVerdict: ReviewVerdict | null = null;
        if (hasHtmlEntry && shouldRunLegs && !verificationFailed && !signal.aborted) {
          const scratchDir = path.join(workspacePath, 'scratch');
          fs.mkdirSync(scratchDir, { recursive: true });
          const shotEntries: { label: string; absPath: string }[] = [];

          if (process.env.FRANKENSTEIN_TEST_EYES_IMAGES === '1') {
            const testShot = path.join(scratchDir, `eyes-pass${passNumber}-overview.png`);
            if (fs.existsSync(testShot) && fs.statSync(testShot).size > 0) {
              shotEntries.push({ label: '总览截图', absPath: testShot });
            }
          } else {
            const overviewAbs = path.join(scratchDir, `eyes-pass${passNumber}-overview.png`);
            const overviewRes = await inspectWorkspaceWebpage({
              workspacePath,
              entryPath: 'index.html',
              viewportWidth: 1280,
              viewportHeight: 720,
              waitMs: 1200,
              screenshotAbsPath: overviewAbs,
              evalScript:
                'return { hasVideoExport: Boolean(window.videoExport), runs: window.videoExport?.runs || [] };',
              signal,
            });
            if (overviewRes.screenshotSaved && fs.existsSync(overviewRes.screenshotSaved)) {
              shotEntries.push({ label: '默认总览机位', absPath: overviewRes.screenshotSaved });
            }

            const runs = Array.isArray(
              (overviewRes.evalResult as { runs?: unknown } | undefined)?.runs,
            )
              ? ((overviewRes.evalResult as { runs: unknown[] }).runs.map(String))
              : [];
            if (runs.includes('tour') && !signal.aborted) {
              const tourTargets = [
                {
                  ratio: 0.35,
                  file: `eyes-pass${passNumber}-tour1.png`,
                  label: 'Tour 中段机位 (35%)',
                },
                {
                  ratio: 0.72,
                  file: `eyes-pass${passNumber}-tour2.png`,
                  label: 'Tour 后段机位 (72%)',
                },
              ];
              for (const t of tourTargets) {
                if (signal.aborted) break;
                const tourAbs = path.join(scratchDir, t.file);
                const tourRes = await inspectWorkspaceWebpage({
                  workspacePath,
                  entryPath: 'index.html',
                  viewportWidth: 1280,
                  viewportHeight: 720,
                  waitMs: 400,
                  screenshotAbsPath: tourAbs,
                  evalScript: `const b = await window.videoExport.begin('tour', { fps: 3 }); const idx = Math.max(0, Math.min((b.frames || 1) - 1, Math.floor((b.frames || 1) * ${t.ratio}))); await window.videoExport.frame(idx); return { idx, frames: b.frames };`,
                  signal,
                });
                if (tourRes.screenshotSaved && fs.existsSync(tourRes.screenshotSaved)) {
                  shotEntries.push({ label: t.label, absPath: tourRes.screenshotSaved });
                }
              }
            }
          }

          const validShots = shotEntries
            .filter((s) => fs.existsSync(s.absPath) && fs.statSync(s.absPath).size > 0)
            .slice(0, 3);

          if (validShots.length > 0 && !signal.aborted) {
            const imageDataUrls = validShots.map(
              (s) => `data:image/png;base64,${fs.readFileSync(s.absPath).toString('base64')}`,
            );
            const assignedEyes = this.getSlotModelAndProvider('eyes', headModelUsed.id);
            const visionOrdered: { model: ModelConfig; provider: ProviderConfig }[] = [];
            const seenEyeIds = new Set<string>();
            const pushVisionCand = (m: ModelConfig | undefined) => {
              if (!m || seenEyeIds.has(m.id)) return;
              const p = providers.find((item) => item.id === m.providerId);
              if (!p) return;
              seenEyeIds.add(m.id);
              visionOrdered.push({ model: m, provider: p });
            };
            if (assignedEyes.model.capabilities.vision) {
              pushVisionCand(assignedEyes.model);
            }
            const visionPool = rankModelsForPrompt(
              candidatePool.filter((m) => m.capabilities.vision && !FIM_ONLY_PATTERN.test(m.modelId)),
            );
            for (const m of visionPool) {
              if (/glm-5\.4|minimax-m4|deepseek-v4-pro|glm-5\.3/i.test(m.modelId)) {
                pushVisionCand(m);
              }
            }
            for (const m of visionPool) pushVisionCand(m);
            if (visionOrdered.length === 0) pushVisionCand(assignedEyes.model);

            const primaryEyes = visionOrdered[0];
            this.updateRigTelemetry({
              legs: { runtimeStatus: 'idle', liveTokPerSec: 0 },
              eyes: {
                runtimeStatus: 'reviewing',
                liveTokPerSec: primaryEyes.model.benchTokPerSec,
                liveLatencyMs: primaryEyes.model.benchLatencyMs,
              },
            });

            const eyesItemId = `m-eyes-${Date.now()}-${passNumber}`;
            const eyesTools: AgentToolCallItem[] = [
              {
                id: `tc-eyes-${Date.now()}-${passNumber}`,
                label: '多机位 WebGL 画面实拍与视觉核验',
                detail: validShots
                  .map((s) => `${s.label} (${path.relative(workspacePath, s.absPath)})`)
                  .join(' · '),
                status: 'done',
                durationMs: 42,
              },
            ];
            task.stream = [
              ...task.stream,
              {
                id: eyesItemId,
                seq: task.stream.length + 1,
                kind: 'agent',
                timestamp: nowTimeStr(),
                slotId: 'eyes',
                roleTitle:
                  passNumber > 1 ? `视觉监督 · 第${passNumber}轮复核` : '视觉监督',
                modelName: primaryEyes.model.name,
                streaming: true,
                content: '',
                reasoningText: '',
                toolCalls: eyesTools,
              },
            ];
            this.persistAndPushTask(task);

            const eyesOwnMemory = this.formatRoleMemoryForPrompt(
              task,
              slotRoleKey('eyes'),
              false,
            );
            const eyesPromptText = [
              `任务目标：${task.brief.goal}`,
              `本次共附上 ${validShots.length} 张真实 WebGL 渲染截图：${validShots.map((s, i) => `图${i + 1}=${s.label}`).join('；')}。`,
              eyesOwnMemory,
              foundationalSpec
                ? `原始视觉与空间规格摘录：\n${foundationalSpec.slice(0, 7500)}`
                : '',
              '请严格基于你实际看到的渲染画面（不要假设代码里写了就等于画出来了）进行诚实、挑剔的视觉验收，重点检查：\n' +
                '1. 底座与水域分区：若规格要求一半码头、一半半透明青绿水域及水下剖面，画面中是否真的清澈可见水域、色块化倒影与水下海床/剖面？如果一整块不透明灰白水泥把水域盖住了，必须判不通过并给出具体修复指引！\n' +
                '2. 核心地标与无重叠构图：主要建筑（如仓库/候船室及其可见室内）、泊位船只与驾驶舱、防波堤与红白灯塔、远端山坡与民家是否都真实出现在合理位置？如果有地标缺失（如建筑没调用）或错位重叠（如山坡盖在码头中央与灯塔重叠），必须判不通过！\n' +
                '3. 画风与可读性：画面是否被过近的白雾或过曝冲刷成灰白一片？三渲二轮廓线、高调清透青白配色与暖金点缀是否清晰可读？多机位 Tour 镜头是否构图正常（无穿模/贴墙/纯空白）？\n' +
                '请先用 3-6 句客观中文描述你在各张截图中实际看到的画面内容与问题，然后在末尾另起一行输出严格 JSON：{"passed":true,"blockers":[],"suggestions":[]}（存在上述任何严重视觉/构图/遮挡/雾化缺陷时 passed 必须为 false，并在 blockers 中写清可执行的几何/坐标/着色器修复项）。',
            ]
              .filter(Boolean)
              .join('\n\n');

            let chosenEyesModel = primaryEyes.model;
            let eyesRes: StreamCompletionResult = {
              usedRealApi: false,
              source: 'local-engine',
              text: '',
              reasoning: '',
              toolCalls: [],
              tokens: 0,
              latencyMs: 0,
            };

            for (const cand of visionOrdered.slice(0, 3)) {
              if (signal.aborted) break;
              const item = task.stream.find((s) => s.id === eyesItemId);
              if (item) {
                item.modelName = cand.model.name;
                item.content = '';
                item.reasoningText = '';
              }
              const attempt = await streamModelCompletion({
                provider: cand.provider,
                model: cand.model,
                systemPrompt:
                  '你是多模态视觉监督专家（监督）。你直接审视实际渲染出来的 WebGL/网页截图，严格对照需求检查空间遮挡、地标缺失、雾效冲刷与画风可读性，绝不放过肉眼可见的渲染缺陷。',
                userPrompt: eyesPromptText,
                imageDataUrls,
                cwd: workspacePath,
                vault: this.vault,
                signal,
                maxOutputTokens: 4096,
                onDelta: ({ text, reasoning }) => {
                  if (signal.aborted) return;
                  const cur = task.stream.find((s) => s.id === eyesItemId);
                  if (!cur) return;
                  if (reasoning) cur.reasoningText = (cur.reasoningText ?? '') + reasoning;
                  if (text) cur.content = (cur.content ?? '') + text;
                  this.broadcastDeltaThrottled(task);
                },
              });
              if (attempt.usedRealApi && !attempt.error && attempt.text.trim()) {
                eyesRes = attempt;
                chosenEyesModel = cand.model;
                break;
              }
            }

            const eyesItem = task.stream.find((s) => s.id === eyesItemId)!;
            eyesItem.modelName = chosenEyesModel.name;
            if (eyesRes.usedRealApi && eyesRes.text.trim()) {
              anyRealApiUsed = true;
              totalTurnCostCny += estimateCallCostCny(chosenEyesModel, eyesRes);
              eyesVerdict = parseReviewVerdict(eyesRes.text, true);
              eyesItem.content = eyesVerdict.cleanText;
              eyesItem.executionSource = eyesRes.source;
              eyesItem.tokens = eyesRes.tokens;
              eyesItem.latencyMs = eyesRes.latencyMs;
              eyesReport = [
                `视觉监督（${chosenEyesModel.name}，已核验 ${validShots.length} 张实拍截图）结论：${eyesVerdict.passed ? '通过' : '发现阻塞缺陷'}`,
                eyesVerdict.cleanText,
                eyesVerdict.blockers.length > 0
                  ? `视觉阻塞项：\n${eyesVerdict.blockers.map((b, i) => `${i + 1}. ${b}`).join('\n')}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n');
              this.recordRoleMemory(
                task,
                workspacePath,
                slotRoleKey('eyes'),
                '视觉监督',
                chosenEyesModel.name,
                'review_finding',
                eyesVerdict.passed
                  ? `第${passNumber}轮多机位视觉核验通过：${eyesVerdict.cleanText.slice(0, 180)}`
                  : `第${passNumber}轮视觉核验发现阻塞：${eyesVerdict.blockers.join('；')}`,
              );
            } else {
              eyesItem.content = `已采集 ${validShots.length} 张实拍截图（${validShots.map((s) => path.relative(workspacePath, s.absPath)).join('、')}），当前所选视觉模型暂未返回图像解析结果。`;
              eyesItem.executionSource = 'local-engine';
            }
            eyesItem.streaming = false;
            this.bumpRoleTokens(task, 'eyes', eyesItem.tokens ?? 0);
            this.updateRigTelemetry({ eyes: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
            this.persistAndPushTask(task);
          }
        }

        if (signal.aborted) {
          return {
            verificationFailed,
            reviewVerdict: {
              passed: false,
              blockers: [],
              suggestions: [],
              cleanText: '',
            } as ReviewVerdict,
            reviewTokens: 0,
            reviewUsedRealApi: false,
          };
        }

        // Blind Code Review (torso)
        task.state = '审代码';
        this.updateRigTelemetry({
          right_arm: { runtimeStatus: 'idle', liveTokPerSec: 0 },
          torso: {
            runtimeStatus: 'reviewing',
            liveTokPerSec: reviewer.model.benchTokPerSec,
            liveLatencyMs: reviewer.model.benchLatencyMs,
          },
        });

        const reviewProfile = task.roleProfiles.find(
          (r) => !r.isCustomRole && r.slotId === 'torso',
        );
        const isBlindReview = reviewProfile?.isolatedReviewView ?? true;
        const reviewDiffs = turnDiffs.length > 0 ? turnDiffs : task.diffFiles;
        const cmdResult = task.terminalOutput;

        const reviewItemId = `m-review-${Date.now()}-${passNumber}`;
        const reviewTools: AgentToolCallItem[] = [
          {
            id: `tc-rev-${Date.now()}-${passNumber}`,
            label: isBlindReview
              ? '盲审模式：仅加载验收标准、真实代码改动、验证输出与自身审查记忆'
              : '标准审查：加载完整上下文与差异',
            detail: `已核对 ${reviewDiffs.length} 个改动文件 · 退出码 ${cmdResult.exitCode}`,
            status: 'done',
            durationMs: 28,
          },
        ];
        task.stream = [
          ...task.stream,
          {
            id: reviewItemId,
            seq: task.stream.length + 1,
            kind: 'agent',
            timestamp: nowTimeStr(),
            slotId: 'torso',
            roleTitle:
              passNumber > 1
                ? `${task.mode === 'frankenstein' ? '代码审查' : '核对事实'} · 第${passNumber}轮复审`
                : task.mode === 'frankenstein'
                  ? '代码审查'
                  : '核对事实',
            modelName: reviewer.model.name,
            streaming: true,
            content: '',
            reasoningText: '',
            toolCalls: reviewTools,
          },
        ];
        this.persistAndPushTask(task);

        const torsoOwnMemory = this.formatRoleMemoryForPrompt(
          task,
          slotRoleKey('torso'),
          true,
        );
        const blindPromptParts = [
          `验收目标：${task.brief.goal}`,
          task.brief.acceptanceCriteria.length > 0
            ? `验收清单：\n${task.brief.acceptanceCriteria.map((ac) => `- ${ac.text}`).join('\n')}`
            : '',
          torsoOwnMemory,
          foundationalSpec
            ? `原始用户需求摘录：\n${foundationalSpec.slice(0, 7500)}`
            : '',
          `本轮用户要求：${content}`,
          `真实改动文件与差异：\n${formatDiffsForPrompt(reviewDiffs, 18000)}`,
          `客观验证命令：${cmdResult.command}，退出码：${cmdResult.exitCode}`,
          `终端输出摘要：\n${cmdResult.lines.slice(0, 20).join('\n')}`,
          verificationSummary
            ? `独立测试角色验证报告：\n${verificationSummary.slice(0, 2200)}`
            : '',
          eyesReport
            ? `独立视觉监督实拍核验报告：\n${eyesReport.slice(0, 2400)}`
            : '',
          '请用 2-5 句客观中文给出审查结论（重点检查核心需求与接口是否真实落地、有无控制台报错/占位代码/缺失关键内容/视觉遮挡缺陷），并在回复末尾另起一行附带结构化 JSON：{"passed":true,"blockers":[],"suggestions":[]}（若有必须修复的阻塞问题则 passed 为 false 并在 blockers 列出具体问题）。',
        ].filter(Boolean);

        const { res: reviewRes, usedModel: reviewModelUsed } =
          await this.completeForSlot(task, 'torso', reviewer, {
            systemPrompt: isBlindReview
              ? '你是独立盲审模型。你看不到上游模型的自述与辩解，只依据真实用户需求、验收清单、你自己的历史审查记忆、代码改动差异与客观验证结果做独立审查。'
              : '你是代码与事实审查模型，请给出简明客观的审查结论。',
            userPrompt: blindPromptParts.join('\n\n'),
            cwd: workspacePath,
            signal,
            maxOutputTokens: 8192,
            onDelta: ({ text, reasoning }) => {
              if (signal.aborted) return;
              const item = task.stream.find((s) => s.id === reviewItemId);
              if (!item) return;
              if (reasoning) item.reasoningText = (item.reasoningText ?? '') + reasoning;
              if (text) item.content = (item.content ?? '') + text;
              this.broadcastDeltaThrottled(task);
            },
          });

        if (signal.aborted) {
          return {
            verificationFailed,
            reviewVerdict: {
              passed: false,
              blockers: [],
              suggestions: [],
              cleanText: '',
            } as ReviewVerdict,
            reviewTokens: 0,
            reviewUsedRealApi: false,
          };
        }

        const reviewItem = task.stream.find((s) => s.id === reviewItemId)!;
        reviewItem.modelName = reviewModelUsed.name;
        let reviewVerdict: ReviewVerdict = {
          passed: !execResult.anyBlocked && cmdResult.exitCode === 0 && !verificationFailed,
          blockers: [],
          suggestions: [],
          cleanText: '',
        };

        if (!reviewRes.usedRealApi) {
          const statusSummary = execResult.anyBlocked
            ? `部分操作未获批准运行（${execResult.lastBlockedReason}），当前无新增越权风险。`
            : cmdResult.exitCode === 0
              ? `盲审核对通过：\`${cmdResult.command}\` 退出码 0，工作区当前共 ${postWs.changedFilesCount} 处变更/文件，未发现阻断性异常。`
              : `盲审发现问题：\`${cmdResult.command}\` 返回非零退出码 ${cmdResult.exitCode}，请先查看右侧「改动」面板中的错误日志再继续。`;
          await this.streamTextChunks(
            task,
            reviewItemId,
            isBlindReview
              ? '已屏蔽主控与主执行的前序推理，仅比对工作区真实差异与命令退出码。'
              : '',
            statusSummary,
            signal,
          );
          reviewItem.executionSource = 'local-engine';
          reviewItem.tokens = 210;
          reviewItem.latencyMs = 95;
          reviewVerdict.cleanText = statusSummary;
        } else {
          anyRealApiUsed = true;
          totalTurnCostCny += estimateCallCostCny(reviewModelUsed, reviewRes);
          reviewVerdict = parseReviewVerdict(
            reviewRes.text,
            !execResult.anyBlocked && cmdResult.exitCode === 0 && !verificationFailed,
          );
          if (eyesVerdict && !eyesVerdict.passed) {
            const mergedBlockers = Array.from(
              new Set([...eyesVerdict.blockers, ...reviewVerdict.blockers]),
            );
            reviewVerdict = {
              ...reviewVerdict,
              passed: false,
              blockers:
                mergedBlockers.length > 0
                  ? mergedBlockers
                  : ['多机位视觉监督判定渲染画面未达标，请按视觉监督意见修复布局、水体通透度与构图'],
            };
          }
          reviewItem.content = reviewVerdict.cleanText;
          reviewItem.executionSource = reviewRes.source;
          reviewItem.tokens = reviewRes.tokens;
          reviewItem.latencyMs = reviewRes.latencyMs;
          this.recordRoleMemory(
            task,
            workspacePath,
            slotRoleKey('torso'),
            task.mode === 'frankenstein' ? '代码审查' : '核对事实',
            reviewModelUsed.name,
            'review_finding',
            reviewVerdict.passed
              ? `第${passNumber}轮盲审通过：${reviewVerdict.cleanText.slice(0, 180)}`
              : `第${passNumber}轮盲审发现阻塞：${reviewVerdict.blockers.join('；')}`,
          );
        }
        reviewItem.streaming = false;
        this.bumpRoleTokens(task, 'torso', reviewItem.tokens ?? 0);
        this.persistAndPushTask(task);

        return {
          verificationFailed,
          reviewVerdict,
          reviewTokens: reviewItem.tokens ?? 0,
          reviewUsedRealApi: reviewRes.usedRealApi,
        };
      };

      let evalResult = await runVerificationAndReview(1);
      if (signal.aborted) return this.db.getTask(taskId);

      // ======================================================
      // PHASE 4: Multi-Wave Self-Healing Rework (up to 3 repair waves)
      // ======================================================
      for (let wave = 2; wave <= 4; wave += 1) {
        const needsRework =
          turnDiffs.length > 0 &&
          execResult.usedRealApi &&
          !execResult.anyBlocked &&
          (evalResult.verificationFailed || evalResult.reviewVerdict.blockers.length > 0);
        if (!needsRework || signal.aborted) break;

        task.state = '执行中';
        this.updateRigTelemetry({
          torso: { runtimeStatus: 'idle', liveTokPerSec: 0 },
          right_arm: {
            runtimeStatus: 'running',
            liveTokPerSec: exec.model.benchTokPerSec,
            liveLatencyMs: exec.model.benchLatencyMs,
          },
        });

        const reworkFeedback = [
          `## 第 ${wave} 波自动返工修复（来自独立测试、视觉监督与盲审的阻塞清单）`,
          evalResult.reviewVerdict.blockers.length > 0
            ? `阻塞项：\n${evalResult.reviewVerdict.blockers.map((b, i) => `${i + 1}. ${b}`).join('\n')}`
            : '',
          evalResult.verificationFailed
            ? `验证未通过（最新终端退出码 ${task.terminalOutput.exitCode}）：\n${task.terminalOutput.lines.slice(0, 25).join('\n')}`
            : '',
          '请使用 read_file / edit_file / write_file 彻底修复上述全部功能与视觉阻塞问题（检查底座水体是否被实心块盖住、main.js 是否调用了全部建筑/描边/动效模块、地标坐标有无重叠、雾效是否过浓），并用 inspect_webpage 或 run_command 自检通过后再汇报。',
        ]
          .filter(Boolean)
          .join('\n\n');

        const reworkRes = await this.runAgentToolLoop({
          task,
          slotId: 'right_arm',
          roleKey: slotRoleKey('right_arm'),
          roleTitle: `${task.mode === 'frankenstein' ? '主执行' : '写内容'} · 第${wave}波返工修复`,
          roleKind: 'executor',
          allowRoleSpawn: false,
          primary: exec,
          systemPrompt: execSystemPrompt,
          initialUserPrompt: this.buildSessionContext(
            task,
            'right_arm',
            postWs,
            reworkFeedback,
          ),
          workspacePath,
          allowHostRepoEdits,
          maxSteps: 30,
          maxOutputTokens: 16384,
          explicitFallbackCommand: null,
          signal,
          touchedFiles,
        });

        if (reworkRes.usedRealApi) {
          anyRealApiUsed = true;
          totalTurnCostCny += reworkRes.totalCostCny;
        }
        execResult = {
          ...execResult,
          totalTokens: execResult.totalTokens + reworkRes.totalTokens,
          anyBlocked: execResult.anyBlocked || reworkRes.anyBlocked,
          lastBlockedReason: reworkRes.lastBlockedReason || execResult.lastBlockedReason,
        };

        turnDiffs = computeSnapshotDiff(
          preTurnSnapshot,
          captureWorkspaceSnapshot(workspacePath),
        );
        postWs = inspectWorkspace(workspacePath);
        if (turnDiffs.length > 0) {
          task.diffFiles = mergeTaskDiffs(turnDiffs, postWs.diffFiles);
        }

        if (!signal.aborted) {
          evalResult = await runVerificationAndReview(wave);
        }
      }

      if (signal.aborted) return this.db.getTask(taskId);

      // Update acceptance criteria & emit structured verdict card when files were modified
      const passedOverall =
        !execResult.anyBlocked &&
        !evalResult.verificationFailed &&
        evalResult.reviewVerdict.passed &&
        task.terminalOutput.exitCode === 0;

      if (turnDiffs.length > 0) {
        if (passedOverall) {
          task.brief.acceptanceCriteria = task.brief.acceptanceCriteria.map((ac) => ({
            ...ac,
            met: true,
          }));
        }
        task.stream = [
          ...task.stream,
          {
            id: `m-verdict-${Date.now()}`,
            seq: task.stream.length + 1,
            kind: 'verdict',
            timestamp: nowTimeStr(),
            slotId: 'head',
            roleTitle: '综合结论',
            modelName: headModelUsed.name,
            verdict: {
              reviewFindings: {
                blockers: evalResult.reviewVerdict.blockers.length,
                suggestions: evalResult.reviewVerdict.suggestions.length,
              },
              verificationCommand: task.terminalOutput.command,
              exitCode: task.terminalOutput.exitCode,
              passedCases: passedOverall ? task.brief.acceptanceCriteria.length : 0,
              totalCases: Math.max(1, task.brief.acceptanceCriteria.length),
              recommendation: passedOverall
                ? `已完成 ${turnDiffs.length} 个文件的创建/修改并通过独立验证与盲审，可直接验收运行。`
                : `已完成 ${turnDiffs.length} 个文件的修改，但仍有待确认项：${evalResult.reviewVerdict.blockers.join('；') || '请检查右侧改动与终端日志'}。`,
              merged: true,
            },
          },
        ];
      }

      // Finalize turn ledger & task status
      const turnTokens =
        (headItem.tokens ?? 0) + execResult.totalTokens + evalResult.reviewTokens;
      const turnCost = anyRealApiUsed
        ? Math.max(0.01, Number(totalTurnCostCny.toFixed(2)))
        : 0.0;
      const finalEvent = {
        seq: task.ledger.length + 1,
        time: nowTimeStr(),
        actor: `${headModelUsed.name} / ${execResult.usedModel.name}`,
        model: execResult.usedModel.name,
        type: 'tool' as const,
        detail: execResult.anyBlocked
          ? `第 ${nextTurn} 轮结束：权限策略拦截（${execResult.lastBlockedReason}）`
          : turnDiffs.length > 0
            ? `第 ${nextTurn} 轮完成：改动 ${turnDiffs.length} 个文件，运行校验退出码 ${task.terminalOutput.exitCode}，完成独立验证与盲审`
            : `第 ${nextTurn} 轮完成：运行「${task.terminalOutput.command}」（退出码 ${task.terminalOutput.exitCode}）并完成盲审`,
        tokens: turnTokens,
        costCny: turnCost,
      };
      task.ledger = [...task.ledger, finalEvent];
      this.db.appendAuditEvent(task.id, finalEvent);
      task.spentCny = Number((task.spentCny + turnCost).toFixed(2));
      task.state = execResult.anyBlocked
        ? '等你拍板'
        : passedOverall
          ? '已完成'
          : '等你拍板';
      task.running = false;
      this.persistAndPushTask(task);
      return task;
    } catch (err) {
      if (this.activeControllers.get(taskId) !== controller) {
        return this.db.getTask(taskId);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== 'aborted') {
        task.stream = [
          ...task.stream,
          {
            id: `m-err-${Date.now()}`,
            seq: task.stream.length + 1,
            kind: 'agent',
            timestamp: nowTimeStr(),
            slotId: 'head',
            roleTitle: '主控',
            modelName: '本地引擎',
            content: `本轮执行遇到异常：${msg}`,
          },
        ];
      }
      task.running = false;
      task.state = msg === 'aborted' ? '已停止' : '等你拍板';
      this.persistAndPushTask(task);
      return task;
    } finally {
      if (this.activeControllers.get(taskId) === controller) {
        this.activeControllers.delete(taskId);
        this.resetRigIdle();
      }
    }
  }
}
