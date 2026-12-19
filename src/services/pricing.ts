import type { LedgerEvent, ModelConfig, ModelPrices, TaskRecord } from '../types/domain';

export function rate(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function priceLabel(model: ModelPrices, compact = false) {
  const prices = [model.inputPricePer1M, model.cachedInputPricePer1M, model.outputPricePer1M].map(rate);
  if (prices.every(p => p === null)) return '价格未知';
  if (prices.every(p => p === 0)) return '免费';
  const label = prices.includes(null) ? '部分未知' : '付费';
  const [input, cached, output] = prices.map(p => p === null ? '未知' : `¥${p}`);
  return compact ? `${label} · 入${input} / 出${output} 每百万` : `${label} · 入${input} · 缓${cached} · 出${output}`;
}

export interface CostEstimate {
  costCny: number | null;
  excluded: string[];
  free: boolean;
}

interface Usage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
}

export function estimateUsage(model: ModelConfig, usage: Usage): CostEstimate {
  const missing: string[] = [];
  let cost = 0;
  const count = (name: string, tokens: number | undefined, price: number | null) => {
    const amount = rate(tokens);
    if (amount === 0 || price === 0) return;
    const unitPrice = rate(price);
    if (amount === null || unitPrice === null) {
      missing.push(name + (amount === null ? '用量' : '单价'));
      return;
    }
    cost += amount * unitPrice / 1_000_000;
  };
  const cached = usage.cachedInputTokens ?? 0;
  const written = usage.cacheCreationTokens ?? 0;
  if (usage.inputTokens !== undefined && rate(usage.inputTokens) !== null && cached + written > usage.inputTokens) {
    missing.push('输入缓存拆分异常');
  } else {
    count('输入', usage.inputTokens === undefined ? undefined : usage.inputTokens - cached - written, model.inputPricePer1M);
  }
  count('缓存输入', cached, model.cachedInputPricePer1M);
  count('缓存写入', written, null);
  count('输出', usage.outputTokens, model.outputPricePer1M);
  const name = model.name === model.modelId ? model.name : `${model.name} / ${model.modelId}`;
  return {
    costCny: missing.length && !cost ? null : cost,
    excluded: missing.length ? [`${name}（${model.providerName} · 缺${missing.join('、')}）`] : [],
    free: !missing.length && model.inputPricePer1M === 0 && model.cachedInputPricePer1M === 0 && model.outputPricePer1M === 0,
  };
}

function combine(estimates: CostEstimate[]): CostEstimate {
  const excluded = [...new Set(estimates.flatMap(e => e.excluded))];
  const total = estimates.reduce((sum, e) => sum + (e.costCny ?? 0), 0);
  return {
    costCny: !estimates.length || (excluded.length && !total) ? null : total,
    excluded,
    free: estimates.length > 0 && estimates.every(e => e.free),
  };
}

export const rigBasis = '每个已分配角色按 800 输入、150 输出 token 估算，不含缓存、重试和备用模型。';

export function estimateRig(models: ModelConfig[]) {
  return combine(models.map(m => estimateUsage(m, { inputTokens: 800, outputTokens: 150 })));
}

export function formatCny(cost: number): string {
  if (!Number.isFinite(cost)) return '—';
  if (cost < 0) return '-' + formatCny(-cost);
  if (cost > 0 && cost < 0.00000001) return '低于 ¥0.00000001';
  return '¥' + cost.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
}

export function formatCost(estimate: CostEstimate) {
  if (estimate.costCny === null) return estimate.excluded.length ? '费用未知' : '—';
  if (estimate.free) return '免费';
  return (estimate.excluded.length ? '已知 ' : '') + formatCny(estimate.costCny);
}

export function costCoverage(estimate: CostEstimate) {
  return estimate.excluded.length
    ? `仅计已知部分，上限未知。未计价项涉及 ${estimate.excluded.join('、')}。`
    : '';
}

// Old rollups used placeholder prices and a one-cent minimum. Keep them in
// history without mixing them into the subtotal of priced calls.
function eventEstimate(event: LedgerEvent): CostEstimate | null {
  if (event.type === 'usage') return {
    costCny: event.costCny,
    excluded: event.excluded ?? [],
    free: event.free ?? false,
  };
  if (!event.tokens && !event.costCny) return null;
  return { costCny: null, excluded: [`${event.model}（旧记录，单价未核实）`], free: false };
}

export function eventCostLabel(event: LedgerEvent) {
  const estimate = eventEstimate(event);
  if (!estimate) return '';
  if (event.type !== 'usage' && event.costCny) return `旧估算 ${formatCny(event.costCny)}（未核实）`;
  return formatCost(estimate);
}

export function taskCosts(tasks: TaskRecord[]) {
  const estimates: CostEstimate[] = [];
  for (const task of tasks) {
    let recorded = 0;
    for (const event of task.ledger) {
      const estimate = eventEstimate(event);
      if (estimate) estimates.push(estimate);
      recorded += event.costCny ?? 0;
    }
    if (task.spentCny - recorded > 1e-8) {
      estimates.push({ costCny: null, excluded: ['旧记录（模型明细缺失）'], free: false });
    }
  }
  return combine(estimates);
}
