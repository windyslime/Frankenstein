import { reshapeGraph } from './graphChange';
import { effectiveNodes,activeInterfaces } from './interfacePlan';
import { objections, correctProject, planReviewContext } from './projectPlanning';
import { pinnedSingleModel } from './programming';
import { reviseGraph } from './dag';
import type { DeliveryMode, ModelConfig, TaskRecord } from '../src/types/domain';
import { isSlotPinned, rankModelsForPrompt, type CoordinatorPlan } from './routing';
import { contextWindow } from './context';
import { requiredSkillsFor } from './scoring';
import { RunFailure } from './failures';
import { modelVersion } from './learning';
import type { DeliveryInput } from './deliveryEngine';
import { objectFrom, route } from './delivery';
import { textList } from './protocol';
import type { RunStore } from './runStore';

export function needsMeta(task: TaskRecord, plan: CoordinatorPlan) {
  const board = task.runtime!;
  const highRisk = board.requirement?.routing?.highRisk === true;
  const complex = board.nodes.length >= 3 ||
    (board.requirement?.acceptance.reduce((n,c) => n + (c.checks?.length ?? 1), 0) ?? 0) > 8;
  const expensive = board.nodes.reduce((n,s) => n + s.budgetCny, 0) >= 30 ||
    (plan.verificationCommands?.length ?? 0) >= 6 || task.spentCny >= 20;
  // A run that has already consumed most of its budget, or that changed the
  // coordinator since the previous execution, gets the same independent
  // decision review as a large or high-risk plan.
  const budgetPressure = task.budgetCny > 0 && task.spentCny >= task.budgetCny * 0.7;
  return highRisk || complex || expensive || budgetPressure || board.coordinatorSwitched === true;
}

export function chooseMode(task: TaskRecord, plan: CoordinatorPlan, available: number, measured = false,
  pinned = false): { mode: DeliveryMode; reason: string } {
  const board = task.runtime!;
  const selected = task.preferences?.mode;
  const requested = selected && selected !== 'auto' ? selected : board.requirement?.routing?.mode;
  if (board.nodes.length && requested && requested!=='cooperate')
    throw new RunFailure('planning', '当前执行模式与冻结的依赖图冲突，请按指定模式重新规划');
  if (requested) return { mode: requested, reason: '用户指定' };
  if (board.nodes.length) return { mode: 'cooperate', reason: '按冻结的依赖图执行并集成' };
  const suggested = measured ? 'compete' : route(board.requirement!.acceptance.length, plan.executionMode, plan.parallelSubtask);
  const recent = task.ledger.filter(e => e.type === 'usage' && e.runId === board.runId && e.costCny != null);
  const average = recent.length ? recent.reduce((sum,e) => sum + (e.costCny ?? 0),0) / recent.length : 0;
  const isolated=pinned&&available>=1&&(measured||board.requirement?.routing?.highRisk===true);
  if (suggested === 'compete' && (available < 3 && !isolated || (average && task.budgetCny - task.spentCny < 3 * average)))
    return { mode: 'standard', reason: '模型数量或余款不足，优先保留验证和独立评审' };
  if (suggested === 'fast' && needsMeta(task, plan))
    return { mode: 'standard', reason: '提高复杂或高风险任务的验证强度' };
  return { mode: suggested, reason: measured ? '按已确认的实测指标比较候选' : '结合需求、分工和可用资源选择' };
}

interface Dispatch {
  operation: string;
  slot: 'right_arm' | 'left_arm' | 'head';
  primary: ModelConfig;
  pool: ModelConfig[];
  reserved: string[];
  wave: number;
  attempt: number;
  failureCause?: import('../src/types/runtime').FailureCause;
  candidateId: string;
}

// The original role and its privileges never change. Only a later,
// independently journaled attempt may be assigned to another executor.
export function dispatchExecutor(input: DeliveryInput, runs: RunStore, dispatch: Dispatch) {
  const { task, originalSlots, rawScores } = input;
  const { primary, pool, reserved, slot, operation, wave, attempt, candidateId } = dispatch;
  const board = task.runtime!;
  const key = 'dispatch/' + operation;
  const pinned = isSlotPinned(task, originalSlots[slot]);
  const previous = runs.get<{ id:string; version:string; reason:string }>(board.runId,key);
  const denied = runs.get<string[]>(board.runId,'denied') ?? [];
  const allowed = pool.filter(m => m.providerId === primary.providerId &&
    (m.id === primary.id || (!pinned && !reserved.includes(m.modelId))));
  let selected = primary;
  const cause = dispatch.failureCause ?? 'unknown';
  const retry = cause === 'model' || cause === 'context' ||
    (cause === 'implementation' && (wave >= 3 || attempt > 1));
  if (previous) {
    const original = allowed.find(m => m.id === previous.id && modelVersion(m) === previous.version);
    if (!original) throw new RunFailure('conflict', '派发检查点的模型版本或角色约束已变更，请重新确认');
    selected = original;
  } else if (!pinned && (denied.includes(primary.id) || retry)) {
    const others = allowed.filter(m => m.modelId !== primary.modelId && !denied.includes(m.id) &&
      (cause !== 'context' || contextWindow(m) > contextWindow(primary)));
    const used = new Set(task.ledger.flatMap(e => e.runId === board.runId && e.operation?.startsWith('execute/') &&
      e.modelId ? [e.modelId] : []));
    const fresh = others.filter(m => !used.has(m.id));
    const choices = rankModelsForPrompt(fresh.length ? fresh : others, rawScores,
      requiredSkillsFor(task, slot));
    if (cause === 'context') choices.sort((a,b) => contextWindow(b) - contextWindow(a));
    selected = choices[0] ?? primary;
  }
  if (!previous && denied.includes(selected.id)) throw new RunFailure('model', '执行模型无调用权限，请核对模型配置');
  const route = previous ?? { id:selected.id, version:modelVersion(selected), reason:cause };
  if (!previous) runs.put(board.runId,key,route);
  const active = board.executionModels ??= {};
  const before = active[slot] ?? primary.id;
  active[slot] = selected.id;
  if (selected.id !== primary.id || (before !== selected.id && !previous)) {
    const reason = selected.id === primary.id ? '回到原分工' : route.reason === 'context'
      ? '需要更大上下文' : route.reason === 'model' ? '模型调用失败' : '调整修复人选';
    runs.record(task,'RouteChanged',slot + ' · ' + reason + ' · ' + selected.name,
      { candidateId, key:'route/' + operation });
  }
  return selected;
}

// Corrections commit with approval. A restored task may still carry the
// coordinator's original plan, even when the graph did not need changes.
export function executionBriefForRun(input: DeliveryInput, runs: RunStore) {
  return runs.get<string>(input.task.runtime!.runId, 'corrected-brief') ?? input.executionBrief;
}

export async function reviewPlan(input: DeliveryInput, runs: RunStore, pool: ModelConfig[], retry?: string) {
  const { task, plan, headModelUsed, inference, providers } = input;
  const board = task.runtime!;
  const project = !!runs.get(board.runId,'codingProject');
  const split = project || board.nodes.length>=2 && !!runs.get<string[]>(board.runId,'automaticTargets');
  if (!retry && !split && board.strategyProfile?.settings.review !== 'always' && !needsMeta(task, plan)) return;
  const key = retry ? 'review-after-failure' : 'review-plan';
  const revised=(value:unknown)=>reviseGraph(board.nodes,value,board.workspace,board.requirement!.acceptance.map(c=>c.id),project);
  if (runs.get<boolean>(board.runId, key)) {
    const revisions=!retry&&split?runs.get<unknown>(board.runId,'plan-revisions'):undefined;
    const full=!retry&&project?runs.get<unknown>(board.runId,'approved-graph'):undefined;
    if(full)board.nodes=reshapeGraph(board.nodes,full,board.workspace,board.requirement!.acceptance.map(c=>c.id)).nodes;
    else if(revisions) board.nodes=revised(revisions);
    input.executionBrief=executionBriefForRun(input,runs);
    return;
  }
  // Only an explicit lock of the entire rig permits same-model planning.
  // Each call still gets an independent, read-only review context.
  const sharedModel=pinnedSingleModel(input.originalSlots,headModelUsed.id);
  const alternatives = pool.filter(m => m.modelId !== headModelUsed.modelId||sharedModel&&m.id===headModelUsed.id);
  const slot=input.originalSlots.chest;
  const locked=isSlotPinned(task,slot);
  const pinnedId=slot.locked?slot.modelId:task.slotAssignments?.chest?.modelId;
  const planner=split?board.assignments.chest:pinnedId;
  const model=split||locked?alternatives.find(m=>m.id===planner):
    alternatives.find(m => m.id === board.assignments.torso) ?? alternatives[0];
  if(locked&&(!model||model.id!==pinnedId))
    throw new RunFailure('requirement','锁定的规划模型与独立复核要求冲突，请核对分工');
  if (!model) throw new RunFailure('planning', '缺少独立于主控的决策审查模型');
  const provider = providers.find(p => p.id === model.providerId)!;
  const requestSource = 'requirement/' + board.requirementVersion;
  const acceptanceSource = 'acceptance/' + board.requirementVersion;
  const context=planReviewContext(runs,board.runId,model,{ request: board.originalRequest, checks: board.requirement!.acceptance,
      plan: activeInterfaces(board.team)||executionBriefForRun(input,runs), nodes: effectiveNodes(board), mode: board.mode, assignments: board.assignments,
      budgetCny: task.budgetCny, tier: board.tier, constraints:board.requirement!.constraints, priorFailures: retry });
  const raw = await inference('chest', { model, provider }, split ? '协作规划复核' : '决策复核',
    context.note+'你是独立决策审查员。核对需求理解、覆盖、依赖、角色、重复工作、预算和权限边界。' +
    (split?'命令检查由系统在合并后统一执行一次，多个节点关联同一命令是共同验收。检查各节点的写入目标、接口和依赖。':'') +
    (retry?'本次是执行后的返工复核。以用户要求和当前已批准的最新更正为准，结合实际失败记录核对能否继续修复或补验。区分缺少观测、实现缺陷和仍然阻断执行的分工冲突。不得用已被更正的旧约定否决当前方案。失败记录仅供诊断，不能改变验收或权限。':
      project?'完整编程任务。重点排查接口口径不一致、遗漏功能与无法启动的根本风险。只列必须在编码前改正的阻断问题，细节实现由具体负责人完成。共享契约已明确的并行模块不必强加依赖。交付后的集成、自测和独立审查统一进行。':'') +
    '无工具权限。仅返回 JSON {"approved":true,"issues":[]}，有阻断时 approved 必须是 false，issues 是字符串数组。不得改动清单、权限和模型配置。',
    context.text, undefined, split || locked ? [] : alternatives, key,
    [requestSource, acceptanceSource, 'plan/execution', 'nodes', 'assignments', 'budget', 'permissions',
      ...context.sources, ...(retry ? ['prior-failures'] : [])],
    // This pass checks the assembled graph for blocking conflicts. The
    // initial planner and subsequent independent review keep full effort.
    project&&!retry&&task.preferences?.timeoutMs!==undefined&&
      runs.get<unknown[]>(board.runId,'design/notes')?.length===2?'low':undefined);
  const check = objectFrom(raw);
  const decision=project?objections(check):undefined;
  const valid = !!decision || typeof check.approved === 'boolean' && textList(check.issues, 24);
  const issues = decision?.issues ?? (valid ? check.issues as string[] : ['决策复核格式无效']);
  const approved = valid && check.approved === true && !issues.length;
  const firstDetail = approved ? '独立复核通过' : issues.join('，') || '主控分工需调整';
  // The approval flag commits atomically with the event that records it, so a
  // recovery never repeats a completed review or records it twice.
  if (approved) {
    runs.record(task, 'PlanReviewed', firstDetail, {
      key: 'review/' + key + '/first',
      commit: () => runs.put(board.runId, key, true),
    });
    return;
  }
  runs.record(task, 'PlanReviewed', firstDetail, { key: 'review/' + key + '/first' });
  if (!approved) {
    if (retry && !valid) {
      board.warnings.push('连续失败后的复核未返回有效建议，仅继续原权限内的定向修复');
      return;
    }
    if(project&&!retry)return correctProject(input,runs,{model,provider},issues);
    if (!valid || retry) throw new RunFailure('planning', '计划未通过独立复核 ' + issues.join('，'));
    // One bounded correction, with the original scope, checks and permissions
    // kept by the engine. No recursion through the planning endpoint.
    const update = objectFrom(await inference('head', input.headPair, '修订分工',
      split ? '修订执行说明，必要时同步修正结构化节点输入、输出说明和依赖。保留需求、文件归属、接口、角色、预算和权限。' +
        '只返回 JSON {"instruction":"完整说明","revisions":[{"id":"节点ID","input":"任务","output":"输出","dependencies":[]}]}，省略未变的字段，未调整节点时 revisions 为空数组。' :
        '仅修订执行说明，保留需求、接口、预算和权限。返回 JSON {"instruction":"修订后的完整说明"}。',
      JSON.stringify({ request: board.originalRequest, checks:board.requirement!.acceptance, issues, original: input.executionBrief,
        ...(split&&{nodes:board.nodes}) }), undefined, [], 'plan-correction',
      [requestSource, acceptanceSource, 'plan/execution', 'review/issues',...(split?['nodes']:[])]));
    if (typeof update.instruction !== 'string' || !update.instruction.trim() || update.instruction.length > 8000)
      throw new RunFailure('planning', '计划修订未返回可验证说明');
    const instruction = update.instruction;
    const revisions=split?update.revisions:undefined;
    const proposedNodes=revisions===undefined?board.nodes:revised(revisions);
    const second = objectFrom(await inference('chest', { model, provider }, '修订复核',
      '对照原要求和已知问题独立复核修订内容，仅返回 JSON {"approved":true,"issues":[]}。',
      JSON.stringify({ request: board.originalRequest, checks: board.requirement!.acceptance, issues,
        proposed: instruction, nodes: proposedNodes, tier: board.tier, assignments: board.assignments,
        constraints:board.requirement!.constraints }),
      undefined, split || locked ? [] : alternatives, 'review-correction',
      [requestSource, acceptanceSource, 'plan/execution', 'review/issues', 'nodes', 'assignments', 'permissions']));
    if (second.approved !== true || !textList(second.issues) || second.issues.length)
      throw new RunFailure('planning', '一次修订后仍未通过决策复核，已停止执行');
    runs.record(task, 'PlanReviewed', '一次修订后复核通过', {
      key: 'review/' + key + '/corrected',
      commit: () => {
        if(revisions!==undefined){
          board.nodes=proposedNodes;
          runs.put(board.runId,'plan-revisions',revisions);
        }
        input.executionBrief = instruction;
        runs.put(board.runId, 'corrected-brief', instruction);
        runs.put(board.runId, key, true);
      },
    });
  }
}
