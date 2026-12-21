import {createExecutor,type ExecutionInput,type NativeExecutor,type ExecutorRegistration} from './executors';
import { freeModel, freeRig } from './freeChannel';
import { freeGatewayId, freeUpstream } from '../src/services/workbuddy';
import { configuredVerifier } from './containerVerifier';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { isChatModel, isDirectDeepSeek, providerReady } from '../src/data/availableModels';
import { ANATOMICAL_SLOTS, DIRECT_FLASH_ID } from '../src/data/anatomicalSlots';
import type {
    AnatomicalSlotId, ModelConfig, ProviderConfig,
    RigSlotAssignment, TaskRecord
} from '../src/types/domain';
import {
    requiredSkillsFor
} from './scoring';
import type { FrankensteinDatabase } from './db';
import { ModelQueue } from './modelQueue';
import { TaskRun } from './taskRun';
import type { SecretVault } from './keychain';
import {
    type PermissionPromptInput
} from './tools';

import { nowTimeStr, summarizeSpecForGoal, sleep, PLACEHOLDER_GOALS, rankModelsForPrompt, type PermissionResolution } from './routing';
import { recordUsage, completeForSlot } from './modelCalls';
import { runAgentToolLoop } from './execution';
import { applySlotAssignmentList, registerCustomRole } from './assignments';
import { buildSessionContext } from './roleContext';
import { loadTaskRoleMemories, recordRoleMemory, formatRoleMemoryForPrompt, recallRoleMemoriesForTool, ensureRoleProfiles, bumpRoleTokens } from './roleContext';

export interface EngineOptions {
  profile?: import('../src/types/runtime').RunProfile;
  executor?:ExecutorRegistration;
  channel?: 'hy4-free' | 'offline';
  transport?: typeof fetch;
}

export class AgentRuntime {
  private liveRig?: Record<AnatomicalSlotId,RigSlotAssignment>;
  getRigSlots() {
    if(this.engineOptions.channel!=='hy4-free') return this.db.getRigSlots();
    return structuredClone(this.liveRig ??= freeRig());
  }

  saveRigTelemetry(slots:Record<AnatomicalSlotId,RigSlotAssignment>) {
    if(this.engineOptions.channel==='hy4-free') this.liveRig=slots;
    else this.db.saveRigSlots(slots);
  }

  requireModelIdentity = false;
  readonly allowCandidateNetwork: boolean = true;
  public readonly events = new EventEmitter();
  readonly modelQueue = new ModelQueue();
  readonly activeRuns = new Map<string, TaskRun>();
  readonly pendingPermissions = new Map<
    string,
    { resolve: (res: PermissionResolution) => void; approvalKey: string }
  >();
  readonly taskApprovedCommands = new Map<string, Set<string>>();
  lastDeltaBroadcastAt = 0;

  constructor(
    readonly db: FrankensteinDatabase,
    readonly vault: SecretVault,
    readonly isolatedCommand: import('./tools').IsolatedCommand | undefined = configuredVerifier(vault),
    /** Trusted host registration, scoped to a task. No workspace or model supplied scoring code. */
    readonly competitionObjective?: (task: TaskRecord) => import('./competitionObjective').CompetitionObjective | undefined,
    readonly engineOptions: EngineOptions = {},
  ) {
    this.requireModelIdentity = !!engineOptions.channel;
    this.db.runs.subscribe(event => this.broadcast('run_event', event));
  }

  public isTaskRunning(taskId: string): boolean {
    return this.activeRuns.has(taskId);
  }

  public hasRunningTasks(): boolean {
    return this.activeRuns.size > 0;
  }

  broadcast(type: string, payload: unknown): void {
    this.events.emit('sse', { type, payload });
  }

  broadcastDeltaThrottled(task: TaskRecord): void {
    const now = Date.now();
    if (now - this.lastDeltaBroadcastAt < 120) return;
    this.lastDeltaBroadcastAt = now;
    this.broadcast('task_updated', task);
  }

  updateRigTelemetry(
    updates: Partial<Record<AnatomicalSlotId, Partial<RigSlotAssignment>>>,
  ): void {
    const current = this.getRigSlots();
    const next = { ...current };
    for (const [slotId, patch] of Object.entries(updates) as [
      AnatomicalSlotId,
      Partial<RigSlotAssignment>,
    ][]) {
      if (next[slotId]) {
        next[slotId] = { ...next[slotId], ...patch };
      }
    }
    this.saveRigTelemetry(next);
    this.broadcast('rig_telemetry', next);
  }

  resetRigIdle(): void {
    const current = this.getRigSlots();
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
    this.saveRigTelemetry(next);
    this.broadcast('rig_telemetry', next);
  }

  persistAndPushTask(task: TaskRecord): void {
    this.db.saveTask(task);
    this.lastDeltaBroadcastAt = Date.now();
    this.broadcast('task_updated', task);
  }

  loadTaskRoleMemories = loadTaskRoleMemories;
  recordRoleMemory = recordRoleMemory;
  formatRoleMemoryForPrompt = formatRoleMemoryForPrompt;
  recallRoleMemoriesForTool = recallRoleMemoriesForTool;
  ensureRoleProfiles = ensureRoleProfiles;
  bumpRoleTokens = bumpRoleTokens;

  async streamTextChunks(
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
        if (stepDelay > 0) {
          await sleep(stepDelay, signal);
          await this.activeRuns.get(task.id)!.checkpoint();
        }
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
      if (stepDelay > 0) {
        await sleep(stepDelay, signal);
        await this.activeRuns.get(task.id)!.checkpoint();
      }
    }
  }

  projectStrategy(project: string, models: ModelConfig[]) {
    return this.db.strategies.select(project, models);
  }

  getConnectedModels(): ModelConfig[] {
    const free=this.engineOptions.channel==='hy4-free';
    const models = this.db.getModels().filter(m=>!free||m.id===freeModel);
    const connectedProviders = new Set(
      this.db
        .getProviders()
        .filter(p=>!free||p.id===freeGatewayId)
        .filter(
          (provider) =>
            provider.protocol !== 'local-cli' &&
            providerReady({ ...provider, hasSecret: Boolean(this.vault.getSecret(provider.apiKeyRef)) }),
        )
        .map((provider) => provider.id),
    );
    return models.filter(m => connectedProviders.has(m.providerId) && isChatModel(m));
  }

  routingScores(task?: TaskRecord) {
    const board = task?.runtime;
    if (board && ((board.strategyProfile?.settings.recall ?? 'normal') !== 'normal' ||
        !task.workspacePath || !this.db.knowledge.enabled(task.workspacePath))) return {};
    return this.db.getRawModelSkillScores(board ? task?.workspacePath : undefined);
  }

  getSlotModelAndProvider(
    slotId: AnatomicalSlotId,
    fallbackModelId?: string,
    task?: TaskRecord,
  ): { model: ModelConfig; provider: ProviderConfig } {
    const models = this.db.getModels().filter(isChatModel);
    const providers = this.db.getProviders();
    const rigSlots = this.getRigSlots();
    const slotCfg = rigSlots[slotId];
    const explicitId = slotCfg?.modelId;
    const sessionOverrideId = task?.slotAssignments?.[slotId]?.modelId;

    const resolvePair = (id: string | null | undefined) => {
      if (!id) return null;
      const model = models.find((m) => m.id === id);
      const provider = model && providers.find((p) => p.id === model.providerId);
      if (id === DIRECT_FLASH_ID &&
          (!provider || !isDirectDeepSeek(provider) || provider.status === 'error' ||
           model?.modelId !== 'deepseek-flash' || (task && !this.vault.getSecret(provider.apiKeyRef)))) {
        throw new Error('默认分工需要 DeepSeek Flash 独立渠道，请检查服务商和模型目录。');
      }
      if (!model || !provider) return null;
      return { model, provider };
    };

    if(this.engineOptions.channel==='hy4-free') {
      const free=resolvePair(freeModel);
      if(!free||free.provider.id!==freeGatewayId||free.model.modelId!==freeUpstream||
          free.provider.protocol!=='openai-compatible'||free.provider.status==='error')
        throw new Error('HY4 Flash 免费版不可用，已停用备用模型');
      return free;
    }
    const fallbackPair = resolvePair(fallbackModelId);
    // A session's coordinator takes precedence over the shared rig.
    if (slotId === 'head' && fallbackPair) return fallbackPair;

    if (slotCfg?.locked || task?.slotAssignments?.[slotId]?.source === 'user') {
      const pinned = resolvePair(slotCfg.locked ? explicitId : sessionOverrideId);
      if (!pinned) throw new Error(`${slotId} 已锁定的模型不可用，请重新指定模型或解锁。`);
      return pinned;
    }

    // Per-conversation slot assignment takes precedence over unlocked global defaults.
    const sessionPair = resolvePair(sessionOverrideId);
    if (sessionPair) return sessionPair;

    const explicitPair = resolvePair(explicitId);
    if (explicitPair) return explicitPair;

    if (
      fallbackPair &&
      (fallbackPair.provider.protocol === 'local-cli' ||
        Boolean(this.vault.getSecret(fallbackPair.provider.apiKeyRef)))
    ) {
      return fallbackPair;
    }

    const connected = rankModelsForPrompt(
      this.getConnectedModels(),
      this.routingScores(task),
      requiredSkillsFor(task, slotId),
    );
    if (connected.length > 0) {
      const best = resolvePair(connected[0].id);
      if (best) return best;
    }

    if (fallbackPair) return fallbackPair;
    const model = models[0];
    const provider = providers.find((p) => p.id === model.providerId) ?? providers[0];
    return { model, provider };
  }

  getBackupModelAndProvider(
    slotId: AnatomicalSlotId,
    excludeModelId: string,
  ): { model: ModelConfig; provider: ProviderConfig } | null {
    const rigSlots = this.getRigSlots();
    const backupId = rigSlots[slotId]?.backupModelId;
    if (!backupId || backupId === excludeModelId) return null;
    const models = this.db.getModels();
    const providers = this.db.getProviders();
    const model = models.find((m) => m.id === backupId);
    if (!model) return null;
    const provider = providers.find((p) => p.id === model.providerId);
    if (!provider) return null;
    if (slotId === 'left_arm' && provider.protocol === 'local-cli') return null;
    if (provider.protocol !== 'local-cli' && !this.vault.getSecret(provider.apiKeyRef)) {
      return null;
    }
    return { model, provider };
  }

  recordUsage = recordUsage;
  completeForSlot = completeForSlot;

  buildSessionContext = buildSessionContext;

  applySlotAssignmentList = applySlotAssignmentList;
  registerCustomRole = registerCustomRole;

  async requestInteractivePermission(
    task: TaskRecord,
    roleTitle: string,
    modelName: string,
    input: PermissionPromptInput,
    signal: AbortSignal,
  ): Promise<boolean> {
    signal.throwIfAborted();
    const prevState = task.state;
    const permItemId = 'm-perm-' + randomUUID();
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
    const run = this.activeRuns.get(task.id)!;
    // Historical replay may still carry a fresh RunBoard after a workspace
    // switch, but its one-turn flow never advances that board. Only the
    // confirmed workflow owns run-state transitions for permission waits.
    const managed = task.workflowVersion === 2 && !!task.runtime;
    if (managed && !run.waitingForPermission)
      this.db.runs.record(task, 'PermissionRequested', roleTitle + ' 等待授权', { next: 'AwaitingPermission' });
    run.waitingForPermission = true;
    let resolution: PermissionResolution;
    let abort: () => void;
    try {
      resolution = await new Promise<PermissionResolution>((resolve, reject) => {
        abort = () => reject(new Error('权限请求已取消或超时'));
        this.pendingPermissions.set(permItemId, { resolve, approvalKey: input.approvalKey });
        signal.addEventListener('abort', abort, { once: true });
        this.persistAndPushTask(task);
        if (signal.aborted) abort();
      });
    } finally {
      signal.removeEventListener('abort', abort!);
      this.pendingPermissions.delete(permItemId);
      const item = task.stream.find(i => i.id===permItemId);
      if (item?.permission?.decision==='pending') {
        item.permission.decision='rejected';
        item.content='请求已取消或超时';
      }
      run.waitingForPermission = task.stream.some(i=>i.permission?.decision==='pending' && this.pendingPermissions.has(i.id));
      if (!run.controller.signal.aborted) {
        await run.checkpoint();
        if (!run.waitingForPermission) {
          if (managed && task.runtime?.state === 'AwaitingPermission')
            this.db.runs.record(task, 'StateChanged', '权限请求已结束', { next: task.runtime.permissionState });
          else if (!managed) task.state = prevState;
        }
        this.persistAndPushTask(task);
      }
    }
    signal.throwIfAborted();
    return resolution.decision === 'approved';
  }

  readonly executors=new Map<string,NativeExecutor>();
  runAgentToolLoop(input:ExecutionInput){
    if(!input.candidate||!input.operation||!input.task.runtime||input.roleKind!=='executor')
      return runAgentToolLoop.call(this,input);
    return createExecutor(this,input).start();
  }

  public async pauseTaskRun(taskId: string): Promise<boolean> {
    return this.activeRuns.get(taskId)?.requestPause() ?? false;
  }

  public resumeTaskRun(taskId: string): boolean {
    return this.activeRuns.get(taskId)?.resume() ?? false;
  }

  public async abortTaskRun(taskId: string): Promise<boolean> {
    return this.activeRuns.get(taskId)?.stop() ?? false;
  }

  // Grants are kept in run memory only. Policy rules are stored globally (no
  // project key), so persisting a prompt approval as a rule would silently
  // auto-approve it in every other project. The set is cleared when the run
  // ends, and execution passes it as both command and resource approvals.
  private grantRunScopedApproval(task: TaskRecord, key: string) {
    // The tool supplies the approval key separately from the translated card.
    // Derive file aliases only from the read:/write: resource namespace.
    if (!key.trim()) return;
    const set = this.taskApprovedCommands.get(task.id) ?? new Set<string>();
    set.add(key);
    if (key.startsWith('write:') || key.startsWith('read:')) {
      const prefix = key.slice(0, key.indexOf(':') + 1);
      const raw = key.slice(prefix.length);
      if (raw && task.workspacePath) {
        const absolute = path.resolve(task.workspacePath, raw);
        const relative = path.relative(task.workspacePath, absolute);
        const outside = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
        set.add(prefix + (outside ? absolute : relative || '.'));
      }
    }
    this.taskApprovedCommands.set(task.id, set);
  }

  public resolvePendingPermission(
    taskId: string,
    itemId: string,
    decision: 'approved' | 'rejected',
    scope: 'once' | 'task' | 'whitelist',
  ): TaskRecord | null {
    if (!['approved','rejected'].includes(decision) || !['once','task','whitelist'].includes(scope)) return null;
    const run=this.activeRuns.get(taskId);
    if (!run || run.controller.signal.aborted) return null;
    const task=run.task;

    const targetItem = task.stream.find((s) => s.id === itemId);
    const pending = this.pendingPermissions.get(itemId);
    if (targetItem?.permission?.decision !== 'pending' || !pending) return null;
    const cmd = targetItem.permission.commandOrResource;

    const scopeLabel = scope === 'once' ? '仅这一次'
      : scope === 'task' ? '当前任务内'
      : '当前运行内（不写入跨项目白名单）';
    const ev = {
      seq: task.ledger.length + 1,
      time: nowTimeStr(),
      actor: '用户',
      model: '-',
      type: 'policy' as const,
      detail: `${decision === 'approved' ? '允许运行' : '拒绝运行'}「${cmd}」（范围：${scopeLabel}）`,
      tokens: 0,
      costCny: 0,
    };
    const permission = targetItem.permission;
    const commit = () => {
      this.db.appendAuditEvent(task.id,ev);
      targetItem.permission = { ...permission, decision, scope };
      task.ledger = [...task.ledger, ev];
    };
    if (task.runtime && task.workflowVersion===2) {
      this.db.runs.record(task,'PermissionResolved',
        (decision==='approved'?'用户已允许':'用户已拒绝') + ' · ' + scopeLabel,
        { key:'permission/'+itemId, commit });
    } else commit();

    // Only a durable, run-scoped decision grants access. The waiting tool
    // still has to pass the pause and cancellation checks before using it.
    if (decision === 'approved' && (scope === 'task' || scope === 'whitelist'))
      this.grantRunScopedApproval(task, pending.approvalKey);
    this.pendingPermissions.delete(itemId);
    pending.resolve({ decision, scope });
    this.persistAndPushTask(task);
    return task;
  }

  public summarizeTask(taskId: string) {
    const task = this.db.getTask(taskId);
    if (!task) return { error: '找不到该会话', status: 404 };
    if (task.running || this.isTaskRunning(taskId)) {
      return { error: '请等待当前轮次结束后再生成摘要', status: 409 };
    }
    const firstRequest = task.stream.find(item => item.seq >= (task.projectStartSeq ?? 0) && item.kind === 'user' && item.content?.trim())?.content;
    if (!firstRequest) return { error: '会话中还没有可整理的用户消息', status: 409 };

    const { goal, confirmedDecisions, openQuestions } = task.brief;
    task.stream.push({
      id: `m-summary-${Date.now()}`,
      seq: task.stream.length + 1,
      kind: 'task_summary',
      timestamp: nowTimeStr(),
      summary: {
        preservedRequirements: [
          PLACEHOLDER_GOALS.has(goal.trim().toLowerCase())
            ? summarizeSpecForGoal(firstRequest) : goal,
        ],
        preservedDecisions: confirmedDecisions.map(d => d.text),
        pendingItems: [...openQuestions],
      },
    });
    this.persistAndPushTask(task);
    return { task, status: 200 };
  }


  // Publishing is performed by Snapshots after verification. A retry may
  // acknowledge that publication, never apply a patch or create a verdict.
  public mergePatch(taskId: string, itemId: string): TaskRecord | null {
    const task = this.db.getTask(taskId);
    if (!task || task.running || this.isTaskRunning(taskId)) return null;
    const verdict = task.stream.filter(i => i.seq >= (task.projectStartSeq ?? 0) && i.verdict).at(-1);
    const selected = task.delivery?.selected;
    if (!selected || verdict?.id !== itemId || !verdict.verdict?.merged ||
        verdict.verdict.delivery?.selected !== selected || task.state !== '已完成' ||
        !task.delivery?.candidates.some(c => c.id === selected && c.passed)) return null;
    return task;
  }

  async stopAll() {
    await Promise.all([...this.activeRuns.values()].map(run => run.stop()));
  }
}
