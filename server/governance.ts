import type { DeliveryMode, ModelConfig, TaskRecord } from '../src/types/domain';
import { isSlotPinned, rankModelsForPrompt, type CoordinatorPlan } from './routing';
import { contextWindow } from './context';
import { inferTaskRequiredSkills } from './scoring';
import { failure } from './lifecycle';
import { modelVersion } from './learning';
import type { DeliveryInput } from './deliveryEngine';
import { objectFrom, route } from './delivery';
import { textList } from './protocol';
import type { RunStore } from './runStore';

export function needsMeta(task: TaskRecord, plan: CoordinatorPlan) {
  const board = task.runtime!;
  const request = board.originalRequest;
  const highRisk = /生产环境|迁移数据|数据库迁移|身份认证|授权系统|密钥管理|不可逆|支付系统|production deployment|data migration/i.test(request);
  const complex = request.length > 3500 || board.nodes.length >= 3 ||
    (board.requirement?.acceptance.length ?? 0) > 8;
  const expensive = board.nodes.reduce((n,s) => n + s.budgetCny, 0) >= 30 ||
    (plan.verificationCommands?.length ?? 0) >= 6 || task.spentCny >= 20;
  // A run that has already consumed most of its budget, or that changed the
  // coordinator since the previous execution, gets the same independent
  // decision review as a large or high-risk plan.
  const budgetPressure = task.budgetCny > 0 && task.spentCny >= task.budgetCny * 0.7;
  return highRisk || complex || expensive || budgetPressure || board.coordinatorSwitched === true;
}

export function chooseMode(task: TaskRecord, plan: CoordinatorPlan, available: number): { mode: DeliveryMode; reason: string } {
  const board = task.runtime!;
  const requested = task.preferences?.mode;
  if (board.nodes.length && requested && requested!=='auto' && requested!=='cooperate')
    throw new Error('当前执行模式与冻结的依赖图冲突，请按指定模式重新规划');
  if (requested && requested !== 'auto') return { mode: requested, reason: '用户指定' };
  if (board.nodes.length) return { mode: 'cooperate', reason: '按冻结的依赖图执行并集成' };
  const suggested = route(board.originalRequest, board.requirement!.acceptance.length, plan.executionMode, plan.parallelSubtask);
  const recent = task.ledger.filter(e => e.type === 'usage' && e.runId === board.runId && e.costCny != null);
  const average = recent.length ? recent.reduce((sum,e) => sum + (e.costCny ?? 0),0) / recent.length : 0;
  const explicit = /同题竞[争赛]|独立候选|多方案择优/.test(board.originalRequest);
  if (!explicit && suggested === 'compete' && (available < 3 || (average && task.budgetCny - task.spentCny < 3 * average)))
    return { mode: 'standard', reason: '模型数量或余款不足，优先保留验证和独立评审' };
  if (suggested === 'fast' && needsMeta(task, plan))
    return { mode: 'standard', reason: '提高复杂或高风险任务的验证强度' };
  return { mode: suggested, reason: '结合需求、分工和可用资源选择' };
}

interface Dispatch {
  operation: string;
  slot: 'right_arm' | 'left_arm';
  primary: ModelConfig;
  pool: ModelConfig[];
  reserved: string[];
  wave: number;
  attempt: number;
  problem: string;
  candidateId: string;
}

// The original role and its privileges never change. Only a later,
// independently journaled attempt may be assigned to another executor.
export function dispatchExecutor(input: DeliveryInput, runs: RunStore, dispatch: Dispatch) {
  const { task, originalSlots, rawScores, confirmedRequest } = input;
  const { primary, pool, reserved, slot, operation, problem, wave, attempt, candidateId } = dispatch;
  const board = task.runtime!;
  const key = 'dispatch/' + operation;
  const pinned = isSlotPinned(task, originalSlots[slot]);
  const previous = runs.get<{ id:string; version:string; reason:string }>(board.runId,key);
  const denied = runs.get<string[]>(board.runId,'denied') ?? [];
  const allowed = pool.filter(m => m.providerId === primary.providerId &&
    (m.id === primary.id || (!pinned && !reserved.includes(m.modelId))));
  let selected = primary;
  const cause = failure(problem).cause;
  const retry = cause === 'model' || cause === 'context' ||
    (cause === 'implementation' && (wave >= 3 || attempt > 1));
  if (previous) {
    const original = allowed.find(m => m.id === previous.id && modelVersion(m) === previous.version);
    if (!original) throw new Error('派发检查点的模型版本或角色约束已变更，请重新确认');
    selected = original;
  } else if (!pinned && (denied.includes(primary.id) || (problem && retry))) {
    const others = allowed.filter(m => m.modelId !== primary.modelId && !denied.includes(m.id) &&
      (cause !== 'context' || contextWindow(m) > contextWindow(primary)));
    const used = new Set(task.ledger.flatMap(e => e.runId === board.runId && e.operation?.startsWith('execute/') &&
      e.modelId ? [e.modelId] : []));
    const fresh = others.filter(m => !used.has(m.id));
    const choices = rankModelsForPrompt(fresh.length ? fresh : others, rawScores,
      inferTaskRequiredSkills(task.mode,confirmedRequest,slot));
    if (cause === 'context') choices.sort((a,b) => contextWindow(b) - contextWindow(a));
    selected = choices[0] ?? primary;
  }
  if (!previous && denied.includes(selected.id)) throw new Error('执行模型无调用权限，请核对模型配置');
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

export async function reviewPlan(input: DeliveryInput, runs: RunStore, pool: ModelConfig[], retry?: string) {
  const { task, plan, headModelUsed, inference, providers } = input;
  const board = task.runtime!;
  if (!retry && board.strategyProfile?.settings.review !== 'always' && !needsMeta(task, plan)) return;
  const key = retry ? 'review-after-failure' : 'review-plan';
  if (runs.get<boolean>(board.runId, key)) return;
  const alternatives = pool.filter(m => m.modelId !== headModelUsed.modelId);
  const model = alternatives.find(m => m.id === board.assignments.torso) ?? alternatives[0];
  if (!model) throw new Error('缺少独立于主控的决策审查模型');
  const provider = providers.find(p => p.id === model.providerId)!;
  const requestSource = 'requirement/' + board.requirementVersion;
  const acceptanceSource = 'acceptance/' + board.requirementVersion;
  const raw = await inference('chest', { model, provider }, '决策复核',
    '你是独立决策审查员。核对需求理解、覆盖、依赖、角色、重复工作、预算和权限边界。' +
    '无工具权限。仅返回 JSON {"approved":true,"issues":[]}，不改动清单、权限和模型配置。',
    JSON.stringify({ request: board.originalRequest, checks: board.requirement!.acceptance,
      plan: plan.executionBrief, nodes: board.nodes, mode: board.mode, assignments: board.assignments,
      budgetCny: task.budgetCny, tier: board.tier, priorFailures: retry }), undefined, alternatives, key,
    [requestSource, acceptanceSource, 'plan/execution', 'nodes', 'assignments', 'budget', 'permissions',
      ...(retry ? ['prior-failures'] : [])]);
  const check = objectFrom(raw);
  const valid = typeof check.approved === 'boolean' && textList(check.issues, 24);
  const issues = valid ? check.issues as string[] : ['决策复核格式无效'];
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
    if (!valid || retry) throw new Error('计划未通过独立复核 ' + issues.join('，'));
    // One bounded correction, with the original scope, checks and permissions
    // kept by the engine. No recursion through the planning endpoint.
    const update = objectFrom(await inference('head', input.headPair, '修订分工',
      '仅修订执行说明，保留需求、接口、预算和权限。返回 JSON {"instruction":"修订后的完整说明"}。',
      JSON.stringify({ request: board.originalRequest, issues, original: input.executionBrief }), undefined, [], 'plan-correction',
      [requestSource, acceptanceSource, 'plan/execution', 'review/issues']));
    if (typeof update.instruction !== 'string' || !update.instruction.trim() || update.instruction.length > 8000)
      throw new Error('计划修订未返回可验证说明');
    const instruction = update.instruction;
    const second = objectFrom(await inference('chest', { model, provider }, '修订复核',
      '对照原要求和已知问题独立复核修订内容，仅返回 JSON {"approved":true,"issues":[]}。',
      JSON.stringify({ request: board.originalRequest, checks: board.requirement!.acceptance, issues,
        proposed: instruction, nodes: board.nodes, tier: board.tier, assignments: board.assignments }),
      undefined, alternatives, 'review-correction',
      [requestSource, acceptanceSource, 'plan/execution', 'review/issues', 'nodes', 'assignments', 'permissions']));
    if (second.approved !== true || !textList(second.issues) || second.issues.length)
      throw new Error('一次修订后仍未通过决策复核，已停止执行');
    runs.record(task, 'PlanReviewed', '一次修订后复核通过', {
      key: 'review/' + key + '/corrected',
      commit: () => {
        input.executionBrief = instruction;
        runs.put(board.runId, 'corrected-brief', instruction);
        runs.put(board.runId, key, true);
      },
    });
  }
}
