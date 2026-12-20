import { describeCheck } from '../../services/verificationLabels';
import { PERMISSION_TIERS } from '../../data/initialPolicies';
import { formatCny } from '../../services/pricing';
import type { AcceptanceCheck, Delivery } from '../../types/domain';
import { useState } from 'react';

const names = { fast: '快速单路', standard: '标准复核', cooperate: '协作分工', compete: '同题竞争' };

const lanes = { main: '主执行', secondary: '副执行', fusion: '融合' };
const resultLabels = { passed: '通过', failed: '失败', blocked: '受阻', unverified: '未验证', notApplicable: '不适用' };
export const checkLabel = (check: AcceptanceCheck) =>
  check.status ? resultLabels[check.status] : check.met ? '通过' : '未验证';
export const proofNames: Record<NonNullable<AcceptanceCheck['requires']>, string> = {
  diff: '差异', command: '命令', browser: '页面', document: '文档',
  workflow: '流程', history: '历史', assertion: '断言', replay: '回放',
};

export function DeliveryDetails({ delivery }: { delivery: Delivery }) {
  const [failedIds, setFailedIds] = useState<Record<string, boolean>>({});
  const local = delivery.executionPath === 'local';
  const reviewed = !local && delivery.executionPath !== 'solo';
  return (
    <section aria-label="验收证据" className="mb-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
        <strong>{local ? '本地检查' : reviewed ? names[delivery.mode] : '单 Agent · 本地验证'}</strong>
        <span>
          {PERMISSION_TIERS.find(t => t.id === delivery.tier)?.cnLabel ?? delivery.tier}
          {!local && ` · 最多 ${delivery.maxWaves} 轮`}
        </span>
      </div>
      {delivery.candidates.map((c) => (
        <details
          key={c.id}
          open={delivery.selected === c.id}
          className="break-words [overflow-wrap:anywhere] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2"
        >
          <summary className="cursor-pointer leading-6" title={c.id}>
            {local ? '仅检查' : `第 ${c.wave} 轮`}{reviewed && ' · ' + c.id}
            {!local && delivery.selected === c.id ?
              delivery.published === false ? ' · 仅预览，未写入工作区' : ' · 已选用' : ''}
            <span
              className={c.passed ? 'ml-2 text-[var(--tone-ok-text)]' : 'ml-2 text-[var(--tone-warn-text)]'}
            >
              {c.passed ? '合格' : '未通过'} · {c.checks.filter((r) => r.met).length}/{c.checks.length} 项
            </span>
          </summary>
          {(c.workspaceRevision || c.lane || c.tokens !== undefined) && <div className="run-panel">
            {c.workspaceRevision && <p title={c.workspaceRevision}>需求 v{c.requirementVersion} · 工作区 {c.workspaceRevision.slice(0, 12)}</p>}
            {c.verifiedAt && <p>验证于 {new Date(c.verifiedAt).toLocaleString('zh-CN')}</p>}
            {c.evidence.map(({id, measurement:m}) => m && <p key={id}>
              {m.label} {m.value} · {m.samples} 个样本 · {m.direction === 'max' ? '越高越好' : '越低越好'}
            </p>)}
            {delivery.rounds?.filter(r=>r.wave===c.wave).map(r=><p key={r.wave}>{r.reason}</p>)}
            {!local && <p>{c.kind === 'integrated' ? '联合执行' : c.lane ? lanes[c.lane] : '执行'}
              {!!c.authors?.length && ' · ' + c.authors.join('、')}</p>}
            <p>{c.kind === 'fusion' ? '来源合计' : '本轮执行'} {c.costCny == null ? '费用未知' : formatCny(c.costCny)}
              {c.tokens !== undefined && ' · ' + c.tokens + ' Token'}
              {c.durationMs !== undefined && ' · ' + (c.durationMs / 1000).toFixed(1) + ' 秒'}</p>
            {reviewed && c.reviewTokens !== undefined && <p>独立审查 {c.reviewCostCny == null ? '费用未知' : formatCny(c.reviewCostCny)}
              {' · ' + c.reviewTokens + ' Token'}</p>}
            {c.eliminatedBy && <p>未晋级 · 晋级候选 {c.eliminatedBy}</p>}
            {!!c.parents?.length && <p>来源 {c.parents.join('、')}</p>}
            {reviewed && c.reviewer && <p>审查 {c.reviewer}</p>}
          </div>}
          {!!c.files?.length && <details className="run-panel">
            <summary>候选差异 · {c.files.length} 个文件</summary>
            {c.files.map(file => <details key={file.path}>
              <summary>{file.path} +{file.additions} −{file.deletions}</summary>
              <pre className="max-h-56 overflow-auto">{file.hunks.map((h, i) =>
                <span className="block" key={i} data-diff={h.type}>{h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' '}{h.line}</span>)}</pre>
            </details>)}
          </details>}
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
                {checkLabel(row)}
              </span>
              {!row.checks?.length && row.requires && (
                <span className="text-[var(--text-secondary)]" title="所需证据类型">
                  （需{proofNames[row.requires]}证据）
                </span>
              )}
              {' · '}
              {row.text}
              <div className="text-[var(--text-secondary)]">
                {row.checks?.map(check => {
                  const result = row.checkResults?.find(r => r.id === check.id);
                  return <p key={check.id}>
                    {describeCheck(check)} · {resultLabels[result?.status ?? 'unverified']}
                    {!!result?.evidence.length && ' · ' + result.evidence.join('、')}
                    {result?.reason && ' · ' + result.reason}
                  </p>;
                })}
                {!row.checks?.length && row.evidence?.join('、')} {row.reason}
                {row.verifiedAt && <p title={[row.candidateId, row.workspaceRevision].join(' · ')}>
                  {reviewed && row.candidateId && row.candidateId + ' · '}v{row.requirementVersion} · {row.workspaceRevision?.slice(0, 12)} · {new Date(row.verifiedAt).toLocaleString('zh-CN')}
                </p>}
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
                failedIds[`${c.id}:${e.id}`] ? (
                  <p role="status" className="my-2 text-[11px] text-[var(--text-muted)]">
                    截图加载失败，无法预览（{e.label}）
                  </p>
                ) : (
                  <img
                    alt={e.label}
                    loading="lazy"
                    className="my-2 max-w-full rounded"
                    onError={() =>
                      setFailedIds((prev) => ({ ...prev, [`${c.id}:${e.id}`]: true }))
                    }
                    src={
                      '/api/evidence/' +
                      e.screenshot.split(/[\\/]/).slice(-2).map(encodeURIComponent).join('/')
                    }
                  />
                )
              )}
            </details>
          ))}
        </details>
      ))}
    </section>
  );
}
