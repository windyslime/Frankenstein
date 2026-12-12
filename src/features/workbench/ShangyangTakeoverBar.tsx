import { Monitor, MousePointerClick, Pause, Play } from 'lucide-react';
import { useEffect } from 'react';
import { InfoTooltip } from '../../components/ui/InfoTooltip';
import { useAppStore } from '../../store/useAppStore';

export function ShangyangTakeoverBar() {
  const shangyangStatus = useAppStore((s) => s.shangyangStatus);
  const shangyangIdleCountdown = useAppStore((s) => s.shangyangIdleCountdown);
  const simulateUserInputPause = useAppStore((s) => s.simulateUserInputPause);
  const manualPauseShangyang = useAppStore((s) => s.manualPauseShangyang);
  const resumeShangyang = useAppStore((s) => s.resumeShangyang);
  const tickShangyangCountdown = useAppStore((s) => s.tickShangyangCountdown);

  useEffect(() => {
    if (shangyangStatus !== 'paused_by_user') return;
    const id = window.setInterval(() => {
      tickShangyangCountdown();
    }, 1000);
    return () => window.clearInterval(id);
  }, [shangyangStatus, tickShangyangCountdown]);

  const isPaused = shangyangStatus !== 'running';

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-panel)] px-4 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <Monitor
          className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]"
          aria-hidden="true"
        />
        <span className="shrink-0 text-[11.5px] font-medium text-[var(--text-primary)]">
          电脑与浏览器操作
        </span>
        <span
          className="inline-flex items-center gap-1.5 truncate rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums"
          style={
            shangyangStatus === 'paused_by_user'
              ? { backgroundColor: 'var(--tone-warn-bg)', color: 'var(--tone-warn-text)' }
              : shangyangStatus === 'paused_manual'
                ? { backgroundColor: 'var(--tone-danger-bg)', color: 'var(--tone-danger-text)' }
                : { backgroundColor: 'var(--tone-ok-bg)', color: 'var(--tone-ok-text)' }
          }
        >
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              isPaused ? 'bg-amber-400' : 'bg-[var(--accent-active)]'
            }`}
          />
          {shangyangStatus === 'paused_by_user'
            ? `检测到人工操作，已暂停（空闲 ${shangyangIdleCountdown}s 后继续）`
            : shangyangStatus === 'paused_manual'
              ? '已手动暂停'
              : '运行中（动鼠标键盘即自动暂停）'}
        </span>
        <InfoTooltip
          label="接管机制说明"
          content="商鞅模式控制浏览器或本机软件时，一旦检测到你移动鼠标或敲键盘，会立刻暂停让出控制权，空闲几秒后重新识别屏幕再继续。"
        />
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={simulateUserInputPause}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <MousePointerClick className="h-3 w-3 shrink-0" aria-hidden="true" />
          模拟人工操作
        </button>

        {isPaused ? (
          <button
            type="button"
            onClick={resumeShangyang}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)]"
          >
            <Play className="h-3 w-3 shrink-0" aria-hidden="true" />
            继续
          </button>
        ) : (
          <button
            type="button"
            onClick={manualPauseShangyang}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--tone-warn-text)]"
          >
            <Pause className="h-3 w-3 shrink-0" aria-hidden="true" />
            暂停
          </button>
        )}
      </div>
    </div>
  );
}
