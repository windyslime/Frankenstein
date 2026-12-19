import { useEffect, useState } from 'react';
import { requirementHistory } from '../../services/runtimeApi';
import type { TaskRecord } from '../../types/domain';
import type {
  RequirementChange,
  RequirementHistory,
  RequirementVersionEntry,
} from '../../types/runtime';

const formatTime = (value: string) => {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return new Date(time).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
};

const proofLabel = (value?: string) => value ?? '未要求证据类型';

function DeltaList({ label, added, removed }: { label: string; added: string[]; removed: string[] }) {
  return <>
    {added.map((text, index) => (
      <p key={'add-' + label + index} data-diff="add">+ 新增{label}：{text}</p>
    ))}
    {removed.map((text, index) => (
      <p key={'del-' + label + index} data-diff="del">− 移除{label}：{text}</p>
    ))}
  </>;
}

function ChangeSummary({
  change, previous, current,
}: {
  change: RequirementChange;
  previous: RequirementVersionEntry['requirement'];
  current: RequirementVersionEntry['requirement'];
}) {
  const anyChange = change.material || change.workspaceRevisionChanged;
  return (
    <div className="mt-1 space-y-0.5">
      <p>相对 v{change.fromVersion}：{anyChange ? '有变更' : '无变更'}</p>
      {change.goalChanged && <p>目标：{previous.intent.what} → {current.intent.what}</p>}
      {change.whyChanged && <p>目的：{previous.intent.why || '未指定'} → {current.intent.why || '未指定'}</p>}
      {change.requestChanged && <p>用户原文已修改</p>}
      {change.workspaceRevisionChanged && <p>工作区基线已变更</p>}
      <DeltaList label="验收项" added={change.addedCriteria} removed={change.removedCriteria} />
      {change.changedCriteria.map((criterion, index) => (
        <p key={'changed-criterion-' + index} data-diff="add">
          ~ 验收证据要求：{criterion.text}（{proofLabel(criterion.before)} → {proofLabel(criterion.after)}）
        </p>
      ))}
      <DeltaList label="限制" added={change.addedConstraints} removed={change.removedConstraints} />
      <DeltaList label="做法" added={change.addedMethods} removed={change.removedMethods} />
      <DeltaList label="偏好" added={change.addedPreferences} removed={change.removedPreferences} />
    </div>
  );
}

export function RequirementVersionHistory({ task }: { task: TaskRecord }) {
  const version = task.runtime?.requirementVersion ?? 0;
  const [open, setOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [history, setHistory] = useState<RequirementHistory | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setHistory(null);
    setError('');
    setOpen(false);
  }, [task.id]);

  useEffect(() => {
    if (!open || !version) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    requirementHistory(task.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setHistory(result);
    }).catch(reason => {
      if (controller.signal.aborted) return;
      setHistory(null);
      setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [open, task.id, version, reload]);

  if (!task.runtime) return null;
  const versions = history ? [...history.versions].reverse() : [];

  return (
    <details className="requirement-history">
      <summary onClick={() => { setOpen(true); setReload(value => value + 1); }}>
        需求版本历史{history ? ' · ' + history.versions.length : ''}
      </summary>
      {error && <p role="alert">需求版本记录读取失败：{error}</p>}
      {error && <button type="button" onClick={() => setReload(value => value + 1)}>重试读取需求版本</button>}
      {loading && !history && <p>正在读取需求版本…</p>}
      {history && history.versions.length === 0 && <p>尚无已确认的需求版本</p>}
      {history && versions.length > 0 && (
        <div>
          {versions.map(entry => {
            const { requirement, integrityOk, changeFromPrevious } = entry;
            const previous = changeFromPrevious
              ? history.versions.find(item => item.requirement.version === changeFromPrevious.fromVersion)?.requirement
              : undefined;
            return (
              <section key={requirement.version} data-requirement-version={requirement.version}>
                <p>
                  <strong>v{requirement.version}{history.currentVersion === requirement.version ? ' · 当前版本' : ''}</strong>
                  {' · '}{formatTime(requirement.confirmedAt)}
                  {' · '}{requirement.acceptance.length} 项验收
                  {' · '}{integrityOk ? '摘要完整' : '摘要校验失败'}
                </p>
                {!integrityOk && (
                  <p role="alert">需求摘要校验失败：该版本内容与用户确认时的摘要不一致，不能作为验证依据。</p>
                )}
                {previous && changeFromPrevious && (
                  <ChangeSummary change={changeFromPrevious} previous={previous} current={requirement} />
                )}
                {!changeFromPrevious && <p>首个已确认版本</p>}
                <p>原文：{requirement.request}</p>
              </section>
            );
          })}
          <button type="button" onClick={() => setReload(value => value + 1)}>刷新需求版本</button>
        </div>
      )}
    </details>
  );
}
