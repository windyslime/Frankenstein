import type {TaskRecord} from '../types/domain';

/** A receipt is valid only at the end of a checked stream. Catalog price,
 * partial credits and a previous run's usage cannot establish this total. */
export function freeBilling(task:TaskRecord){
  const board=task.runtime;
  if(!board?.channel)return;
  const {model,receipts}=board.channel;
  const usage=task.ledger.filter(e=>e.type==='usage'&&e.runId===board.runId);
  const unresolved=board.channel.unresolvedModel||board.recovery?.unresolved.some(key=>key.startsWith('model/'));
  const verified=receipts.filter(r=>r.verified===true&&r.responseCredit===0).length;
  const mismatch=!!unresolved||verified!==receipts.length||verified!==usage.length||
    usage.some(e=>e.outcomeUnknown||e.identityUnconfirmed||e.costCny!==0||e.modelId!==model);
  const state=mismatch?'unknown':verified?'verified':'none';
  const detail=state==='unknown'?'费用待核对':state==='verified'?'已核实 '+verified+' 次零扣费':
    board.executionPath==='local'?'本地检查，未请求模型':'尚无推理回执';
  return {state,model,verified,calls:usage.length,detail};
}

export const billingReasons={
  rate:'费率、有效期或近期零扣费凭证未能核实。',
  status:'网关状态不可用、已过期或没有可用的免费额度。',
  account:'当前可调度账号的免费条件未全部确认。',
  gap:'有请求缺失完整计费回执，或后续请求记录无法核实。',
  unresolved:'存在未决请求，缺少更新的零扣费凭证。',
  verified:'本地免费条件通过。实际调用还将核对连接、模型与账单。'
} as const;
export type BillingStatus={scope:'local-billing';requests:0;eligible:boolean;reason:keyof typeof billingReasons;
  checkedAt:number;zeroSampleAt?:number;freeUntil?:number};
