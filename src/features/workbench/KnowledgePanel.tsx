import { useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { knowledgeFor, type KnowledgeEdit } from '../../services/runtimeApi';
import { formatCny } from '../../services/pricing';
import type { TaskRecord } from '../../types/domain';
import type { ProjectKnowledge, PreferenceRole } from '../../types/learning';

const scope = { all: '主控和执行', head: '仅主控', right_arm: '仅主执行', left_arm: '仅副执行' };
const labels = { user: '长期偏好', model: '模型', project: '项目', experience: '经验' };
const states = { candidate: '候选', observation: '观察', verified: '已验证', degraded: '已降权', invalid: '已失效',
  tested: '已测试', active: '已启用', disabled: '已停用' };
const role = { execution: '执行', repair: '返工', review: '审查' };
const metric = (n: number | null) => n === null ? '未确定' : n.toFixed(3);
type Approval = { title: string; consequence: string; edit: KnowledgeEdit };

export function KnowledgePanel({ task }: { task: TaskRecord }) {
  const [data, show] = useState<ProjectKnowledge>();
  const [approval, ask] = useState<Approval>();
  const [draft, editDraft] = useState<{ id?: string; text: string; role?: PreferenceRole | 'all' }>({ text: '' });
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const locked = task.running || !!task.runtime?.recovery || pending;
  const update = async (edit?: KnowledgeEdit) => {
    if (lock.current || (edit && (locked || !data))) return;
    lock.current = true;
    setPending(true);
    setError('');
    ask(undefined);
    try {
      const result = await knowledgeFor(task, edit && data ? { edit, revision: data.revision } : undefined);
      show(result);
      if (edit?.action === 'save' || edit?.action === 'clear' || (draft.id && !result.entries.some(e => e.id === draft.id)))
        editDraft({ text: '' });
    } catch (e) {
      setError(e instanceof Error ? e.message : '项目记忆读取失败');
    } finally {
      lock.current = false;
      setPending(false);
    }
  };
  if (!task.workspacePath) return null;
  return (
    <details className="inspector-section run-panel select-text" onToggle={e => {
      if (e.target === e.currentTarget && e.currentTarget.open) void update();
    }}>
      <summary>项目记忆与复用检查{data && (data.enabled ? ' · 已开启' : ' · 已关闭')}</summary>
      <p>{task.workspacePath}</p>
      <button className="chrome-button" type="button" onClick={() => void update()} disabled={pending}>
        {pending ? '同步中…' : '刷新记忆'}
      </button>
      {error && <p role="alert">{error}</p>}
      {data && <>
        <fieldset disabled={locked}>
          <label>在本项目中学习与召回
            <input type="checkbox" checked={data.enabled} onChange={e => void update({ action: 'toggle', enabled: e.target.checked })} />
          </label>
          <p>仅用于当前项目。恢复时沿用已确认的记忆。独立盲审不会读取偏好。</p>
          <form onSubmit={e => { e.preventDefault(); void update({ action: 'save', ...draft }); }}>
            <textarea value={draft.text} rows={2} placeholder="只写希望长期保留的偏好"
              aria-label="长期偏好" maxLength={2000} onChange={e => editDraft({ ...draft, text: e.target.value })} />
            <label>偏好适用角色
              <select aria-label="偏好适用角色" value={draft.role ?? 'all'}
                onChange={e=>editDraft({...draft,role:e.target.value as keyof typeof scope})}>
                {Object.entries(scope).map(([id,name])=><option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <button type="submit" className="chrome-button" disabled={!draft.text.trim()}>
              {draft.id ? '保存修改' : '保存偏好'}
            </button>
            {draft.id && <button className="chrome-button" type="button" onClick={() => editDraft({ text: '' })}>取消编辑</button>}
          </form>
          <details>
            <summary>记忆条目 · {data.entries.length}</summary>
            {data.entries.map(item => <details key={item.id}>
              <summary>{labels[item.kind]} · {item.enabled ? states[item.state] : '已关闭'}
                {task.runtime?.usedMemories.includes(item.id) && ' · 本次已使用'} · {item.text.slice(0, 25)}</summary>
              <p>{item.text}</p>
              {item.kind === 'user' && <p>适用角色 · {scope[item.role ?? 'all']}</p>}
              {item.kind === 'model' && <p>此条为摘要。关闭或删除摘要不影响模型统计。可关闭项目学习，或清除项目记忆来移除统计。</p>}
              {item.problem && <p>{item.problem} · {item.rootCause} · {item.method}</p>}
              {item.kind !== 'user' && <p>成功 {item.successes} · 失败 {item.failures} · 可信度 {metric(item.reliability)}</p>}
              <p>版本 {item.version} · {item.lastVerified ?? item.updatedAt}</p>
              <p>来源 {item.source}</p>
              {item.origins?.map(o=><p key={o.run}>来源 {o.run} · 版本 {o.version.slice(0,12)}</p>)}
              {item.evidence.map((e, i) => <p key={i}>{e}</p>)}
              {item.kind === 'user' && <button className="chrome-button" onClick={() => {
                editDraft({ id: item.id, text: item.text, role:item.role ?? 'all' });
              }}>编辑</button>}
              <button className="chrome-button" onClick={() => void update({ action: 'enable', id: item.id, enabled: !item.enabled })}>
                {item.enabled ? '关闭条目' : '开启条目'}
              </button>
              <button className="chrome-button" onClick={() => ask({ title: '删除这条记忆？',
                consequence: item.text.slice(0, 100), edit: { action: 'delete', id: item.id } })}>删除记忆</button>
            </details>)}
          </details>
          <details>
            <summary>模型表现 · {data.profiles.length} 组</summary>
            <p>按模型版本、任务类型和难度统计。客观检查结果仅作为运行反馈。</p>
            {data.profiles.map((p, i) => <details key={i}>
              <summary>{p.model} · {role[p.role]} · 成功 {p.successes}/{p.samples}</summary>
              <p>{p.version} · {p.category} · {p.difficulty}</p>
              <p>平均返工 {p.avgReworks.toFixed(1)} · {Math.round(p.avgTokens)} Token · 窗口 {p.window}</p>
              <p>{p.avgCost === null ? '费用未知' : formatCny(p.avgCost)} · {p.avgLatency === null ? '耗时未知' : Math.round(p.avgLatency) + ' ms'}</p>
              <p>置信度样本 {p.reliability.count} · {p.reliability.uncertain ? '样本不足' :
                'Brier ' + metric(p.reliability.brier) + ' · ECE ' + metric(p.reliability.ece)}</p>
              <p>{p.defects.join('、')}</p>
            </details>)}
            {data.pairs.map((p, i) => <p key={i}>{p.a} × {p.b} · 共同失败 {p.failedTogether}/{p.count} ·
              {p.uncertain ? '样本不足' : '相关性 ' + metric(p.correlation) + ' · 互补率 ' + (100 * p.complement).toFixed(1) + '%'}</p>)}
          </details>
          <details>
            <summary>复用检查 · {data.recipes.length}</summary>
            {data.recipes.map(r => {
              const identity = { id: r.id, version: r.version };
              const rollback = data.recipes.some(other => other.id === r.id && other.state === 'active' && other.version > r.version);
              return <details key={r.id + '/' + r.version}>
                <summary>{r.kind} · {r.file} · v{r.version} · {states[r.state]}</summary>
                <p>隔离只读 · {r.created}</p>
                {r.scope ? <p>仅适用于 {r.scope.mode} · {r.scope.category} · {r.scope.tier} · 约束 {r.scope.constraintsHash.slice(0,8)}</p>
                  : <p>旧版本未登记适用范围，仅保留历史记录。</p>}
                {r.origins?.length ? r.origins.map(o=><p key={o.run}>来源 {o.run} · 版本 {o.version.slice(0,12)}</p>) :
                  <p>{r.evidence.join('、')}</p>}
                {r.tests.map((test, i) => <p key={i}>{test}</p>)}
                {r.scope && (r.state === 'active' ? <button className="chrome-button" onClick={() => void update({ action: 'disable', ...identity })}>停用检查</button>
                  : <button className="chrome-button" disabled={!data.enabled} onClick={() => void update({ action: 'test', ...identity })}>隔离测试</button>)}
                {r.scope && (r.state === 'tested' || (r.state === 'disabled' && r.reviewedAt)) &&
                  <button className="chrome-button" disabled={!data.enabled} onClick={() => ask({
                    title: rollback ? '回滚到此版本？' : '批准启用此检查？',
                    consequence: r.file + ' v' + r.version + ' 将参与后续验收。权限限于隔离只读。',
                    edit: { action: rollback ? 'rollback' : 'activate', approved: true, ...identity },
                  })}>{rollback ? '审核并回滚' : '审核并启用'}</button>}
                <button className="chrome-button" onClick={() => ask({ title: '删除此版本？', consequence: r.file + ' v' + r.version,
                  edit: { action: 'delete', ...identity } })}>删除检查</button>
              </details>;
            })}
          </details>
          <button className="chrome-button" type="button" onClick={() => ask({
            title: '清除本项目的记忆？', consequence: '将删除此项目的偏好、角色记忆、经验、能力统计与复用检查。会话仍会保留。',
            edit: { action: 'clear', approved: true },
          })}>清除项目记忆</button>
        </fieldset>
        <ConfirmDangerDialog open={!!approval} title={approval?.title ?? ''} consequence={approval?.consequence ?? ''}
          onConfirm={() => { if (approval) void update(approval.edit); }} onCancel={() => ask(undefined)} />
      </>}
    </details>
  );
}
