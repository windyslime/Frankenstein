import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import type {
    ActionSkillId,
    ActionSkillScore, AnatomicalSlotId,
    CustomSpawnedRole, ModelConfig, RigSlotAssignment, TaskDecision,
    TaskRecord
} from '../src/types/domain';
import {
    ACTION_SKILL_SHORT_LABELS, type ExecutedToolTelemetry, getCharacterSkillPrior, normalizeActionSkills, rankModelsForSlotOrSkills
} from './scoring';

export function nowTimeStr(): string {
  return new Date().toTimeString().slice(0, 8);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export const ASSIGNMENT_TOPIC =
  /分工|换(?:个)?模型|分配.{0,12}模型|(?:选择|挑选|切换|调整|换成|改用|交给).{0,16}模型|哪些模型|\b(?:reassign|switch models?|(?:change|update|adjust).{0,20}(?:assignments|roles)|(?:select|choose|assign).{0,20}models?)\b/i;

export const PLACEHOLDER_GOALS = new Set([
  '',
  '等待确认具体目标',
  '新任务',
  '测试',
  'test',
  'new task',
  'untitled',
]);

export const FIM_ONLY_PATTERN = /codewise|completion|embed|rerank|whisper|asr|tts/i;
export const MAX_DYNAMIC_ROLES_PER_TURN = 4;

export interface SpawnRoleSpec {
  roleTitle: string;
  subtask: string;
  reason: string;
  modelId?: string;
  requiredSkills?: ActionSkillId[];
  capability?: 'executor' | 'verifier' | 'reviewer';
  systemPrompt?: string;
  executionPhase?: 'before_main' | 'after_main';
}

export interface CoordinatorPlan {
  nodes?: unknown;
  message: string;
  adjustmentRequested: boolean;
  continueTask: boolean;
  assignments: {
    slotId: AnatomicalSlotId;
    modelId: string;
    reason: string;
    requiredSkills?: ActionSkillId[];
  }[];
  briefGoal?: string;
  acceptanceCriteria?: string[];
  needsClarification?: boolean;
  interview?: { question: string; options: string[] };
  delegatePlanning?: boolean;
  executionBrief?: string;
  parallelSubtask?: string;
  verificationCommands?: string[];
  probes?: import('./probes').Probe[];
  executionMode?: string;
  spawnRoles?: SpawnRoleSpec[];
}

export interface ReviewVerdict {
  passed: boolean;
  blockers: string[];
  suggestions: string[];
  cleanText: string;
  formatValid?: boolean;
  rubricScore?: number;
  selected?: 'A' | 'B';
}

export interface QueuedDynamicRoleExecution {
  customRole: CustomSpawnedRole;
  subtask: string;
  executionPhase: 'before_main' | 'after_main';
  requiredSkills?: ActionSkillId[];
}

export interface RoleTurnTelemetry {
  slotId: AnatomicalSlotId;
  roleKey: string;
  roleTitle: string;
  roleKind: 'coordinator' | 'planner' | 'executor' | 'verifier' | 'reviewer' | 'supervisor';
  model: ModelConfig;
  usedRealApi: boolean;
  toolCalls: ExecutedToolTelemetry[];
  reasoningOnlyNudges: number;
  repeatErrorLoops: number;
  touchedFiles: string[];
  tokens: number;
  latencyMs: number;
  costCny: number;
  isRework?: boolean;
  explicitSkills?: ActionSkillId[];
  summaryText: string;
  reviewerPassed?: boolean;
  reviewerFormatValid?: boolean;
  caughtBlockers?: boolean;
  verifierRanCheck?: boolean;
  verifierConsistent?: boolean;
  anyBlocked?: boolean;
}

export const clarificationBoundary = '\n用户补充（以最新说明为准）\n';

// A follow-up without a provider restriction inherits the most recent
// explicit one. Multiple distinct restrictions in one turn are ambiguous.
export function extractProviderConstraint(userText: string): string | null {
  for (const turn of userText.split(clarificationBoundary).reverse()) {
    const names = new Set<string>();
    for (const rule of [
      /(?:只|仅)(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*([a-z0-9_.-]{1,64})\s*(?:目录|服务商|网关|(?:下|里|的)(?:的)?模型|provider)/gi,
      /(?:只|仅)(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*([\p{Script=Han}a-z0-9_.-]{1,64}?)\s*(?:的)?(?:服务商|网关)/giu,
      /(?:只|仅)(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*(?:服务商|网关)\s*[:：]?\s*([a-z0-9_.-]{1,64})/gi,
      /\b(?:only\s+(?:use|select|choose)|(?:use|select|choose)\s+only)\s+(?:the\s+)?(?!the\b|provider\b|gateway\b)([a-z0-9_.-]{1,64})\b(?=\s+(?:provider|gateway|models?)\b|\s*(?:$|[.。!！,，;；\n]))/gi,
      /\b(?:only\s+(?:use|select|choose)|(?:use|select|choose)\s+only)\s+(?:the\s+)?(?:provider|gateway)\s+([a-z0-9_.-]{1,64})\b/gi,
    ]) for (const match of turn.matchAll(rule)) names.add(match[1].toLowerCase());
    if (names.size > 1) throw new Error('同次说明指定了多个唯一服务商，请明确使用哪一家。未发送需求');
    if (names.size) return [...names][0];
  }
  return null;
}

export function filterModelsByProviderConstraint(
  models: ModelConfig[],
  providerConstraint: string | null,
): ModelConfig[] {
  if (!providerConstraint) return models;
  const ids = models.filter(m => m.providerId.toLowerCase() === providerConstraint);
  if (ids.length) return ids;
  const exact = models.filter(m => m.providerName.toLowerCase() === providerConstraint);
  const matched = exact.length ? exact : models.filter(m => m.providerId.toLowerCase().includes(providerConstraint)
    || m.providerName.toLowerCase().includes(providerConstraint));
  if (new Set(matched.map(m => m.providerId)).size > 1)
    throw new Error('服务商名称匹配多个不同连接，请指定完整名称。未发送需求');
  // A unique substring is still a different provider. Ambiguity diagnostics
  // above can help the user, but only an exact id or name can authorize data.
  return exact;
}

export function extractExcludedExecutorPattern(userText: string): RegExp | null {
  const families = new Set<string>();
  const re =
    /(?:别用|不要用|不用|禁用|排除|避开|勿用)\s*(deepseek|minimax-m2\.7|qwen|doubao|grok|kimi|glm)(?:\s*(?:当|做|作为)?\s*(?:主执行|执行|模型))?/gi;
  for (const m of userText.matchAll(re)) {
    if (m[1]) families.add(m[1].toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  const enRe = /\b(?:do\s+not\s+use|don't\s+use|no|avoid|exclude)\s+(deepseek|minimax-m2\.7|qwen|doubao|grok|kimi|glm)\b/gi;
  for (const m of userText.matchAll(enRe)) {
    if (m[1]) families.add(m[1].toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  if (families.size === 0) return null;
  return new RegExp([...families].join('|'), 'i');
}

export function filterExecutorPool(
  models: ModelConfig[],
  excludedPattern: RegExp | null,
): ModelConfig[] {
  if (!excludedPattern) return models;
  const filtered = models.filter(
    (m) => !excludedPattern.test(m.id) && !excludedPattern.test(m.modelId) && !excludedPattern.test(m.name),
  );
  return filtered.length > 0 ? filtered : models;
}

export function rankModelsForPrompt(
  models: ModelConfig[],
  rawScores: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>> = {},
  requiredSkills: ActionSkillId[] = ['greenfield_codegen', 'task_decomposition'],
): ModelConfig[] {
  return rankModelsForSlotOrSkills({
    pool: models,
    rawScores,
    requiredSkills,
  }).map((entry) => entry.model);
}

export function resolveModelFromPool(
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

export function pickBestModelForCapability(
  capability: 'executor' | 'verifier' | 'reviewer' | 'supervisor',
  pool: ModelConfig[],
  fallback: ModelConfig,
  rawScores: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>> = {},
  options?: {
    requiredSkills?: ActionSkillId[];
    slotId?: AnatomicalSlotId;
    primaryExecutorModel?: ModelConfig | null;
    enableExploration?: boolean;
  },
): { model: ModelConfig; matchScore: number; matchedSkills: ActionSkillId[]; reason: string } {
  const defaultSkills: ActionSkillId[] =
    capability === 'supervisor'
      ? ['visual_critique']
      : capability === 'reviewer'
        ? ['blind_code_review']
        : capability === 'verifier'
          ? ['cli_test_verification']
          : ['greenfield_codegen'];
  const skills =
    options?.requiredSkills && options.requiredSkills.length > 0
      ? options.requiredSkills
      : defaultSkills;
  const slotId =
    options?.slotId ??
    (capability === 'supervisor'
      ? 'eyes'
      : capability === 'reviewer'
        ? 'torso'
        : capability === 'verifier'
          ? 'legs'
          : 'right_arm');
  const ranked = rankModelsForSlotOrSkills({
    pool,
    rawScores,
    requiredSkills: skills,
    slotId,
    primaryExecutorModel: options?.primaryExecutorModel,
    enableExploration: options?.enableExploration,
  });
  if (ranked.length === 0) {
    return {
      model: fallback,
      matchScore: getCharacterSkillPrior(fallback, skills[0]),
      matchedSkills: skills,
      reason: `${ACTION_SKILL_SHORT_LABELS[skills[0]]} 兜底选择`,
    };
  }
  return {
    model: ranked[0].model,
    matchScore: ranked[0].matchScore,
    matchedSkills: ranked[0].matchedSkills,
    reason: ranked[0].reason,
  };
}

export function parseCoordinatorPlan(text: string): CoordinatorPlan | null {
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
      // Some models put execution-node objects (id/owner/files/contract) under
      // "assignments" when the plan's output example is not read carefully.
      // Treat that as nodes only when every entry has node shape and no slots
      // are actually assigned; explicit slot assignments remain strict.
      let rawAssignments: unknown[] = value.assignments;
      let rawNodes = value.nodes;
      const nodeShaped = rawAssignments.length > 0 && rawAssignments.every((entry) => {
        const item = entry as Record<string, unknown> | null;
        return !!item && typeof item === 'object' && !('slotId' in item) &&
          typeof item.owner === 'string' && Array.isArray(item.files);
      });
      if (nodeShaped && (rawNodes === undefined || (Array.isArray(rawNodes) && rawNodes.length === 0))) {
        rawNodes = rawAssignments;
        rawAssignments = [];
      }
      const seenSlots = new Set<string>();
      const normalizedAssignments: CoordinatorPlan['assignments'] = [];
      for (const assignment of rawAssignments as CoordinatorPlan['assignments']) {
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
          requiredSkills: normalizeActionSkills(
            (assignment as unknown as { requiredSkills?: unknown }).requiredSkills,
          ),
        });
      }
      return {
        ...value,
        nodes: rawNodes,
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

export function resolveDecision(task: TaskRecord, decision: TaskDecision) {
  const item = task.stream.find(i => i.id === decision.itemId && i.seq >= (task.projectStartSeq ?? 0));
  if (!item) return;
  if ('planId' in decision) {
    const plan = item.plans?.find(p => p.id === decision.planId);
    if (!plan) return;
    return {
      content: `已选用方案「${plan.title}」，请开始执行。`,
      apply() {
        for (const candidate of item.plans!) candidate.selected = candidate.id === plan.id;
        task.brief.confirmedDecisions.push({
          id: `dec-plan-${Date.now()}`, time: nowTimeStr(), text: `选用方案：${plan.title}`, source: '方案选择 · 用户确认',
        });
      },
    };
  }
  const interview = item.interview;
  if (!interview) return;
  const answer = decision.optionId === 'custom' ? decision.customAnswer?.trim()
    : interview.options.find(o => o.id === decision.optionId)?.label;
  if (!answer) return;
  return {
    content: `已确认：${answer}。请按此继续执行。`,
    apply() {
      interview.answeredOptionId = decision.optionId;
      interview.customAnswer = decision.customAnswer;
      task.brief.confirmedDecisions.push({
        id: `dec-${Date.now()}`, time: nowTimeStr(), text: answer, source: '意图访谈 · 用户确认',
      });
    },
  };
}

export function getFoundationalSpec(task: TaskRecord): string {
  const userMessages = task.stream
    .filter((item) => item.seq >= (task.projectStartSeq ?? 0) && item.kind === 'user' && item.content?.trim())
    .map((item) => item.content!.trim());
  if (userMessages.length === 0) return '';

  const substantive =
    userMessages.find((m) => m.length >= 120) ??
    userMessages.find((m) => m.length >= 40 && !ASSIGNMENT_TOPIC.test(m)) ??
    userMessages[0];

  return substantive;
}

export function explicitlyAssigned(text: string, slotId: AnatomicalSlotId, model: ModelConfig): boolean {
  const slot = ANATOMICAL_SLOTS.find(s => s.id === slotId)!;
  const roles = [slot.id, slot.roleTitle, slot.shangyangRoleTitle, slot.anatomyLabel];
  const names = [model.id, model.name, model.modelId].map(name => name.toLowerCase());
  return text.toLowerCase().split(/[，,。；;\n]/).some(clause =>
    roles.some(role => role && clause.includes(role)) &&
    names.some(name => name && clause.includes(name)) &&
    /指定|锁定|固定|担任|负责|选|用|换|切|给|设为|[:：=]|assign|use|switch|pin/.test(clause) &&
    !/不要|别|不(?:再|用|选|换|得|要)|禁用|排除|避免|禁止|never|avoid|don't|do not/.test(clause),
  );
}

export function isSlotPinned(task: TaskRecord, slot: RigSlotAssignment): boolean {
  return slot.locked || task.slotAssignments?.[slot.slotId]?.source === 'user';
}

export function slotRoleKey(slotId: AnatomicalSlotId): string {
  return `slot:${slotId}`;
}

export function customRoleSlug(roleTitle: string): string {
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

export function summarizeSpecForGoal(text: string): string {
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


// A global write is opt-in per role and exact catalog name. Discussion,
// negation, a question or an embedded example must not authorize a write.
export function globalAssignment(text:string,slotId:AnatomicalSlotId,model:ModelConfig) {
  const slot=ANATOMICAL_SLOTS.find(s=>s.id===slotId);
  if (!slot || /不要|禁止|不得|不许|勿|别|不改|不动|保留.{0,6}(?:全局|默认)|不要更改|never|do not|don't|[?？]/i.test(text)) return false;
  const roles=[slot.id,slot.roleTitle,slot.shangyangRoleTitle,slot.anatomyLabel].filter(Boolean);
  const names=[model.id,model.modelId,model.name].filter(Boolean);
  return text.split(/[。；;\n]/).some(line=>{
    const clause=line.trim().replace(/^(?:请)?(?:把|将|设置|调整)?\s*(?:全局(?:默认)?(?:阵容|分工)?|默认阵容)(?:中|的)?\s*/,'');
    if (clause===line.trim()) return false;
    return roles.some(role=>role && clause.startsWith(role) && names.some(name=>
      /^(?:设为|换成|改为|指定为|用|使用|[:：=])/.test(clause.slice(role.length).trim()) &&
      clause.slice(role.length).trim().replace(/^(?:设为|换成|改为|指定为|用|使用|[:：=])\s*/,'').toLowerCase()===name.toLowerCase()));
  });
}
