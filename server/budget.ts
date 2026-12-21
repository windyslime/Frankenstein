import { RunFailure } from './failures';
import type { AnatomicalSlotId, ModelConfig, TaskRecord } from '../src/types/domain';
import type { ExecutionPreferences } from '../src/types/runtime';
import { rate } from '../src/services/pricing';
import { fitOutput } from './modelLimits';

export function parsePreferences(input: unknown): ExecutionPreferences {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RunFailure('requirement', '无效的执行选项');
  const opts = input as Record<string, unknown>;
  if (Object.keys(opts).some(k => !['mode','strategy','fusion','tokenLimit','timeoutMs','providerId'].includes(k)) ||
      (opts.providerId !== undefined && (typeof opts.providerId !== 'string' || opts.providerId.trim() !== opts.providerId ||
        !opts.providerId || opts.providerId.length > 256)) ||
      (opts.mode !== undefined && !['auto','fast','standard','cooperate','compete'].some(m => m === opts.mode)) ||
      (opts.strategy !== undefined && !['sequential','parallel','elimination'].some(s => s === opts.strategy)) ||
      (opts.fusion !== undefined && typeof opts.fusion !== 'boolean') ||
      (opts.tokenLimit !== undefined && (!Number.isSafeInteger(opts.tokenLimit) || Number(opts.tokenLimit) < 1)) ||
      (opts.timeoutMs !== undefined && (!Number.isSafeInteger(opts.timeoutMs) ||
        Number(opts.timeoutMs) < 100 || Number(opts.timeoutMs) > 86_400_000)))
    throw new RunFailure('requirement', '服务商、执行模式、竞争策略或资源上限不正确');
  return { ...opts } as ExecutionPreferences;
}

// Leave tight budgets to the serial scheduler. These estimates choose only
// when to start independent requests, never replace the admission checks.
export function canOverlap(task:TaskRecord, a:ModelConfig, b:ModelConfig) {
  if (task.preferences?.tokenLimit) return false;
  if (a.providerId===b.providerId) {
    // Same-model roles use a shared admission queue. A single-lane provider
    // or competing priced reservations still require sequential admission.
    return a.id===b.id && a.modelId===b.modelId &&
      [a,b].every(m=>m.maxConcurrency>=2&&!m.inputPricePer1M&&!m.outputPricePer1M);
  }
  const estimated=[a,b].reduce((n,m)=>n+
    ((m.inputPricePer1M??0)*65536+(m.outputPricePer1M??0)*fitOutput(m, 65536))/1e6,0);
  return estimated < task.budgetCny-task.spentCny;
}

type Quota = { cost: number; tokens: number };
interface Reservation { reservedCostCny: number; maxOutputTokens: number; release(tokens: number, cost: number | null, inputTokens?: number): void }

// Admission is synchronous. Two executors cannot both observe an unreserved
// shared balance. Provider-reported costs replace the provisional reservation.
export class Budget {
  private lanes = new Map<AnatomicalSlotId, Quota>();
  private nodes = new Map<AnatomicalSlotId, Map<string, Quota>>();
  private reserved: Quota = { cost: 0, tokens: 0 };
  private readonly pending=new Set<()=>void>();
  private readonly start = performance.now();
  private refusal = '';
  get refusalReason() { return this.refusal; }
  private refused(reason: string): never {
    this.refusal = reason;
    throw new RunFailure('budget', reason);
  }

  constructor(private task: TaskRecord) {}

  // Calibrate only against measurements which carry their original estimate.
  // A short previous prompt cannot set a price ceiling on a much larger one.
  private meteredInput(model: ModelConfig, estimate: number) {
    const rows = this.task.ledger.flatMap(e => e.runId === this.task.runtime?.runId &&
      e.providerId === model.providerId && e.inputTokens && e.estimatedInput && e.type === 'usage' &&
      !e.outcomeUnknown && !e.excluded?.length && !!e.modelId && (!e.modelVersion || e.modelId !== model.id || e.modelVersion === model.version)
        ? [{ id:e.modelId, predicted:e.estimatedInput, actual:e.inputTokens }] : []).slice(-16);
    const same = rows.filter(e=>e.id===model.id);
    // A single model's meter never establishes how an unseen sibling is
    // billed. Only interpolate a shared flat block witnessed across at least
    // two distinct models. Versioned models need their own sample.
    const shared = new Set(rows.map(r=>r.id)).size >= 2 && (!model.version || same.length > 0);
    const sample = shared ? rows : same;
    const low = Math.min(...sample.map(e=>e.predicted));
    const high = Math.max(...sample.map(e=>e.predicted));
    if (sample.length>=3 && high>=2*low && estimate>=low && estimate<=high &&
        sample.every(e=>e.actual===sample[0].actual))
      return Math.max(sample[0].actual,Math.ceil(estimate/10));
    if (same.length<2 || estimate>4*Math.max(...same.map(e=>e.predicted))) return estimate;
    const ratio = Math.max(0.25, ...same.map(e=>e.actual/e.predicted));
    return Math.ceil(estimate * ratio);
  }

  private remaining() {
    const { ledger, preferences, budgetCny, spentCny } = this.task;
    const used = ledger.reduce((n,e) => n + (e.type === 'usage' ? e.tokens : 0), 0);
    return {
      cost: budgetCny - spentCny - this.reserved.cost,
      tokens: (preferences?.tokenLimit ?? Infinity) - used - this.reserved.tokens,
    };
  }

  // A hold is not a charge. When a sibling alone prevents admission, park
  // outside the dispatch journal. A wake-up never grants a reservation.
  pendingTokens(estimate:number,signal:AbortSignal) {
    signal.throwIfAborted();
    const remaining=this.remaining().tokens;
    if(remaining>estimate||remaining+this.reserved.tokens<=estimate)return;
    return new Promise<void>((resolve,reject)=>{
      const wake=()=>{
        this.pending.delete(wake);
        signal.removeEventListener('abort',wake);
        if(signal.aborted)reject(signal.reason);
        else resolve();
      };
      this.pending.add(wake);
      signal.addEventListener('abort',wake,{once:true});
    });
  }

  split(sides: number) {
    this.lanes.clear();
    if (!sides) return;
    const { cost, tokens } = this.remaining();
    for (const side of ['right_arm', 'left_arm'] as const)
      this.lanes.set(side, { cost: cost * 0.8 / sides, tokens: Math.floor(tokens * 0.8 / sides) });
  }

  limitNode(slot: AnatomicalSlotId, cost?: number, node?: string) {
    if (cost === undefined) return this.nodes.delete(slot);
    const spent = node ? this.task.ledger.filter(e => {
      if (e.type !== 'usage' || e.runId !== this.task.runtime?.runId) return false;
      const [kind,,,id] = e.operation?.split('/') ?? [];
      return kind === 'execute' && id === node;
    }).reduce((sum,e) => {
      // Match release() for successful but unpriced calls. A legacy record
      // with no reservation or an uncertain outcome remains conservative.
      const held = e.reservedCostCny;
      const known = !e.outcomeUnknown && !e.identityUnconfirmed &&
        held!==undefined && Number.isFinite(held) && held>=0;
      return sum+(e.costCny ?? (known ? held : cost));
    }, 0) : 0;
    const limits = this.nodes.get(slot) ?? new Map<string,Quota>();
    const quota = { cost:Math.max(0,cost-spent), tokens:Infinity };
    // Unnamed legacy calls use the most recent limit. Named workers share a
    // model queue, but must never see the budget of the last admitted sibling.
    if (node) limits.set(node, quota);
    limits.set('', quota);
    this.nodes.set(slot, limits);
  }

  timeLeft() { return (this.task.preferences?.timeoutMs ?? Infinity) - (this.task.runtime?.steering?.elapsedMs??0) - (performance.now() - this.start); }

  limitReason() {
    const left = this.remaining();
    if (left.tokens <= 0) return '本会话 Token 预算已耗尽';
    if (left.cost <= 0) return '本任务费用预算已耗尽';
    if (this.timeLeft() <= 0) return '本次运行时间预算已耗尽';
    return '';
  }

  exhausted() { return !!this.limitReason(); }

  reserve(slot: AnatomicalSlotId, model: ModelConfig, inputEstimate: number, outputLimit: number, operation?: string): Reservation {
    const remaining = this.remaining();
    const limits = this.nodes.get(slot);
    const node = operation?.match(/^execute\/\d+\/(?:main|secondary)\/([^/]+)\//)?.[1];
    if (limits && node && !limits.has(node)) this.refused('执行节点没有已登记的费用预算');
    const quotas = [this.lanes.get(slot), limits?.get(node ?? '')].filter((q): q is Quota => !!q);
    const money = Math.min(remaining.cost, ...quotas.map(q => q.cost));
    const tokens = Math.min(remaining.tokens, ...quotas.map(q => q.tokens));
    if (this.timeLeft() <= 0) this.refused('任务时间预算已耗尽');
    if (tokens <= inputEstimate) {
      const need = this.lanes.has(slot) ? Math.ceil((inputEstimate + 1) / 0.4) : inputEstimate + 1;
      if (this.task.runtime) this.task.runtime.tokenShortfall = Math.max(1, this.task.runtime.tokenShortfall ?? 0, need - remaining.tokens);
      this.refused('剩余 Token 预算不足以发起模型调用');
    }
    if (money <= 0 || !Number.isFinite(money)) this.refused('本轮费用预算已耗尽');
    const input = rate(model.inputPricePer1M);
    const output = rate(model.outputPricePer1M);
    const board = this.task.runtime!;
    if ((input === null || output === null) && !board.warnings.some(w => w.includes('计价不完整')))
      board.warnings.push('模型计价不完整，金额上限只能约束已知费用，请同时设置 Token 和时间上限');
    const estimatedInput = this.meteredInput(model,inputEstimate);
    const inputCost = estimatedInput * (input ?? 0) / 1e6;
    const affordable = output ? Math.floor((money - inputCost) * 1e6 / output) : Infinity;
    const maxOutputTokens = Math.min(outputLimit, tokens - inputEstimate, affordable);
    if (maxOutputTokens < 1 || inputCost > money) {
      const needed = inputCost + (output ?? 0) / 1e6;
      const gap = (this.lanes.has(slot) ? needed / 0.4 : needed) - remaining.cost;
      if (gap > 0) board.costShortfall = Math.max(board.costShortfall ?? 0,Math.ceil(gap*1e6)/1e6);
      this.refused('剩余预算不足以发起模型调用');
    }
    const hold = {
      cost: inputCost + maxOutputTokens * (output ?? 0) / 1e6,
      tokens: inputEstimate + maxOutputTokens,
    };
    this.reserved.cost += hold.cost;
    this.reserved.tokens += hold.tokens;
    for (const quota of quotas) {
      quota.cost -= hold.cost;
      quota.tokens -= hold.tokens;
    }
    let released = false;
    return { reservedCostCny:hold.cost, maxOutputTokens, release: (actualTokens, actualCost) => {
      if (released) return;
      released = true;
      this.reserved.cost = Math.max(0, this.reserved.cost - hold.cost);
      this.reserved.tokens = Math.max(0, this.reserved.tokens - hold.tokens);
      for(const wake of this.pending)wake();
      for (const quota of quotas) {
        quota.cost += hold.cost - (actualCost ?? hold.cost);
        quota.tokens += hold.tokens - actualTokens;
      }
      if ((actualCost ?? 0) > money || actualTokens > tokens) {
        const warning = '服务商返回用量超过本次额度，以实际报告计入账本';
        if (!board.warnings.includes(warning)) board.warnings.push(warning);
      }
    } };
  }
}
