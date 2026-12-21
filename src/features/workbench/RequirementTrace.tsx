import type { TaskRecord } from '../../types/domain';
import { requirementTrace, traceLabels } from '../../services/requirementTrace';

const stateNames={pending:'待回复',delivered:'已送达',acknowledged:'已确认',disputed:'待裁决'};
const defectNames={open:'待修复',blocked:'受阻',retest:'待复测',verified:'已复测'};
export function RequirementTrace({task}:{task:TaskRecord}) {
  const trace=requirementTrace(task),b=task.runtime;
  if(!trace||!b)return null;
  const messages=b.team?.requirement===trace.version?b.team.messages:[];
  const defects=b.defects?.filter(d=>d.requirement===trace.version)??[];
  return <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
    {b.steering&&<details>
      <summary>需求更新 · v{b.steering.version} → v{trace.version}</summary>
      {trace.changes?.map(c=><p key={c.key}>{c.content}</p>)}
      <p>复用 {b.steering.reused.join('、')||'无'} · 重开 {b.steering.reopened.join('、')||'无'}</p>
      {!!b.steering.removed.length&&<p>撤销 {b.steering.removed.join('、')}</p>}
    </details>}
    {!!trace.items.length&&<details>
      <summary>逐项验收 · {trace.items.filter(i=>i.status==='passed').length}/{trace.items.length}</summary>
      <p>依据需求 v{trace.version} 的用户原文{trace.inputs.length?' · 已读取 '+trace.inputs.join('、'):''}</p>
      {trace.candidate&&<p>{trace.published?'已交付':'候选'} {trace.candidate} · <code>{trace.revision?.slice(0,12)}</code></p>}
      {trace.items.map(i=><details key={i.id}>
        <summary>{i.id} · {traceLabels[i.status]} · {i.behavior}</summary>
        {i.focus&&<div>
          <p>关键流程 · {i.focus.owner} 负责 {i.focus.action} → {i.focus.expected}</p>
          <p>风险 {i.focus.risk} · 影响 {i.focus.impact}</p>
          <p>核实计划 {i.focus.experiment}</p>
        </div>}
        <p>责任节点 {i.owners.join('、')}</p>
        {i.files.length>0&&<p>涉及文件 {i.files.join('、')}</p>}
        {i.reason&&<p>{i.reason}</p>}
        {i.evidence.map(e=><p key={e.id} title={e.digest}>{e.id} · {e.label} · {e.digest?.slice(0,12)}</p>)}
        {!i.evidence.length&&<p>尚无所选版本的有效证据</p>}
      </details>)}
    </details>}
    {!!defects.length&&<details>
      <summary>缺陷与复测 · {defects.filter(d=>d.status!=='verified').length} 项待处理</summary>
      {defects.map(d=><details key={d.id}>
        <summary>{defectNames[d.status]} · {d.file??d.scenario}{d.line?' 第 '+d.line+' 行':''}</summary>
        <p>负责人 {d.assignedTo} · 首次 {d.firstRevision.slice(0,12)}</p>
        <p>复现 {d.scenario} · {d.next}</p>
        {d.attempts.map((a,i)=><details key={i}>
          <summary>{a.outcome==='passed'?'通过':a.outcome==='blocked'?'受阻':'失败'} · {a.revision.slice(0,12)}</summary>
          <p>预期 {a.expected}</p><p>实测 {a.actual}</p>
          <p title={a.evidence}>证据 {a.evidence.slice(0,12)} · 环境 {a.environment.slice(0,12)}</p>
        </details>)}
      </details>)}
    </details>}
    {!!messages.length&&<details>
      <summary>团队协商 · {messages.length} 条</summary>
      {messages.map(m=><details key={m.id}>
        <summary>{m.from} → {m.to} · {stateNames[m.status]}</summary>
        <p>{m.body}</p>
        {m.change&&<p>兼容措施 {m.change.compatibility} · 回归 {m.change.regressions.join('、')}</p>}
        <p title={m.revision}>版本 {m.revision.slice(0,12)} · 证据 {m.evidence.join('、')||'无'}</p>
      </details>)}
    </details>}
    {!!b.compactions?.length&&<details>
      <summary>上下文压缩 · {b.compactions.length} 次</summary>
      {b.compactions.map(c=><p key={c.operation+'/'+c.step} title={c.archive}>
        {c.operation} 第 {c.step} 步 · 估计 {c.before} → {c.after} Token · 归档 {c.removed} 条</p>)}
    </details>}
  </div>;
}
