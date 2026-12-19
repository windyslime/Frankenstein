import { ChevronDown, Play, RotateCcw, SkipBack, SkipForward, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import {
  ACTION_SKILL_SHORT_LABELS,
  ALL_ACTION_SKILLS,
  MODEL_CHARACTER_LABELS,
  type ModelCharacterId,
} from '../../data/modelCharacters';
import { useAppStore } from '../../store/useAppStore';
import { modeNames, useTaskNavigation } from '../../components/layout/useTaskNavigation';
import { costCoverage, eventCostLabel, formatCny, formatCost, taskCosts } from '../../services/pricing';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 50) return String(Math.round(tokens));
  return `${(tokens / 1000).toFixed(1)}K`;
}

export function BenchmarksPage() {
  const allTasks = useAppStore(s => s.tasks);
  const mode = useAppStore(s => s.mode);
  const tasks = allTasks.filter(task => task.mode === mode);
  const { openTask, notice } = useTaskNavigation();
  const benchmarks = useAppStore((s) => s.benchmarks);
  const modelScores = useAppStore((s) => s.modelScores);
  const resetModelScores = useAppStore((s) => s.resetModelScores);
  const scoreResetState = useAppStore((s) => s.scoreResetState);
  const activeTaskId = useAppStore((s) => s.activeTaskId);
  const activePermissionTier = useAppStore((s) => s.activePermissionTier);

  const [replayTaskId, setReplayTaskId] = useState(activeTaskId);
  const [confirmResetTarget, setConfirmResetTarget] = useState<{ modelId?: string; label: string } | null>(null);
  const replayTask = tasks.find(t => t.id === replayTaskId) ?? tasks.find(t => t.id === activeTaskId) ?? tasks[0];

  const hasLedger = Boolean(replayTask && replayTask.ledger.length > 0);
  const maxSteps = Math.max(1, replayTask?.ledger.length ?? 1);
  const [stepIdx, setStepIdx] = useState(maxSteps);
  useEffect(() => {
    setStepIdx(Math.max(1, replayTask?.ledger.length ?? 1));
    // Only reset to latest step when switching which task is being replayed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replayTask?.id]);

  const clampedStep = Math.max(1, Math.min(stepIdx, maxSteps));
  const currentEvent = hasLedger ? replayTask?.ledger[clampedStep - 1] : undefined;
  const currentCost = currentEvent && eventCostLabel(currentEvent);

  const sortedScores = [...modelScores].sort((a, b) => {
    if ((a.totalSamples > 0) !== (b.totalSamples > 0)) {
      return a.totalSamples > 0 ? -1 : 1;
    }
    const scoreA = Number.isFinite(a.overallScore) ? a.overallScore : -Infinity;
    const scoreB = Number.isFinite(b.overallScore) ? b.overallScore : -Infinity;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.modelName.localeCompare(b.modelName);
  });
  const totalMeasuredSamples = sortedScores.reduce((sum, s) => sum + s.totalSamples, 0);

  if (!allTasks.length && sortedScores.length === 0) return (
    <main className="empty-workspace">
      <h1>暂无回放记录</h1>
      <p>开始会话后，可以在这里查看执行步骤和用量。</p>
    </main>
  );

  const cliCommand = replayTask
    ? `frankenstein mode set ${shellQuote(replayTask.mode)} && frankenstein run ${shellQuote(replayTask.title)} --policy ${shellQuote(activePermissionTier)}`
    : '';

  const totalTurns = tasks.reduce((sum, t) => sum + t.turnCount, 0);
  const totalToolCalls = tasks.reduce(
    (sum, t) => sum + t.stream.reduce((s, item) => s + (item.toolCalls?.length ?? 0), 0),
    0,
  );
  const totalTokens = tasks.reduce(
    (sum, t) => sum + t.ledger.reduce((s, ev) => s + (ev.tokens || 0), 0),
    0,
  );
  const totalSpent = taskCosts(tasks);
  const taskEstimate = replayTask ? taskCosts([replayTask]) : taskCosts([]);
  const picker = (
    <label className="toolbar-select">
      <select
        aria-label="选择回放任务"
        value={replayTask?.id ?? ''}
        onChange={e => {
          const next = allTasks.find(t => t.id === e.target.value);
          if (!next) return;
          openTask(next);
          setReplayTaskId(next.id);
          setStepIdx(Math.max(1, next.ledger.length));
        }}
        className="select-clean"
      >
        {!replayTask && <option disabled value="">选择其他模式的任务</option>}
        {allTasks.map(t => <option key={t.id} value={t.id}>{t.title} · {modeNames[t.mode]}</option>)}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
    </label>
  );

  return (
    <div className="settings-document benchmarks-workspace">
      <div className="settings-content">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="settings-heading">
            {benchmarks.length || sortedScores.length ? '任务回放与能力评测' : '任务回放'}
          </h1>

          {cliCommand && (
            <div className="font-mono-num flex max-w-full min-w-0 items-center gap-2 overflow-x-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] select-text">
              <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <span className="whitespace-nowrap">{cliCommand}</span>
            </div>
          )}
        </div>

        {!replayTask && (
          <section className="settings-section">
            <h2 className="text-xs font-semibold text-[var(--text-primary)]">暂无回放记录</h2>
            {allTasks.length > 0 && picker}
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              开始会话后，可以在这里查看执行步骤和用量。下方已展示当前可用模型的动作能力先验与实测榜。
            </p>
          </section>
        )}

        {sortedScores.length > 0 && (
          <section className="settings-section" data-testid="model-skill-leaderboard">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-semibold text-[var(--text-primary)]">
                  模型动作能力榜（A+C 实测融合）
                </h2>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  按 70% 客观执行与验证证据 + 30% 主控复盘评价动态更新，帮助主控为不同动作挑选最擅长角色。
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  累计实测 {totalMeasuredSamples} 次
                </span>
                <button
                  type="button"
                  disabled={totalMeasuredSamples === 0 || scoreResetState.pending}
                  onClick={() => setConfirmResetTarget({ label: '全部模型' })}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  {scoreResetState.pending ? '重置中…' : '重置全部评分'}
                </button>
              </div>
            </div>

            {scoreResetState.error && (
              <div
                role="alert"
                className="mb-3 rounded-lg border px-3 py-2 text-xs"
                style={{
                  borderColor: 'color-mix(in srgb, var(--tone-danger-text) 32%, transparent)',
                  backgroundColor: 'var(--tone-danger-bg)',
                  color: 'var(--tone-danger-text)',
                }}
              >
                {scoreResetState.error}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-[11px] text-[var(--text-muted)]">
                    <th className="py-2 pr-3 font-medium">模型 / 角色</th>
                    <th className="py-2 pr-3 font-medium">综合 / 次数</th>
                    <th className="py-2 pr-3 font-medium">工具成功率</th>
                    {ALL_ACTION_SKILLS.map((skillId) => (
                      <th key={skillId} className="whitespace-nowrap py-2 pr-2.5 font-medium">
                        {ACTION_SKILL_SHORT_LABELS[skillId]}
                      </th>
                    ))}
                    <th className="py-2 font-medium text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {sortedScores.map((row) => {
                    const charLabel =
                      row.characterId &&
                      MODEL_CHARACTER_LABELS[row.characterId as ModelCharacterId];
                    return (
                      <tr key={row.modelId} data-testid={`score-row-${row.modelId}`}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-[var(--text-primary)]">
                            {row.modelName}
                          </div>
                          <div className="text-[10.5px] text-[var(--text-muted)]">
                            {charLabel ? `${charLabel} · ` : ''}
                            {row.providerName}
                          </div>
                        </td>
                        <td className="font-mono-num whitespace-nowrap py-2.5 pr-3">
                          <span className="font-semibold text-[var(--text-primary)]">
                            {Number.isFinite(row.overallScore) ? row.overallScore.toFixed(1) : '--'}
                          </span>
                          <span className="ml-1 text-[10.5px] text-[var(--text-muted)]">
                            ({row.totalSamples})
                          </span>
                        </td>
                        <td className="font-mono-num whitespace-nowrap py-2.5 pr-3 text-[var(--text-secondary)]">
                          {row.totalSamples > 0
                            ? `${Math.round(row.avgToolSuccess * 100)}%`
                            : '--'}
                        </td>
                        {ALL_ACTION_SKILLS.map((skillId) => {
                          const s = row.skills[skillId];
                          const measured = Boolean(s && s.sampleCount > 0);
                          return (
                            <td
                              key={skillId}
                              className="font-mono-num whitespace-nowrap py-2.5 pr-2.5"
                              title={
                                measured
                                  ? `${ACTION_SKILL_SHORT_LABELS[skillId]}：${s!.score.toFixed(1)} 分（实测 ${s!.sampleCount} 次）${s!.lastReason ? `\n${s!.lastReason}` : ''}`
                                  : `先验基准分：${s ? s.score.toFixed(0) : '--'}（尚无本地实测）`
                              }
                            >
                              {s ? (
                                <span
                                  className={
                                    measured
                                      ? 'font-semibold text-[var(--text-primary)]'
                                      : 'text-[var(--text-muted)] opacity-70'
                                  }
                                >
                                  {Math.round(s.score)}
                                  {measured && (
                                    <span className="ml-0.5 text-[10px] font-normal text-[var(--text-muted)]">
                                      ({s.sampleCount})
                                    </span>
                                  )}
                                </span>
                              ) : (
                                '--'
                              )}
                            </td>
                          );
                        })}
                        <td className="py-2.5 text-right">
                          <button
                            type="button"
                            disabled={row.totalSamples === 0 || scoreResetState.pending}
                            onClick={() => setConfirmResetTarget({ modelId: row.modelId, label: row.modelName })}
                            aria-label={`重置 ${row.modelName} 评分`}
                            className="rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            重置
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {replayTask && <section className="settings-section">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-xs font-semibold text-[var(--text-primary)]">
              当前模式会话统计
            </h2>
            <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
              共 {tasks.length} 个任务会话
            </span>
          </div>
          <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
            <div className="replay-field">
              <div className="text-[11px] text-[var(--text-muted)]">累计执行轮次</div>
              <div className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)]">
                {totalTurns} 轮
              </div>
            </div>
            <div className="replay-field">
              <div className="text-[11px] text-[var(--text-muted)]">真实工具调用</div>
              <div className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)]">
                {totalToolCalls} 次
              </div>
            </div>
            <div className="replay-field">
              <div className="text-[11px] text-[var(--text-muted)]">累计 Token（含估算）</div>
              <div className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)]">
                {formatTokens(totalTokens)}
              </div>
            </div>
            <div className="replay-field">
              <div className="text-[11px] text-[var(--text-muted)]">累计估算花费</div>
              <div className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)]">
                {formatCost(totalSpent)}
              </div>
            </div>
          </div>
          <p className="mt-3 break-words text-xs text-[var(--text-muted)]">
            按已记录调用的单价与用量估算，实际费用以服务商账单为准。{costCoverage(totalSpent)}
          </p>
        </section>}

        {/* Task Replay Timeline */}
        {replayTask && (
          <section className="settings-section">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
              <div className="flex items-center gap-2.5">
                <h2 className="text-xs font-semibold text-[var(--text-primary)]">
                  按步回放
                </h2>
                {picker}
              </div>
              {notice && <div className="mode-notice" role="status">{notice}</div>}

              {hasLedger && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="上一步"
                    disabled={clampedStep <= 1}
                    onClick={() => setStepIdx(Math.max(1, clampedStep - 1))}
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <SkipBack className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span className="font-mono-num rounded-md bg-[var(--bg-panel)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)]">
                    第 {clampedStep} / {maxSteps} 步
                  </span>
                  <button
                    type="button"
                    aria-label="下一步"
                    disabled={clampedStep >= maxSteps}
                    onClick={() => setStepIdx(Math.min(maxSteps, clampedStep + 1))}
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            <p className="mt-3 break-words text-xs text-[var(--text-secondary)]">
              本任务估算 {formatCost(taskEstimate)}。{costCoverage(taskEstimate)}
            </p>
            {!hasLedger ? (
              <p className="mt-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-4 text-center text-xs text-[var(--text-muted)]">
                该任务暂无执行步骤记录。
              </p>
            ) : (
              <div className="mt-4">
                <input
                  type="range"
                  aria-label="回放进度"
                  min={1}
                  max={maxSteps}
                  disabled={maxSteps <= 1}
                  value={clampedStep}
                  onChange={(e) => setStepIdx(Number(e.target.value))}
                  className="w-full accent-[var(--text-primary)]"
                />
              </div>
            )}

            {currentEvent && (
              <div className="mt-4 grid grid-cols-1 gap-3 text-xs md:grid-cols-3">
                <div className="replay-field md:col-span-2">
                  <div className="font-mono-num flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span>
                      #{String(currentEvent.seq).padStart(2, '0')} · {currentEvent.actor}
                    </span>
                    <span>{currentEvent.time}</span>
                  </div>
                  <div className="mt-1.5 text-[var(--text-primary)]">
                    {currentEvent.detail}
                  </div>
                </div>

                <div className="replay-field">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    该步模型与开销
                  </div>
                  <div className="font-mono-num mt-1.5 flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    <Play
                      className="h-3 w-3 text-[var(--accent-active)]"
                      aria-hidden="true"
                    />
                    {currentEvent.model === '-' ? '本地调度' : currentEvent.model}
                  </div>
                  <div className="font-mono-num mt-1 text-[11px] text-[var(--text-secondary)]">
                    {currentCost
                      ? `${currentEvent.tokens} tok · ${currentCost}`
                      : '此步骤无单独计费'}
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {benchmarks.length > 0 && <section className="settings-section">
          <div className="mb-3.5 flex items-center justify-between">
            <h2 className="text-xs font-semibold text-[var(--text-primary)]">
              不同分工方案效果对比
            </h2>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-[11px] text-[var(--text-muted)]">
                  <th className="py-2 pr-3 font-medium">分工方案</th>
                  <th className="py-2 pr-3 font-medium">完成率</th>
                  <th className="py-2 pr-3 font-medium">一次通过率</th>
                  <th className="py-2 pr-3 font-medium">平均返工次数</th>
                  <th className="py-2 pr-3 font-medium">审查准确率 / 检出率</th>
                  <th className="py-2 pr-3 font-medium">平均耗时</th>
                  <th className="py-2 font-medium">平均花费</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {benchmarks.map((row, idx) => (
                  <tr
                    key={row.id}
                    className={
                      idx === benchmarks.length - 1
                        ? 'bg-[var(--bg-elevated)]'
                        : undefined
                    }
                  >
                    <td className="py-3 pr-3 font-medium text-[var(--text-primary)]">
                      {row.strategy}
                    </td>
                    <td
                      className="font-mono-num py-3 pr-3 font-semibold"
                      style={{
                        color:
                          row.passRatePct < 50
                            ? 'var(--tone-danger-text)'
                            : row.passRatePct < 80
                              ? 'var(--tone-warn-text)'
                              : 'var(--tone-ok-text)',
                      }}
                    >
                      {row.passRatePct.toFixed(1)}%
                    </td>
                    <td className="font-mono-num py-3 pr-3 text-[var(--text-primary)]">
                      {row.firstPassPct.toFixed(1)}%
                    </td>
                    <td className="font-mono-num py-3 pr-3 text-[var(--text-secondary)]">
                      {row.avgReworkRounds.toFixed(1)}
                    </td>
                    <td className="font-mono-num py-3 pr-3 text-[var(--text-secondary)]">
                      {row.reviewPrecisionPct > 0 || row.reviewRecallPct > 0
                        ? `${row.reviewPrecisionPct}% / ${row.reviewRecallPct}%`
                        : '--'}
                    </td>
                    <td className="font-mono-num py-3 pr-3 text-[var(--text-secondary)]">
                      {row.avgDurationSec}s
                    </td>
                    <td className="font-mono-num py-3 text-[var(--text-primary)]">
                      {formatCny(row.avgCostCny)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>}
      </div>

      <ConfirmDangerDialog
        open={confirmResetTarget !== null}
        title={
          confirmResetTarget?.modelId
            ? `确认重置「${confirmResetTarget.label}」的评分？`
            : '确认重置全部模型评分？'
        }
        consequence="重置后将清空对应的本地实测样本数与动态评分，仅保留先验基准。"
        confirmLabel="确认重置"
        pending={scoreResetState.pending}
        onConfirm={() => {
          const target = confirmResetTarget;
          if (!target || scoreResetState.pending) return;
          void resetModelScores(target.modelId).finally(() => {
            setConfirmResetTarget(null);
          });
        }}
        onCancel={() => setConfirmResetTarget(null)}
      />
    </div>
  );
}
