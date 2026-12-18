import type { Delivery } from '../../types/domain';

const names = { fast: '快速单路', standard: '标准复核', cooperate: '协作分工', compete: '同题竞争' };

export function DeliveryDetails({ delivery }: { delivery: Delivery }) {
  return (
    <section aria-label="验收证据" className="mb-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
        <strong>{names[delivery.mode]}</strong>
        <span>
          {delivery.tier} · 最多 {delivery.maxWaves} 轮
        </span>
      </div>
      {delivery.candidates.map((c) => (
        <details
          key={c.id}
          open={delivery.selected === c.id}
          className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2"
        >
          <summary className="cursor-pointer leading-6">
            第 {c.wave} 轮 · {c.id} {delivery.selected === c.id ? '· 已选用' : ''}
            <span
              className={c.passed ? 'ml-2 text-[var(--tone-ok-text)]' : 'ml-2 text-[var(--tone-warn-text)]'}
            >
              {c.passed ? '合格' : '未通过'} · {c.checks.filter((r) => r.met).length}/{c.checks.length} 项
            </span>
          </summary>
          {c.checks.map((row) => (
            <div key={row.id} className="my-2 break-words leading-5">
              <span
                className={
                  row.met
                    ? 'text-[var(--tone-ok-text)]'
                    : row.status === 'failed'
                      ? 'text-[var(--tone-danger-text)]'
                      : 'text-[var(--tone-warn-text)]'
                }
              >
                {row.met ? '通过' : row.status === 'failed' ? '失败' : '未验证'}
              </span>
              {' · '}
              {row.text}
              <div className="text-[var(--text-secondary)]">
                {row.evidence?.join('、')} {row.reason}
              </div>
            </div>
          ))}
          {c.blockers.map((b, i) => (
            <p key={i} className="my-1 break-words text-[var(--tone-danger-text)]">
              {b}
            </p>
          ))}
          {c.evidence.map((e) => (
            <details key={e.id} className="mt-1.5 border-t border-[var(--border-hairline)] pt-1.5">
              <summary className="cursor-pointer break-all">
                {e.id} · {e.label} {!e.ok && '· 未通过'}
              </summary>
              <pre className="my-2 max-h-60 overflow-auto whitespace-pre-wrap break-all text-[11px]">
                {e.log}
              </pre>
              {e.screenshot && (
                <img
                  alt={e.label}
                  loading="lazy"
                  className="my-2 max-w-full rounded"
                  src={
                    '/api/evidence/' +
                    e.screenshot.split(/[\\/]/).slice(-2).map(encodeURIComponent).join('/')
                  }
                />
              )}
            </details>
          ))}
        </details>
      ))}
    </section>
  );
}
