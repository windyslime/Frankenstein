import {
  Archive,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileDiff,
  GitBranch,
  Loader2,
  Pause,
  PlusCircle,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { InfoTooltip } from '../../components/ui/InfoTooltip';
import { DeliveryDetails } from './DeliveryDetails';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { ACTION_SKILL_SHORT_LABELS } from '../../data/modelCharacters';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { useAppStore } from '../../store/useAppStore';
import { StreamItem, TaskRecord } from '../../types/domain';

interface ConversationStreamProps {
  task: TaskRecord;
  modeNotice?: string;
  onOpenEvidence: () => void;
}

type StreamFilter = 'all' | 'dialogue' | 'governance';

export function ConversationStream({ task, modeNotice, onOpenEvidence }: ConversationStreamProps) {
  const models = useAppStore((s) => s.models);
  const answerInterview = useAppStore((s) => s.answerInterview);
  const selectPlanCandidate = useAppStore((s) => s.selectPlanCandidate);
  const resolvePermissionRequest = useAppStore((s) => s.resolvePermissionRequest);
  const mergeVerdictPatch = useAppStore((s) => s.mergeVerdictPatch);

  const [filter, setFilter] = useState<StreamFilter>('all');
  const [expandedSummaryIds, setExpandedSummaryIds] = useState<
    Record<string, boolean>
  >({});
  const [expandedReasoningIds, setExpandedReasoningIds] = useState<
    Record<string, boolean>
  >({});
  const [permScopes, setPermScopes] = useState<
    Record<string, 'once' | 'task' | 'whitelist'>
  >({});
  const [customInterview, setCustomInterview] = useState<Record<string, string>>({});
  const [mergeTargetId, setMergeTargetId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const followingLatest = useRef(true);
  const previousTaskId = useRef<string | null>(null);
  const previousUserActionId = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const changedTask = previousTaskId.current !== task.id;
    const lastUserActionId = task.stream
      .filter(item => item.kind === 'user' || item.kind === 'task_summary').at(-1)?.id;
    const newUserAction = lastUserActionId && lastUserActionId !== previousUserActionId.current;
    previousTaskId.current = task.id;
    previousUserActionId.current = lastUserActionId;
    if (changedTask || newUserAction) followingLatest.current = true;
    if (followingLatest.current) scroll.scrollTop = scroll.scrollHeight;
  }, [task.id, task.stream, filter]);

  const visibleItems = task.stream.filter((item) => {
    if (filter === 'all' || item.kind === 'task_summary' || item.kind === 'compression') return true;
    if (filter === 'dialogue') {
      return (
        item.kind === 'user' ||
        item.kind === 'agent' ||
        item.kind === 'interview' ||
        item.kind === 'plans' ||
        item.kind === 'verdict'
      );
    }
    return (
      item.kind === 'permission' ||
      item.kind === 'model_switch' ||
      item.kind === 'role_spawn' ||
      item.kind === 'patch'
    );
  });

  const toggleSummary = (id: string) => {
    setExpandedSummaryIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleReasoning = (id: string) => {
    setExpandedReasoningIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const findModelByName = (modelName?: string) => {
    if (!modelName) return null;
    return models.find((m) => m.name === modelName) ?? null;
  };

  const sourceLabel = (src?: StreamItem['executionSource']) => {
    if (src === 'cloud-api') return '直连 API';
    if (src === 'local-cli') return '本地 CLI';
    if (src === 'local-engine') return '本地引擎';
    return null;
  };

  const renderItemHeader = (item: StreamItem) => {
    const matchedModel = findModelByName(item.modelName);
    const srcText = sourceLabel(item.executionSource);
    return (
      <div className="message-byline">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {matchedModel && (
            <ProviderBrandIcon
              providerId={matchedModel.providerId}
              modelId={matchedModel.modelId}
              name={matchedModel.name}
              className="h-3.5 w-3.5 shrink-0"
            />
          )}
          <span className="font-semibold text-[var(--text-primary)]">
            {item.roleTitle ?? '系统'}
          </span>
          <span className="text-[var(--text-secondary)]">
            {item.modelName}
          </span>
          {item.streaming && task.paused && <span className="text-[var(--text-muted)]">已暂停</span>}
          {item.streaming && !task.paused && (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-active)]">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              执行中
            </span>
          )}
          {!item.streaming && srcText && (
            <span className="message-source">
              {srcText}
            </span>
          )}
        </div>
        <div className="message-metrics tabular-nums">
          {item.tokens ? <span>{item.tokens} tok</span> : null}
          {item.latencyMs ? <span>{item.latencyMs}ms</span> : null}
          <span>{item.timestamp}</span>
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Compact Filter Row */}
      <div className="stream-toolbar">
        <div
          className="stream-tabs"
          role="group"
          aria-label="消息筛选"
        >
          {(
            [
              ['all', '全部'],
              ['dialogue', '关键进展'],
              ['governance', '权限与改动'],
            ] as [StreamFilter, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              aria-pressed={filter === id}
            >
              {label}
            </button>
          ))}
        </div>

        {modeNotice ? <div className="mode-notice" role="status">{modeNotice}</div> : (
          <span className="tabular-nums text-xs text-[var(--text-muted)]">
            第 {task.turnCount} 轮 · {task.stream.length} 条记录
          </span>
        )}
      </div>

      {/* Main Message Stream */}
      <div
        className="stream-scroll"
        ref={scrollRef}
        onScroll={(event) => {
          const scroll = event.currentTarget;
          followingLatest.current = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 72;
        }}
      >
        <div className="stream-flow">
          {visibleItems.length === 0 && (
            <div className="stream-empty">
              {task.stream.length ? '此筛选下没有记录' : '在下方描述要处理的任务'}
            </div>
          )}

          {visibleItems.map((item) => {
            if (item.kind === 'user') {
              return (
                <div key={item.id} className="flex flex-col items-end gap-1">
                  <div className="user-message">
                    <p className="whitespace-pre-wrap">{item.content}</p>
                  </div>
                  <span className="tabular-nums pr-1 text-[11px] text-[var(--text-muted)]">
                    {item.timestamp}
                  </span>
                </div>
              );
            }

            if (item.kind === 'model_switch' && item.modelSwitch) {
              const ms = item.modelSwitch;
              const text =
                ms.kind === 'pending'
                  ? `已选 ${ms.newModelName}，下一条消息起生效`
                  : `主控模型已从 ${ms.oldModelName} 换成 ${ms.newModelName}`;
              return (
                <div
                  key={item.id}
                  data-testid={`model-switch-${ms.kind}`}
                  className="flex items-center justify-center py-0.5"
                >
                  <div className="inline-flex items-center gap-2 py-1 text-[11px] text-[var(--text-secondary)]">
                    <ArrowRightLeft
                      className="h-3 w-3 text-[var(--text-muted)]"
                      aria-hidden="true"
                    />
                    <span>{text}</span>
                    <InfoTooltip
                      label="换模型说明"
                      content="中途换模型可能影响前后风格一致性和上下文衔接。"
                    />
                  </div>
                </div>
              );
            }

            const summary = item.kind === 'task_summary' ? item.summary
              : item.kind === 'compression' ? item.compression : undefined;
            if (summary) {
              const expanded = Boolean(expandedSummaryIds[item.id]);
              return (
                <div
                  key={item.id}
                  data-testid="summary-banner"
                  className="stream-entry text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Archive
                        className="h-3.5 w-3.5 text-[var(--tone-warn-text)]"
                        aria-hidden="true"
                      />
                      <span className="font-medium text-[var(--text-primary)]">
                        本地摘要
                      </span>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        来自任务简报，未调用模型，未压缩上下文
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => toggleSummary(item.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {expanded ? '收起摘要' : '查看摘要'}
                      {expanded ? (
                        <ChevronUp className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-3 w-3" aria-hidden="true" />
                      )}
                    </button>
                  </div>

                  {expanded && (
                    <div className="mt-2 space-y-1.5 border-t border-[var(--border-hairline)] pt-2 text-[11.5px] text-[var(--text-secondary)] select-text">
                      <div>
                        <span className="font-medium text-[var(--text-primary)]">
                          保留需求：
                        </span>
                        {summary.preservedRequirements.join('；')}
                      </div>
                      <div>
                        <span className="font-medium text-[var(--text-primary)]">
                          已定事项：
                        </span>
                        {summary.preservedDecisions.join('；') || '无'}
                      </div>
                      <div>
                        <span className="font-medium text-[var(--text-primary)]">待办事项：</span>
                        {summary.pendingItems.join('；') || '无'}
                      </div>
                    </div>
                  )}
                </div>
              );
            }

            if (item.kind === 'role_spawn' && item.roleSpawn) {
              const rs = item.roleSpawn;
              return (
                <div
                  key={item.id}
                  data-testid="role-spawn-card"
                  className="stream-entry flex items-center justify-between gap-2 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <PlusCircle
                      className="h-3.5 w-3.5 text-[var(--accent-active)]"
                      aria-hidden="true"
                    />
                    <span className="font-medium text-[var(--text-primary)]">
                      {rs.previousModelName
                        ? `分工已调整 · ${rs.newRoleTitle}`
                        : `临时增加分工：${rs.newRoleTitle}（${rs.assignedModelName}）`}
                    </span>
                    {rs.scope === 'task' && (
                      <span className="rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        仅本会话
                      </span>
                    )}
                    {rs.matchedSkills && rs.matchedSkills.length > 0 && (
                      <span className="font-mono-num rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-primary)]">
                        {rs.matchedSkills
                          .map((sk) => ACTION_SKILL_SHORT_LABELS[sk] ?? sk)
                          .join(' / ')}
                        {typeof rs.matchScore === 'number'
                          ? ` · 匹配 ${Math.round(rs.matchScore)}分`
                          : ''}
                      </span>
                    )}
                    <span className="text-[var(--text-secondary)]">
                      {rs.previousModelName
                        ? `${rs.previousModelName} → ${rs.assignedModelName} · ${rs.reason}`
                        : `${rs.approvedBy}批准 · ${rs.reason}`}
                    </span>
                  </div>
                  <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">
                    {item.timestamp}
                  </span>
                </div>
              );
            }

            if (item.kind === 'interview' && item.interview) {
              const iv = item.interview;
              const stale = item.id.startsWith('align-') && (task.alignment?.itemId !== item.id ||
                task.alignment.confirmed || task.alignment.workspace !== task.workspacePath || task.state !== '问清需求');
              return (
                <div
                  key={item.id}
                  className="stream-entry text-xs"
                >
                  {renderItemHeader(item)}
                  <MarkdownContent content={iv.question} className="mb-2.5 text-[13px] font-medium" />
                  <div className="interview-options">
                    {iv.options.map((opt) => {
                      const selected = iv.answeredOptionId === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => answerInterview(task.id, item.id, opt.id)}
                          disabled={stale || task.running}
                          className="interview-option disabled:opacity-50"
                          aria-pressed={selected}
                        >
                          <span>{opt.label}</span>
                          {selected && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                  {!stale && !iv.answeredOptionId && (
                    <div className="mt-2 flex gap-2">
                      <input
                        type="text"
                        aria-label="补充其他要求"
                        value={customInterview[item.id] ?? ''}
                        onChange={(e) =>
                          setCustomInterview((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        placeholder="或直接输入你的要求"
                        className="flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          answerInterview(
                            task.id,
                            item.id,
                            'custom',
                            customInterview[item.id] ?? '',
                          )
                        }
                        className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        确定
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            if (item.kind === 'plans' && item.plans) {
              return (
                <div
                  key={item.id}
                  className="stream-entry text-xs"
                >
                  {renderItemHeader(item)}
                  <div className="plan-list">
                    {item.plans.map((plan) => (
                      <div key={plan.id} className="plan-row" data-selected={Boolean(plan.selected)}>
                        <div className="plan-description">
                          <div className="plan-title">
                            <strong>{plan.title}</strong>
                            <span>{plan.authorModel}</span>
                          </div>
                          <MarkdownContent content={plan.summary} className="plan-summary" />
                          <p className="plan-meta tabular-nums">
                            {plan.worktree} / 改 {plan.filesCount} 个文件 / 风险：{plan.riskLevel}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => selectPlanCandidate(task.id, item.id, plan.id)}
                          className="chrome-button plan-action"
                          aria-pressed={Boolean(plan.selected)}
                          aria-label={plan.selected ? `已选用 ${plan.title}` : `选用 ${plan.title}`}
                        >
                          {plan.selected && <Check size={13} aria-hidden="true" />}
                          {plan.selected ? '已选用' : '选用'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              );
            }

            if (item.kind === 'patch' && item.patch) {
              const p = item.patch;
              return (
                <div
                  key={item.id}
                  className="stream-entry text-xs"
                >
                  {renderItemHeader(item)}
                  <p className="mb-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)] select-text">
                    {p.summary}
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono-num inline-flex items-center gap-1 rounded bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]">
                        <GitBranch
                          className="h-3 w-3 text-[var(--text-muted)]"
                          aria-hidden="true"
                        />
                        {p.worktree}
                      </span>
                      {p.files.map((f) => (
                        <span
                          key={f.path}
                          className="font-mono-num rounded bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {f.path}{' '}
                          <span style={{ color: 'var(--tone-ok-text)' }}>
                            +{f.additions}
                          </span>{' '}
                          <span style={{ color: 'var(--tone-danger-text)' }}>
                            -{f.deletions}
                          </span>
                        </span>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={onOpenEvidence}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <FileDiff className="h-3 w-3" aria-hidden="true" />
                      看代码改动
                    </button>
                  </div>
                </div>
              );
            }

            if (item.kind === 'permission' && item.permission) {
              const pm = item.permission;
              const currentScope = permScopes[item.id] ?? pm.scope;
              return (
                <div
                  key={item.id}
                  className={`rounded-xl border p-3.5 text-xs ${
                    pm.decision === 'pending'
                      ? 'border-amber-500/40 bg-[var(--bg-surface)]'
                      : 'border-[var(--border-hairline)] bg-[var(--bg-surface)]'
                  }`}
                >
                  <div className="mb-2 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      {pm.decision === 'pending' ? (
                        <ShieldAlert
                          className="h-3.5 w-3.5 text-[var(--tone-warn-text)]"
                          aria-hidden="true"
                        />
                      ) : pm.decision === 'approved' ? (
                        <ShieldCheck
                          className="h-3.5 w-3.5 text-[var(--tone-ok-text)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <XCircle
                          className="h-3.5 w-3.5 text-[var(--tone-danger-text)]"
                          aria-hidden="true"
                        />
                      )}
                      <span className="font-semibold text-[var(--text-primary)]">
                        {pm.decision === 'pending'
                          ? '需要你确认权限'
                          : pm.decision === 'approved'
                            ? '已允许运行'
                            : '已拒绝'}
                      </span>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        · {pm.roleTitle}
                      </span>
                    </div>
                    <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                      {item.timestamp}
                    </span>
                  </div>

                  <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2 font-mono-num text-[11px] select-text">
                    <div className="font-medium text-[var(--text-primary)]">
                      $ {pm.commandOrResource}
                    </div>
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      触发规则：{pm.matchedRule} · 说明：{pm.expectedSideEffect}
                    </div>
                  </div>

                  {pm.decision === 'pending' && (
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                      <div
                        className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] p-0.5"
                        role="group"
                        aria-label="允许范围"
                      >
                        {(
                          [
                            ['once', '仅这一次'],
                            ['task', '当前任务内'],
                            ['whitelist', '加入白名单'],
                          ] as ['once' | 'task' | 'whitelist', string][]
                        ).map(([sc, lbl]) => (
                          <button
                            key={sc}
                            type="button"
                            onClick={() =>
                              setPermScopes((prev) => ({ ...prev, [item.id]: sc }))
                            }
                            className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              currentScope === sc
                                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            resolvePermissionRequest(
                              task.id,
                              item.id,
                              'rejected',
                              currentScope,
                            )
                          }
                          className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1 text-[11px] font-medium text-[var(--tone-danger-text)] hover:bg-[var(--bg-hover)]"
                        >
                          拒绝
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            resolvePermissionRequest(
                              task.id,
                              item.id,
                              'approved',
                              currentScope,
                            )
                          }
                          className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)]"
                        >
                          允许运行
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            }

            if (item.kind === 'verdict' && item.verdict) {
              const v = item.verdict;
              return (
                <div
                  key={item.id}
                  className="stream-entry text-xs"
                >
                  {renderItemHeader(item)}
                  {v.delivery && <DeliveryDetails delivery={v.delivery} />}
                  <MarkdownContent content={v.recommendation} className="mb-2.5 text-[12.5px]" />

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2">
                    <div className="font-mono-num flex flex-wrap items-center gap-3 text-[11px]">
                      <span
                        className="rounded px-2 py-0.5 font-medium"
                        style={
                          (v.delivery ? v.delivery.candidates.some(c=>c.id===v.delivery?.selected && c.passed) : v.exitCode === 0)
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
                        {v.exitCode === -1 ? '无命令记录' : '退出码 '+v.exitCode}（{v.passedCases}/{v.totalCases} 通过）
                      </span>
                      <span className="text-[var(--text-secondary)]">
                        审查：{v.reviewFindings.blockers} 个必改 /{' '}
                        {v.reviewFindings.suggestions} 条建议
                      </span>
                    </div>

                    {v.delivery ? (
                      <span>{v.delivery.selected ? '已保留选中版本' : '未写入'}</span>
                    ) : v.merged ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium"
                        style={{
                          backgroundColor: 'var(--tone-ok-bg)',
                          color: 'var(--tone-ok-text)',
                        }}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        已写入本地文件
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setMergeTargetId(item.id)}
                        className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)]"
                      >
                        写入本地文件
                      </button>
                    )}
                  </div>
                </div>
              );
            }

            // Standard or Live Streaming Agent Message
            const hasReasoning = Boolean(item.reasoningText?.trim());
            const reasoningOpen =
              expandedReasoningIds[item.id] ?? Boolean(item.streaming && !item.content);

            return (
              <div
                key={item.id}
                className="stream-entry text-xs"
              >
                {renderItemHeader(item)}

                {/* Structured Tool Call Steps (Codex / Claude Code style) */}
                {item.toolCalls && item.toolCalls.length > 0 && (
                  <div className="mb-2.5 space-y-1">
                    {item.toolCalls.map((tc) => (
                      <div
                        key={tc.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {tc.status === 'running' && task.paused ? (
                            <Pause className="h-3 w-3 shrink-0" aria-hidden="true" />
                          ) : tc.status === 'running' ? (
                            <Loader2
                              className="h-3 w-3 shrink-0 animate-spin text-[var(--accent-active)]"
                              aria-hidden="true"
                            />
                          ) : tc.status === 'done' ? (
                            <CheckCircle2
                              className="h-3 w-3 shrink-0 text-[var(--tone-ok-text)]"
                              aria-hidden="true"
                            />
                          ) : tc.status === 'blocked' ? (
                            <ShieldAlert
                              className="h-3 w-3 shrink-0 text-[var(--tone-warn-text)]"
                              aria-hidden="true"
                            />
                          ) : (
                            <XCircle
                              className="h-3 w-3 shrink-0 text-[var(--tone-danger-text)]"
                              aria-hidden="true"
                            />
                          )}
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {tc.label}
                          </span>
                          <span className="font-mono-num hidden truncate text-[10.5px] text-[var(--text-muted)] sm:inline">
                            {tc.status === 'running' && task.paused ? '已暂停' : tc.detail}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {typeof tc.durationMs === 'number' && (
                            <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                              {tc.durationMs}ms
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={onOpenEvidence}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Terminal className="h-2.5 w-2.5" aria-hidden="true" />
                            输出
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {item.requestIssues?.map((issue, index) => (
                  <p key={index} className="mb-1.5 break-words text-[11.5px] text-[var(--tone-warn-text)]">
                    {issue}
                  </p>
                ))}

                {/* Collapsible Monochrome Thinking Trace */}
                {hasReasoning && (
                  <div className="mb-2.5">
                    <button
                      type="button"
                      onClick={() => toggleReasoning(item.id)}
                      className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-secondary)]"
                    >
                      {reasoningOpen ? (
                        <ChevronDown className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-3 w-3" aria-hidden="true" />
                      )}
                      <span>思考过程</span>
                    </button>
                    {reasoningOpen && (
                      <MarkdownContent content={item.reasoningText} className="mt-1.5 border-l-2 border-[var(--border-strong)] pl-3 text-[11.5px] text-[var(--text-muted)]" />
                    )}
                  </div>
                )}

                <MarkdownContent content={item.content} className="text-[14px] text-[var(--text-primary)]" />
                {item.streaming && !task.paused && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-[var(--text-primary)] align-middle" />}
              </div>
            );
          })}
        </div>
      </div>

      <ConfirmDangerDialog
        open={mergeTargetId !== null}
        title="确认将改动写入本地项目？"
        consequence={`会把工作区 ${task.workspaceLabel} 中的文件改动确认合并到本地项目目录，并清理临时工作区。请确认已查看代码改动与测试结果。`}
        confirmLabel="写入本地"
        onConfirm={() => {
          if (mergeTargetId) mergeVerdictPatch(task.id, mergeTargetId);
          setMergeTargetId(null);
        }}
        onCancel={() => setMergeTargetId(null)}
      />
    </div>
  );
}
