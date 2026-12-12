import { ChevronDown, Play, SkipBack, SkipForward, Terminal } from 'lucide-react';
import { useState } from 'react';
import { useAppStore } from '../../store/useAppStore';

export function BenchmarksPage() {
  const tasks = useAppStore((s) => s.tasks);
  const benchmarks = useAppStore((s) => s.benchmarks);
  const mode = useAppStore((s) => s.mode);
  const activePermissionTier = useAppStore((s) => s.activePermissionTier);

  const [replayTaskId, setReplayTaskId] = useState(tasks[0]?.id ?? '');
  const replayTask = tasks.find((t) => t.id === replayTaskId) ?? tasks[0];

  const maxSteps = Math.max(1, replayTask?.ledger.length ?? 1);
  const [stepIdx, setStepIdx] = useState(maxSteps);
  const clampedStep = Math.min(stepIdx, maxSteps);
  const currentEvent = replayTask?.ledger[clampedStep - 1];

  if (!replayTask) return (
    <main className="empty-workspace">
      <h1>暂无回放记录</h1>
      <p>开始会话后，可以在这里查看执行步骤和用量。</p>
    </main>
  );

  const cliCommand = `frankenstein mode set ${mode} && frankenstein run "${replayTask.title}" --policy ${activePermissionTier}`;

  const totalTurns = tasks.reduce((sum, t) => sum + t.turnCount, 0);
  const totalToolCalls = tasks.reduce(
    (sum, t) => sum + t.stream.reduce((s, item) => s + (item.toolCalls?.length ?? 0), 0),
    0,
  );
  const totalTokens = tasks.reduce(
    (sum, t) => sum + t.ledger.reduce((s, ev) => s + (ev.tokens || 0), 0),
    0,
  );
  const totalSpent = tasks.reduce((sum, t) => sum + (t.spentCny || 0), 0);

  return (
    <div className="settings-document benchmarks-workspace">
      <div className="settings-content">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="settings-heading">
            {benchmarks.length ? '任务回放与效果对比' : '任务回放'}
          </h1>

          <div className="font-mono-num flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] select-text">
            <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
            <span>{cliCommand}</span>
          </div>
        </div>

        <section className="settings-section">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-xs font-semibold text-[var(--text-primary)]">
              本机真实会话统计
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
              <div className="text-[11px] text-[var(--text-muted)]">累计 Token 用量</div>
              <div className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)]">
                {(totalTokens / 1000).toFixed(1)}K
              </div>
            </div>
            <div className="replay-field">
              <div className="text-[11px] text-[var(--text-muted)]">累计估算花费</div>
              <div className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)]">
                ¥{totalSpent.toFixed(2)}
              </div>
            </div>
          </div>
        </section>

        {/* Task Replay Timeline */}
        {replayTask && (
          <section className="settings-section">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
              <div className="flex items-center gap-2.5">
                <h2 className="text-xs font-semibold text-[var(--text-primary)]">
                  按步回放
                </h2>
                <div className="relative">
                  <select
                    aria-label="选择回放任务"
                    value={replayTask.id}
                    onChange={(e) => {
                      const next = tasks.find((t) => t.id === e.target.value);
                      setReplayTaskId(e.target.value);
                      setStepIdx(next ? next.ledger.length : 1);
                    }}
                    className="select-clean cursor-pointer rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] py-1 pl-3 pr-7 text-xs text-[var(--text-primary)] focus:outline-none"
                  >
                    {tasks.map((t) => (
                      <option key={t.id} value={t.id} className="bg-[var(--bg-surface)]">
                        {t.title}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                    aria-hidden="true"
                  />
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="上一步"
                  onClick={() => setStepIdx(Math.max(1, clampedStep - 1))}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <SkipBack className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span className="font-mono-num rounded-md bg-[var(--bg-panel)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)]">
                  第 {clampedStep} / {maxSteps} 步
                </span>
                <button
                  type="button"
                  aria-label="下一步"
                  onClick={() => setStepIdx(Math.min(maxSteps, clampedStep + 1))}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="mt-4">
              <input
                type="range"
                aria-label="回放进度"
                min={1}
                max={maxSteps}
                value={clampedStep}
                onChange={(e) => setStepIdx(Number(e.target.value))}
                className="w-full accent-[var(--text-primary)]"
              />
            </div>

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
                    {currentEvent.tokens} tok · ¥{currentEvent.costCny.toFixed(2)}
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
                      style={{ color: 'var(--tone-ok-text)' }}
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
                      {row.reviewPrecisionPct > 0
                        ? `${row.reviewPrecisionPct}% / ${row.reviewRecallPct}%`
                        : '--'}
                    </td>
                    <td className="font-mono-num py-3 pr-3 text-[var(--text-secondary)]">
                      {row.avgDurationSec}s
                    </td>
                    <td className="font-mono-num py-3 text-[var(--text-primary)]">
                      ¥{row.avgCostCny.toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>}
      </div>
    </div>
  );
}
