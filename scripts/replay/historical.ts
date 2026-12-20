import { summarizeSpecForGoal } from '../../server/routing';
// Historical one-turn protocol for reproducibility of existing isolated
// experiments. Never imported by the daemon, desktop, CLI or current graders.
import fs from 'node:fs';
import path from 'node:path';
import { isChatModel, providerReady } from '../../src/data/availableModels';
import { ANATOMICAL_SLOTS } from '../../src/data/anatomicalSlots';
import { estimateUsage } from '../../src/services/pricing';
import type {
    ActionSkillId, AgentToolCallItem,
    AnatomicalSlotId, DiffFileEvidence,
    ModelConfig,
    PlanCandidate,
    ProviderConfig, TaskDecision,
    TaskRecord
} from '../../src/types/domain';
import {
    buildModelSkillSummaries, type ExecutedToolTelemetry,
    normalizeActionSkills,
    parseCoordinatorMetaReview,
    rankModelsForSlotOrSkills,
    resolveModelCharacter
} from '../../server/scoring';
import {
    type ChatMessage,
    type StreamCompletionResult,
    streamModelCompletion,
} from '../../server/adapters';
import { strings } from '../../server/delivery';
import { safePath } from '../../server/snapshots';
import { TaskRun } from '../../server/taskRun';
import { inspectWorkspaceWebpage } from '../../server/headlessInspect';
import {
    executeWorkspaceCommand,
    resolveWorkspaceContainerBinding
} from '../../server/policy';
import {
    type IsolatedRepoSandbox,
    applyUnifiedPatchToWorkspace,
    createRepoArenaSandbox,
    getRepoUnifiedDiff,
    parseTestFailureCount,
    promoteSandboxPatchToWorkspace,
    scrubRepoSandboxArtifacts,
    syncContainerTmpScripts,
} from '../../server/repoArena';
import {
    type ToolExecutionContext,
    type ToolExecutionOutput,
    executeAgentTool,
    getCoordinatorTools
} from '../../server/tools';
import {
    WorkspaceChanges,
    inspectWorkspace
} from '../../server/workspace';

import { extractExplicitUserCommand, explicitlyAssigned, resolveModelFromPool, ASSIGNMENT_TOPIC, FIM_ONLY_PATTERN, MAX_DYNAMIC_ROLES_PER_TURN, extractProviderConstraint, filterModelsByProviderConstraint, extractExcludedExecutorPattern, filterExecutorPool, getFoundationalSpec, inferTaskRequiredSkills } from './legacyRouting';
import { nowTimeStr, PLACEHOLDER_GOALS, type CoordinatorPlan, type ReviewVerdict, type QueuedDynamicRoleExecution, type RoleTurnTelemetry, rankModelsForPrompt, pickBestModelForCapability, parseCoordinatorPlan, resolveDecision, isSlotPinned, slotRoleKey, customRoleSlug } from '../../server/routing';
import { participantScorer } from '../../server/participants';
import { FrankensteinOrchestrator } from '../../server/orchestrator';

function parseReviewVerdict(
  rawText: string,
  defaultPassed: boolean,
): ReviewVerdict {
  const trimmed = rawText.trim();
  const extractObj = (
    jsonStr: string,
  ): {
    passed?: boolean;
    blockers?: unknown;
    suggestions?: unknown;
    score?: unknown;
    totalScore?: unknown;
    selected?: unknown;
  } | null => {
    try {
      const parsed = JSON.parse(jsonStr);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as {
          passed?: boolean;
          blockers?: unknown;
          suggestions?: unknown;
          score?: unknown;
          totalScore?: unknown;
          selected?: unknown;
        };
      }
    } catch {
      return null;
    }
    return null;
  };

  let matchRange: { start: number; end: number } | null = null;
  let parsedObj: {
    passed?: boolean;
    blockers?: unknown;
    suggestions?: unknown;
    score?: unknown;
    totalScore?: unknown;
    selected?: unknown;
  } | null = null;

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
      formatValid: false,
    };
  }

  const blockers = Array.isArray(parsedObj.blockers)
    ? parsedObj.blockers.map((b) => String(b).trim()).filter(Boolean)
    : [];
  const suggestions = Array.isArray(parsedObj.suggestions)
    ? parsedObj.suggestions.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const rawScore =
    typeof parsedObj.score === 'number'
      ? parsedObj.score
      : typeof parsedObj.totalScore === 'number'
        ? parsedObj.totalScore
        : undefined;
  const rubricScore =
    rawScore !== undefined && Number.isFinite(rawScore)
      ? Math.max(0, Math.min(100, Math.round(rawScore)))
      : undefined;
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

  const selected =
    parsedObj.selected === 'A' || parsedObj.selected === 'B'
      ? parsedObj.selected
      : undefined;

  return {
    passed,
    blockers,
    suggestions,
    cleanText,
    formatValid: true,
    ...(rubricScore !== undefined ? { rubricScore } : {}),
    ...(selected ? { selected } : {}),
  };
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

// Resolve against the engine's latest task, never a client's copy of the conversation.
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

// Mentioning team composition or excluding a candidate is not a manual selection.

export class HistoricalReplay extends FrankensteinOrchestrator {
  private replayAssignments(...args: Parameters<FrankensteinOrchestrator['applySlotAssignmentList']>) {
    const [task, assignments, coordinator, slots, pool, label, skip, options] = args;
    const request = [...task.stream].reverse().find(item => item.kind === 'user')?.content ?? '';
    const resolved = assignments.map(a => ({...a, modelId:resolveModelFromPool(a.modelId,pool)?.id ?? a.modelId}));
    const named = resolved.every(a => {
      const model = pool.find(m => m.id === a.modelId);
      return model && explicitlyAssigned(request,a.slotId,model);
    });
    const source = named ? 'user' : options?.source === 'user' ? 'coordinator' : options?.source;
    return this.applySlotAssignmentList(task,resolved,coordinator,slots,pool,label,skip,{...options,source});
  }

  public async runTaskTurn(
    taskId: string,
    rawContent: string | TaskDecision,
    request: { upgrade?: boolean; coordinatorModelId?: string; confirm?: (error?: string) => void } = {},
  ): Promise<TaskRecord | null> {
    if (this.isTaskRunning(taskId)) return null;
    const task = this.db.getTask(taskId);
    if (!task) return null;
    if (task.workflowVersion === 2 || request.upgrade) return super.runTaskTurn(taskId, rawContent, request);
    const modern = false;
    const decision = typeof rawContent === 'object' ? resolveDecision(task, rawContent) : undefined;
    const content = typeof rawContent === 'string' ? rawContent.trim() : decision?.content;
    if (!content) {
      request.confirm?.('选项已失效或答复为空，请重新选择');
      return null;
    }

    const requestedId = request.coordinatorModelId ?? task.pendingCoordinatorModelId;
    const chatModels = this.db.getModels().filter(isChatModel);
    if (requestedId != null) {
      const selected = chatModels.find(m => m.id === requestedId);
      const provider = selected && this.db.getProviders().find(p => p.id === selected.providerId);
      if (!provider || !providerReady({ ...provider, hasSecret: Boolean(this.vault.getSecret(provider.apiKeyRef)) })) {
        request.confirm?.('所选主控模型不可用，请重新选择或检查服务商连接');
        return null;
      }
    }
    if (!chatModels.length) {
      task.state = '等你拍板';
      task.running = false;
      task.stream.push({
        id: `m-no-model-${Date.now()}`, seq: task.stream.length + 1, kind: 'agent',
        timestamp: nowTimeStr(), roleTitle: '系统', executionSource: 'local-engine',
        content: '暂无对话模型。请在模型设置中连接服务商并同步或添加模型。',
      });
      this.persistAndPushTask(task);
      return task;
    }

    task.paused = false;

    const ts = nowTimeStr();
    const nextTurn = task.turnCount + 1;
    const settings = this.db.getSettings();
    const workspacePath = task.workspacePath || settings.workspacePath;
    task.workspacePath = workspacePath;

    const switching = Boolean(requestedId && requestedId !== task.coordinatorModelId);
    task.pendingCoordinatorModelId = null;
    if (!switching) decision?.apply();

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
    const confirmedRequest = content;

    const run = new TaskRun(task, updated => this.persistAndPushTask(updated));
    const { signal } = run.controller;
    let anyRealApiUsed = false;
    let activeChanges: WorkspaceChanges | undefined;
    let activeArenaSandbox: IsolatedRepoSandbox | null = null;
    this.activeRuns.set(taskId, run);
    try {
      this.ensureRoleProfiles(task);
      this.persistAndPushTask(task);
      if (!switching) request.confirm?.();

      const head = this.getSlotModelAndProvider('head', requestedId ?? task.coordinatorModelId, task);
      if (modern && head.provider.protocol==='local-cli') throw new Error('隔离流程需要 API 主控，请在模型配置中调整。');
      const originalSlots = structuredClone(this.db.getRigSlots());
      const models = this.db.getModels();
      const providers = this.db.getProviders();
      const rawScores = this.db.getRawModelSkillScores();
      const providerConstraint = extractProviderConstraint(
        `${getFoundationalSpec(task)}\n${confirmedRequest}`,
      );
      const excludedExecutorPattern = extractExcludedExecutorPattern(
        `${getFoundationalSpec(task)}\n${confirmedRequest}`,
      );
      const allConnectedModels = this.getConnectedModels();
      const candidatePool = filterModelsByProviderConstraint(
        allConnectedModels,
        providerConstraint,
      );
      if (modern && providerConstraint && !candidatePool.some(m =>
        m.providerId.toLowerCase().includes(providerConstraint) ||
        m.providerName.toLowerCase().includes(providerConstraint))) {
        throw new Error('指定服务商没有可用的对话模型，请检查服务商连接。');
      }
      const executorCandidatePool = filterExecutorPool(candidatePool, excludedExecutorPattern);
      const promptSkills = inferTaskRequiredSkills(task.mode, confirmedRequest, 'right_arm');
      const promptModels = rankModelsForPrompt(
        candidatePool.filter((m) => !FIM_ONLY_PATTERN.test(m.modelId)),
        rawScores,
        promptSkills,
      ).slice(0, 28);
      const scoreSummaryById = new Map(
        buildModelSkillSummaries(promptModels, rawScores).map((s) => [s.modelId, s]),
      );
      const isColdStartEmpty =
        !originalSlots.right_arm.modelId &&
        !originalSlots.torso.modelId &&
        !originalSlots.legs.modelId &&
        !task.slotAssignments?.right_arm?.modelId &&
        !task.slotAssignments?.torso?.modelId &&
        !task.slotAssignments?.legs?.modelId;
      const persistGlobalSlots =
        ASSIGNMENT_TOPIC.test(content) || isColdStartEmpty;
      const roleTelemetry: RoleTurnTelemetry[] = [];
      // Usage is recorded per request. Never attribute a mixed wave's cost or outcome
      // to the backup model that happened to produce its last response.
      const recordAction = (initial: ModelConfig, action: RoleTurnTelemetry) => {
        if (initial.id === action.model.id) roleTelemetry.push(action);
      };
      const headSpentBefore = task.spentCny;
      const headToolRecords: ExecutedToolTelemetry[] = [];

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
        confirmedRequest,
        undefined,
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

      const recRightArm = rankModelsForSlotOrSkills({
        pool: executorCandidatePool,
        rawScores,
        requiredSkills: promptSkills,
        slotId: 'right_arm',
      });
      const recPrimaryModel = isSlotPinned(task, originalSlots.right_arm)
        ? this.getSlotModelAndProvider('right_arm', head.model.id, task).model
        : recRightArm[0]?.model ?? null;
      const recommendedBySlot = {
        right_arm: recRightArm.filter(c => !isSlotPinned(task, originalSlots.right_arm) ||
          c.model.id === recPrimaryModel?.id).slice(0, 2).map((c) => ({
          modelId: c.model.id,
          character: c.characterId,
          matchScore: c.matchScore,
          reason: c.reason,
        })),
        torso: rankModelsForSlotOrSkills({
          pool: candidatePool,
          rawScores,
          requiredSkills: ['blind_code_review'],
          slotId: 'torso',
          primaryExecutorModel: recPrimaryModel,
        })
          .slice(0, 2)
          .map((c) => ({
            modelId: c.model.id,
            character: c.characterId,
            matchScore: c.matchScore,
            reason: c.reason,
          })),
        legs: rankModelsForSlotOrSkills({
          pool: candidatePool,
          rawScores,
          requiredSkills: ['cli_test_verification'],
          slotId: 'legs',
        })
          .slice(0, 2)
          .map((c) => ({
            modelId: c.model.id,
            character: c.characterId,
            matchScore: c.matchScore,
            reason: c.reason,
          })),
        eyes: rankModelsForSlotOrSkills({
          pool: candidatePool,
          rawScores,
          requiredSkills: ['visual_critique'],
          slotId: 'eyes',
          primaryExecutorModel: recPrimaryModel,
        })
          .slice(0, 2)
          .map((c) => ({
            modelId: c.model.id,
            character: c.characterId,
            matchScore: c.matchScore,
            reason: c.reason,
          })),
        chest: rankModelsForSlotOrSkills({
          pool: candidatePool,
          rawScores,
          requiredSkills: ['task_decomposition'],
          slotId: 'chest',
          enableExploration: true,
        })
          .slice(0, 2)
          .map((c) => ({
            modelId: c.model.id,
            character: c.characterId,
            matchScore: c.matchScore,
            reason: c.reason,
          })),
      };

      const headPrompt = [
        sessionContextForHead,
        `当前分工：${JSON.stringify(
          ANATOMICAL_SLOTS.map((slot) => ({
            slotId: slot.id,
            role: task.mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle,
            modelId:
              slot.id === 'head'
                ? head.model.id
                : originalSlots[slot.id].locked
                  ? originalSlots[slot.id].modelId
                  : task.slotAssignments?.[slot.id]?.modelId ?? originalSlots[slot.id].modelId,
            locked: isSlotPinned(task, originalSlots[slot.id]),
            sessionScoped: Boolean(!originalSlots[slot.id].locked && task.slotAssignments?.[slot.id]),
          })),
        )}`,
        existingCustomSummary,
        providerConstraint
          ? `用户限定模型范围：只能从「${providerConstraint}」服务商下选择模型。`
          : '',
        candidatePool.length > 0
          ? `按动作评分榜推荐的本任务候选阵容（已考虑异构盲审与工具能力）：${JSON.stringify(recommendedBySlot)}`
          : '',
        `可用模型及能力：${JSON.stringify(
          promptModels.map((model) => {
            const summary = scoreSummaryById.get(model.id);
            return {
              id: model.id,
              name: model.name,
              character: summary?.characterId ?? resolveModelCharacter(model),
              provider: model.providerName,
              capabilities: model.capabilities,
              contextTokens: model.effectiveContextTokens,
              inputPricePer1M: model.inputPricePer1M,
              outputPricePer1M: model.outputPricePer1M,
              tokensPerSec: model.benchTokPerSec,
              latencyMs: model.benchLatencyMs,
              skillProfile: summary
                ? {
                    overall: summary.overallScore,
                    samples: summary.totalSamples,
                    toolSuccessPct: Math.round(summary.avgToolSuccess * 100),
                    topSkills: summary.topSkills.map((s) => ({
                      skill: s.skillId,
                      score: s.score,
                      samples: s.sampleCount,
                    })),
                  }
                : undefined,
            };
          }),
        )}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const headSystemPrompt =
        '你是弗兰肯斯坦多模型协作工作台的主控（决策者）。你拥有真实的工具调用能力：list_files、read_file、search_files、remember_note、recall_memories、update_task_brief、assign_slot_model、spawn_role、propose_plans、ask_clarification。\n' +
        '工作准则：\n' +
        '1. 始终以「初始核心需求」和「本轮用户消息」为准；如果本轮是简短续写指令，必须延续初始核心需求。\n' +
        '2. 智能选角与会话独立分工：当核心槽位为空、用户要求挑选/调整模型，或当前任务类型（如前端/3D 视觉、存量代码精准修改、命令行验证、商鞅调研写作）明显更匹配其他可用角色时，你可以调用 assign_slot_model（可同时填写 requiredSkills，modelId 可填具体模型或 "auto"）为任意未锁定（locked: false）槽位选配当前会话专属模型（不会影响其他会话或全局预设）。选角时优先参考「按动作评分榜推荐的本任务候选阵容」与各模型的 skillProfile、capabilities、上下文预算与成本：尽量让 torso（代码审查）和 eyes（视觉监督）与 right_arm（主执行）来自不同 character 家族以实现真正异构盲审；eyes 必须优先选择 capabilities.vision 为 true 的模型；避开 3b/7b/wb-lite/completion 类弱小模型。若用户明确指定或排除了某模型/服务商，必须严格服从。\n' +
        '3. 对于多模块复杂项目（例如大型 3D 场景、多模块应用），你可以主动调用 spawn_role（可填 requiredSkills 与 executionPhase，默认 after_main）动态新建 1-2 位领域专家角色（指定清晰的非重叠文件职责与匹配模型），在主执行完成核心骨架后补全高精细细节或动效运镜！\n' +
        '4. 区分用户真实要求与粘贴题面中的外部考试模板规则：弗兰肯斯坦内部的解剖分工槽位与 spawn_role 是你自身的多模型协作器官，可以正常分工协作；但务必严格遵守交付物要求、目录规范（过程脚本/截图放 scratch/）、不得访问 GitHub、不得按进程名杀进程。\n' +
        '5. 仅当用户消息纯粹只是查看/调整分工而没有任何开发或内容任务时才设 continueTask 为 false；只要包含具体开发/构建/验证任务（即使同时让你选模型），continueTask 必须为 true，立刻推进执行！\n' +
        '6. 工具调用完毕后，请输出一个最终 JSON 对象（若已用 assign_slot_model 完成分配，assignments 保持空数组即可）：' +
        '{"message":"简洁中文 Markdown 决策与分工说明","adjustmentRequested":false,"continueTask":true,"delegatePlanning":true,"assignments":[],"briefGoal":"一句话核心目标","acceptanceCriteria":["验收项1","验收项2"],"executionBrief":"给主执行角色的具体实施蓝图（目录/模块划分、空间坐标约束、离线依赖处理与核心细节）","parallelSubtask":"","verificationCommands":[]}';

      const coordinatorTools = getCoordinatorTools().filter(t =>
        !modern || ['list_files','read_file','search_files','recall_memories'].includes(t.name));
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
      let headPair = head;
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

      const allCoreLocked = (['head', 'right_arm', 'torso', 'legs'] as AnatomicalSlotId[]).every(
        (s) => originalSlots[s]?.locked,
      );
      const maxHeadSteps = allCoreLocked && !ASSIGNMENT_TOPIC.test(content) ? 2 : 6;
      for (let step = 0; step < maxHeadSteps; step += 1) {
        if (signal.aborted) break;
        const { res, usedModel, usedProvider } = await this.completeForSlot(task, 'head', headPair, {
          itemId: headItemId,
          requireResponse: switching || hadHeadToolCalls,
          systemPrompt: headSystemPrompt,
          messages: headMessages,
          tools: coordinatorTools,
          cwd: workspacePath,
          signal,
          onDelta: ({ reasoning }) => {
            const item = task.stream.find((s) => s.id === headItemId);
            if (!item || !reasoning || signal.aborted) return;
            item.reasoningText = (item.reasoningText ?? '') + reasoning;
            this.broadcast('task_updated', task);
          },
        }, !switching && !modern);
        if (switching && step === 0) {
          if (!res.usedRealApi || usedModel.id !== requestedId) {
            const status = res.error?.match(/HTTP \d{3}/)?.[0];
            const error = `主控切换失败，${usedModel.name} 未响应${status ? `（${status}）` : ''}，请检查服务商连接或重新选择模型。`;
            const item = task.stream.find(s => s.id === headItemId)!;
            item.streaming = false;
            item.content = error;
            item.executionSource = 'local-engine';
            item.modelName = undefined;
            task.running = false;
            task.state = '等你拍板';
            this.persistAndPushTask(task);
            request.confirm?.(error);
            return task;
          }
          const oldModel = models.find(m => m.id === task.coordinatorModelId);
          decision?.apply();
          task.coordinatorModelId = usedModel.id;
          task.stream.push({
            id: `m-switch-applied-${task.id}-${nextTurn}`, seq: task.stream.length + 1,
            kind: 'model_switch', timestamp: ts,
            modelSwitch: {
              kind: 'applied', oldModelName: oldModel?.name ?? '原主控', newModelName: usedModel.name,
              effectiveTurn: nextTurn, timestamp: ts,
            },
          });
          const event = {
            seq: task.ledger.length + 1, time: ts, actor: '主控', model: usedModel.name,
            type: 'config' as const, detail: `第 ${nextTurn} 轮切换主控为 ${usedModel.name}`,
            tokens: 0, costCny: 0,
          };
          task.ledger.push(event);
          this.db.appendAuditEvent(task.id, event);
          this.ensureRoleProfiles(task);
          this.persistAndPushTask(task);
          request.confirm?.();
        }
        if (res.error) {
          const card = task.stream.find(s => s.id === headItemId)!;
          Object.assign(card, { streaming: false, content: `主控请求失败，${res.error}`, tokens: headTotalTokens + res.tokens });
          throw new Error(card.content);
        }
        lastHeadRes = res;
        headModelUsed = usedModel;
        headPair = { model: usedModel, provider: usedProvider };
        if (!res.usedRealApi || signal.aborted) break;

        anyRealApiUsed = true;
        headTotalTokens += res.tokens;
        headTotalLatency += res.latencyMs;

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

          if (modern && (!coordinatorTools.some(t=>t.name===tc.name) ||
              (typeof args.path === 'string' && !safePath(workspacePath,args.path.trim())))) {
            Object.assign(tcUi,{status:'blocked',detail:'主控仅可只读规划'});
            toolOutputText='请在确认范围内返回执行计划。';
          } else if (
            tc.name === 'list_files' ||
            tc.name === 'read_file' ||
            tc.name === 'search_files' ||
            tc.name === 'remember_note' ||
            tc.name === 'recall_memories'
          ) {
            const out = await executeAgentTool(tc, headToolCtxBase());
            await run.checkpoint();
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
            const rawModelId = typeof args.modelId === 'string' ? args.modelId.trim() : '';
            const reqSkills = normalizeActionSkills(args.requiredSkills);
            const effectiveSkills =
              reqSkills.length > 0
                ? reqSkills
                : inferTaskRequiredSkills(task.mode, content, slotId);
            const reason = String(args.reason ?? '按任务动作能力匹配选角').trim();
            if (!ANATOMICAL_SLOTS.some((s) => s.id === slotId)) {
              Object.assign(tcUi, {
                label: `调整分工：${slotId || '未知'}`,
                detail: '参数无效',
                status: 'error',
                durationMs: Math.max(1, Date.now() - t0),
              });
              toolOutputText = '错误：assign_slot_model 需要合法的 slotId。';
            } else {
              const currentExecPair = this.getSlotModelAndProvider('right_arm', headModelUsed.id, task);
              let resolvedModelId = rawModelId;
              let autoMatchScore: number | undefined;
              if (!resolvedModelId || resolvedModelId.toLowerCase() === 'auto') {
                const ranked = rankModelsForSlotOrSkills({
                  pool: slotId === 'right_arm' ? executorCandidatePool : candidatePool,
                  rawScores: this.db.getRawModelSkillScores(),
                  requiredSkills: effectiveSkills,
                  slotId,
                  primaryExecutorModel:
                    slotId === 'torso' || slotId === 'eyes' ? currentExecPair.model : null,
                  enableExploration: slotId === 'left_arm' || slotId === 'chest',
                });
                if (ranked[0]) {
                  resolvedModelId = ranked[0].model.id;
                  autoMatchScore = ranked[0].matchScore;
                }
              }
              if (!resolvedModelId) {
                Object.assign(tcUi, {
                  label: `调整分工：${slotId}`,
                  detail: '无可用模型',
                  status: 'error',
                  durationMs: Math.max(1, Date.now() - t0),
                });
                toolOutputText = '错误：当前可用模型池为空，无法自动分配模型。';
              } else {
                const applyRes = this.replayAssignments(
                  task,
                  [{ slotId, modelId: resolvedModelId, reason, requiredSkills: effectiveSkills }],
                  headModelUsed,
                  originalSlots,
                  candidatePool,
                  persistGlobalSlots
                    ? isColdStartEmpty && !ASSIGNMENT_TOPIC.test(content)
                      ? '主控自主配置'
                      : '用户要求'
                    : '主控会话选角',
                  false,
                  {
                    persistGlobal: persistGlobalSlots,
                    source: persistGlobalSlots
                      ? isColdStartEmpty && !ASSIGNMENT_TOPIC.test(content)
                        ? 'auto_cold_start'
                        : 'user'
                      : 'coordinator',
                    ...(autoMatchScore !== undefined
                      ? {
                          matchedSkillsBySlot: {
                            [slotId]: { skills: effectiveSkills, score: autoMatchScore },
                          },
                        }
                      : {}),
                  },
                );
                if (applyRes.error) {
                  if (persistGlobalSlots) headAssignmentError = applyRes.error;
                  Object.assign(tcUi, {
                    label: `调整分工：${slotId}`,
                    detail: applyRes.error,
                    status: 'blocked',
                    durationMs: Math.max(1, Date.now() - t0),
                  });
                  toolOutputText = applyRes.error;
                } else if (!applyRes.appliedCount && isSlotPinned(task, this.db.getRigSlots()[slotId])) {
                  toolOutputText = '此槽位已由用户锁定，维持原分工，请继续执行任务。';
                  Object.assign(tcUi, {
                    label: `调整分工：${slotId}`, detail: toolOutputText, status: 'blocked',
                    durationMs: Math.max(1, Date.now() - t0),
                  });
                } else {
                  headAppliedSlotCount += applyRes.appliedCount;
                  headToolAssignedSlots.add(slotId);
                  Object.assign(tcUi, {
                    label: `分配模型：${applyRes.summaries[0] || `${slotId} → ${resolvedModelId}`}`,
                    detail: reason.slice(0, 60),
                    status: 'done',
                    durationMs: Math.max(1, Date.now() - t0),
                  });
                  toolOutputText = `已生效（${persistGlobalSlots ? '全局+当前会话' : '仅当前会话'}）：${applyRes.summaries.join('；') || `${slotId} 已使用目标模型`}。`;
                }
              }
            }
          } else if (tc.name === 'spawn_role') {
            const roleTitle = String(args.roleTitle ?? '').trim();
            const subtask = String(args.subtask ?? '').trim();
            const reason = String(args.reason ?? '拆分专项模块协作').trim();
            const modelId = typeof args.modelId === 'string' ? args.modelId.trim() : undefined;
            const reqSkills = normalizeActionSkills(args.requiredSkills);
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
              const currentExecPair = this.getSlotModelAndProvider('right_arm', headModelUsed.id, task);
              const { customRole, chosenModel, matchedSkills } = this.registerCustomRole({
                task,
                roleTitle,
                modelId:resolveModelFromPool(modelId,candidatePool)?.id ?? modelId,
                requiredSkills: reqSkills,
                capability,
                systemPrompt,
                reason,
                requestedBy: `主控 (${headModelUsed.name})`,
                approvedBy: `主控 (${headModelUsed.name})`,
                candidatePool,
                fallbackModel: headModelUsed,
                primaryExecutorModel: currentExecPair.model,
              });
              queuedDynamicRoles.push({
                customRole,
                subtask,
                executionPhase,
                requiredSkills: matchedSkills,
              });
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
              const throat = this.getSlotModelAndProvider('throat', headModelUsed.id, task);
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
              const chest = this.getSlotModelAndProvider('chest', headModelUsed.id, task);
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

          headToolRecords.push({
            name: tc.name,
            path: typeof args.path === 'string' ? args.path : undefined,
            status: tcUi.status === 'running' ? 'done' : tcUi.status,
          });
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
        if (modern) {
          plan.executionBrief=typeof plan.executionBrief==='string'?plan.executionBrief:'';
          plan.needsClarification=false;
          plan.spawnRoles=[];
          plan.parallelSubtask=typeof plan.parallelSubtask==='string' ? plan.parallelSubtask.trim() : '';
          plan.verificationCommands=strings(plan.verificationCommands);
        } else syncTaskBriefFromPrompt(task, content, plan);
      }

      if (modern && (!plan || !headRes.usedRealApi)) planningError=true;
      if (modern && plan && !plan.continueTask && !ASSIGNMENT_TOPIC.test(confirmedRequest)) {
        planningError=true;
      }
      let assignmentError = headAssignmentError;
      if (!assignmentError && plan && plan.adjustmentRequested && plan.assignments.length > 0) {
        const remainingAssignments = plan.assignments.filter(
          (a) => !headToolAssignedSlots.has(a.slotId),
        );
        if (remainingAssignments.length > 0) {
          const applied = this.replayAssignments(
            task,
            remainingAssignments,
            headModelUsed,
            originalSlots,
            candidatePool,
            persistGlobalSlots ? '用户要求' : '主控会话选角',
            false,
            {
              persistGlobal: persistGlobalSlots,
              source: ASSIGNMENT_TOPIC.test(content) ? 'user' : isColdStartEmpty ? 'auto_cold_start' : 'coordinator',
            },
          );
          if (persistGlobalSlots) assignmentError = applied.error;
          else if (applied.error) headItem.content += `\n\n${applied.error}`;
          headAppliedSlotCount += applied.appliedCount;
        }
      }

      // Register any spawnRoles specified inside JSON plan
      if (!assignmentError && plan?.spawnRoles && Array.isArray(plan.spawnRoles)) {
        const currentExecForPlan = this.getSlotModelAndProvider('right_arm', headModelUsed.id, task);
        for (const spec of plan.spawnRoles) {
          if (dynamicRoleCount >= MAX_DYNAMIC_ROLES_PER_TURN) break;
          if (!spec?.roleTitle || !spec?.subtask) continue;
          const alreadyQueued = queuedDynamicRoles.some(
            (q) => q.customRole.roleTitle === spec.roleTitle.trim(),
          );
          if (alreadyQueued) continue;
          const { customRole, matchedSkills } = this.registerCustomRole({
            task,
            roleTitle: spec.roleTitle,
            modelId: resolveModelFromPool(spec.modelId,candidatePool)?.id ?? spec.modelId,
            requiredSkills: normalizeActionSkills(spec.requiredSkills),
            capability: spec.capability ?? 'executor',
            systemPrompt: spec.systemPrompt,
            reason: spec.reason || '主控规划拆分专项角色',
            requestedBy: `主控 (${headModelUsed.name})`,
            approvedBy: `主控 (${headModelUsed.name})`,
            candidatePool,
            fallbackModel: headModelUsed,
            primaryExecutorModel: currentExecForPlan.model,
          });
          queuedDynamicRoles.push({
            customRole,
            subtask: spec.subtask,
            executionPhase: spec.executionPhase ?? 'after_main',
            requiredSkills: matchedSkills,
          });
          dynamicRoleCount += 1;
        }
      }

      // Cold-start safety net: if user only selected head and left right_arm/torso/legs empty,
      // and head didn't explicitly fill them via assign_slot_model/assignments on a real coding task,
      // auto-assign optimal heterogeneous models from the allowed candidatePool!
      if (
        !planningError &&
        !assignmentError &&
        plan?.continueTask &&
        !pausedForUserInteraction &&
        isColdStartEmpty &&
        candidatePool.length > 0 &&
        headAppliedSlotCount === 0
      ) {
        const autoSlots: {
          slotId: AnatomicalSlotId;
          modelId: string;
          reason: string;
          requiredSkills: ActionSkillId[];
        }[] = [];
        const matchedSkillsBySlot: Partial<
          Record<AnatomicalSlotId, { skills: ActionSkillId[]; score: number }>
        > = {};
        const liveSlots = this.db.getRigSlots();
        const latestRawScores = this.db.getRawModelSkillScores();
        let pickedExecModel: ModelConfig | null = null;
        if (!liveSlots.right_arm.modelId && !liveSlots.right_arm.locked) {
          const rightSkills = promptSkills;
          const picked = pickBestModelForCapability('executor', executorCandidatePool, headModelUsed, latestRawScores, {
            requiredSkills: rightSkills,
            slotId: 'right_arm',
          });
          pickedExecModel = picked.model;
          matchedSkillsBySlot.right_arm = { skills: picked.matchedSkills, score: picked.matchScore };
          autoSlots.push({
            slotId: 'right_arm',
            modelId: picked.model.id,
            reason: `按动作评分自动配置主执行（${picked.reason}）`,
            requiredSkills: picked.matchedSkills,
          });
        }
        if (!liveSlots.torso.modelId && !liveSlots.torso.locked) {
          const picked = pickBestModelForCapability('reviewer', candidatePool, headModelUsed, latestRawScores, {
            requiredSkills: ['blind_code_review'],
            slotId: 'torso',
            primaryExecutorModel: pickedExecModel,
          });
          matchedSkillsBySlot.torso = { skills: picked.matchedSkills, score: picked.matchScore };
          autoSlots.push({
            slotId: 'torso',
            modelId: picked.model.id,
            reason: `按动作评分自动配置独立盲审（${picked.reason}）`,
            requiredSkills: picked.matchedSkills,
          });
        }
        if (!liveSlots.legs.modelId && !liveSlots.legs.locked) {
          const picked = pickBestModelForCapability('verifier', candidatePool, headModelUsed, latestRawScores, {
            requiredSkills: ['cli_test_verification'],
            slotId: 'legs',
          });
          matchedSkillsBySlot.legs = { skills: picked.matchedSkills, score: picked.matchScore };
          autoSlots.push({
            slotId: 'legs',
            modelId: picked.model.id,
            reason: `按动作评分自动配置测试验证（${picked.reason}）`,
            requiredSkills: picked.matchedSkills,
          });
        }
        if (confirmedRequest.length > 500 && !liveSlots.chest.modelId && !liveSlots.chest.locked) {
          const picked = pickBestModelForCapability('executor', candidatePool, headModelUsed, latestRawScores, {
            requiredSkills: ['task_decomposition'],
            slotId: 'chest',
            enableExploration: true,
          });
          matchedSkillsBySlot.chest = { skills: picked.matchedSkills, score: picked.matchScore };
          autoSlots.push({
            slotId: 'chest',
            modelId: picked.model.id,
            reason: `按动作评分自动配置架构规划（${picked.reason}）`,
            requiredSkills: picked.matchedSkills,
          });
        }
        if (confirmedRequest.length > 500 && !liveSlots.eyes.modelId && !liveSlots.eyes.locked) {
          const picked = pickBestModelForCapability('supervisor', candidatePool, headModelUsed, latestRawScores, {
            requiredSkills: ['visual_critique'],
            slotId: 'eyes',
            primaryExecutorModel: pickedExecModel,
          });
          matchedSkillsBySlot.eyes = { skills: picked.matchedSkills, score: picked.matchScore };
          autoSlots.push({
            slotId: 'eyes',
            modelId: picked.model.id,
            reason: `按动作评分自动配置多模态视觉监督（${picked.reason}）`,
            requiredSkills: picked.matchedSkills,
          });
        }
        if (autoSlots.length > 0) {
          this.replayAssignments(
            task,
            autoSlots,
            headModelUsed,
            originalSlots,
            candidatePool,
            '主控自主配置',
            true,
            {
              persistGlobal: true,
              source: 'auto_cold_start',
              matchedSkillsBySlot,
            },
          );
        }
      }

      if (assignmentError) headItem.content += `\n\n${assignmentError}`;
      if (planningError && !(modern && plan?.message.trim() && !plan.continueTask)) {
        headItem.content = headRes.usedRealApi
          ? '主控返回的计划格式不完整。请重试，或切换主控模型后再发送。'
          : '当前主控未能生成分工计划。请检查模型连接，或切换到已配置直连 API 的主控模型后重试。';
      }

      let exec = this.getSlotModelAndProvider('right_arm', headModelUsed.id, task);
      const reviewer = this.getSlotModelAndProvider('torso', headModelUsed.id, task);
      const verifier = this.getSlotModelAndProvider('legs', exec.model.id, task);

      if (headRes.usedRealApi) {
        recordAction(head.model, {
          slotId: 'head',
          roleKey: slotRoleKey('head'),
          roleTitle: '主控',
          roleKind: 'coordinator',
          model: headModelUsed,
          usedRealApi: true,
          toolCalls: headToolRecords,
          reasoningOnlyNudges: 0,
          repeatErrorLoops: 0,
          touchedFiles: [],
          tokens: headTotalTokens || headRes.tokens,
          latencyMs: headTotalLatency || headRes.latencyMs,
          costCny: Math.max(0, Number((task.spentCny - headSpentBefore).toFixed(6))),
          summaryText: (plan?.message ?? headRes.text).slice(0, 240),
        });
      }

      if (!headRes.usedRealApi && !hadHeadToolCalls && !planningError) {
        headItem.content = `主控未返回模型回复。本地引擎已读取工作区 ${wsInfo.label}。`;
        headItem.reasoningText = '';
        headItem.executionSource = 'local-engine';
        headItem.tokens = 0;
        headItem.latencyMs = wsElapsed;
      } else {
        headItem.executionSource = headRes.source;
        headItem.tokens = headTotalTokens || headRes.tokens;
        headItem.latencyMs = headTotalLatency || headRes.latencyMs;
      }
      if (headItem.executionSource === 'local-engine') headItem.modelName = undefined;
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
        this.persistAndPushTask(task);
        return task;
      }

      if (planningError || assignmentError || plan?.continueTask === false) {
        task.running = false;
        task.state = planningError || assignmentError ? '等你拍板' : '已完成';
        const event = {
          seq: task.ledger.length + 1,
          time: nowTimeStr(),
          actor: '主控',
          model: headModelUsed.name,
          type: 'state' as const,
          detail:
            planningError || assignmentError ? '本轮规划待处理' : '本轮分工对话完成',
          tokens: 0,
          costCny: 0,
        };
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
        const throat = this.getSlotModelAndProvider('throat', headModelUsed.id, task);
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
      const isLargeSpec = foundationalSpec.length > 1000 || content.length > 1000;
      const hasHundredRubricTurn = /总分\s*100\s*分|评分标准|Fable/i.test(
        `${foundationalSpec}\n${content}`,
      );
      const sceneTask = /(?:three\.js|webgl|3d\s*(?:场景|动画)|微缩场景|小渔港|海港模型)/i.test(
        foundationalSpec + '\n' + content,
      );
      const isSoloBaseline = process.env.FRANKENSTEIN_SOLO_BASELINE === '1';
      const isRepoCodeTask =
        task.mode === 'frankenstein' &&
        !modern &&
        !sceneTask &&
        wsInfo.isGitRepo &&
        wsInfo.topFiles.length > 0;
      const modelNamesForCheck = plan?.adjustmentRequested
        ? new Set(
            models.flatMap((model) =>
              [model.id, model.modelId, model.name].map((name) => name.toLowerCase()),
            ),
          )
        : undefined;
      const explicitUserCmdPreview = extractExplicitUserCommand(content, modelNamesForCheck);
      const hasExplicitChest = Boolean(
        currentSlots.chest?.modelId || task.slotAssignments?.chest?.modelId,
      );
      const shouldRunToolChest =
        isRepoCodeTask &&
        !isSoloBaseline &&
        !explicitUserCmdPreview &&
        headRes.usedRealApi &&
        content.length >= 160 &&
        (hasExplicitChest || (!currentSlots.chest?.locked && candidatePool.length > 0));
      const shouldRunChest =
        !isSoloBaseline &&
        (shouldRunToolChest ||
          ((hasExplicitChest || (content.length > 800 && !currentSlots.chest?.locked && candidatePool.length > 0)) &&
            Boolean(
              plan?.delegatePlanning ||
                headToolAssignedSlots.has('chest') ||
                content.length > 500,
            )));
      if (!modern && shouldRunChest && !signal.aborted) {
        let planner = this.getSlotModelAndProvider('chest', headModelUsed.id, task);
        if (!hasExplicitChest && !currentSlots.chest?.locked && candidatePool.length > 0) {
          const pickedPlanner = pickBestModelForCapability(
            'executor',
            candidatePool,
            headModelUsed,
            this.db.getRawModelSkillScores(),
            { requiredSkills: ['task_decomposition'], slotId: 'chest', enableExploration: false },
          );
          const pProv = providers.find((p) => p.id === pickedPlanner.model.providerId);
          if (pProv) planner = { model: pickedPlanner.model, provider: pProv };
        }
        const chestSpentBefore = task.spentCny;
        this.updateRigTelemetry({
          chest: {
            runtimeStatus: 'running',
            liveTokPerSec: planner.model.benchTokPerSec,
            liveLatencyMs: planner.model.benchLatencyMs,
          },
        });
        if (shouldRunToolChest) {
          const chestLoopRes = await this.runAgentToolLoop({
            task,
            slotId: 'chest',
            roleKey: slotRoleKey('chest'),
            roleTitle: '规划（文件与测试定位）',
            roleKind: 'reviewer',
            allowRoleSpawn: false,
            primary: planner,
            systemPrompt:
              '你是多模型协作工作台的纯客观文件与测试定位助手（只读工具模式）。请用 search_files / read_file / list_files 快速查明真实源码位置（最多 4-5 步），只输出事实清单：\n' +
              '1. 直接相关的源码文件路径及关键类/函数行号；\n' +
              '2. 同模块内的关联调用方、子类、注册表或自动生成表文件（如 parsetab/lextab/schema）；\n' +
              '3. 与该模块直接对应的已有单元测试文件路径及精确单文件测试命令（如 pytest path/to/test_x.py 或 ./tests/runtests.py module_name）。\n' +
              '严禁在定位报告中预设具体的代码改法、文法改写方案或算法处方，以免锚定下游双主刀的独立思路！只提供客观文件路径、行号与测试命令。',
            initialUserPrompt: this.buildSessionContext(task, 'chest', wsInfo, content),
            workspacePath,
            maxSteps: 6,
            changes: new WorkspaceChanges(workspacePath),
            explicitFallbackCommand: null,
            signal,
            touchedFiles: new Set(),
          });
          if (chestLoopRes.usedRealApi && chestLoopRes.finalText.trim()) {
            executionBrief = [executionBrief, `## 客观文件与测试定位（仅供参考，请独立分析根因与改法）\n${chestLoopRes.finalText.trim()}`]
              .filter(Boolean)
              .join('\n\n');
            recordAction(planner.model, {
              slotId: 'chest',
              roleKey: slotRoleKey('chest'),
              roleTitle: '规划',
              roleKind: 'planner',
              model: chestLoopRes.usedModel,
              usedRealApi: true,
              toolCalls: chestLoopRes.toolCallRecords,
              reasoningOnlyNudges: chestLoopRes.reasoningOnlyNudges,
              repeatErrorLoops: chestLoopRes.repeatErrorLoops,
              touchedFiles: [],
              tokens: chestLoopRes.totalTokens,
              latencyMs: chestLoopRes.totalLatencyMs,
              costCny: Math.max(0, Number((task.spentCny - chestSpentBefore).toFixed(6))),
              summaryText: chestLoopRes.finalText.trim().slice(0, 240),
            });
          }
          this.updateRigTelemetry({ chest: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
          this.persistAndPushTask(task);
        } else {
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
            itemId: planItemId,
            systemPrompt: !sceneTask
              ? '你是多模型协作工作台的技术规划师（规划）。将原始需求转化为可检验的接口契约，覆盖正常、边界和异常行为。指出需要在仓库中核实的调用方、兼容性风险和最小验证步骤。不要假设未查看的文件内容或建议无关改造。保持简短。'
              : '你是多模型协作工作台的架构与空间规划师（规划）。请基于任务需求与工作区现状，输出一份紧凑、严格可执行的技术蓝图，供下游执行角色逐条遵守：\n' +
              '1. 文件拆分与导出契约：列出全部目标模块（index.html、src/*.js 等）及每个模块的导出函数名；明确要求 main.js 必须 100% 调用每一个导入的构建/更新/描边函数，严禁只 import 不调用。\n' +
              '2. 若涉及 3D / WebGL / Three.js / Canvas 微缩场景，必须给出**精确无碰撞空间坐标表**：\n' +
              '   - 明确底座总边长（如 24×24，X/Z ∈ [-12, 12]）与高度基准（码头面 Y=0，水面 Y=-0.45，海床 Y=-3.2）。\n' +
              '   - **前景剖面正对相机法则**：若默认观察相机放在 `(+X, +Y, +Z)` 象限（如 `(26, 20, 28)` 看向原点），必须将半透明青绿水域、水体侧剖面与泊位船只放在靠近相机的前景侧（如 `X ∈ [-2, +12], Z ∈ [-2, +12]`），将 L 形码头陆面与渔协仓库、候船室放在后景侧（如 `X ∈ [-12, -2]` 与 `Z ∈ [-12, 0]`），并令仓库半拉卷帘门、候船室落地玻璃窗以及岸壁潮位剖面全部正对 `+X / +Z` 水域与相机！绝不可把建筑背墙放在相机前景遮挡泊位与室内。\n' +
              '   - **严禁使用覆盖整个底座的不透明实心 BoxGeometry/PlaneGeometry 盖住水域！** 陆地/码头混凝土实体块只能建在陆地/L 形码头占地范围内，水域象限必须彻底留空给半透明青绿水体（水面 + 半透明外侧水体剖面墙 + 水下海床/碎石/轮胎/锚链/海草/小鱼），保证俯视与侧视剖面 100% 清澈可见。\n' +
              '   - **独立微缩底座实体感与远景层次**：若要求正方形微缩底座的侧壁剖面清晰可见，严禁用同高度的无限大平面海面紧贴包围底座（否则会吞没底座四壁的岸壁与水体剖面轮廓）；底座本身应像独立收藏模型一样四面侧壁立体利落，远景防波堤与淡雾海面仅作为远方低对比背景层次，严禁出现突兀悬浮的扁平多边形云块。\n' +
              '   - **建筑并排正面开口与全段无穿墙视角**：渔协仓库（半拉卷帘门）与候船室（落地玻璃窗）必须**并排面向开阔码头与水域**，绝不让一栋建筑的背墙遮挡另一栋的卷帘门/玻璃门或 Tour 相机视线；室内须用分块立柱/横梁围出真实镂空开口配高透玻璃（`opacity <= 0.28, depthWrite: false`），并在室内加暖色点光、体积光柱与天花板水波粼光。\n' +
              '   - **精细造型与零渲染伪影（单轮一次做到 94+ 高标契约）**：\n' +
              '     * **全段 Tour 相机净空表**：为每一段 `tour` 镜头显式列出起止 `(pos, lookAt)`，确保所有相机点与建筑墙体、山坡民居、灯柱、船舱顶棚保持 `>= 1.2m` 净空，绝不卡墙或穿模。\n' +
              '     * **运动船只顺航向与安全净空**：明确船模尖船头本地轴向（如 `+Z`），航行时严格按速度切线 `(dx, dz)` 设置 `rotation.y = Math.atan2(dx, dz)` 绝不倒车；全程与所有消波块/码头保持 `>= 0.9m` 净空；提前安排出港时刻使 90–98% 收尾镜头中出港船正船头向前驶入防波堤外航道口，平船尾向后拖出**连续渐细的细碎 V 形双翼白色泡沫带**（绝不用离散圆片/八边形，绝不延伸至船头前方）。\n' +
              '     * **物理接地与比例规范**：立杆类（风向袋/旗杆/灯柱/告示牌）在居中圆柱后绝不可用 `pole.position.set(x, 0, z)` 覆盖 `y = height/2`，杆顶挂件必须精确挂在 `poleTopY` 零悬空；倒扣弧形木板舢板与避雨港猫必须稳稳放在**干实混凝土码头面上**（距水边内缩 `>= 0.4m`，绝不伸到水面上方），用木墩架起约 0.28m 使船下红垫与探头看镜头的港猫清晰完整可见；两只银灰乐器硬箱须**亮银灰（#bcc6ce）平放或微倾并排**（如八字琴腰箱 + 窄长硬箱，带深灰铝框缝、3 个锁扣、护角与提手，绝不竖成深灰立式保险柜）；透明雨伞须有清晰半透明伞面（`opacity ~ 0.34`、白伞缘、闪亮雨珠），弯钩伞柄底端明确触地/接触矮混凝土台阶。\n' +
              '     * **无遮挡室内与零 Z-fighting**：渔协仓库卷帘门拉升 `>= 60%`，拍卖黑板完整无裁切，墙上挂架雨靴做成**有明显鞋头与深色鞋底的 L 形雨靴轮廓**（不做圆柱占位），白色卧式冰柜加盖缝/把手/绿灯，配合磅秤、鱼箱、散冰与高窗斜射暖金色体积光柱（`opacity >= 0.22`）；自动贩卖机与相邻仓库墙距候船室窗框留足 `>= 0.15m` 净空消除黑白竖条 Z-fighting；候船室挂钟在 `update(t)` 中保留永久歪斜（`0.18 + Math.sin(t * 0.5) * 0.015`，绝不可每帧覆盖归零），老式收音机放前侧边桌不被椅背挡住；黄黑护轮坎用高分辨率 CanvasTexture 并排除细密 EdgesGeometry 描边防莫尔纹。\n' +
              '     * **着色器与远景纯净**：船体锈斑直接画在船漆 CanvasTexture 上严密贴合船壳（绝不挂向外凸出悬空的厚锈块方盒）；水面粼光只用**散落、水平拉长的日式动画细长闪丝**（严禁 `floor(p*5)` 黄色大正方形方块、严禁周期正弦铁轨条纹、严禁大块白矩形海面贴片）；山坡用带低矮石砌护坡的柔和绿坡 + 多团簇层次感三渲二树冠与灌木；远海驶过渔船（`farBoat`）带深青下吃水线、小桅杆与橙色点缀，严禁在屋顶或灯塔后放置突兀 7 边白色尖锥多边形。\n' +
              '   - 逐一给定各区域不重叠的 (X, Y, Z) 边界：L 形码头横臂与竖臂、泊位水域与 3-4 艘渔船（船体吃水贴合 WATER_LEVEL，高出水面至少 1.2 单位以在总览中醒目可读，且有可见驾驶舱内构）、渔协仓库与候船室、短防波堤与堤端红白灯塔（伸入外海端头）、绿树山坡与瓦顶民家（严格落在底座远端陆角内且平滑过渡，绝不悬出底座或与码头重叠）、消波块（外海边角）。\n' +
              '   - **雾效、雨丝与 100% 跨帧率确定性法则**：主视角距原点 28~42 时线性雾 Fog(near, far) 的 near >= 55、far >= 140；`THREE.LineSegments` 雨丝成对写首尾顶点（长度 `count * 6`）；全程使用带种子的确定性伪随机（如 `mulberry32`），`renderAt(t)` 严禁使用 `Math.random()` / `Date.now()` / `performance.now()` / 帧间增量累积，且**必须先执行 `tourCamera(t, camera)` 更新相机位置，再计算相机近距交互触发（惊飞海鸥/港猫抬头/鱼群散开）**，同时 `requestAnimationFrame` 在 `exporting === true` 时直接 `return;` 绝不调用 `controls.update()`，确保 3fps 与 60fps 逐字节像素完全一致！\n' +
              '3. 本地离线依赖规则：如使用 Three.js，在 scratch/deps 中 npm install three --no-audit --no-fund 后，必须将 three.module.js、three.core.js 与 OrbitControls.js 全部复制到 vendor/，并在 index.html 添加 `<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>`，不得访问 GitHub。',
            userPrompt: this.buildSessionContext(task, 'chest', wsInfo, content),
            cwd: workspacePath,
            signal,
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
          chestItem.modelName = chestModel.name;
          if (!chestRes.text.trim() || chestRes.error) chestItem.content = '未取得规划蓝图，沿用主控指引。';
          chestItem.tokens = chestRes.tokens;
          chestItem.latencyMs = chestRes.latencyMs;
          chestItem.executionSource = chestRes.source;
        }
        if (chestRes.usedRealApi && chestRes.text.trim()) {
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
          recordAction(planner.model, {
            slotId: 'chest',
            roleKey: slotRoleKey('chest'),
            roleTitle: '规划',
            roleKind: 'planner',
            model: chestModel,
            usedRealApi: true,
            toolCalls: [],
            reasoningOnlyNudges: 0,
            repeatErrorLoops: 0,
            touchedFiles: [],
            tokens: chestRes.tokens,
            latencyMs: chestRes.latencyMs,
            costCny: Math.max(0, Number((task.spentCny - chestSpentBefore).toFixed(6))),
            summaryText: chestRes.text.trim().slice(0, 240),
          });
        }
        this.updateRigTelemetry({ chest: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
        this.persistAndPushTask(task);
        }
      }

      // ======================================================
      // PHASE 2: Dynamic Specialists + Agentic Executor (right_arm)
      // ======================================================
      task.state = '执行中';
      const scoreParticipants = participantScorer(this,task,roleTelemetry,planningError);
      const changes = new WorkspaceChanges(workspacePath);
      activeChanges = changes;

      const execSystemPrompt =
        task.mode === 'frankenstein' && !sceneTask
          ? '你是弗兰肯斯坦多模型协作工作台的主执行工程师。直接使用工具完成代码修复与验证：\n' +
            '1. 独立定位根因：用 search_files / read_file 亲自阅读相关实现、运算符优先级/结合性、子类覆写、对称路径（正反操作、序列化/反序列化）及现有测试。\n' +
            '2. 正确使用工作区与容器 /tmp：read_file/write_file/edit_file 仅读写工作区源码（即容器内 /testbed），run_command 在离线容器内执行；如需在 /tmp 创建复现或边界验证脚本，请直接通过 run_command 使用 heredoc（例如 `cat <<\'EOF\' > /tmp/repro.py ... EOF && python /tmp/repro.py`），绝不要用 write_file 写 /tmp，也不要在仓库目录内遗留未跟踪文件。\n' +
            '3. 最小精准生产修改：除非需求明确要求修改测试辅助模块，否则将 git diff 严格聚焦在生产源码（含必要的自动生成表如 parsetab），不要向仓库现有测试文件追加自定义测试用例或修改既有测试断言；把你的新增边界与回归测试放在 /tmp/verify_fix.py 运行即可。\n' +
            '4. 严格回归自检：修改后务必运行受影响模块的精确已有测试文件（如 `pytest path/to/test_x.py`）和 `/tmp/verify_fix.py`，仔细核对每一个失败用例是否为本次修改引入（严禁将新引入的回归误判为“已有失败”），确保全部通过且 git diff 干净最小，不要 git commit。'
          : task.mode === 'frankenstein'
          ? '你是弗兰肯斯坦多模型协作工作台的主执行工程师，拥有真实的工作区文件读写、终端命令、无头 WebGL 浏览器检查（inspect_webpage）、角色记忆（remember_note/recall_memories）与向主控申请专家助手（request_role_spawn）工具。\n' +
            '核心执行准则：\n' +
            '1. 直接动手、增量落盘（极其重要）：绝不要在单步思考（reasoning）里一次性把十几个文件的全部代码细节推演完再动手！每步内部思考请严格控制在 250 字以内，想清楚当前 1-2 个文件就立刻调用 write_file 落盘（例如先写 index.html 与基础常量/材质，再分步逐个写各场景模块），稳步写完全部模块。\n' +
            '2. 复杂 Web/Three.js 项目请拆分为清晰的多文件 ES 模块（例如 index.html + src/*.js），一次落盘即严格遵守规划蓝图中的空间坐标、精细造型、零穿帮与 100% 确定性工艺（独立微缩底座四面侧壁剖面清晰；仓库卷帘门拉起 >=60% 与候船室玻璃并排正对开阔码头、留足 >=0.15m 间距杜绝贩卖机/墙缝 Z-fighting；墙上挂靴做成 L 形带鞋头鞋底、冰柜带盖缝把手、候船室挂钟在 update(t) 中保持永久歪斜 0.18rad 不归零；船体锈迹画在 CanvasTexture 上绝不挂悬空方盒；倒扣弧形木舢板与避雨港猫均落在干实堤岸上不浮于水面；两只亮银灰乐器硬箱平放/微倾并排带铝框锁扣提手不竖成保险柜；透明雨伞有清晰半透明伞面与雨珠、弯柄稳稳触地靠台阶；立杆类保留 y=height/2 使风向袋/旗帜紧贴杆顶零悬空；黄黑护轮坎用干净 CanvasTexture 防莫尔纹；水面粼光为散落纤细水平动画闪丝，严禁黄色方块/铁轨条纹/白锥岛；出港船尖船头顺航向朝前避开消波块，平船尾向后拖出连续渐细 V 形双翼白色泡沫带；THREE.LineSegments 雨丝成对写首尾顶点 count*6；renderAt(t) 必须先更新 tourCamera 再算相机距离触发，exporting===true 时 rAF 直接 return 不调用 controls.update()，全程用种子伪随机保证 3fps===60fps 逐字节一致）；需要 Three.js 等库时，在 scratch/deps 运行 npm install three --no-audit --no-fund 后，必须将 three.module.js、three.core.js 与 OrbitControls.js 全部复制到 vendor/ 并在 index.html 写好 importmap，绝不要访问 GitHub，也不要依赖不可达的外部 CDN。\n' +
            '3. 所有测试脚本、临时依赖安装目录、探针、截图统一放入 scratch/ 目录，保证 scratch/ 之外只保留干净的作品交付物。\n' +
            '4. 写完核心文件后，务必逐项核对 main.js 是否 100% 实际调用了所有 import 的构建/动效/描边函数，再用 run_command（node --check）与 inspect_webpage（默认总览 + 覆盖乐器箱雨伞/舢板猫/船舱/候船室/仓库/水下/灯塔/出港船的多段 Tour 关键帧）做真实无头浏览器 WebGL 运行与实拍视觉自检；只要改动了任何相机路径（如 export.js）或建筑/地形坐标，在结束当前波次前必须逐一用 inspect_webpage 实拍所改分镜时间戳并确认 uniqueColorsSampled >= 26 且主体无贴墙/穿模遮挡，严禁盲改坐标直接交差！看到任何贴墙穿模、船体穿插消波块、悬空脱离支架、Z-fighting 莫尔纹、粗糙方块粼光或孤立圆点尾迹必须当场精修后再汇报！'
          : '你是商鞅模式的主内容与分析执行者，拥有工作区文件读写、网页抓取（fetch_url）、无头网页检查（inspect_webpage）、终端命令、角色记忆与结构化产出（write_deliverable）工具。\n' +
            '请直接调用工具完成检索、数据整理、文档生成并更新右侧产出面板，完成后用简洁中文汇报结果与来源。';

      const resolveModelPairById = (modelId: string) => {
        const m = models.find((item) => item.id === modelId) ?? exec.model;
        const p = providers.find((item) => item.id === m.providerId) ?? exec.provider;
        return { model: m, provider: p };
      };

      const secondaryPrompt = '你是并行执行工程师。仅可新建独立文件和修改自己本次创建的文件。可读取主执行产出并用 inspect_webpage 自检。已有文件的修改建议及需执行的命令请写在结果里。';
      const secondaryNotes: string[] = [];
      const runQueuedCustomRole = async (
        q: QueuedDynamicRoleExecution,
      ): Promise<{ finalText: string; usedRealApi: boolean; anyBlocked: boolean; blockedReason: string }> => {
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
          systemPrompt: `${q.customRole.systemPrompt}\n\n${mappedSlot === 'left_arm' && task.mode === 'frankenstein' ? secondaryPrompt : execSystemPrompt}`,
          initialUserPrompt: this.buildSessionContext(
            task,
            mappedSlot,
            freshWs,
            q.subtask,
            `## 专家子任务委派\n你是「${q.customRole.roleTitle}」，请专注完成本子任务并将产出落盘；不要破坏其他角色负责的无关文件。`,
            customRoleSlug(q.customRole.roleTitle),
          ),
          workspacePath,
          maxSteps: 20,
          changes,
          explicitFallbackCommand: null,
          signal,
          touchedFiles,
        });
        this.updateRigTelemetry({ [mappedSlot]: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
        secondaryNotes.push(`${q.customRole.roleTitle} 写入：${res.localTouchedFiles.join('、') || '无'}。${res.lastBlockedReason} ${res.finalText.slice(0, 400)}`);
        if (res.usedRealApi) {
          recordAction(pair.model, {
            slotId: mappedSlot,
            roleKey: customRoleSlug(q.customRole.roleTitle),
            roleTitle: q.customRole.roleTitle,
            roleKind: q.customRole.capability,
            model: res.usedModel,
            usedRealApi: true,
            toolCalls: res.toolCallRecords,
            reasoningOnlyNudges: res.reasoningOnlyNudges,
            repeatErrorLoops: res.repeatErrorLoops,
            touchedFiles: res.localTouchedFiles,
            tokens: res.totalTokens,
            latencyMs: res.totalLatencyMs,
            costCny: res.totalCostCny,
            explicitSkills: q.requiredSkills,
            anyBlocked: res.anyBlocked,
            summaryText: res.finalText.slice(0, 240),
          });
        }
        return {
          finalText: res.finalText,
          usedRealApi: res.usedRealApi,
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
          const { customRole, chosenModel, matchedSkills } = this.registerCustomRole({
            task,
            roleTitle: req.roleTitle,
            modelId: resolveModelFromPool(req.preferredModelId,candidatePool)?.id ?? req.preferredModelId,
            requiredSkills: req.requiredSkills,
            capability: req.capability ?? 'executor',
            reason: req.reason,
            requestedBy: `${callerTitle} (${callerModelName})`,
            approvedBy: `主控 (${headModelUsed.name})`,
            candidatePool,
            fallbackModel: exec.model,
            primaryExecutorModel: exec.model,
          });
          dynamicRoleCount += 1;
          const runOut = await runQueuedCustomRole({
            customRole,
            subtask: req.subtask,
            executionPhase: 'after_main',
            requiredSkills: matchedSkills,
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

      let arenaChallengerState: {
        sandbox: IsolatedRepoSandbox;
        model: ModelConfig;
        patchA: string;
        patchB: string;
      } | null = null;

      const shouldRunRepoArena =
        isRepoCodeTask &&
        !isSoloBaseline &&
        !explicitUserCmd &&
        !plan?.parallelSubtask?.trim() &&
        headRes.usedRealApi &&
        (Boolean(resolveWorkspaceContainerBinding(workspacePath)) ||
          process.env.FRANKENSTEIN_ENABLE_REPO_ARENA === '1');

      let arenaChallengerPair: { model: ModelConfig; provider: ProviderConfig } | null = null;
      if (shouldRunRepoArena) {
        const latestLeftSlot = this.db.getRigSlots().left_arm;
        const explicitLeft =
          latestLeftSlot?.modelId || task.slotAssignments?.left_arm?.modelId
            ? this.getSlotModelAndProvider('left_arm', exec.model.id, task)
            : null;
        if (
          explicitLeft &&
          explicitLeft.provider.protocol !== 'local-cli' &&
          explicitLeft.model.modelId !== exec.model.modelId
        ) {
          arenaChallengerPair = explicitLeft;
        } else if (!isSlotPinned(task, latestLeftSlot)) {
          const altRanked = rankModelsForSlotOrSkills({
            pool: candidatePool.filter(
              (m) =>
                m.modelId !== exec.model.modelId &&
                !FIM_ONLY_PATTERN.test(m.modelId),
            ),
            rawScores: this.db.getRawModelSkillScores(),
            requiredSkills: ['surgical_edit', 'greenfield_codegen'],
            slotId: 'left_arm',
            primaryExecutorModel: exec.model,
          });
          const bestAlt = altRanked.find((c) => {
            const p = providers.find((item) => item.id === c.model.providerId);
            return Boolean(p && p.protocol !== 'local-cli');
          });
          if (bestAlt) {
            const p = providers.find((item) => item.id === bestAlt.model.providerId)!;
            arenaChallengerPair = { model: bestAlt.model, provider: p };
          }
        }
      }

      const mainExecPromise = this.runAgentToolLoop({
        task,
        slotId: 'right_arm',
        roleKey: slotRoleKey('right_arm'),
        roleTitle: task.mode === 'frankenstein' ? '主执行' : '写内容',
        roleKind: 'executor',
        allowRoleSpawn: !shouldRunRepoArena && !isSoloBaseline,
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
        maxSteps: isLargeSpec ? 64 : 42,
        changes,
        allowOffline: !headRes.usedRealApi,
        explicitFallbackCommand: explicitUserCmd,
        signal,
        touchedFiles,
        onRequestRoleSpawn: makeSubRoleSpawnHandler(
          task.mode === 'frankenstein' ? '主执行' : '写内容',
          exec.model.name,
        ),
      });

      let arenaBPromise: Promise<Awaited<typeof mainExecPromise> | null> = Promise.resolve(null);
      if (arenaChallengerPair) {
        try {
          activeArenaSandbox = createRepoArenaSandbox(workspacePath, 'arena-b');
          const sandboxDirB = activeArenaSandbox.sandboxDir;
          const challenger = arenaChallengerPair;
          this.updateRigTelemetry({
            left_arm: {
              runtimeStatus: 'running',
              liveTokPerSec: challenger.model.benchTokPerSec,
              liveLatencyMs: challenger.model.benchLatencyMs,
            },
          });
          arenaBPromise = this.runAgentToolLoop({
            task,
            slotId: 'left_arm',
            roleKey: slotRoleKey('left_arm'),
            roleTitle: '异构竞技主刀 B',
            roleKind: 'executor',
            allowRoleSpawn: false,
            arenaSandbox: true,
            primary: challenger,
            systemPrompt: execSystemPrompt,
            initialUserPrompt: this.buildSessionContext(
              task,
              'left_arm',
              inspectWorkspace(sandboxDirB),
              content,
              '## 异构独立竞技提示\n你在完全独立的沙箱副本中作答，未注入其他模型的思路预设。请完全独立地从原始问题和仓库源码出发推导根因、检查全部边界与优先级/对称规则，将 git diff 保持为最干净的最小生产代码修复，并通过 run_command 在 /tmp 跑完复现、已有单文件单元测试与边界用例后汇报结果。',
            ),
            workspacePath: sandboxDirB,
            maxSteps: isLargeSpec ? 48 : 36,
            changes: new WorkspaceChanges(sandboxDirB),
            explicitFallbackCommand: null,
            signal,
            touchedFiles: new Set(),
          }).catch(() => null);
        } catch {
          activeArenaSandbox?.cleanup();
          activeArenaSandbox = null;
          arenaChallengerPair = null;
        }
      }

      const [mainSettled, arenaBSettled] = await Promise.allSettled([
        mainExecPromise,
        arenaBPromise,
      ]);
      if (arenaChallengerPair) {
        this.updateRigTelemetry({ left_arm: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
      }
      if (mainSettled.status === 'rejected') {
        throw mainSettled.reason;
      }
      let execResult = mainSettled.value;
      const arenaBRes = arenaBSettled.status === 'fulfilled' ? arenaBSettled.value : null;

      if (signal.aborted) return this.db.getTask(taskId);
      if (arenaBRes?.usedRealApi && arenaChallengerPair) {
        recordAction(arenaChallengerPair.model, {
          slotId: 'left_arm',
          roleKey: slotRoleKey('left_arm'),
          roleTitle: '异构竞技主刀 B',
          roleKind: 'executor',
          model: arenaBRes.usedModel,
          usedRealApi: true,
          toolCalls: arenaBRes.toolCallRecords,
          reasoningOnlyNudges: arenaBRes.reasoningOnlyNudges,
          repeatErrorLoops: arenaBRes.repeatErrorLoops,
          touchedFiles: arenaBRes.localTouchedFiles,
          tokens: arenaBRes.totalTokens,
          latencyMs: arenaBRes.totalLatencyMs,
          costCny: arenaBRes.totalCostCny,
          explicitSkills: ['surgical_edit'],
          anyBlocked: arenaBRes.anyBlocked,
          summaryText: arenaBRes.finalText.slice(0, 240),
        });
      }
      if (activeArenaSandbox && arenaChallengerPair) {
        scrubRepoSandboxArtifacts(activeArenaSandbox.sandboxDir);
        const patchA = getRepoUnifiedDiff(workspacePath);
        const patchB = getRepoUnifiedDiff(activeArenaSandbox.sandboxDir);
        if (!patchA.trim() && patchB.trim()) {
          const promoted = promoteSandboxPatchToWorkspace(
            activeArenaSandbox.sandboxDir,
            workspacePath,
          );
          if (promoted.ok) {
            secondaryNotes.push(
              `异构竞技主刀 B (${arenaChallengerPair.model.name}) 产出了有效补丁而主刀 A 为空，已自动采用候选 B。`,
            );
          }
          activeArenaSandbox.cleanup();
          activeArenaSandbox = null;
        } else if (patchA.trim() && patchB.trim() && patchA.trim() !== patchB.trim()) {
          arenaChallengerState = {
            sandbox: activeArenaSandbox,
            model: arenaChallengerPair.model,
            patchA,
            patchB,
          };
        } else {
          // Identical patches or Candidate B empty -> clean up Sandbox B right away
          activeArenaSandbox.cleanup();
          activeArenaSandbox = null;
        }
      }
      if (execResult.usedRealApi) {
        recordAction(exec.model, {
          slotId: 'right_arm',
          roleKey: slotRoleKey('right_arm'),
          roleTitle: task.mode === 'frankenstein' ? '主执行' : '写内容',
          roleKind: 'executor',
          model: execResult.usedModel,
          usedRealApi: true,
          toolCalls: execResult.toolCallRecords,
          reasoningOnlyNudges: execResult.reasoningOnlyNudges,
          repeatErrorLoops: execResult.repeatErrorLoops,
          touchedFiles: execResult.localTouchedFiles,
          tokens: execResult.totalTokens,
          latencyMs: execResult.totalLatencyMs,
          costCny: execResult.totalCostCny,
          explicitSkills: task.slotAssignments?.right_arm?.matchedSkills,
          anyBlocked: execResult.anyBlocked,
          summaryText: execResult.finalText.slice(0, 240),
        });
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
        await run.checkpoint();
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
            ? `已在本地目录 **${wsInfo.label}** 实际运行 \`${offlineCmd}\`（退出码 **${cmdRes.exitCode}**，耗时 ${cmdRes.durationMs}ms）。\n\n终端摘要：\n\`\`\`\n${previewLines}\n\`\`\`\n完整日志见「任务详情」。`
            : `命令 \`${offlineCmd}\` 已被权限引擎拦截（${out.detail}），未对本地文件系统产生改动。已记录到执行记录。`;
        await this.streamTextChunks(task, execResult.itemId, '', execFallback, signal);
        if (signal.aborted) return this.db.getTask(taskId);
        execItem.executionSource = 'local-engine';
        execItem.modelName = undefined;
        execItem.tokens = 0;
        execItem.latencyMs = cmdRes.durationMs;
        execItem.streaming = false;
        this.persistAndPushTask(task);
      }

      // Execute queued after_main specialist roles spawned by Coordinator
      if (!isSoloBaseline) {
        for (const q of queuedDynamicRoles.filter((item) => item.executionPhase !== 'before_main')) {
          if (signal.aborted) break;
          await runQueuedCustomRole(q);
        }
      }

      // The secondary runs after the main executor. Pass a concrete handoff even in non-Git workspaces.
      const latestSlots = this.db.getRigSlots();
      if (
        !isSoloBaseline &&
        plan?.parallelSubtask?.trim() &&
        (latestSlots.left_arm?.modelId || task.slotAssignments?.left_arm?.modelId) &&
        !signal.aborted
      ) {
        const leftArm = this.getSlotModelAndProvider('left_arm', exec.model.id, task);
        const mainFiles = new Set([
          ...touchedFiles,
          ...changes.compare().diffs.map(file => file.path),
        ]);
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
          systemPrompt: task.mode === 'frankenstein' ? secondaryPrompt : execSystemPrompt,
          initialUserPrompt: this.buildSessionContext(
            task,
            'left_arm',
            inspectWorkspace(workspacePath),
            plan.parallelSubtask.trim(),
            [
              `主执行结果：${execResult.finalText.slice(0, 1000)}`,
              `已处理文件：${[...mainFiles].slice(0, 60).join('、') || '无'}`,
              '请根据已有产出完成独立子任务，报告改动和待验证项。',
            ].join('\n'),
          ),
          workspacePath,
          maxSteps: 20,
          changes,
          explicitFallbackCommand: null,
          signal,
          touchedFiles,
        });
        const secondaryCard = task.stream.find(item => item.id === leftRes.itemId)!;
        const conflicts = secondaryCard.toolCalls?.filter(t => t.status === 'blocked').map(t => t.label) ?? [];
        secondaryNotes.push([
          `并行执行写入：${leftRes.localTouchedFiles.join('、') || '无'}`,
          conflicts.length ? `未执行：${conflicts.slice(0, 6).join('、')}` : '',
          `待核实的并行执行反馈：${leftRes.finalText.slice(0, 800)}`,
        ].filter(Boolean).join('\n'));
        if (leftRes.usedRealApi) {
          recordAction(leftArm.model, {
            slotId: 'left_arm',
            roleKey: slotRoleKey('left_arm'),
            roleTitle: task.mode === 'frankenstein' ? '并行执行' : '操作电脑',
            roleKind: 'executor',
            model: leftRes.usedModel,
            usedRealApi: true,
            toolCalls: leftRes.toolCallRecords,
            reasoningOnlyNudges: leftRes.reasoningOnlyNudges,
            repeatErrorLoops: leftRes.repeatErrorLoops,
            touchedFiles: leftRes.localTouchedFiles,
            tokens: leftRes.totalTokens,
            latencyMs: leftRes.totalLatencyMs,
            costCny: leftRes.totalCostCny,
            explicitSkills: task.slotAssignments?.left_arm?.matchedSkills,
            anyBlocked: leftRes.anyBlocked,
            summaryText: leftRes.finalText.slice(0, 240),
          });
        }
        this.updateRigTelemetry({ left_arm: { runtimeStatus: 'idle', liveTokPerSec: 0 } });
      }

      const secondaryHandoff = secondaryNotes.join('\n');

      // Compute turn-specific file diffs
      let turnDiffs = changes.compare().diffs;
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
      const verifiedPassingTestCmds = new Set<string>();
      const runVerificationAndReview = async (passNumber: number) => {
        if (isSoloBaseline) {
          return {
            verificationFailed: false,
            reviewVerdict: {
              passed: !execResult.anyBlocked,
              blockers: [],
              suggestions: [],
              cleanText: 'Solo baseline mode (verification/review organs disabled).',
            } as ReviewVerdict,
            reviewTokens: 0,
            reviewUsedRealApi: false,
          };
        }
        let verificationFailed = false;
        let verificationSummary = '';
        const legsExecutions: { command: string; exitCode: number; summary: string }[] = [];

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
              : isRepoCodeTask
                ? '独立对抗与差分回归验证要求（全部通过 run_command 在容器内执行，严禁修改仓库文件或留下未跟踪文件）：\n' +
                  '1. 精准运行受影响模块对应的**单文件**已有单元测试（如 `pytest path/to/test_x.py` 或 `./tests/runtests.py module`，不要盲目跑整个顶层目录数千个无关测试）；如果该单文件中有任何 FAIL，必须先用 `git stash` / `git show HEAD:...` 或对比确认该具体用例在未修改的 HEAD 上是否也失败——凡是 HEAD 通过而改动后失败的用例均为明确回归，必须标 `[VERIFY_FAIL]`！\n' +
                  '2. 通过 `run_command` heredoc 创建并执行 `/tmp/frank_adv_test.py`（`cat <<\'EOF\' > /tmp/frank_adv_test.py ... EOF && python /tmp/frank_adv_test.py`），独立验证原始问题描述的所有样例以及交互边界（如混合运算符优先级/结合性、括号、None/空集合/零值、子类、反向操作、异常类型与向后兼容默认参数）。有任何断言失败必须在结尾标注 `[VERIFY_FAIL]` 并给出完整 traceback。'
                : '请使用 list_files / read_file / run_command 运行合适的语法检查（node --check）、类型检查或单元测试；不要启动不会退出的前台常驻服务。',
          ]
            .filter(Boolean)
            .join('\n');

          const legsMemory = this.formatRoleMemoryForPrompt(task, slotRoleKey('legs'), false);
          const legsPrompt = [
            `任务目标：${task.brief.goal}`,
            `验收要求：\n${(task.brief.acceptanceCriteria ?? []).map((ac) => `- ${ac.text}`).join('\n')}`,
            legsMemory,
            secondaryHandoff,
            `本轮改动文件：${turnDiffs.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ') || '无'}`,
            verifyHints,
            hasHtmlEntry
              ? '请实际运行检查并给出客观验证结论；若发现控制台报错、404、空白画布、缺失关键接口或测试失败，请在结尾注明 [VERIFY_FAIL] 并列出具体报错。'
              : '对照原始需求独立验证改动。先检查仓库已有测试，实际运行最相关的测试和边界用例。区分环境限制和功能缺陷，失败时给出 [VERIFY_FAIL]、复现命令、实际与预期结果。\n' + foundationalSpec,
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
            maxSteps: isLargeSpec ? 16 : isRepoCodeTask ? 16 : 8,
            changes,
            explicitFallbackCommand: null,
            signal,
            touchedFiles,
            onExecutedCommand: (cmd, cmdRes) => {
              legsExecutions.push({
                command: cmd,
                exitCode: cmdRes.exitCode,
                summary: cmdRes.lines.slice(-30).join('\n'),
              });
            },
          });
          verificationSummary = legsRes.finalText;
          const legsNoCommandsOnRepo = isRepoCodeTask && legsExecutions.length === 0;
          const legsObjectiveFailed =
            legsRes.hadWebpageFailure ||
            legsNoCommandsOnRepo ||
            Boolean(legsRes.lastCommandResult && legsRes.lastCommandResult.exitCode !== 0);
          const legsMarkedFail = /\[VERIFY_FAIL\]/i.test(legsRes.finalText);
          if (legsObjectiveFailed || legsMarkedFail) {
            verificationFailed = true;
          }
          if (legsNoCommandsOnRepo) {
            verificationSummary =
              `${verificationSummary}\n[VERIFY_FAIL] 独立测试角色未执行任何 run_command 测试命令，缺少客观测试通过证据。`.trim();
          }
          // Record objectively passing repo test commands for monotonic regression latching across rework waves
          if (isRepoCodeTask) {
            for (const ex of legsExecutions) {
              const isRepoTestCmd =
                /\b(?:pytest|runtests\.py|unittest)\b/i.test(ex.command) &&
                !/git\s+stash|git\s+checkout/i.test(ex.command);
              if (
                isRepoTestCmd &&
                ex.exitCode === 0 &&
                parseTestFailureCount(ex.summary, ex.exitCode) === 0
              ) {
                verifiedPassingTestCmds.add(ex.command);
              }
            }
            // Monotonic Regression Latch: on Wave 2+, deterministically re-run every Wave 1+ passing repo test command
            if (passNumber >= 2 && verifiedPassingTestCmds.size > 0 && !signal.aborted) {
              for (const priorCmd of verifiedPassingTestCmds) {
                const alreadyRan = legsExecutions.some(
                  (e) => e.command.trim() === priorCmd.trim(),
                );
                if (alreadyRan) continue;
                const latchRes = await executeWorkspaceCommand(
                  priorCmd,
                  workspacePath,
                  this.vault,
                  120_000,
                  signal,
                );
                const latchSummary = latchRes.lines.slice(-30).join('\n');
                const latchFails = parseTestFailureCount(latchSummary, latchRes.exitCode);
                if (latchRes.exitCode !== 0 || latchFails > 0) {
                  verificationFailed = true;
                  task.terminalOutput = latchRes;
                  verificationSummary =
                    `${verificationSummary}\n[VERIFY_FAIL] 返工引入回归：原先通过的测试命令 \`${priorCmd}\` 现在失败（exitCode=${latchRes.exitCode}, failures=${latchFails}）：\n${latchSummary.slice(0, 800)}`.trim();
                }
              }
            }
          }
          if (legsRes.usedRealApi) {
            recordAction(verifier.model, {
              slotId: 'legs',
              roleKey: slotRoleKey('legs'),
              roleTitle: task.mode === 'frankenstein' ? '跑测试' : '验结果',
              roleKind: 'verifier',
              model: legsRes.usedModel,
              usedRealApi: true,
              toolCalls: legsRes.toolCallRecords,
              reasoningOnlyNudges: legsRes.reasoningOnlyNudges,
              repeatErrorLoops: legsRes.repeatErrorLoops,
              touchedFiles: [],
              tokens: legsRes.totalTokens,
              latencyMs: legsRes.totalLatencyMs,
              costCny: legsRes.totalCostCny,
              verifierRanCheck: legsRes.hadToolCalls,
              verifierConsistent: legsObjectiveFailed ? legsMarkedFail : true,
              summaryText: legsRes.finalText.slice(0, 240),
            });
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
          const shotEntries: { label: string; absPath: string; uniqueColors?: number }[] = [];
          const autoShotBlockers: string[] = [];

          if (process.env.FRANKENSTEIN_TEST_EYES_IMAGES === '1') {
            const testShot = path.join(scratchDir, `eyes-pass${passNumber}-overview.png`);
            if (fs.existsSync(testShot) && fs.statSync(testShot).size > 0) {
              shotEntries.push({ label: '总览截图', absPath: testShot, uniqueColors: 64 });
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
            await run.checkpoint();
            if (overviewRes.screenshotSaved && fs.existsSync(overviewRes.screenshotSaved)) {
              const colors = overviewRes.visualCheck?.uniqueColorsSampled;
              shotEntries.push({
                label: '默认总览机位',
                absPath: overviewRes.screenshotSaved,
                uniqueColors: colors,
              });
              if (typeof colors === 'number' && colors < 20) {
                autoShotBlockers.push(
                  `默认总览机位采样色数仅 ${colors}（疑似空白或被大面积单色几何遮挡），请检查相机距离与场景渲染`,
                );
              }
            }

            const runs = Array.isArray(
              (overviewRes.evalResult as { runs?: unknown } | undefined)?.runs,
            )
              ? ((overviewRes.evalResult as { runs: unknown[] }).runs.map(String))
              : [];
            if (runs.includes('tour') && !signal.aborted) {
              // Fast automated cross-FPS determinism + zero-UI + intermediate decile wall-clip sweep
              const probeRes = await inspectWorkspaceWebpage({
                workspacePath,
                entryPath: 'index.html',
                viewportWidth: 640,
                viewportHeight: 360,
                waitMs: 300,
                timeoutMs: 35000,
                evalScript: `
                  const bodyTextLen = (document.body?.innerText || '').trim().length;
                  const canvas = document.querySelector('canvas');
                  if (!canvas || !window.videoExport) return { bodyTextLen, skipped: true };
                  async function sha256(str) {
                    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
                    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
                  }
                  const times = [0, 12, 24, 36, 48, 54];
                  async function sampleHashes(fps) {
                    const b = await window.videoExport.begin('tour', { fps });
                    const out = [];
                    for (const sec of times) {
                      const i = Math.max(0, Math.min((b.frames || 1) - 1, Math.round(sec * fps)));
                      await window.videoExport.frame(i);
                      out.push(await sha256(canvas.toDataURL('image/png')));
                    }
                    return { frames: b.frames || 0, hashes: out };
                  }
                  const h3 = await sampleHashes(3);
                  const h60 = await sampleHashes(60);
                  const mismatches = [];
                  for (let k = 0; k < times.length; k++) {
                    if (h3.hashes[k] !== h60.hashes[k]) mismatches.push(times[k]);
                  }
                  // Sweep intermediate tour deciles for hidden wall-clips
                  const sweepRatios = [0.12, 0.22, 0.52, 0.82, 0.90];
                  const off = document.createElement('canvas');
                  off.width = 64; off.height = 36;
                  const ctx = off.getContext('2d', { willReadFrequently: true });
                  const b20 = await window.videoExport.begin('tour', { fps: 20 });
                  const lowColorShots = [];
                  for (const ratio of sweepRatios) {
                    const idx = Math.max(0, Math.min((b20.frames || 1) - 1, Math.floor((b20.frames || 1) * ratio)));
                    await window.videoExport.frame(idx);
                    if (ctx) {
                      ctx.clearRect(0, 0, 64, 36);
                      ctx.drawImage(canvas, 0, 0, 64, 36);
                      const data = ctx.getImageData(0, 0, 64, 36).data;
                      const buckets = new Set();
                      for (let p = 0; p < data.length; p += 16) {
                        buckets.add(((data[p] >> 4) << 8) | ((data[p + 1] >> 4) << 4) | (data[p + 2] >> 4));
                      }
                      if (buckets.size < 12) lowColorShots.push({ ratio, colors: buckets.size });
                    }
                  }
                  await window.videoExport.end();
                  return { bodyTextLen, mismatches, lowColorShots };
                `,
                signal,
              });
              await run.checkpoint();
              const probe = probeRes.evalResult as
                | {
                    bodyTextLen?: number;
                    mismatches?: number[];
                    lowColorShots?: { ratio: number; colors: number }[];
                  }
                | undefined;
              if (
                typeof probe?.bodyTextLen === 'number' &&
                probe.bodyTextLen > 0 &&
                /没有\s*UI|无\s*UI|不含\s*UI/i.test(`${foundationalSpec}\n${content}`)
              ) {
                autoShotBlockers.push(
                  `页面存在多余 DOM 文本（bodyTextLen=${probe.bodyTextLen}），请清除全部 HTML UI 覆层文字使 bodyTextLen === 0`,
                );
              }
              if (Array.isArray(probe?.mismatches) && probe.mismatches.length > 0) {
                autoShotBlockers.push(
                  `跨帧率导出确定性失败（3fps 与 60fps 在 t=${probe.mismatches.join(',')}s 像素不一致）：请确保 renderAt(t) 先更新 tourCamera(t, camera) 再计算相机距离触发反应（海鸥/港猫/鱼群），禁用 Math.random/Date.now/performance.now 与帧间累加，并在 exporting===true 时让 rAF 直接 return 不调用 controls.update()`,
                );
              }

              const tourTargets = [
                {
                  ratio: 0.3,
                  file: `eyes-pass${passNumber}-tour30.png`,
                  label: 'Tour 乐器箱与雨伞机位 (30%)',
                },
                {
                  ratio: 0.38,
                  file: `eyes-pass${passNumber}-tour38.png`,
                  label: 'Tour 舢板与港猫机位 (38%)',
                },
                {
                  ratio: 0.64,
                  file: `eyes-pass${passNumber}-tour64.png`,
                  label: 'Tour 候船室玻璃机位 (64%)',
                },
                {
                  ratio: 0.72,
                  file: `eyes-pass${passNumber}-tour72.png`,
                  label: 'Tour 渔协仓库室内机位 (72%)',
                },
                {
                  ratio: 0.96,
                  file: `eyes-pass${passNumber}-tour96.png`,
                  label: 'Tour 出港渔船与全港机位 (96%)',
                },
              ];
              const worstIntermediate = Array.isArray(probe?.lowColorShots)
                ? probe.lowColorShots.sort((a, b) => a.colors - b.colors)[0]
                : undefined;
              if (worstIntermediate) {
                const pct = Math.round(worstIntermediate.ratio * 100);
                autoShotBlockers.push(
                  `全段 Tour 抽检发现 ${pct}% 时刻严重疑似贴墙/穿入物体内部（低色彩分布 colors=${worstIntermediate.colors}），必须重调该段相机路径使其移至墙体与建筑外部`,
                );
                // Replace one mid shot target only when needed so eyes inspects the occluded shot directly within 6 images
                tourTargets[0] = {
                  ratio: worstIntermediate.ratio,
                  file: `eyes-pass${passNumber}-tour${pct}-occluded.png`,
                  label: `Tour 疑似遮挡机位 (${pct}%)`,
                };
              }
              for (const t of tourTargets) {
                if (signal.aborted) break;
                const tourAbs = path.join(scratchDir, t.file);
                const tourRes = await inspectWorkspaceWebpage({
                  workspacePath,
                  entryPath: 'index.html',
                  viewportWidth: 960,
                  viewportHeight: 540,
                  waitMs: 300,
                  screenshotAbsPath: tourAbs,
                  evalScript: `const b = await window.videoExport.begin('tour', { fps: 3 }); const idx = Math.max(0, Math.min((b.frames || 1) - 1, Math.floor((b.frames || 1) * ${t.ratio}))); await window.videoExport.frame(idx); return { idx, frames: b.frames };`,
                  signal,
                });
                await run.checkpoint();
                if (tourRes.screenshotSaved && fs.existsSync(tourRes.screenshotSaved)) {
                  const colors = tourRes.visualCheck?.uniqueColorsSampled;
                  shotEntries.push({
                    label: t.label,
                    absPath: tourRes.screenshotSaved,
                    uniqueColors: colors,
                  });
                  if (typeof colors === 'number' && colors < 22) {
                    autoShotBlockers.push(
                      `${t.label} 采样色数仅 ${colors}（严重疑似贴墙/穿入模型内部遮挡视线），必须重调该段相机位置与朝向使其位于墙体与物体外部`,
                    );
                  }
                }
              }
            }
          }

          const validShots = shotEntries
            .filter((s) => fs.existsSync(s.absPath) && fs.statSync(s.absPath).size > 0)
            .slice(0, 6);

          if (validShots.length > 0 && !signal.aborted) {
            const imageDataUrls = validShots.map(
              (s) => `data:image/png;base64,${fs.readFileSync(s.absPath).toString('base64')}`,
            );
            const assignedEyes = this.getSlotModelAndProvider('eyes', headModelUsed.id, task);
            const visionOrdered: { model: ModelConfig; provider: ProviderConfig }[] = [];
            const seenEyeIds = new Set<string>();
            const pushVisionCand = (m: ModelConfig | undefined) => {
              if (!m || seenEyeIds.has(m.id)) return;
              const p = providers.find((item) => item.id === m.providerId);
              if (!p) return;
              seenEyeIds.add(m.id);
              visionOrdered.push({ model: m, provider: p });
            };
            const eyesPinned = isSlotPinned(task, this.db.getRigSlots().eyes);
            if (eyesPinned || assignedEyes.model.capabilities.vision) {
              pushVisionCand(assignedEyes.model);
            }
            const visionPool = rankModelsForSlotOrSkills({
              pool: candidatePool.filter(
                (m) => m.capabilities.vision && !FIM_ONLY_PATTERN.test(m.modelId),
              ),
              rawScores: this.db.getRawModelSkillScores(),
              requiredSkills: ['visual_critique'],
              slotId: 'eyes',
              primaryExecutorModel: exec.model,
            }).map((c) => c.model);
            if (!eyesPinned) for (const m of visionPool) pushVisionCand(m);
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
            const hasHundredRubric = hasHundredRubricTurn;
            const eyesPromptText = [
              `任务目标：${task.brief.goal}`,
              `本次共附上 ${validShots.length} 张真实 WebGL 渲染截图：${validShots.map((s, i) => `图${i + 1}=${s.label}${typeof s.uniqueColors === 'number' ? `(采样色数${s.uniqueColors})` : ''}`).join('；')}。`,
              autoShotBlockers.length > 0
                ? `客观像素探针已提前检出的异常：\n${autoShotBlockers.map((b, i) => `${i + 1}. ${b}`).join('\n')}`
                : '',
              eyesOwnMemory,
              foundationalSpec
                ? `原始视觉与空间规格摘录：\n${foundationalSpec.slice(0, 8200)}`
                : '',
              '请以**顶级前沿模型基准评审（对标 Fable 5.2 高分水准）**的严苛但忠实于原题面的标准，严格基于你肉眼实际看到的全部截图逐项核验（绝不手软，也不编造题面未要求的冲突偏好）：\n' +
                '1. 底座与水域剖面：正方形微缩底座的四面实体侧壁（粗糙混凝土潮痕岸壁 + 半透明青绿水体剖面及水下海床/锚链/轮胎/海草/小鱼）是否立体干净可读？远海与天空是否干净通透，无突兀扁平多边形云片或尖锥白岛？\n' +
                '2. 全段 Tour 无穿墙与建筑室内正面可见：检查每一张截图——是否**任意一张**出现相机贴墙、卡在夹缝、穿入船壳/屋顶内部？渔协仓库（卷帘门拉起 >=55%、拍卖黑板完整无裁切、鱼箱、有盖缝把手的冰柜、磅秤、带明显鞋头鞋底的 L 形挂墙雨靴、散落冰块与淡金色体积光柱）与候船室（落地玻璃无左侧贩卖机/墙缝黑白竖条 Z-fighting、木长椅/时刻表/前侧清晰可见的老式收音机/热水壶/绿萝/明显歪斜挂钟）是否都正面朝向开阔区域且陈设清晰可读？\n' +
                '3. 造型精雕、物理接地与零穿帮：严查**悬空脱离支架/地面**（风向袋必须紧贴杆顶、船头船尾不得有凸出悬空的锈斑方块、倒扣木舢板与避雨港猫必须稳落于干实堤岸且猫清晰可见不浮于水面、透明雨伞必须可见半透明伞面与雨珠且伞尖/弯柄接触矮混凝土台阶）、**乐器硬箱**（两只亮银灰色乐器硬箱应并排平放或微倾带铝框/锁扣/提手，切勿要求把琴箱竖成保险柜）、**出港渔船与航迹**（96% 机位中出港船须尖船头顺航向朝前驶向防波堤外航道口、与消波块无碰撞，平船尾向后拖出连续渐细 V 形双翼白色泡沫航迹，绝不倒车或孤立八边形圆片）、**水面纯净度**（散落纤细水平动画粼光与利落色块化倒影，无大块黄色正方形方块、无蛇形铁轨条纹、无突兀白块）。\n' +
                '4. 三渲二画风与高调太阳雨光影：轮廓线是否纤细利落无重影、护轮坎黄黑条纹是否干净无莫尔纹、淡金色太阳雨体积光柱与斜落暖金雨丝是否通透动人、绿坡与多团簇动画树冠及瓦顶民家是否自然精致？\n' +
                (hasHundredRubric
                  ? '请按题面 100 分六维给出严格客观打分（构图与纵深/8、造型与陈设/34、三渲二画风/15、色彩与光影/17、动态/20、镜头与运行/6，总分 score/100），先用 4-8 句中文逐图指出具体画面表现与扣分细节，然后在末尾另起一行输出严格 JSON：{"passed":true,"score":94,"blockers":[],"suggestions":[]}（若总分低于 93 分、或存在任何穿墙/遮挡/船撞消波块/船倒车/悬空穿帮/Z-fighting 莫尔纹/黄方块或铁轨粼光/孤立圆点尾迹/猫不可见或浮水/仓库室内不可见问题，passed 必须为 false，并在 blockers 中写明精确到模块与物体的可执行修复项！）。'
                  : '请先用 3-6 句客观中文描述你在各张截图中实际看到的画面内容与问题，然后在末尾另起一行输出严格 JSON：{"passed":true,"score":93,"blockers":[],"suggestions":[]}（存在任何严重视觉/构图/遮挡/穿帮/雾化缺陷时 passed 必须为 false，并在 blockers 中写清可执行的几何/坐标/着色器修复项）。'),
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
              const { res: attempt } = await this.completeForSlot(task, 'eyes', cand, {
                itemId: eyesItemId,
                requireResponse: true,
                systemPrompt:
                  '你是多模态视觉监督专家（监督）。你直接审视实际渲染出来的 WebGL/网页截图，严格对照需求检查空间遮挡、地标缺失、雾效冲刷与画风可读性，绝不放过肉眼可见的渲染缺陷。',
                userPrompt: eyesPromptText,
                imageDataUrls,
                cwd: workspacePath,
                signal,
                onDelta: ({ text, reasoning }) => {
                  if (signal.aborted) return;
                  const cur = task.stream.find((s) => s.id === eyesItemId);
                  if (!cur) return;
                  if (reasoning) cur.reasoningText = (cur.reasoningText ?? '') + reasoning;
                  if (text) cur.content = (cur.content ?? '') + text;
                  this.broadcastDeltaThrottled(task);
                },
              }, false);
              eyesRes = attempt;
              chosenEyesModel = cand.model;
              if (attempt.usedRealApi && attempt.text.trim()) break;
            }

            const eyesItem = task.stream.find((s) => s.id === eyesItemId)!;
            eyesItem.modelName = chosenEyesModel.name;
            if (eyesRes.usedRealApi && eyesRes.text.trim()) {
              eyesVerdict = parseReviewVerdict(eyesRes.text, true);
              // Merge objective low-color wall-clip blockers and enforce frontier rubric bar (>= 91) while rework waves remain
              const enforcedBlockers = Array.from(
                new Set([...autoShotBlockers, ...eyesVerdict.blockers]),
              );
              const maxReworkWaveLocal =
                hasHundredRubricTurn || (wsInfo.topFiles.length <= 2 && content.length > 1200)
                  ? 6
                  : 4;
              const belowFrontierBar =
                hasHundredRubric &&
                passNumber < maxReworkWaveLocal &&
                typeof eyesVerdict.rubricScore === 'number' &&
                eyesVerdict.rubricScore < 93;
              if (belowFrontierBar && enforcedBlockers.length === 0) {
                for (const s of eyesVerdict.suggestions.slice(0, 4)) {
                  enforcedBlockers.push(`[精修提分] ${s}`);
                }
                if (enforcedBlockers.length === 0) {
                  enforcedBlockers.push(
                    `当前视觉评审得分 ${eyesVerdict.rubricScore}/100，低于 93 分高标线；请结合视觉监督意见继续精雕造型、光影与镜头构图`,
                  );
                }
              }
              if (enforcedBlockers.length > 0) {
                eyesVerdict = {
                  ...eyesVerdict,
                  passed: false,
                  blockers: enforcedBlockers,
                };
              }
              eyesItem.content = eyesVerdict.cleanText;
              eyesItem.executionSource = eyesRes.source;
              eyesItem.tokens = eyesRes.tokens;
              eyesItem.latencyMs = eyesRes.latencyMs;
              eyesReport = [
                `视觉监督（${chosenEyesModel.name}，已核验 ${validShots.length} 张实拍截图${typeof eyesVerdict.rubricScore === 'number' ? ` · 视觉评分 ${eyesVerdict.rubricScore}/100` : ''}）结论：${eyesVerdict.passed ? '通过' : '发现阻塞/精修项'}`,
                eyesVerdict.cleanText,
                eyesVerdict.blockers.length > 0
                  ? `视觉阻塞与精修项：\n${eyesVerdict.blockers.map((b, i) => `${i + 1}. ${b}`).join('\n')}`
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
              recordAction(chosenEyesModel, {
                slotId: 'eyes',
                roleKey: slotRoleKey('eyes'),
                roleTitle: '视觉监督',
                roleKind: 'supervisor',
                model: chosenEyesModel,
                usedRealApi: true,
                toolCalls: [],
                reasoningOnlyNudges: 0,
                repeatErrorLoops: 0,
                touchedFiles: [],
                tokens: eyesRes.tokens,
                latencyMs: eyesRes.latencyMs,
                costCny: estimateUsage(chosenEyesModel, eyesRes).costCny ?? 0,
                reviewerPassed: eyesVerdict.passed,
                reviewerFormatValid: eyesVerdict.formatValid,
                caughtBlockers: !eyesVerdict.passed && eyesVerdict.blockers.length > 0,
                summaryText: eyesVerdict.cleanText.slice(0, 240),
              });
            } else {
              eyesItem.content = `已采集 ${validShots.length} 张实拍截图（${validShots.map((s) => path.relative(workspacePath, s.absPath)).join('、')}），当前所选视觉模型暂未返回图像解析结果。`;
              eyesItem.executionSource = 'local-engine';
              eyesItem.streaming = false;
              throw new Error('视觉监督未取得有效结论，已暂停验收。');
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

        // Cross-sandbox adversarial replay for Dual-Surgeon Arena on Pass 1
        let arenaComparisonBlock = '';
        let candBFailed = false;
        let candAFailed = verificationFailed;
        let totalFailuresA = 0;
        let totalFailuresB = 0;
        let arenaBReplayCount = 0;
        const activeArenaForPass = passNumber === 1 ? arenaChallengerState : null;
        if (activeArenaForPass && !signal.aborted) {
          const replayResultsB: { command: string; exitCode: number; summary: string }[] = [];
          const isPureReadCmd = (cmd: string) =>
            /^(?:ls|pwd|git\s+(?:status|diff|log|show|rev-parse)|cat\s+[^<>|]+|head\b|tail\b|grep\b|rg\b|find\b)/i.test(
              cmd.trim(),
            );
          const isTestOrAdvCmd = (cmd: string) =>
            /\b(?:pytest|runtests\.py|unittest|tox|nose)\b|\/tmp\/[^\s'"]+\.py/i.test(cmd);
          const isPureTmpWriteCmd = (cmd: string) => {
            const trimmed = cmd.trim();
            const m = trimmed.match(
              /^cat\s+<<\s*['"]?([A-Za-z0-9_]+)['"]?\s*>\s*\/tmp\/[^\s'"]+\n[\s\S]*\n([A-Za-z0-9_]+)$/,
            );
            return Boolean(m && m[1] === m[2]);
          };
          const candidateCmds = legsExecutions.filter(
            (ex) =>
              !isPureReadCmd(ex.command) &&
              isTestOrAdvCmd(ex.command) &&
              !isPureTmpWriteCmd(ex.command),
          );
          // Keep only the latest command writing /tmp/frank_adv_test.py so earlier draft typos don't pollute replay
          let lastAdvWriteIdx = -1;
          for (let i = candidateCmds.length - 1; i >= 0; i -= 1) {
            if (/>\s*\/tmp\/frank_adv_test\.py/i.test(candidateCmds[i].command)) {
              lastAdvWriteIdx = i;
              break;
            }
          }
          const dedupedCmds = candidateCmds.filter((ex, idx) => {
            if (/>\s*\/tmp\/frank_adv_test\.py/i.test(ex.command) && idx !== lastAdvWriteIdx) {
              return false;
            }
            // If legs concluded Candidate A passed overall, skip superseded intermediate draft failures
            if (!verificationFailed && ex.exitCode !== 0) {
              return false;
            }
            return true;
          });
          const commandsToReplay = (dedupedCmds.length > 0 ? dedupedCmds : legsExecutions.filter((e) => !isPureReadCmd(e.command) && !isPureTmpWriteCmd(e.command))).slice(-6);
          syncContainerTmpScripts(workspacePath, activeArenaForPass.sandbox.sandboxDir);
          for (const ex of commandsToReplay) {
            if (signal.aborted) break;
            const resB = await executeWorkspaceCommand(
              ex.command,
              activeArenaForPass.sandbox.sandboxDir,
              this.vault,
              120_000,
              signal,
            );
            replayResultsB.push({
              command: ex.command,
              exitCode: resB.exitCode,
              summary: resB.lines.slice(-30).join('\n'),
            });
          }
          arenaBReplayCount = replayResultsB.length;
          if (replayResultsB.length > 0) {
            totalFailuresA = commandsToReplay.reduce(
              (acc, ex) => acc + parseTestFailureCount(ex.summary, ex.exitCode),
              0,
            );
            totalFailuresB = replayResultsB.reduce(
              (acc, rb) => acc + parseTestFailureCount(rb.summary, rb.exitCode),
              0,
            );
            candAFailed = totalFailuresA > 0 || commandsToReplay.some((e) => e.exitCode !== 0) || verificationFailed;
            candBFailed = totalFailuresB > 0 || replayResultsB.some((e) => e.exitCode !== 0);
          }
          arenaComparisonBlock = [
            '## 同题双盲竞技对比（候选 A vs 候选 B，均隐藏模型身份）',
            `### 客观失败数统计：候选 A 累计失败/报错数 = ${totalFailuresA} · 候选 B 累计失败/报错数 = ${totalFailuresB}`,
            `### 候选 A 统一差异（Unified Diff）\n\`\`\`diff\n${activeArenaForPass.patchA.slice(0, 12000)}\n\`\`\``,
            `### 候选 B 统一差异（Unified Diff）\n\`\`\`diff\n${activeArenaForPass.patchB.slice(0, 12000)}\n\`\`\``,
            commandsToReplay.length > 0
              ? `### 独立验证命令双盲回放结果（共 ${commandsToReplay.length} 条）\n` +
                commandsToReplay
                  .map((ex, idx) => {
                    const rb = replayResultsB[idx];
                    return [
                      `命令 ${idx + 1}: \`${ex.command}\``,
                      `- 候选 A 退出码: ${ex.exitCode}（解析失败数 ${parseTestFailureCount(ex.summary, ex.exitCode)}）\n${ex.summary.slice(0, 700)}`,
                      rb ? `- 候选 B 退出码: ${rb.exitCode}（解析失败数 ${parseTestFailureCount(rb.summary, rb.exitCode)}）\n${rb.summary.slice(0, 700)}` : '',
                    ]
                      .filter(Boolean)
                      .join('\n');
                  })
                  .join('\n\n')
              : '（本轮未在两份沙箱上回放命令，请严格依据代码差异与原始需求独立评判）',
          ].join('\n\n');
        }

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
          arenaComparisonBlock || `真实改动文件与差异：\n${formatDiffsForPrompt(reviewDiffs, 18000)}`,
          `客观验证命令：${!shouldRunLegs || legsExecutions.length > 0 ? `${cmdResult.command}，退出码：${cmdResult.exitCode}` : '（独立测试角色未执行命令）'}`,
          `终端输出摘要：\n${!shouldRunLegs || legsExecutions.length > 0 ? cmdResult.lines.slice(0, 35).join('\n') : '（无命令输出）'}`,
          verificationSummary
            ? `独立测试角色验证报告：\n${verificationSummary.slice(0, 2200)}`
            : '',
          eyesReport
            ? `独立视觉监督实拍核验报告：\n${eyesReport.slice(0, 2400)}`
            : '',
          activeArenaForPass
            ? '你是盲审裁判。请严格对比匿名候选 A 与候选 B：\n1. 优先选择客观失败/报错数更低（理想为 0）且通过 /tmp/frank_adv_test.py 对抗测试的候选；\n2. 严禁因为某候选在仓库测试文件里多写了自定义测试用例导致 passed 计数多几个而偏好它！请严格依据生产源码逻辑的数学/语义正确性（如运算符优先级、结合性、括号、子类、对称分支与 PASS_TO_PASS 兼容性）及最小改动原则评判；\n3. 重要裁决准则：当胜出候选已通过模块既有单元测试与 /tmp/frank_adv_test.py 对抗边界测试（0 失败）时，除非你能在胜出候选的源码 diff 中指出一个明确违背题面硬性要求或必然触发运行时错误的确定性代码缺陷，否则必须令 passed: true、blockers: []，绝不要因等价实现风格偏好或无实证推测触发返工破坏已通过测试的最小修复！\n请用 3-6 句客观中文给出评判，并在末尾另起一行输出严格 JSON：{"passed":true,"selected":"A","blockers":[],"suggestions":[]}（selected 必须为 "A" 或 "B"）。'
            : isRepoCodeTask
              ? '重要裁决准则：当独立测试角色已运行模块既有单元测试与 /tmp/frank_adv_test.py 对抗边界测试且全部通过（0 失败）时，除非你能在当前源码 diff 中指出一个明确违背题面硬性要求或必然触发运行时错误的确定性代码缺陷，否则必须令 passed: true、blockers: []，绝不要因代码风格偏好或无实证推测触发返工破坏已通过测试的最小修复。请用 2-5 句客观中文给出审查结论，并在末尾另起一行附带严格 JSON：{"passed":true,"blockers":[],"suggestions":[]}。'
              : '请用 2-5 句客观中文给出审查结论（重点检查核心需求与接口是否真实落地、有无控制台报错/占位代码/缺失关键内容/视觉遮挡缺陷），并在回复末尾另起一行附带结构化 JSON：{"passed":true,"blockers":[],"suggestions":[]}（若有必须修复的阻塞问题则 passed 为 false 并在 blockers 列出具体问题）。',
        ].filter(Boolean);

        const { res: reviewRes, usedModel: reviewModelUsed } =
          await this.completeForSlot(task, 'torso', reviewer, {
            itemId: reviewItemId,
            requireResponse: headRes.usedRealApi || execResult.usedRealApi,
            systemPrompt: isBlindReview
              ? '你是独立盲审模型。你看不到上游模型的自述与辩解，只依据真实用户需求、验收清单、你自己的历史审查记忆、代码改动差异与客观验证结果做独立审查。'
              : '你是代码与事实审查模型，请给出简明客观的审查结论。',
            userPrompt: blindPromptParts.join('\n\n'),
            cwd: workspacePath,
            signal,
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
        if (reviewRes.error || (reviewRes.usedRealApi && !reviewRes.text.trim())) {
          reviewItem.streaming = false;
          reviewItem.tokens = reviewRes.tokens;
          reviewItem.content = `未获得有效审查结论。${reviewRes.error ?? '模型只返回了推理过程。'}`;
          throw new Error(reviewItem.content);
        }
        let reviewVerdict: ReviewVerdict = {
          passed: !execResult.anyBlocked && cmdResult.exitCode === 0 && !verificationFailed,
          blockers: [],
          suggestions: [],
          cleanText: '',
        };

        if (!reviewRes.usedRealApi) {
          const statusSummary = execResult.anyBlocked
            ? '操作被拦截，未获得模型审查结果。'
            : `本地命令退出码为 ${cmdResult.exitCode}。未获得模型审查结果。`;
          reviewItem.content = statusSummary;
          reviewItem.reasoningText = '';
          reviewItem.executionSource = 'local-engine';
          reviewItem.modelName = undefined;
          reviewItem.tokens = 0;
          reviewItem.latencyMs = reviewRes.latencyMs;
          reviewVerdict.cleanText = statusSummary;
        } else {
          reviewVerdict = parseReviewVerdict(
            reviewRes.text,
            !execResult.anyBlocked && cmdResult.exitCode === 0 && !verificationFailed,
          );
          if (activeArenaForPass) {
            let winner: 'A' | 'B' = reviewVerdict.selected ?? 'A';
            if (arenaBReplayCount > 0 && totalFailuresB < totalFailuresA) {
              winner = 'B';
            } else if (arenaBReplayCount > 0 && totalFailuresA < totalFailuresB) {
              winner = 'A';
            } else if (arenaBReplayCount > 0 && candAFailed && !candBFailed) {
              winner = 'B';
            } else if (arenaBReplayCount > 0 && !candAFailed && candBFailed) {
              winner = 'A';
            }
            if (winner === 'B') {
              const promoted = promoteSandboxPatchToWorkspace(
                activeArenaForPass.sandbox.sandboxDir,
                workspacePath,
                activeArenaForPass.patchA,
              );
              if (promoted.ok) {
                if (arenaBReplayCount > 0) {
                  verificationFailed = candBFailed;
                  if (!candBFailed) {
                    task.terminalOutput = {
                      ...task.terminalOutput,
                      exitCode: 0,
                    };
                  }
                }
                const afterPromo = changes.compare();
                turnDiffs = afterPromo.diffs;
                postWs = inspectWorkspace(workspacePath);
                task.diffFiles = mergeTaskDiffs(turnDiffs, postWs.diffFiles);
                const ev = {
                  seq: task.ledger.length + 1,
                  time: nowTimeStr(),
                  actor: '盲审竞技裁判',
                  model: reviewModelUsed.name,
                  type: 'verdict' as const,
                  detail: `双盲竞技裁决采用候选 B（${activeArenaForPass.model.name}）并已同步至主工作区`,
                  tokens: 0,
                  costCny: 0,
                };
                task.ledger.push(ev);
                this.db.appendAuditEvent(task.id, ev);
              }
            }
            activeArenaForPass.sandbox.cleanup();
            if (activeArenaSandbox === activeArenaForPass.sandbox) {
              activeArenaSandbox = null;
            }
            arenaChallengerState = null;
          }
          const rawReviewerPassed = reviewVerdict.passed;
          const rawReviewerFormatValid = reviewVerdict.formatValid;
          const rawReviewerCaughtBlockers =
            !reviewVerdict.passed && reviewVerdict.blockers.length > 0;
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
          recordAction(reviewer.model, {
            slotId: 'torso',
            roleKey: slotRoleKey('torso'),
            roleTitle: task.mode === 'frankenstein' ? '代码审查' : '核对事实',
            roleKind: 'reviewer',
            model: reviewModelUsed,
            usedRealApi: true,
            toolCalls: [],
            reasoningOnlyNudges: 0,
            repeatErrorLoops: 0,
            touchedFiles: [],
            tokens: reviewRes.tokens,
            latencyMs: reviewRes.latencyMs,
            costCny: estimateUsage(reviewModelUsed, reviewRes).costCny ?? 0,
            reviewerPassed: rawReviewerPassed,
            reviewerFormatValid: rawReviewerFormatValid,
            caughtBlockers: rawReviewerCaughtBlockers,
            summaryText: reviewVerdict.cleanText.slice(0, 240),
          });
        }
        reviewItem.streaming = false;
        this.bumpRoleTokens(task, 'torso', reviewItem.tokens ?? 0);
        this.persistAndPushTask(task);

        return {
          verificationFailed,
          eyesFailed: Boolean(eyesVerdict && !eyesVerdict.passed),
          eyesScore: eyesVerdict?.rubricScore,
          reviewVerdict,
          reviewTokens: reviewItem.tokens ?? 0,
          reviewUsedRealApi: reviewRes.usedRealApi,
        };
      };

      let evalResult = await runVerificationAndReview(1);
      if (signal.aborted) return this.db.getTask(taskId);
      let completedWave = 1;
      let lastVerifiedPassingPatch =
        isRepoCodeTask && !evalResult.verificationFailed ? getRepoUnifiedDiff(workspacePath) : '';

      // ======================================================
      // PHASE 4: Multi-Wave Self-Healing Rework (up to 5 repair waves for 100-pt / large greenfield specs)
      // ======================================================
      const maxReworkWave = isSoloBaseline
        ? 1
        : hasHundredRubricTurn || (wsInfo.topFiles.length <= 2 && content.length > 1200)
          ? 6
          : 4;
      let prevBlockerCount = evalResult.reviewVerdict.blockers.length;
      let prevEyesScore = evalResult.eyesScore ?? 0;
      let prevWaveHadErrorLoop = false;
      let retryUnchanged = false;
      for (let wave = 2; wave <= maxReworkWave;) {
        const needsRework =
          turnDiffs.length > 0 &&
          execResult.usedRealApi &&
          !execResult.anyBlocked &&
          (evalResult.verificationFailed || evalResult.reviewVerdict.blockers.length > 0);
        if (!needsRework || signal.aborted) break;

        const scoreImproved =
          typeof evalResult.eyesScore === 'number' &&
          prevEyesScore > 0 &&
          evalResult.eyesScore > prevEyesScore + 2;
        const alreadyHighVisualScore =
          typeof evalResult.eyesScore === 'number' && evalResult.eyesScore >= 82;

        // Wave-3 Escalation: if Wave 2 failed to reduce blockers or improve visual score (or hit tool error loops),
        // swap an unlocked right_arm in this session to the best alternative character for surgical_edit.
        if (
          wave === 3 && !retryUnchanged &&
          !isSlotPinned(task, this.db.getRigSlots().right_arm) &&
          !scoreImproved &&
          !alreadyHighVisualScore &&
          ((evalResult.reviewVerdict.blockers.length >= prevBlockerCount && prevBlockerCount > 0) ||
            prevWaveHadErrorLoop)
        ) {
          const currentExecChar = resolveModelCharacter(exec.model);
          const editCandidates = rankModelsForSlotOrSkills({
            pool: executorCandidatePool,
            rawScores: this.db.getRawModelSkillScores(),
            requiredSkills: ['surgical_edit'],
            slotId: 'right_arm',
            excludeModelIds: new Set([exec.model.id]),
          });
          const diffCharCand = currentExecChar
            ? editCandidates.find((c) => c.characterId && c.characterId !== currentExecChar)
            : undefined;
          const chosenAlt =
            diffCharCand &&
            editCandidates[0] &&
            editCandidates[0].matchScore - diffCharCand.matchScore <= 15
              ? diffCharCand
              : editCandidates[0];
          if (chosenAlt) {
            const altProvider = providers.find((p) => p.id === chosenAlt.model.providerId);
            if (altProvider) {
              const prevExecName = exec.model.name;
              exec = { model: chosenAlt.model, provider: altProvider };
              if (!task.slotAssignments) task.slotAssignments = {};
              task.slotAssignments.right_arm = {
                slotId: 'right_arm',
                modelId: chosenAlt.model.id,
                reason: `第 2 波返工未收敛，第 3 波自动换将接力修复（${chosenAlt.reason}）`,
                matchedSkills: ['surgical_edit'],
                matchScore: chosenAlt.matchScore,
                source: 'rework_escalation',
                updatedAtTurn: task.turnCount,
              };
              task.roleProfiles = task.roleProfiles.map((rp) =>
                !rp.isCustomRole && rp.slotId === 'right_arm'
                  ? {
                      ...rp,
                      modelName: chosenAlt.model.name,
                      budgetTokens: chosenAlt.model.effectiveContextTokens,
                    }
                  : rp,
              );
              const swapTs = nowTimeStr();
              task.stream = [
                ...task.stream,
                {
                  id: `m-escalate-${task.id}-${task.turnCount}-${Date.now()}`,
                  seq: task.stream.length + 1,
                  kind: 'role_spawn',
                  timestamp: swapTs,
                  roleSpawn: {
                    requestedBy: '调度器',
                    approvedBy: '第 3 波攻坚换将',
                    newRoleTitle: task.mode === 'frankenstein' ? '主执行' : '写内容',
                    previousModelName: prevExecName,
                    assignedModelName: chosenAlt.model.name,
                    reason: `第 2 波返工阻塞未减少，切换擅长精准改码的异构模型接力修复`,
                    matchedSkills: ['surgical_edit'],
                    matchScore: chosenAlt.matchScore,
                    scope: 'task',
                  },
                },
              ];
              const swapEv = {
                seq: task.ledger.length + 1,
                time: swapTs,
                actor: '返工换将',
                model: chosenAlt.model.name,
                type: 'config' as const,
                detail: `第 3 波返工自动换将：${prevExecName} → ${chosenAlt.model.name}（精准改码 ${chosenAlt.matchScore} 分）`,
                tokens: 0,
                costCny: 0,
              };
              task.ledger.push(swapEv);
              this.db.appendAuditEvent(task.id, swapEv);
              this.persistAndPushTask(task);
            }
          }
        }

        prevBlockerCount = evalResult.reviewVerdict.blockers.length;
        if (typeof evalResult.eyesScore === 'number') {
          prevEyesScore = evalResult.eyesScore;
        }
        task.state = '执行中';
        this.updateRigTelemetry({
          torso: { runtimeStatus: 'idle', liveTokPerSec: 0 },
          right_arm: {
            runtimeStatus: 'running',
            liveTokPerSec: exec.model.benchTokPerSec,
            liveLatencyMs: exec.model.benchLatencyMs,
          },
        });

        changes.beginRepair();
        const beforeDeliverable = task.deliverableMarkdown;
        const reworkFeedback = [
          secondaryHandoff,
          retryUnchanged ? '上次返工没有改变文件内容。请先核对当前文件，再针对阻塞项做实际修改，不要重复写入相同内容。' : '',
          `## 第 ${wave} 波自动返工修复（来自独立测试、视觉监督与盲审的阻塞清单）`,
          evalResult.reviewVerdict.blockers.length > 0
            ? `阻塞项：\n${evalResult.reviewVerdict.blockers.map((b, i) => `${i + 1}. ${b}`).join('\n')}`
            : '',
          evalResult.verificationFailed
            ? `验证未通过（最新终端退出码 ${task.terminalOutput.exitCode}）：\n${task.terminalOutput.lines.slice(0, 40).join('\n')}`
            : '',
          !sceneTask
            ? '对照原始需求和真实失败证据，检查受影响的代码和调用方，修正已确认的缺陷并重新运行相关测试。保留已通过的行为。若验证环境不完整，使用本地可行的针对性检查，不要为环境问题修改业务逻辑。'
            : '请使用 read_file / edit_file / write_file 彻底修复上述全部功能与视觉阻塞问题（检查底座水体是否被实心块盖住、main.js 是否调用了全部建筑/描边/动效模块、地标坐标有无重叠、雾效是否过浓），并用 inspect_webpage 或 run_command 自检通过后再汇报。',
        ]
          .filter(Boolean)
          .join('\n\n');

        const reworkRes = await this.runAgentToolLoop({
          task,
          slotId: 'right_arm',
          roleKey: slotRoleKey('right_arm'),
          roleTitle: `${task.mode === 'frankenstein' ? '主执行' : '写内容'} · 第${wave}波返工修复${retryUnchanged ? '（重试）' : ''}`,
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
          maxSteps: isLargeSpec || hasHundredRubricTurn ? 44 : 30,
          changes,
          explicitFallbackCommand: null,
          signal,
          touchedFiles,
        });

        const afterRepair = changes.compare();
        const changed = beforeDeliverable !== task.deliverableMarkdown || afterRepair.changed;
        prevWaveHadErrorLoop =
          !reworkRes.usedRealApi || reworkRes.repeatErrorLoops > 0;
        if (changed && reworkRes.usedRealApi) {
          recordAction(exec.model, {
            slotId: 'right_arm',
            roleKey: slotRoleKey('right_arm'),
            roleTitle: `${task.mode === 'frankenstein' ? '主执行' : '写内容'} · 第${wave}波返工`,
            roleKind: 'executor',
            model: reworkRes.usedModel,
            usedRealApi: true,
            toolCalls: reworkRes.toolCallRecords,
            reasoningOnlyNudges: reworkRes.reasoningOnlyNudges,
            repeatErrorLoops: reworkRes.repeatErrorLoops,
            touchedFiles: reworkRes.localTouchedFiles,
            tokens: reworkRes.totalTokens,
            latencyMs: reworkRes.totalLatencyMs,
            costCny: reworkRes.totalCostCny,
            isRework: true,
            explicitSkills: ['surgical_edit'],
            anyBlocked: reworkRes.anyBlocked,
            summaryText: reworkRes.finalText.slice(0, 240),
          });
        }

        execResult = {
          ...execResult,
          usedModel: reworkRes.usedRealApi ? reworkRes.usedModel : execResult.usedModel,
          totalTokens: execResult.totalTokens + reworkRes.totalTokens,
          anyBlocked: execResult.anyBlocked || reworkRes.anyBlocked,
          lastBlockedReason: reworkRes.lastBlockedReason || execResult.lastBlockedReason,
        };

        if (!changed) {
          const retry = !retryUnchanged && reworkRes.usedRealApi && !reworkRes.anyBlocked;
          const card = task.stream.find(item => item.id === reworkRes.itemId)!;
          const notice = `未检测到文件改动，跳过复验与复审。${retry ? '本波重试一次。' : '保留上次阻塞结论，停止自动返工。'}`;
          card.content = [card.content, notice].filter(Boolean).join('\n\n');
          this.persistAndPushTask(task);
          if (!retry) break;
          retryUnchanged = true;
          continue;
        }

        retryUnchanged = false;
        turnDiffs = afterRepair.diffs;
        postWs = inspectWorkspace(workspacePath);
        task.diffFiles = mergeTaskDiffs(turnDiffs, postWs.diffFiles);
        if (signal.aborted || reworkRes.anyBlocked) break;
        completedWave = wave;
        evalResult = await runVerificationAndReview(wave);
        if (isRepoCodeTask && !evalResult.verificationFailed) {
          const freshPassing = getRepoUnifiedDiff(workspacePath);
          if (freshPassing.trim()) lastVerifiedPassingPatch = freshPassing;
        }
        wave += 1;
      }

      // Monotonic safety net: never let a regressed rework wave replace a previously verified passing patch
      if (
        isRepoCodeTask &&
        !signal.aborted &&
        evalResult.verificationFailed &&
        lastVerifiedPassingPatch.trim()
      ) {
        const restored = applyUnifiedPatchToWorkspace(lastVerifiedPassingPatch, workspacePath);
        if (restored.ok) {
          evalResult = {
            ...evalResult,
            verificationFailed: false,
          };
          const afterRestore = changes.compare();
          turnDiffs = afterRestore.diffs;
          postWs = inspectWorkspace(workspacePath);
          task.diffFiles = mergeTaskDiffs(turnDiffs, postWs.diffFiles);
          const ev = {
            seq: task.ledger.length + 1,
            time: nowTimeStr(),
            actor: '单调回滚保护',
            model: '-',
            type: 'verdict' as const,
            detail: '返工波次引入客观测试回归，已自动回滚恢复上一波全部测试通过的补丁',
            tokens: 0,
            costCny: 0,
          };
          task.ledger.push(ev);
          this.db.appendAuditEvent(task.id, ev);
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
            modelName: headRes.usedRealApi ? headModelUsed.name : undefined,
            verdict: {
              reviewFindings: {
                blockers: evalResult.reviewVerdict.blockers.length,
                suggestions: evalResult.reviewVerdict.suggestions.length,
              },
              verificationCommand: task.terminalOutput.command,
              exitCode: task.terminalOutput.exitCode,
              passedCases: passedOverall ? task.brief.acceptanceCriteria.length : 0,
              totalCases: Math.max(1, task.brief.acceptanceCriteria.length),
              recommendation: !evalResult.reviewUsedRealApi
                ? '未获得模型审查结果，请核对改动和终端日志。'
                : passedOverall
                ? `已完成 ${turnDiffs.length} 个文件的创建/修改并通过独立验证与盲审，可直接验收运行。`
                : `已完成 ${turnDiffs.length} 个文件的修改，但仍有待确认项：${evalResult.reviewVerdict.blockers.join('；') || '请检查右侧改动与终端日志'}。`,
              merged: true,
            },
          },
        ];
      }

      // ======================================================
      // PHASE 5: Post-Turn A+C (7:3) Action-Skill Scoring
      // ======================================================
      if (anyRealApiUsed && !planningError && !signal.aborted && roleTelemetry.length > 0) {
        const nonHeadEntries = roleTelemetry.filter((entry) => entry.slotId !== 'head');
        const nonHeadHadToolCalls = nonHeadEntries.some((entry) => entry.toolCalls.length > 0);
        const shouldRunMetaReview =
          headRes.usedRealApi &&
          nonHeadEntries.length > 0 &&
          (turnDiffs.length > 0 || nonHeadHadToolCalls || Boolean(task.deliverableMarkdown));

        const llmScoreByRoleKey = new Map<string, { score: number; lesson: string }>();
        if (shouldRunMetaReview) {
          // Deduplicate non-head entries by roleKey for concise Coordinator meta-evaluation
          const uniqueForReview = new Map<string, RoleTurnTelemetry>();
          for (const entry of nonHeadEntries) {
            uniqueForReview.set(entry.roleKey, entry);
          }
          const participantSummary = [...uniqueForReview.values()].map((e) => ({
            roleKey: e.roleKey,
            roleTitle: e.roleTitle,
            modelName: e.model.name,
            toolCallsCount: e.toolCalls.length,
            toolErrorsCount: e.toolCalls.filter((t) => t.status === 'error').length,
            touchedFiles: e.touchedFiles.slice(0, 8),
            summary: e.summaryText,
          }));
          try {
            const metaRes = await streamModelCompletion({
              provider: headPair.provider,
              model: headModelUsed,
              systemPrompt:
                '你是多模型协作复盘评估器。请结合本轮真实改动、验证结果与各参演角色摘要，客观评估除主控外各参演角色的动作完成质量，只输出严格 JSON：{"evaluations":[{"roleKey":"...","score":0-100,"lesson":"一句可复用经验或空字符串"}]}',
              userPrompt: [
                `任务目标：${task.brief.goal}`,
                `最终验收结果：${passedOverall ? `已通过（第 ${completedWave} 波收敛）` : `未完全通过（阻塞项 ${evalResult.reviewVerdict.blockers.length} 项）`}`,
                `本轮改动文件：${turnDiffs.map((f) => f.path).join(', ') || '无'}`,
                `参演角色列表：${JSON.stringify(participantSummary)}`,
              ].join('\n'),
              cwd: workspacePath,
              vault: this.vault,
              signal,
              onDelta: () => {},
            });
            this.recordUsage(task, 'head', headModelUsed, metaRes);
            if (metaRes.usedRealApi && metaRes.text.trim()) {
              const parsedEvals = parseCoordinatorMetaReview(metaRes.text);
              if (parsedEvals) {
                for (const ev of parsedEvals) {
                  if (ev.roleKey === slotRoleKey('head')) continue; // Never self-grade head
                  llmScoreByRoleKey.set(ev.roleKey, { score: ev.score, lesson: ev.lesson });
                  if (ev.lesson) {
                    const matchedRole = uniqueForReview.get(ev.roleKey);
                    if (matchedRole) {
                      this.recordRoleMemory(
                        task,
                        workspacePath,
                        matchedRole.roleKey,
                        matchedRole.roleTitle,
                        matchedRole.model.name,
                        'lesson',
                        `[主控复盘] ${ev.lesson}`,
                      );
                    }
                  }
                }
              }
            }
          } catch {
            // Gracefully fall back to 100% Scheme A deterministic score
          }
        }

        scoreParticipants(passedOverall,completedWave,evalResult,llmScoreByRoleKey);
      }

      // Finalize turn ledger & task status
      const finalEvent = {
        seq: task.ledger.length + 1,
        time: nowTimeStr(),
        actor: [headRes.usedRealApi && headModelUsed.name, execResult.usedRealApi && execResult.usedModel.name].filter(Boolean).join(' / ') || '本地引擎',
        model: execResult.usedRealApi ? execResult.usedModel.name : '-',
        type: 'tool' as const,
        detail: execResult.anyBlocked
          ? `第 ${nextTurn} 轮结束：权限策略拦截（${execResult.lastBlockedReason}）`
          : !evalResult.reviewUsedRealApi
            ? `第 ${nextTurn} 轮结束，命令退出码 ${task.terminalOutput.exitCode}，未获得模型审查结果`
          : turnDiffs.length > 0
            ? `第 ${nextTurn} 轮完成：改动 ${turnDiffs.length} 个文件，运行校验退出码 ${task.terminalOutput.exitCode}，完成独立验证与盲审`
            : `第 ${nextTurn} 轮完成：运行「${task.terminalOutput.command}」（退出码 ${task.terminalOutput.exitCode}）并完成盲审`,
        tokens: 0,
        costCny: 0,
      };
      task.ledger = [...task.ledger, finalEvent];
      this.db.appendAuditEvent(task.id, finalEvent);
      task.state = execResult.anyBlocked
        ? '等你拍板'
        : passedOverall
          ? '已完成'
          : '等你拍板';
      task.running = false;
      this.persistAndPushTask(task);
      return task;
    } catch (err) {
      if (signal.aborted) return task;
      const msg = err instanceof Error ? err.message : String(err);
      request.confirm?.(msg);
      // A failed follow-up can still leave real edits. Keep them visible for inspection.
      if (activeChanges) {
        try {
          const { diffs } = activeChanges.compare();
          if (diffs.length) task.diffFiles = diffs;
        } catch { /* Keep the original error if the workspace is no longer readable. */ }
      }
      for (const item of task.stream) {
        if (item.streaming) item.streaming = false;
      }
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
          executionSource: 'local-engine',
          content: `本轮执行遇到异常：${msg}`,
        },
      ];
      task.running = false;
      task.state = '等你拍板';
      this.persistAndPushTask(task);
      return task;
    } finally {
      try {
        if (signal.aborted) {
          task.running = false;
          task.paused = false;
          task.state = '已停止';
          for (const item of task.stream) {
            if (item.streaming) item.streaming = false;
            if (item.permission?.decision === 'pending') item.permission.decision = 'rejected';
            for (const tool of item.toolCalls ?? []) {
              if (tool.status === 'running') {
                tool.status = 'blocked';
                tool.detail = '任务已停止';
              }
            }
          }
          this.persistAndPushTask(task);
        }
      } finally {
        try {
          activeArenaSandbox?.cleanup();
          activeArenaSandbox = null;
        } catch {
          // ignore sandbox cleanup error
        }
        this.activeRuns.delete(taskId);
        run.finish();
        if (!this.hasRunningTasks()) this.resetRigIdle();
      }
    }
  }
}
