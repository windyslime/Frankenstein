import { freeBilling } from '../../services/freeBilling';
import { RequirementTrace } from './RequirementTrace';
import { describeCheck, describeConstraints, describeRouting } from '../../services/verificationLabels';
import { useEffect, useState } from 'react';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import { costCoverage, formatCny, formatCost, taskCosts } from '../../services/pricing';
import { runEvents } from '../../services/runtimeApi';
import { useAppStore } from '../../store/useAppStore';
import { RequirementVersionHistory } from './RequirementVersionHistory';
import type { TaskRecord } from '../../types/domain';
import type { RunEvent, RunState } from '../../types/runtime';
import { modeNames, strategyNames } from './ExecutionControls';

export const runLabels: Record<RunState, string> = {
  Created: '新建', Understanding: '理解需求', AwaitingConfirmation: '待确认需求', Planning: '规划中',
  Executing: '执行中', Verifying: '客观验证', Reviewing: '独立审查', Reworking: '返工中', Replanning: '重新规划',
  AwaitingPermission: '待批准', Paused: '已暂停', Recovering: '恢复中', Completed: '已完成',
  PartiallyCompleted: '部分完成', Failed: '失败', Cancelled: '已停止',
};
const nodeLabels = { pending: '待执行', running: '执行中', done: '完成', failed: '失败', invalidated: '待重做' };
const checkpointLabels = { executed: '已执行', verified: '已验证', reviewed: '已审查', published: '已发布' };
const short = (value?: string) => value?.slice(0, 12) || '未记录';
const terminalStates: RunState[] = ['Completed', 'PartiallyCompleted', 'Failed', 'Cancelled'];
const formatTokens = (value: number) => Math.max(0, Math.round(value)).toLocaleString('zh-CN');
const formatSeconds = (ms: number) => `${Number((ms / 1000).toFixed(3))} 秒`;
const formatDuration = (ms: number) => {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)} 秒`;
  if (seconds < 60) return `${Math.round(seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
};

export function RuntimeSummary({ task }: { task: TaskRecord }) {
  const models = useAppStore(s => s.models);
  const board = task.runtime;
  if (!board) return null;
  const { nodes, checkpoints, requirement, errors, bestCandidateId, assignments } = board;
  const local=board.executionPath==='local';
  const solo=local||board.executionPath==='solo';
  const estimate = taskCosts([task]);
  const billing=freeBilling(task);
  const tokenLimit = task.preferences?.tokenLimit;
  const timeoutMs = task.preferences?.timeoutMs;
  // Same accounting as Budget/recovery: settled usage events only, tool events carry 0.
  const usedTokens = task.ledger.reduce((sum, event) => sum + (event.type === 'usage' ? event.tokens : 0), 0);
  const terminal = terminalStates.includes(board.state);
  const startedAt = Date.parse(board.startedAt);
  const endedAt = Date.parse(board.updatedAt);
  // Finished runs use their saved end; live runs show time elapsed at render.
  const elapsedMs = Number.isFinite(startedAt)
    ? terminal
      ? Number.isFinite(endedAt) ? Math.max(0, endedAt - startedAt) : undefined
      : Math.max(0, Date.now() - startedAt)
    : undefined;
  const elapsedLabel = terminal ? '耗时' : '已用时';
  const tokenText = tokenLimit === undefined
    ? `Token 已用 ${formatTokens(usedTokens)} · 未设上限`
    : `Token ${formatTokens(usedTokens)} / ${formatTokens(tokenLimit)}`;
  const elapsedText = elapsedMs === undefined
    ? `${elapsedLabel}未知`
    : `${elapsedLabel} ${formatDuration(elapsedMs)}`;
  const timeLimitText = timeoutMs === undefined ? '未设时限' : `单次时限 ${formatSeconds(timeoutMs)}`;
  return (
    <section className="inspector-section run-panel" aria-label="运行概况">
      <div className="flex flex-wrap justify-between gap-1">
        <strong>{board.recovery ? '中断待恢复' : solo && board.state==='Reviewing' ? '本地验收' : runLabels[board.state]}</strong>
        <span>{local ? '本地检查' : solo ? '单 Agent · 本地验收' :
          (board.executionPath === 'team' ? '多角色 · ' : '') + modeNames[board.mode ?? task.preferences?.mode ?? 'auto']}
          {board.mode === 'compete' && task.delivery?.strategy && ' · ' + strategyNames[task.delivery.strategy]}</span>
      </div>
      <p>需求 v{board.requirementVersion} · {requirement ? '已确认' : '待确认'} · 操作 #{board.seq}</p>
      {billing?<p title="以本轮完整回执为准。下次请求仍要重新检查额度和费用。">仅免费 · {billing.detail}</p>:
      <p title={costCoverage(estimate)}>费用 {formatCost(estimate)} · {estimate.excluded.length ? '剩余额度未知' :
        task.spentCny <= task.budgetCny ? '预计剩余 ' + formatCny(task.budgetCny - task.spentCny) :
        '已超预算 ' + formatCny(task.spentCny - task.budgetCny)}</p>}
      <div className="tabular-nums" role="group" aria-label="资源用量"
        title="Token 用量来自账本 usage 事件；上限和单次时限来自执行选项。已用时间从本次运行开始计，单次时限在每次运行或恢复时重新计时。">
        <p>{tokenText} · {elapsedText} · {timeLimitText}</p>
      </div>
      {bestCandidateId && <p>当前最佳 <code>{bestCandidateId}</code> · {board.publishedRevision ? '已发布' : '尚未发布'}</p>}
      {errors.length > 0 && <p className="text-[var(--tone-warn-text)]">{errors.at(-1)?.message} · {errors.at(-1)?.action}</p>}
      {board.warnings.length > 0 && <details>
        <summary>运行提示 · {board.warnings.length}</summary>
        {board.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
      </details>}
      <RequirementTrace task={task}/>
      {!!nodes.length && <details open>
        <summary>任务进度 · {nodes.filter(n => n.status === 'done').length}/{nodes.length}</summary>
        {nodes.map(node => <details key={node.id}>
          <summary>{node.id} · {nodeLabels[node.status]} · {node.output}</summary>
          <p>{node.owner === 'right_arm' ? '主执行' : '并行执行'} · 前置 {node.dependencies.join('、') || '无'} · 尝试 {node.attempts} 次</p>
          {node.reusedFromWave && <p>已复用第 {node.reusedFromWave} 轮通过的节点结果</p>}
          <p>输入 {node.input}</p><p>文件 {node.files.join('、')}</p>
          <p>约定 {board.team?.requirement===board.requirementVersion?board.team.tasks.find(t=>t.id===node.id)?.contract??node.contract:node.contract}</p><p>验收 {node.acceptance.join('、')}</p>
          <p>{billing?'仅免费':formatCny(node.budgetCny)} · {node.timeoutMs / 1000} 秒 · 最多重试 {node.retries} 次</p>
          {node.error && <p className="text-[var(--tone-danger-text)]">{node.error}</p>}
        </details>)}
      </details>}
      {!local && !!Object.keys(assignments).length && <details>
        <summary>本次分工</summary>
        {ANATOMICAL_SLOTS.map(slot => {
          const id = board.executionModels?.[slot.id] ?? assignments[slot.id];
          if (!id) return null;
          const active = task.running && (task.stream.some(i => i.slotId === slot.id && i.streaming) ||
            nodes.some(n => n.owner === slot.id && n.status === 'running'));
          const state = active ? task.paused ? '暂停' : '执行中' :
            task.running ? '已分配' : board.recovery ? '中断' : '已结束';
          return <p key={slot.id}>{task.mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle}
            {' · '}{models.find(m => m.id === id)?.name ?? id} · {state}</p>;
        })}
      </details>}
      <details>
        <summary>需求与版本 · {checkpoints.length} 个检查点</summary>
        <p>{board.originalRequest}</p>
        {requirement && <>
          <p>目标 {requirement.intent.what}</p><p>原因 {requirement.intent.why || '未指定'}</p>
          <p>方法 {requirement.intent.how.join('、') || '未指定'}</p>
          <p>约束 {requirement.intent.constraints.join('、') || '未指定'}</p>
          <p>偏好 {requirement.intent.preferences.join('、') || '未指定'}</p>
          {requirement.constraints && <p>执行范围 {describeConstraints(requirement.constraints)}</p>}
          {describeRouting(requirement.routing ?? {}).map(line=><p key={line}>{line}</p>)}
          {requirement.remember?.map(line=><p key={line}>保存项目偏好　{line}</p>)}
          {requirement.acceptance.flatMap(c => c.checks?.map(k => <p key={k.id}>{c.id} · {describeCheck(k)}</p>) ?? [])}
          <p title={requirement.digest}>需求摘要值 {short(requirement.digest)}</p>
        </>}
        <p title={board.workspaceRevision}>工作区基线 {short(board.workspaceRevision)}</p>
        {checkpoints.map(cp => <p key={cp.id} title={cp.workspaceRevision}>
          {cp.candidateId} · {solo && cp.stage==='reviewed' ? '已本地验收' : checkpointLabels[cp.stage]} · {short(cp.workspaceRevision)}
        </p>)}
      </details>
      <RequirementVersionHistory task={task} />
    </section>
  );
}

export function RunHistory({ task }: { task: TaskRecord }) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [error, setError] = useState('');
  const [retry, reload] = useState(0);
  const [limit, expand] = useState(30);
  const board = task.runtime;
  const target = board?.seq ?? 0;
  const after = events.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (target <= after) return;
    const controller = new AbortController();
    runEvents(task.id, after, controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      if (!rows.length) throw new Error('未能补全操作记录');
      setEvents(previous => (previous.at(-1)?.seq ?? 0) === after ? [...previous, ...rows] : previous);
      setError('');
    }).catch(e => { if (!controller.signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [task.id, target, after, retry]);
  if (!board) return null;
  const tools = task.ledger.filter(e => e.type === 'tool' && (!e.runId || e.runId === board.runId));
  return (
    <section aria-label="决策与操作" className="inspector-section run-panel select-text">
      <strong>决策与操作</strong>
      <details>
        <summary>记忆 {board.usedMemories.length} · 复用检查 {board.usedRecipes?.length ?? 0} · 工具 {tools.length}</summary>
        {board.usedMemories.map(id => <p key={id}>记忆 {id}</p>)}
        {board.usedRecipes?.map(id => <p key={id}>检查 {id}</p>)}
        {tools.map(e => <p key={e.seq}>{e.actor} · {e.detail}</p>)}
        {board.sources.map((source, i) => <p key={i}>上下文 {source}</p>)}
      </details>
      {board.errors.map((e, i) => <p key={i} className="text-[var(--tone-warn-text)]">{e.message} · {e.action}</p>)}
      {error && <p role="alert">{error}<button className="chrome-button" onClick={() => reload(n => n + 1)}>重试读取</button></p>}
      <details>
        <summary>会话历史 · {events.length}/{Math.max(target, events.length)}</summary>
        {events.slice(-limit).reverse().map(e => <div className="run-entry" key={e.id}>
          <small>#{e.seq} · v{e.requirementVersion} · {(board.executionPath==='solo'||board.executionPath==='local') && e.runId===board.runId && e.state==='Reviewing' ? '本地验收' : runLabels[e.state]} · {new Date(e.at).toLocaleString('zh-CN')}</small>
          <p>{e.detail}{e.candidateId && ' · ' + e.candidateId}</p>
        </div>)}
        {events.length > limit && <button className="chrome-button" onClick={() => expand(n => n + 50)}>更早记录</button>}
      </details>
    </section>
  );
}
