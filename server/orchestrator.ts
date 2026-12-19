import { isPermissionTier } from '../src/data/initialPolicies';
import { modelAccessDenied } from './adapters';
import { isChatModel, providerReady } from '../src/data/availableModels';
import type {
    AnatomicalSlotId, ModelConfig, TaskDecision, PermissionTierId,
    TaskRecord
} from '../src/types/domain';
import {
    inferTaskRequiredSkills
} from './scoring';
import { propose, freezeRequirement } from './alignment';
import { isTerminal, failure, newBoard, closePending } from './lifecycle';
import { checkResume, interrupt, type ResumeRequest } from './recovery';
import { configuration as runtimeConfiguration } from './configuration';
import { workspaceRevision } from './snapshots';
import { randomUUID } from 'node:crypto';
import { TaskRun } from './taskRun';

import { nowTimeStr, type RoleTurnTelemetry, clarificationBoundary, extractProviderConstraint, filterModelsByProviderConstraint, extractExcludedExecutorPattern, filterExecutorPool, rankModelsForPrompt, resolveDecision, getFoundationalSpec, isSlotPinned } from './routing';
import { AgentRuntime } from './agentRuntime';
import { participantScorer } from './participants';
import { deliver } from './deliveryEngine';
import { planTask } from './planning';
import { digest, type EventEntry } from './runStore';
export { extractExcludedExecutorPattern, filterExecutorPool } from './routing';
export type { PermissionResolution } from './routing';

export class FrankensteinOrchestrator extends AgentRuntime {
  public async runTaskTurn(
    taskId: string,
    rawContent: string | TaskDecision,
    request: { policy?: PermissionTierId; recovery?: ResumeRequest; upgrade?: boolean; coordinatorModelId?: string; confirm?: (error?: string) => void } = {},
  ): Promise<TaskRecord | null> {
    if (this.isTaskRunning(taskId)) return null;
    const task = this.db.getTask(taskId);
    if (!task || task.running) return null;
    task.workflowVersion = 2;
    const resume = request.recovery;
    if (task.runtime?.recovery && !resume) {
      request.confirm?.('请先核对并恢复或停止中断的任务');
      return null;
    }
    const emptyBoard = task.runtime?.state === 'Created' && !task.runtime.originalRequest && !task.runtime.workspaceRevision;
    const pending = task.alignment;
    const confirming = resume ? !!task.runtime?.requirement : typeof rawContent === 'object' && 'optionId' in rawContent &&
      rawContent.optionId === 'confirm' && !!pending && pending.itemId === rawContent.itemId;
    if (typeof rawContent === 'object' && String(rawContent.itemId).startsWith('align-') &&
        (pending?.itemId !== rawContent.itemId || pending.confirmed || pending.workspace !== task.workspacePath ||
          task.state !== '问清需求')) {
      request.confirm?.('验收清单已变更，请核对最新需求');
      return null;
    }
    const decision = typeof rawContent === 'object' ? resolveDecision(task, rawContent) : undefined;
    const content = resume ? task.runtime?.originalRequest : typeof rawContent === 'string' ? rawContent.trim() : decision?.content;
    if (!content) {
      request.confirm?.('选项已失效或答复为空，请重新选择');
      return null;
    }

    const requestedId = resume ? task.runtime?.coordinatorId || task.coordinatorModelId || undefined :
      request.coordinatorModelId ?? task.pendingCoordinatorModelId;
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


    const ts = nowTimeStr();
    const nextTurn = task.turnCount + (resume ? 0 : 1);
    const settings = this.db.getSettings();
    if (request.policy !== undefined) {
      if (!isPermissionTier(request.policy)) {
        request.confirm?.('无效的命令行权限级别');
        return null;
      }
      settings.activePermissionTier = request.policy;
    }
    const workspacePath = task.workspacePath || settings.workspacePath;
    task.workspacePath = workspacePath;

    const runs = this.db.runs;
    let restoredMemory: ReturnType<typeof this.db.knowledge.recallEntries> | undefined;
    const previous = pending && !pending.confirmed && pending.workspace === workspacePath ? pending.request : '';
    const spec = resume ? content : previous ? previous + clarificationBoundary + content : content;
    const confirmedRequest = confirming && pending ? pending.request : spec;
    try {
      if ((confirming || resume) && task.runtime?.policyOverride &&
          settings.activePermissionTier !== task.runtime.policyOverride)
        throw new Error('本次命令行权限为 ' + task.runtime.policyOverride + '，请先将工作台调为相同级别再确认或恢复');
      const revision = workspaceRevision(workspacePath);
      const profile = this.projectStrategy(workspacePath,chatModels);
      const configuration = () => runtimeConfiguration(this.db, task, undefined, profile);
      if (resume) {
        if (task.runtime?.requirement) restoredMemory = this.db.knowledge.restoreRecall(task, runs);
        const board = task.runtime!;
        if (board.configuration !== configuration()) throw new Error('模型或权限配置已变更，请重新确认');
        const { additional, preferences } = checkResume(task, runs, resume);
        const extended = Boolean(additional || resume.additionalTokens || resume.additionalMs);
        // The authorization key is derived from this recovery attempt's
        // identity and amounts, not from the ticket seq (which advances with
        // the events): replaying the same authorization stays idempotent even
        // if the retry carries a newer seq.
        const authorization = 'budget/' + board.runId + '/' + task.turnCount + '/' +
          (board.recoveryCount ?? 0) + '/' +
          digest([additional, resume.additionalTokens ?? 0, resume.additionalMs ?? 0]);
        const recoveryEvents: EventEntry[] = [];
        if (extended) {
          const detail = ['用户追加预算', additional && '¥' + additional,
            resume.additionalTokens && resume.additionalTokens + ' Token', resume.additionalMs && resume.additionalMs + ' ms'].filter(Boolean);
          recoveryEvents.push({ type: 'BudgetExtended', detail: detail.join(' · '), options: {
            key: authorization,
            commit: () => {
              task.budgetCny += additional;
              task.preferences = preferences;
              board.configuration = configuration();
            },
          } });
        }
        recoveryEvents.push({ type: 'TaskRecovered', detail: '已核对工作区、需求和操作状态', options: {
          key: 'recovery/' + board.runId + '/' + task.turnCount + '/' + (board.recoveryCount ?? 0),
          next: 'Recovering',
          // Cleared only when the recovery transition commits; a failed write
          // leaves the old recovery ticket and budget untouched.
          commit: () => {
            board.tokenShortfall = undefined;
            board.costShortfall = undefined;
            board.recovering = true;
            board.recoveryCount = (board.recoveryCount ?? 0) + 1;
            board.recovery = undefined;
          },
        } });
        recoveryEvents.push({type:'StateChanged',detail:'恢复已核对的阶段',options:{
          next: confirming ? 'Planning' : 'Understanding',
          key: 'recovery-state/' + board.runId + '/' + task.turnCount + '/' + ((board.recoveryCount ?? 0)+1),
        }});
        runs.recordAll(task, recoveryEvents);
      } else if (confirming) {
        task.runtime!.requirement = freezeRequirement(task, revision);
      } else if (emptyBoard) {
        task.runtime!.originalRequest = spec;
        task.runtime!.workspaceRevision = revision;
        task.runtime!.startedAt = new Date().toISOString();
      } else {
        if (task.runtime && !isTerminal(task.runtime.state))
          runs.record(task, 'RequirementInvalidated', '用户更新需求，旧候选及证据失效', { next: 'Cancelled' });
        task.runtime = newBoard(task, spec, workspacePath, revision);
        task.alignment = undefined;
        task.delivery = undefined;
        task.diffFiles = [];
        task.brief.acceptanceCriteria = [];
        task.brief.openQuestions = [];
      }
      if (!resume && (!confirming || request.policy)) task.runtime!.policyOverride = request.policy;
      task.runtime!.strategyProfile = profile;
      task.runtime!.configuration = configuration();
      task.runtime!.coordinatorId = requestedId || task.coordinatorModelId || this.db.getRigSlots().head.modelId || undefined;
      task.runtime!.tier = settings.activePermissionTier;
    } catch (err) {
      request.confirm?.(this.vault.redact(String(err)));
      return null;
    }

    const switching = Boolean(requestedId && requestedId !== task.coordinatorModelId);
    // Keep a coordinator choice made before confirmation until the plan is
    // actually produced; a normal following turn clears the one-shot signal.
    if (!confirming || switching) {
      if (switching) task.runtime!.coordinatorSwitched = true;
      else delete task.runtime!.coordinatorSwitched;
    }
    task.pendingCoordinatorModelId = null;
    if (!switching) decision?.apply();

    task.turnCount = nextTurn;
    task.running = true;

    if (!resume) task.stream = [
      ...task.stream,
      {
        id: `m-user-${Date.now()}`,
        seq: task.stream.length + 1,
        kind: 'user',
        timestamp: ts,
        content,
      },
    ];
    const recall = task.runtime!.strategyProfile?.settings.recall ?? 'normal';
    if (recall === 'normal' && this.db.knowledge.enabled(workspacePath)) this.loadTaskRoleMemories(task, workspacePath);
    const memory = restoredMemory ?? (confirming ? this.db.knowledge.recallEntries(workspacePath, task) : []);
    const run = new TaskRun(task, updated => {
      const board = updated.runtime!;
      if (updated.paused && board.state !== 'Paused')
        runs.record(updated, 'StateChanged', '已暂停', { next: 'Paused' });
      else if (!updated.paused && board.state === 'Paused')
        runs.record(updated, 'StateChanged', '继续执行', { next: board.resumeState });
      this.persistAndPushTask(updated);
    });
    run.rules = structuredClone(this.db.getPolicyRules());
    const { signal } = run.controller;
    this.activeRuns.set(taskId, run);
    try {
      if (!resume && confirming && pending) {
        pending.confirmed = true;
        task.brief.openQuestions = [];
        runs.record(task, 'RequirementConfirmed', '已冻结需求和验收清单', { next: 'Planning', key: 'confirm',
          commit: () => {
            this.db.knowledge.captureUser(task, this.vault);
            this.db.knowledge.freezeRecall(task, runs, memory);
          } });
      } else if (!resume) {
        if (!emptyBoard) runs.record(task, 'TaskCreated', '新建需求版本', { key: 'create' });
        runs.record(task, 'StateChanged', '独立提取两份清单', { next: 'Understanding' });
      }
      this.ensureRoleProfiles(task);
      this.persistAndPushTask(task);
      if (!switching) request.confirm?.();

      const head = this.getSlotModelAndProvider('head', requestedId ?? task.coordinatorModelId, task);
      if (head.provider.protocol==='local-cli') throw new Error('隔离流程需要 API 主控，请在模型配置中调整。');
      const originalSlots = structuredClone(this.db.getRigSlots());
      const providers = this.db.getProviders();
      const rawScores = this.routingScores(task);
      const providerConstraint = extractProviderConstraint(confirmedRequest) ?? extractProviderConstraint(getFoundationalSpec(task));
      const excludedExecutorPattern = extractExcludedExecutorPattern(
        `${getFoundationalSpec(task)}\n${confirmedRequest}`,
      );
      const allConnectedModels = this.getConnectedModels();
      const candidatePool = filterModelsByProviderConstraint(
        allConnectedModels,
        providerConstraint,
      );
      if (providerConstraint && !candidatePool.length) {
        throw new Error('指定服务商没有可用的对话模型，请检查服务商连接。');
      }
      if (providerConstraint && !candidatePool.some(m => m.id === head.model.id))
        throw new Error('当前主控不符合指定的服务商限制，未发送需求');
      task.runtime!.providerId = providerConstraint ? head.provider.id : undefined;
      const executorCandidatePool = filterExecutorPool(candidatePool, excludedExecutorPattern);
      const roleTelemetry = runs.get<RoleTurnTelemetry[]>(task.runtime!.runId, 'telemetry') ?? [];
      // Usage is recorded per request. Never attribute a mixed wave's cost or outcome
      // to the backup model that happened to produce its last response.
      const recordAction = (initial: ModelConfig, action: RoleTurnTelemetry) => {
        if (initial.id === action.model.id) {
          roleTelemetry.push({ ...action, summaryText: '' });
          runs.put(task.runtime!.runId, 'telemetry', roleTelemetry);
        }
      };

      // ======================================================
      const runId = task.runtime!.runId;
      const deniedModels = new Set(runs.get<string[]>(runId, 'denied') ?? []);
      const inference = async (
        slotId: AnatomicalSlotId,
        pair: typeof head,
        roleTitle: string,
        systemPrompt: string,
        userPrompt: string,
        imageDataUrls?: string[],
        alternatives: ModelConfig[] = [],
        operation?: string,
        sources?: string[],
      ) => {
        if (providerConstraint && !candidatePool.some(m => m.id === pair.model.id))
          throw new Error('当前角色不符合指定服务商限制');
        if (pair.provider.protocol === 'local-cli')
          throw new Error(roleTitle + '需要无历史的 API 会话，请在模型配置中调整。');
        const id = randomUUID();
        task.stream.push({
          id,
          kind: 'agent',
          slotId,
          roleTitle,
          seq: task.stream.length + 1,
          timestamp: nowTimeStr(),
          streaming: true,
          modelName: pair.model.name,
          content: '',
        });
        this.persistAndPushTask(task);
        const card = task.stream.at(-1)!;
        try {
          const complete = () => this.completeForSlot(task, slotId, pair, {
            itemId: id, operation: operation ?? roleTitle, roleTitle, sources,
            systemPrompt, userPrompt, signal, imageDataUrls,
            maxOutputTokens: 8192, requireResponse: true, onDelta: () => {},
          }, false);
          // A synchronized catalog does not guarantee chat access. Never send
          // data to a different provider or widen the reviewer's eligible pool.
          const backup = () => {
            if (isSlotPinned(task, originalSlots[slotId])) return;
            const eligible = alternatives.filter(m => m.providerId === pair.model.providerId &&
              !deniedModels.has(m.id) && (!imageDataUrls?.length || m.capabilities.vision));
            return rankModelsForPrompt(eligible, rawScores,
              inferTaskRequiredSkills(task.mode, confirmedRequest, slotId))[0];
          };
          const replaceDenied = () => {
            const next = backup();
            if (!next) return false;
            (card.requestIssues ??= []).push(pair.model.name + ' 无调用权限，切换至 ' + next.name);
            pair = { model: next, provider: pair.provider };
            card.modelName = next.name;
            return true;
          };
          const routeKey = 'inference/' + (operation ?? roleTitle);
          const initial = runs.get<string>(runId, routeKey);
          if (initial && initial !== pair.model.id) {
            const chosen = alternatives.find(m => m.id === initial && m.providerId === pair.provider.id);
            if (!chosen) throw new Error('原审查或需求模型已不可用，请重新确认');
            pair = { model: chosen, provider: pair.provider };
            card.modelName = chosen.name;
          } else if (!initial && deniedModels.has(pair.model.id) && !replaceDenied()) {
            throw new Error('模型无调用权限，已停止重复派发');
          }
          runs.put(runId, routeKey, pair.model.id);
          let { res } = await complete();
          if (res.error && modelAccessDenied(res.error)) {
            deniedModels.add(pair.model.id);
            runs.put(runId, 'denied', [...deniedModels]);
            if (replaceDenied()) {
              runs.put(runId, routeKey, pair.model.id);
              ({ res } = await complete());
            }
          }
          if (res.error || !res.usedRealApi) throw new Error(res.error || '未收到模型结果');
          if (task.runtime && slotId === 'torso') task.runtime.assignments.torso = pair.model.id;
          card.tokens = res.tokens;
          card.latencyMs = res.latencyMs;
          card.executionSource = res.source;
          this.bumpRoleTokens(task, slotId, res.tokens);
          card.content = roleTitle + '已完成';
          return res.text;
        } catch (err) {
          card.content = this.vault.redact(String(err));
          throw err;
        } finally {
          card.streaming = false;
          this.persistAndPushTask(task);
        }
      };

      if (!confirming) {
        const selectedAssistant = this.getSlotModelAndProvider('throat', head.model.id, task);
        const assistant =
          candidatePool.some((m) => m.id === selectedAssistant.model.id) ||
          isSlotPinned(task, originalSlots.throat)
            ? selectedAssistant
            : head;
        const foundational = getFoundationalSpec(task);
        const requirementSources = ['request/current',
          ...(foundational && foundational !== spec ? ['conversation/foundational'] : [])];
        const drafts = [];
        for (const [index, pair] of [assistant, head].entries()) {
          drafts.push(
            await inference(
              index ? 'head' : 'throat',
              pair,
              index ? '独立核对' : '提取需求',
              '你是需求助手。独立提取可验证的必验项，保留限制和边界，不作实现。只在有实质歧义时给出一个问题。' +
                (index ? '重点检查遗漏、冲突和异常情况。' : '按用户目标逐项拆分。') +
                '仅列单个交付物可验收的要求。fast、standard、cooperate、compete 等分工模式和择优由主控处理，不列为验收项。尽量沿用用户原文。' +
                '将需要运行命令、浏览器截图、动画回放、文件改动或文档证据的验收项原文分别放入对应数组。禁止执行命令的约束不要放入 command。' +
                '依赖多次尝试的先后过程（初次试验、依据报错修正等）放入 history，最终结果单独列项。仅返回 JSON {"what":"目标","why":"目的","how":[],"constraints":[],"preferences":[],"criteria":["要求"],"history":[],"command":[],"browser":[],"replay":[],"diff":[],"document":[],"question":""}。',
              '会话初始背景（仅用于理解续问）\n' + foundational + '\n本轮需求\n' + spec,
              undefined,
              index ? [] : candidatePool.filter(m => m.modelId !== head.model.modelId),
              undefined,
              requirementSources,
            ),
          );
        }
        await run.checkpoint();
        propose(task, spec, drafts, nowTimeStr());
        runs.record(task, 'StateChanged', '等待用户核对验收项', { next: 'AwaitingConfirmation' });
        if (switching) {
          task.coordinatorModelId = head.model.id;
          decision?.apply();
          this.ensureRoleProfiles(task);
          request.confirm?.();
        }
        this.persistAndPushTask(task);
        return task;
      }

      const { plan, headItem, headToolRecords, headToolCtxBase, wsInfo, allowHostRepoEdits } =
        await planTask(this, { task, head, run, candidatePool, confirmedRequest, originalSlots,
          memory, inference, recordAction });
      if (switching) {
        decision?.apply();
        if (pending) pending.confirmed = true;
        task.coordinatorModelId = head.model.id;
        this.ensureRoleProfiles(task);
        request.confirm?.();
      }
      runs.record(task, 'PlanGenerated', this.vault.redact(plan.message), { key: 'plan' });
      if (!plan.continueTask) throw new Error(plan.message);
      const headModelUsed = head.model;
      const headPair = head;
      const exec = this.getSlotModelAndProvider('right_arm', head.model.id, task);
      const reviewer = this.getSlotModelAndProvider('torso', head.model.id, task);
      const verifier = this.getSlotModelAndProvider('legs', exec.model.id, task);
      const executionBrief = plan.executionBrief?.trim() || '';
      const scoreParticipants = participantScorer(this,task,confirmedRequest,roleTelemetry,false);
      return await deliver(this, {
        task, plan, confirmedRequest, workspacePath, settings, providers, originalSlots, candidatePool, memory,
    executorCandidatePool, excludedExecutorPattern, rawScores, exec, reviewer, verifier, headItem,
    headModelUsed, headPair, wsInfo, headToolRecords, allowHostRepoEdits, executionBrief,
    signal, run, inference, recordAction, headToolCtxBase, scoreParticipants
      });
    } catch (err) {
      if (signal.aborted) return task;
      const msg = this.vault.redact(err instanceof Error ? err.message : String(err));
      request.confirm?.(msg);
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
      const board = task.runtime!;
      if (!isTerminal(board.state)) {
        const error = failure(msg);
        board.errors.push(error);
        if (error.cause === 'budget') runs.record(task, 'BudgetExceeded', msg);
        if (runs.unknown(board.runId).length || error.cause === 'budget' ||
            (['model', 'environment'].includes(error.cause) && !/格式|不符合|协议/.test(msg))) {
          interrupt(task, runs, msg);
        } else runs.record(task, 'TaskFailed', msg, { next: 'Failed' });
      }
      this.persistAndPushTask(task);
      return task;
    } finally {
      try {
        if (run.timedOut && !isTerminal(task.runtime!.state) && !task.runtime!.recovery) {
          const reason = '本次运行时间预算已耗尽';
          if (!task.runtime!.errors.some((e) => e.cause === 'budget')) {
            runs.record(task, 'BudgetExceeded', reason);
          }
          interrupt(task, runs, reason);
          this.persistAndPushTask(task);
        } else if (signal.aborted && !run.timedOut) {
          closePending(task, '任务已停止');
          if (!isTerminal(task.runtime!.state))
            runs.record(task, 'TaskCancelled', '用户停止执行', { next: 'Cancelled' });
          this.persistAndPushTask(task);
        }
      } finally {
        this.taskApprovedCommands.delete(taskId);
        this.activeRuns.delete(taskId);
        run.finish();
        if (!this.hasRunningTasks()) this.resetRigIdle();
      }
    }
  }
}
