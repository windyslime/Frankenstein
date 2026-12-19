import type { CandidateReport, CompetitionRound, ModelConfig } from '../src/types/domain';
import { isSlotPinned, rankModelsForPrompt } from './routing';
import { inferTaskRequiredSkills } from './scoring';
import type { DeliveryInput } from './deliveryEngine';
import type { RunStore } from './runStore';

type RoundChoice = { round?: CompetitionRound; reason?: string };

// Estimate an additional round using this run's receipts. This is only an
// admission check. Each request still reserves against the live hard limits.
function affordable({task,run}:DeliveryInput, entrants:number) {
  const rows = task.ledger.filter(e=>e.type==='usage' && e.runId===task.runtime!.runId);
  if (!rows.length || rows.some(e=>e.costCny==null || e.outcomeUnknown || e.estimatedOutput)) return false;
  const cost=Math.max(...rows.map(e=>e.costCny!));
  const tokens=Math.max(...rows.map(e=>e.tokens));
  const latency=Math.max(...rows.map(e=>e.latencyMs ?? 0));
  const spent=task.ledger.reduce((n,e)=>n+(e.type==='usage'?e.tokens:0),0);
  const count=3*entrants;
  return task.budgetCny-task.spentCny >= cost*count &&
    (task.preferences?.tokenLimit ?? Infinity)-spent >= tokens*count && run.budget.timeLeft() > latency*count;
}

function choose(input:DeliveryInput, pool:ModelConfig[], denied:string[], wave:number, requested:boolean,
  incumbent?:CandidateReport):RoundChoice {
  const {task,originalSlots,rawScores,confirmedRequest}=input;
  const board=task.runtime!;
  const delivery=task.delivery!;
  const challenge=delivery.mode==='compete' && delivery.strategy==='elimination' &&
    wave===2 && incumbent && incumbent.lane!=='fusion';
  const automatic=!task.preferences?.mode || task.preferences.mode==='auto';
  const restart=automatic && (delivery.mode==='standard' || delivery.mode==='fast') && requested;
  if (!restart && !challenge) return {};
  if (board.nodes.length || (board.publishedRevision && board.publishedRevision!==board.workspaceRevision))
    return {reason:'保留已冻结的依赖图或已发布基线'};
  if (task.runtime?.errors.some(e=>e.cause==='permission' || e.cause==='budget') || !affordable(input,challenge?1:2))
    return {reason:'权限、计量或剩余预算不支持额外竞争'};
  const calls=task.ledger.filter(e=>e.runId===board.runId && e.type==='usage');
  const judges=new Set([board.assignments.torso, ...calls.filter(e=>/^(blind|history|regression)\//.test(e.operation ?? '')).map(e=>e.modelId)]);
  const used=new Set(calls.filter(e=>e.operation?.startsWith('execute/')).map(e=>e.modelId));
  const usedModels=new Set(input.candidatePool.filter(m=>used.has(m.id)).map(m=>m.modelId));
  const judgeModels=new Set(input.candidatePool.filter(m=>judges.has(m.id)).map(m=>m.modelId));
  const eligible=pool.filter(m=>!judgeModels.has(m.modelId) && !denied.includes(m.id) &&
    Number.isFinite(m.inputPricePer1M) && Number.isFinite(m.outputPricePer1M));
  const pick=(side:'main'|'secondary',partner?:ModelConfig)=>{
    const slot=side==='main'?'right_arm':'left_arm';
    const assignment=originalSlots[slot];
    const pinned=isSlotPinned(task,assignment);
    const fixed=task.slotAssignments?.[slot]?.modelId ?? assignment.modelId;
    const possible=eligible.filter(m=>m.modelId!==partner?.modelId && (!challenge || !usedModels.has(m.modelId)) &&
      (!pinned || m.id===fixed));
    const ranked=rankModelsForPrompt(possible,rawScores,inferTaskRequiredSkills(task.mode,confirmedRequest,slot));
    return ranked.find(m=>m.id===board.assignments[slot]) ?? ranked.find(m=>!usedModels.has(m.modelId)) ?? ranked[0];
  };
  if (challenge) {
    const side=incumbent.lane==='main'?'secondary':'main';
    const next=pick(side);
    if (!next) return {reason:'没有符合锁定与独立审查约束的新挑战者'};
    return {round:{wave,kind:'challenger',models:{[side]:next.id},incumbent:incumbent.id,
      reason:'淘汰赛由新模型从原始基线挑战晋级版本'}};
  }
  const main=pick('main');
  const secondary=main && pick('secondary',main);
  if (!main || !secondary) return {reason:'没有两个可独立执行且保留审查角色的模型'};
  return {round:{wave,kind:'restart',models:{main:main.id,secondary:secondary.id},
    reason:'主控在返工时请求从原始基线重新竞争'}};
}

export function planCompetition(input:DeliveryInput, runs:RunStore, pool:ModelConfig[], wave:number,
  requested:boolean, incumbent?:CandidateReport) {
  const board=input.task.runtime!;
  const key='competition/'+wave;
  const saved=runs.get<RoundChoice>(board.runId,key);
  const choice=saved ?? choose(input,pool,runs.get<string[]>(board.runId,'denied') ?? [],wave,requested,incumbent);
  if (!saved) runs.put(board.runId,key,choice);
  const {round,reason}=choice;
  const delivery=input.task.delivery!;
  if (round) {
    if (round.wave!==wave || (round.incumbent && round.incumbent!==incumbent?.id) ||
        Object.values(round.models).some(id=>!pool.some(m=>m.id===id))) throw new Error('竞争检查点与当前版本不一致');
    delivery.mode=board.mode='compete';
    if (!delivery.rounds?.some(r=>r.wave===wave)) (delivery.rounds ??= []).push(round);
    if (round.models.main) board.assignments.right_arm=round.models.main;
    if (round.models.secondary) board.assignments.left_arm=round.models.secondary;
  }
  if (round || reason) runs.record(input.task,'RouteChanged',round?.reason ?? reason!,{key});
  return round;
}
