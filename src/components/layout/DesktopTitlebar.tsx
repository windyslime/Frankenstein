import { BookOpenText, CircleHelp, CodeXml, FileArchive, Moon, Shield, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isBeta } from '../../data/beta';
import { PERMISSION_TIERS } from '../../data/initialPolicies';
import { useAppStore } from '../../store/useAppStore';
import { InfoTooltip } from '../ui/InfoTooltip';

interface DesktopTitlebarProps {
  isOnboarding: boolean;
  onOpenGuide: () => void;
}

export function DesktopTitlebar({ isOnboarding, onOpenGuide }: DesktopTitlebarProps) {
  const mode = useAppStore((s) => s.mode);
  const setMode = useAppStore((s) => s.setMode);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const inStudio = useAppStore(s => s.activeNav === 'rig') && !isOnboarding;
  const nextTheme = theme === 'dark' ? '浅色' : '深色';
  const themeHint = inStudio ? `将会话等其他页面切到${nextTheme}，分工页外观固定` : `切到${nextTheme}`;
  const [feedback, setFeedback] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  useEffect(() => {
    if (!inStudio || !feedback) {
      setFeedback('');
      return;
    }
    const timer = window.setTimeout(() => setFeedback(''), 2500);
    return () => window.clearTimeout(timer);
  }, [feedback, inStudio]);
  const activePermissionTier = useAppStore((s) => s.activePermissionTier);
  const setActiveNav = useAppStore((s) => s.setActiveNav);

  const tierMeta = PERMISSION_TIERS.find((tier) => tier.id === activePermissionTier) ?? PERMISSION_TIERS[1];
  const desktop = (typeof window !== 'undefined' ? window.frankensteinDesktop : undefined) as (
    typeof window.frankensteinDesktop & {
      platform?: string;
      isFullScreen?: () => Promise<boolean>;
      onFullScreenChange?: (callback: (isFullScreen: boolean) => void) => () => void;
    }
  ) | undefined;
  const isElectron = Boolean(desktop?.isElectron);
  const isMac = desktop?.platform
    ? desktop.platform === 'darwin'
    : /Mac/i.test(navigator.platform ?? '') || /Mac/i.test(navigator.userAgent ?? '');
  const hasMacTitlebar = isElectron && isMac;
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!hasMacTitlebar) {
      setIsFullscreen(false);
      return;
    }
    let active = true;
    let receivedEvent = false;
    const bridge = (typeof window !== 'undefined' ? window.frankensteinDesktop : undefined) as typeof desktop;
    bridge?.isFullScreen?.().then((value) => {
      if (active && !receivedEvent) setIsFullscreen(Boolean(value));
    }).catch(() => {});
    const unsubscribe = bridge?.onFullScreenChange?.((value) => {
      receivedEvent = true;
      if (active) setIsFullscreen(Boolean(value));
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [hasMacTitlebar]);

  return (
    <header className="app-titlebar app-drag-region" data-mac={hasMacTitlebar && !isFullscreen}>
      {/* Electron applies draggable regions in DOM order. Keep both gradients before the controls. */}
      <span className="titlebar-tint" aria-hidden="true" />
      <div className="app-identity">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3" width="4.8" height="8.3" rx="0.8" fill="currentColor" />
          <rect x="3.5" y="12.7" width="4.8" height="8.3" rx="0.8" fill="currentColor" opacity="0.45" />
          <rect x="9.9" y="3" width="10.6" height="4.6" rx="0.8" fill="currentColor" />
          <rect x="9.9" y="9.7" width="8.3" height="4.6" rx="0.8" fill="#e5a93c" />
        </svg>
        <span>弗兰肯斯坦</span>
      </div>

      {isOnboarding ? <span className="onboarding-window-title">新手引导</span> : (
        <div role="group" aria-label="切换工作模式" className="app-modes app-no-drag">
          <button type="button" onClick={() => setMode('frankenstein')} aria-pressed={mode === 'frankenstein'}>
            {!inStudio && <CodeXml size={15} aria-hidden="true" />}弗兰肯斯坦
          </button>
          <button type="button" onClick={() => setMode('shangyang')} aria-pressed={mode === 'shangyang'}>
            {!inStudio && <BookOpenText size={14} aria-hidden="true" />}商鞅
          </button>
          <span className="mode-help">
            <InfoTooltip
              label="两个模式的区别"
              content="弗兰肯斯坦用于开发和测试，商鞅用于调研和整理文档。打开历史会话时，会自动切换到该任务的模式。"
            />
          </span>
        </div>
      )}

      <div className="app-titlebar-actions app-no-drag">
        {isBeta && desktop?.exportDiagnostics && (
          <button
            type="button"
            className="chrome-button"
            aria-label="导出诊断日志"
            title="将脱敏诊断日志保存为 ZIP，仅保存在本机，不会自动上传"
            disabled={exporting}
            onClick={async () => {
              setExporting(true);
              setExportFailed(false);
              try { await desktop.exportDiagnostics?.(); }
              catch { setExportFailed(true); }
              finally { setExporting(false); }
            }}
          >
            <FileArchive size={15} aria-hidden="true" />
            <span>{exporting ? '导出中…' : '导出日志'}</span>
          </button>
        )}
        {exportFailed && <span role="alert" className="theme-feedback">无法导出日志，请检查磁盘空间和目录权限后重试。</span>}
        {!isOnboarding && (
          <>
            <button
              type="button"
              className="chrome-button"
              onClick={() => setActiveNav('permissions')}
              aria-label={`当前执行权限 ${tierMeta.cnLabel}`}
            >
              <Shield size={15} aria-hidden="true" />
              <span className="titlebar-permission">{tierMeta.cnLabel}</span>
            </button>
            <button type="button" className="chrome-button icon-button" aria-label="新手引导" title="新手引导" onClick={onOpenGuide}>
              <CircleHelp size={16} aria-hidden="true" />
            </button>
          </>
        )}
        <button
          type="button"
          className="chrome-button icon-button"
          onClick={() => {
            toggleTheme();
            if (inStudio) setFeedback(`会话等页面已切到${nextTheme}，分工页外观保持不变`);
          }}
          aria-label={themeHint}
          title={themeHint}
        >
          {theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
        </button>
        {inStudio && feedback && <span role="status" className="theme-feedback">{feedback}</span>}
      </div>
    </header>
  );
}
