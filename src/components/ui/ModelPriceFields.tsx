import type { ModelPrices } from '../../types/domain';
import { rate } from '../../services/pricing';

const labels = {
  inputPricePer1M: '输入',
  cachedInputPricePer1M: '缓存输入',
  outputPricePer1M: '输出',
};

export function validatePrices(form: HTMLFormElement): { prices: ModelPrices; error?: string } {
  const data = new FormData(form);
  const prices: ModelPrices = {
    inputPricePer1M: null,
    cachedInputPricePer1M: null,
    outputPricePer1M: null,
  };
  for (const key of Object.keys(labels) as (keyof ModelPrices)[]) {
    const raw = String(data.get(key) ?? '').trim();
    if (!raw) continue;
    const parsed = rate(Number(raw));
    if (parsed === null) {
      return { prices, error: `${labels[key]}单价必须为不小于 0 的有限数字，未知请留空。` };
    }
    prices[key] = parsed;
  }
  return { prices };
}

export function readPrices(form: HTMLFormElement): ModelPrices {
  const data = new FormData(form);
  const price = (key: keyof ModelPrices) => {
    const raw = String(data.get(key) ?? '').trim();
    return raw ? rate(Number(raw)) : null;
  };
  return {
    inputPricePer1M: price('inputPricePer1M'),
    cachedInputPricePer1M: price('cachedInputPricePer1M'),
    outputPricePer1M: price('outputPricePer1M'),
  };
}

export function ModelPriceFields({ prices }: { prices?: ModelPrices }) {
  return (
    <fieldset className="text-xs">
      <legend>单价（元/百万 token）</legend>
      <p className="my-1.5 text-[11px] text-[var(--text-muted)]">未知请留空，确认免费时填 0。</p>
      <div className="grid grid-cols-3 gap-2">
        {(Object.keys(labels) as (keyof ModelPrices)[]).map(key => (
          <label key={key} className="text-[var(--text-secondary)]">
            {labels[key]}
            <input type="number" min="0" step="any" name={key} defaultValue={prices?.[key] ?? ''}
              placeholder="未知"
              className="mt-1 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-1.5 text-[var(--text-primary)]" />
          </label>
        ))}
      </div>
    </fieldset>
  );
}
