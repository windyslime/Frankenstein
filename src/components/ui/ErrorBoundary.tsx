import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  scopeLabel?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message ? error.message.slice(0, 200) : '未知界面错误',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ hasError: false, message: '' });
  };

  private handleReload = () => {
    if (typeof window !== 'undefined') window.location.reload();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const scope = this.props.scopeLabel ? `「${this.props.scopeLabel}」` : '界面';
    return (
      <div
        role="alert"
        className="flex min-h-[240px] flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[var(--text-primary)]"
      >
        <div className="max-w-md rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-popover)]">
          <h2 className="text-sm font-semibold">{scope}渲染出现异常</h2>
          <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
            已保护其余内容，已保存的会话与配置未被修改。你可以先尝试恢复当前视图，或重新加载应用。
          </p>
          {this.state.message && (
            <p className="mt-2 rounded-md bg-[var(--bg-panel)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-muted)] break-words">
              {this.state.message}
            </p>
          )}
          <div className="mt-4 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={this.handleReset}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              重试渲染
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)]"
            >
              刷新窗口
            </button>
          </div>
        </div>
      </div>
    );
  }
}
