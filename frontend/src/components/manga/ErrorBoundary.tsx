import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || String(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[READER HUB UI Error]', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[var(--bg)] text-[var(--text)] grid place-items-center p-6">
          <div className="max-w-[520px] w-full bg-[var(--surface)] border border-[var(--border-strong)] border-t-4 border-t-[var(--danger)] p-6">
            <div className="ef-mono text-[11px] font-bold tracking-[0.12em] text-[var(--danger)] mb-1">
              RUNTIME EXCEPTION // 界面异常恢复
            </div>
            <h1 className="text-[18px] font-extrabold m-0 mb-2">页面渲染出现意外错误</h1>
            <p className="text-[13px] text-[var(--text-2)] m-0 mb-4 break-all">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] font-bold text-[13px] border border-[var(--accent-ui)] cursor-pointer"
            >
              重新加载页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
