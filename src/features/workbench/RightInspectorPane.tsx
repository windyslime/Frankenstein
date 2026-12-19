import { useState } from 'react';
import { DeliveryDetails, checkLabel } from './DeliveryDetails';
import { RuntimeSummary, RunHistory, runLabels } from './RunInspector';
import { KnowledgePanel } from './KnowledgePanel';
import { RoleRequestTrace, isolationLabel } from './RoleRequestTrace';
import { Brain, CheckCircle2, Download, Eye, EyeOff, FileCode, Terminal, Trash2 } from 'lucide-react';
import { InfoTooltip } from '../../components/ui/InfoTooltip';
import { useAppStore } from '../../store/useAppStore';
import { RoleContextProfile, TaskRecord } from '../../types/domain';
import { costCoverage, eventCostLabel, formatCost, taskCosts } from '../../services/pricing';

interface RightInspectorPaneProps {
  task: TaskRecord;
}

const CONTEXT_FIELD_LABELS: {
  key: keyof RoleContextProfile['visibleFields'];
  label: string;
}[] = [
  { key: 'taskBrief', label: '需求目标' },
  { key: 'projectTree', label: '文件目录' },
  { key: 'codeDiff', label: '代码改动' },
  { key: 'peerReasoning', label: '他人分析' },
  { key: 'terminalLogs', label: '终端输出' },
];

export function RightInspectorPane({ task }: RightInspectorPaneProps) {
  const models = useAppStore(s => s.models);
  const inspectorTab = useAppStore((s) => s.inspectorTab);
  const setInspectorTab = useAppStore((s) => s.setInspectorTab);
  const selectedDiffFileIdx = useAppStore((s) => s.selectedDiffFileIdx);
  const setSelectedDiffFileIdx = useAppStore((s) => s.setSelectedDiffFileIdx);
  const toggleRoleContextField = useAppStore((s) => s.toggleRoleContextField);
  const toggleRoleIsolatedView = useAppStore((s) => s.toggleRoleIsolatedView);
  const [clearError, setClearError] = useState('');
  const clearRoleMemory = useAppStore((s) => s.clearRoleMemory);

  const activeDiff = task.diffFiles[selectedDiffFileIdx] ?? task.diffFiles[0];
  const estimate = taskCosts([task]);
  const requestLog = task.runtime?.roleRequests;
  const hasRequestLog = Array.isArray(requestLog);

  const handleExportReport = () => {
    const md = [
      `# ${task.title}`,
      `- 模式：${task.mode === 'frankenstein' ? '弗兰肯斯坦' : '商鞅'}`,
      `- 状态：${task.paused ? '已暂停' : task.state}`,
      `- 工作区：${task.workspaceLabel} (${task.branchOrCollection})`,
      '',
      ...(task.runtime ? [
        [runLabels[task.runtime.state], task.runtime.mode, '需求 v' + task.runtime.requirementVersion, task.runtime.runId].join(' · '),
        '工作区基线 ' + task.runtime.workspaceRevision,
        '最佳候选 ' + (task.runtime.bestCandidateId ?? '尚未选择'),
        ...task.runtime.errors.map(e => e.message + ' · ' + e.action),
        ...task.runtime.warnings,
        ...task.runtime.usedMemories.map(m => '记忆 ' + m),
        ...(task.runtime.usedRecipes ?? []).map(r => '复用检查 ' + r),
      ] : []),
      '## 需求目标',
      task.brief.goal,
      '',
      '## 验收要求',
      ...task.brief.acceptanceCriteria.map(
        (c) => `- [${c.met ? 'x' : ' '}] ${c.text}`,
      ),
      '',
      ...(task.delivery?.candidates.flatMap(c => [
        '## 候选 '+c.id+(c.id===task.delivery?.selected ? '（已选用）' : ''),
        ['需求 v' + (c.requirementVersion ?? '未知'), c.workspaceRevision, c.verifiedAt].filter(Boolean).join(' · '),
        ...c.checks.map(r=>[r.text,checkLabel(r),r.evidence?.join('、'),r.reason].join(' ')),
        ...c.blockers,
        ...c.evidence.map(e=>[e.id,e.label,e.log,e.screenshot].filter(Boolean).join('\n')),
      ]) ?? []),
      '## 执行记录',
      `估算费用 ${formatCost(estimate)}。${costCoverage(estimate)}`,
      ...task.ledger.map(
        (e) =>
          `- #${String(e.seq).padStart(2, '0')} [${e.time}] ${e.actor} (${e.model}): ${e.detail} ${eventCostLabel(e)}`,
      ),
    ].join('\n');

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${task.id}-report.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <aside
      id="task-inspector"
      aria-label="任务详情与记录"
      className="task-inspector"
    >
      {/* Clean Flat Tab Header */}
      <div
        role="tablist"
        aria-label="右侧信息栏"
        className="flex shrink-0 items-center border-b border-[var(--border-hairline)] px-2"
      >
        {(
          [
            ['brief', '需求'],
            ['evidence', task.mode === 'frankenstein' ? '改动' : '产出'],
            ['roles', '上下文'],
            ['ledger', '记录'],
          ] as [typeof inspectorTab, string][]
        ).map(([id, label]) => {
          const active = inspectorTab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setInspectorTab(id)}
              className={`relative flex-1 py-2.5 text-xs font-medium transition-colors ${
                active
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
              }`}
            >
              {label}
              {active && (
                <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-[var(--text-primary)]" />
              )}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div className="flex-1 overflow-y-auto p-3.5 text-xs">
        {inspectorTab === 'brief' && (
          <div className="space-y-3 select-text">
            <RuntimeSummary task={task} />
            <div className="inspector-section">
              <div className="mb-1 text-[11px] font-medium text-[var(--text-muted)]">
                需求目标
              </div>
              <p className="leading-relaxed text-[var(--text-primary)]">
                {task.brief.goal}
              </p>
              <div className="font-mono-num mt-2 rounded bg-[var(--bg-panel)] px-2 py-1 text-[10.5px] text-[var(--text-secondary)]">
                涉及范围：{task.brief.scope}
              </div>
            </div>

            <div className="inspector-section">
              <div className="mb-2 text-[11px] font-medium text-[var(--text-muted)]">
                验收要求
              </div>
              <ul className="space-y-1.5">
                {task.brief.acceptanceCriteria.map((ac) => (
                  <li key={ac.id} className="flex items-start gap-2">
                    <CheckCircle2
                      className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                        ac.met ? 'text-[var(--tone-ok-text)]' : 'text-[var(--text-muted)]'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-[12px] text-[var(--text-primary)]">
                      {ac.text}
                      {ac.status && <span className="block text-[11px] text-[var(--text-secondary)]">
                        {ac.met
                          ? '通过'
                          : ac.status === 'failed'
                            ? '失败'
                            : ac.status === 'blocked'
                              ? '受阻'
                              : ac.status === 'notApplicable'
                                ? '不适用'
                                : '未验证'} {ac.evidence?.join('、')} {ac.reason}
                      </span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="inspector-section">
              <div className="mb-2 text-[11px] font-medium text-[var(--text-muted)]">
                已定事项
              </div>
              {task.brief.confirmedDecisions.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">暂无记录</div>
              ) : (
                <ul className="space-y-1.5">
                  {task.brief.confirmedDecisions.map((d) => (
                    <li
                      key={d.id}
                      className="rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-2"
                    >
                      <div className="text-[11.5px] text-[var(--text-primary)]">
                        {d.text}
                      </div>
                      <div className="font-mono-num mt-0.5 text-[10px] text-[var(--text-muted)]">
                        {d.source} · {d.time}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {inspectorTab === 'evidence' && (
          <div className="space-y-3">
            {task.delivery && <DeliveryDetails delivery={task.delivery} />}
            {task.mode === 'frankenstein' ? (
              <>
                {task.diffFiles.length > 0 && activeDiff && (
                  <div className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
                    <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-hairline)] px-2.5 py-1.5">
                      <FileCode
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                        aria-hidden="true"
                      />
                      {task.diffFiles.map((f, idx) => (
                        <button
                          key={f.path}
                          type="button"
                          onClick={() => setSelectedDiffFileIdx(idx)}
                          className={`font-mono-num shrink-0 rounded px-2 py-0.5 text-[10.5px] transition-colors ${
                            idx === selectedDiffFileIdx
                              ? 'bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                          }`}
                        >
                          {f.path}{' '}
                          <span style={{ color: 'var(--tone-ok-text)' }}>+{f.additions}</span>
                          {f.deletions > 0 && (
                            <span style={{ color: 'var(--tone-danger-text)' }}>
                              {' '}-{f.deletions}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>

                    <div className="font-mono-num max-h-64 overflow-auto p-2 text-[10.5px] leading-5 select-text">
                      {activeDiff.hunks.map((h, i) => (
                        <div
                          key={i}
                          className="rounded px-1.5 whitespace-pre"
                          style={
                            h.type === 'add'
                              ? {
                                  backgroundColor: 'var(--diff-add-bg)',
                                  color: 'var(--diff-add-text)',
                                }
                              : h.type === 'del'
                                ? {
                                    backgroundColor: 'var(--diff-del-bg)',
                                    color: 'var(--diff-del-text)',
                                  }
                                : { color: 'var(--text-secondary)' }
                          }
                        >
                          <span className="mr-2 inline-block w-3 select-none opacity-60">
                            {h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' '}
                          </span>
                          {h.line}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-1.5">
                    <span className="font-mono-num flex min-w-0 items-center gap-1.5 truncate text-[10.5px] text-[var(--text-primary)]">
                      <Terminal
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ok-text)]"
                        aria-hidden="true"
                      />
                      <span className="truncate">{task.terminalOutput.command}</span>
                    </span>
                    <span
                      className="font-mono-num shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium"
                      style={
                        task.terminalOutput.exitCode === 0
                          ? {
                              backgroundColor: 'var(--tone-ok-bg)',
                              color: 'var(--tone-ok-text)',
                            }
                          : {
                              backgroundColor: 'var(--tone-danger-bg)',
                              color: 'var(--tone-danger-text)',
                            }
                      }
                    >
                      退出码 {task.terminalOutput.exitCode}
                    </span>
                  </div>
                  <pre className="font-mono-num overflow-x-auto whitespace-pre p-3 text-[10.5px] leading-5 text-[var(--text-secondary)] select-text">
                    {task.terminalOutput.lines.join('\n')}
                  </pre>
                </div>
              </>
            ) : (
              <>
                {task.deliverableMarkdown && (
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3 select-text">
                    <div className="mb-2 text-[11px] font-medium text-[var(--text-muted)]">
                      产出预览
                    </div>
                    {(() => {
                      const lines = task.deliverableMarkdown
                        .split('\n')
                        .filter((l) => l.trim());
                      const heading = lines.find((l) => l.startsWith('###'));
                      const tableRows = lines.filter(
                        (l) => l.startsWith('|') && !l.includes('---'),
                      );
                      if (tableRows.length >= 2) {
                        const parseCells = (row: string) =>
                          row
                            .split('|')
                            .slice(1, -1)
                            .map((c) => c.replace(/`/g, '').trim());
                        const headers = parseCells(tableRows[0]);
                        const bodyRows = tableRows.slice(1).map(parseCells);
                        return (
                          <div className="space-y-2">
                            {heading && (
                              <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                                {heading.replace(/^###\s*/, '')}
                              </h4>
                            )}
                            <div className="overflow-x-auto">
                              <table className="w-full border-collapse text-left text-[10.5px]">
                                <thead>
                                  <tr className="border-b border-[var(--border-strong)] text-[var(--text-muted)]">
                                    {headers.map((h, i) => (
                                      <th
                                        key={i}
                                        className="py-1.5 pr-2 font-medium whitespace-nowrap"
                                      >
                                        {h}
                                      </th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-[var(--border-hairline)]">
                                  {bodyRows.map((cells, rIdx) => (
                                    <tr key={rIdx}>
                                      {cells.map((cell, cIdx) => (
                                        <td
                                          key={cIdx}
                                          className={`py-1.5 pr-2 ${
                                            cIdx === 0
                                              ? 'font-medium whitespace-nowrap text-[var(--text-primary)]'
                                              : 'text-[var(--text-secondary)]'
                                          }`}
                                        >
                                          {cell}
                                        </td>
                                      ))}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <pre className="font-mono-num whitespace-pre-wrap text-[10.5px] leading-5 text-[var(--text-secondary)]">
                          {task.deliverableMarkdown}
                        </pre>
                      );
                    })()}
                  </div>
                )}

                {task.desktopTrace && (
                  <div className="inspector-section">
                    <div className="mb-2 text-[11px] font-medium text-[var(--text-muted)]">
                      桌面操作记录
                    </div>
                    <div className="space-y-1.5">
                      {task.desktopTrace.map((tr, i) => (
                        <div
                          key={i}
                          className="rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[11px]"
                        >
                          <div className="font-mono-num flex items-center justify-between text-[var(--text-primary)]">
                            <span className="font-medium">{tr.target}</span>
                            <span style={{ color: 'var(--tone-ok-text)' }}>
                              {tr.time}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[var(--text-secondary)]">
                            {tr.action}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {inspectorTab === 'roles' && (
          <div className="space-y-2.5">
            <KnowledgePanel key={task.id + '/' + task.workspacePath} task={task} />
            {hasRequestLog
              ? <p>角色卡按本轮实际发出的模型请求显示资料和工具，不展示提示词或私有推理。盲审请求只带入当前需求、验收项与本版证据。</p>
              : task.runtime && <p>旧运行没有逐请求记录，沿用历史角色配置视图。独立审查与回归检查分开进行。</p>}
            {clearError === task.id && <p role="alert">清除未确认，原记忆已保留。请刷新后核对。</p>}
            {task.roleProfiles.map((rp) => {
              const legacyPct = Math.min(
                100,
                Math.round((rp.usedTokens / rp.budgetTokens) * 100),
              );
              const rKey = rp.roleKey ?? `slot:${rp.slotId}`;
              const memBucket = task.roleMemories?.[rKey];
              const roleRequests = hasRequestLog && requestLog
                ? requestLog.filter((request) => request.roleKey === rKey || request.slotId === rp.slotId)
                : [];
              const actualTokens = hasRequestLog && task.runtime
                ? task.ledger.reduce((sum, event) =>
                  event.type === 'usage' && event.runId === task.runtime?.runId && event.slotId === rp.slotId
                    ? sum + event.tokens : sum, 0)
                : rp.usedTokens;
              const latestRequest = roleRequests.at(-1);
              return (
                <div
                  key={rp.roleId}
                  className="inspector-section"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                        <span>{rp.roleTitle}</span>
                        {rp.isCustomRole && (
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--text-secondary)]">
                            动态新增
                          </span>
                        )}
                        {!rp.isCustomRole && task.slotAssignments?.[rp.slotId] && (
                          <span
                            className="font-mono-num rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[9.5px] font-normal text-[var(--text-secondary)]"
                            title={task.slotAssignments[rp.slotId]?.reason}
                          >
                            本会话选配
                            {typeof task.slotAssignments[rp.slotId]?.matchScore === 'number'
                              ? ` · ${Math.round(task.slotAssignments[rp.slotId]!.matchScore!)}分`
                              : ''}
                          </span>
                        )}
                      </div>
                      <div className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                        {rp.usedTokens || models.some(m => m.name === rp.modelName) ? rp.modelName : '未分配'}
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      {hasRequestLog ? (
                        latestRequest && (
                          <span
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]"
                            title="显示依据是实际请求记录，不是旧版可见字段设置"
                          >
                            {latestRequest.isolation === 'blind'
                              ? <EyeOff className="h-3 w-3" aria-hidden="true" />
                              : <Eye className="h-3 w-3" aria-hidden="true" />}
                            {isolationLabel(latestRequest.isolation)}
                          </span>
                        )
                      ) : (
                        <button
                          type="button"
                          disabled={!!task.runtime || (task.workflowVersion === 2 && rp.slotId === 'torso')}
                          onClick={() => toggleRoleIsolatedView(task.id, rp.roleId)}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                            rp.isolatedReviewView
                              ? 'border-[var(--accent-active)]/40 bg-[var(--accent-active-soft)] text-[var(--accent-active)]'
                              : 'border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                          }`}
                        >
                          {rp.isolatedReviewView ? (
                            <EyeOff className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Eye className="h-3 w-3" aria-hidden="true" />
                          )}
                          {rp.isolatedReviewView ? '盲审' : '全部可见'}
                        </button>
                      )}
                      <InfoTooltip
                        label="盲审说明"
                        content="新流程先按确认的需求、改动和证据独立判断，再单独复查旧缺陷。"
                        align="right"
                      />
                    </div>
                  </div>

                  {hasRequestLog ? (
                    <RoleRequestTrace requests={roleRequests} usedTokens={actualTokens} />
                  ) : (
                    <>
                      {/* Legacy tasks keep the saved role-profile view. */}
                      <div className="mt-2.5">
                        <div className="font-mono-num mb-1 flex justify-between text-[10px] text-[var(--text-muted)]">
                          <span>上下文占用</span>
                          <span>
                            {(rp.usedTokens / 1000).toFixed(1)}K /{' '}
                            {Math.round(rp.budgetTokens / 1000)}K ({legacyPct}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-panel)]">
                          <div
                            className="h-full rounded-full bg-[var(--text-secondary)] transition-all duration-300"
                            style={{ width: `${legacyPct}%` }}
                          />
                        </div>
                      </div>

                      {/* Visible Fields Toggle Chips */}
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {CONTEXT_FIELD_LABELS.map((f) => {
                          const checked = rp.visibleFields[f.key];
                          return (
                            <label
                              key={f.key}
                              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                                checked
                                  ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                  : 'border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!!task.runtime}
                                onChange={() =>
                                  toggleRoleContextField(task.id, rp.roleId, f.key)
                                }
                                className="sr-only"
                              />
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  checked
                                    ? 'bg-[var(--accent-active)]'
                                    : 'bg-[var(--border-strong)]'
                                }`}
                              />
                              {f.label}
                            </label>
                          );
                        })}
                      </div>
                    </>
                  )}

                  {/* Per-Role Persistent Memory Drawer */}
                  <details className="mt-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5">
                    <summary className="flex cursor-pointer items-center justify-between text-[10.5px] font-medium text-[var(--text-secondary)]">
                      <span className="inline-flex items-center gap-1.5">
                        <Brain className="h-3 w-3 text-[var(--text-muted)]" aria-hidden="true" />
                        角色记忆（{memBucket?.entries.length ?? 0} 条）
                      </span>
                      {memBucket && memBucket.entries.length > 0 && (
                        <button
                          type="button"
                          disabled={task.running || !!task.runtime?.recovery}
                          onClick={(e) => {
                            e.preventDefault();
                            void clearRoleMemory(task.id, rKey).then(ok => setClearError(ok ? '' : task.id));
                          }}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--tone-danger-text)]"
                        >
                          <Trash2 className="h-2.5 w-2.5" aria-hidden="true" />
                          清空
                        </button>
                      )}
                    </summary>
                    <div className="mt-1.5 space-y-1 text-[10.5px] text-[var(--text-secondary)] select-text">
                      {!memBucket || memBucket.entries.length === 0 ? (
                        <div className="text-[var(--text-muted)]">暂无持久记忆，角色执行后将自动积累。</div>
                      ) : (
                        memBucket.entries.slice(-6).map((entry) => (
                          <div
                            key={entry.id}
                            className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 leading-relaxed"
                          >
                            <span className="font-mono-num mr-1.5 text-[9.5px] text-[var(--text-muted)]">
                              T{entry.turn}·{entry.kind}
                            </span>
                            <span className="text-[var(--text-primary)]">{entry.content}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </details>
                </div>
              );
            })}
          </div>
        )}

        {inspectorTab === 'ledger' && (
          <div className="space-y-2.5">
            <RunHistory task={task} key={task.id} />
            <div className="flex items-center justify-between">
              <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                共 {task.ledger.length} 条记录
              </span>
              <button
                type="button"
                onClick={handleExportReport}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <Download className="h-3 w-3" aria-hidden="true" />
                导出 Markdown
              </button>
            </div>

            <p className="break-words text-xs text-[var(--text-secondary)]">
              估算费用 {formatCost(estimate)}。{costCoverage(estimate)}
            </p>
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
              {task.ledger.map((ev) => (
                <div key={ev.seq} className="px-3 py-2 text-[11.5px] select-text">
                  <div className="font-mono-num flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                    <span>
                      #{String(ev.seq).padStart(2, '0')} · {ev.actor}
                    </span>
                    <span>
                      {ev.time}
                      {ev.type === 'usage' || ev.tokens || ev.costCny ? ` · ${eventCostLabel(ev)}` : ''}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[var(--text-primary)]">{ev.detail}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
