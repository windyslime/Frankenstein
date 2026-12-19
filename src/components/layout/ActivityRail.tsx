import {
  Boxes, History, MessageSquare, Network, PanelLeft, Shield, X,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useAppStore } from '../../store/useAppStore';
import type { NavSection } from '../../types/domain';

const NAV_ITEMS = [
  { id: 'workbench', label: '会话', icon: MessageSquare },
  { id: 'rig', label: '分工', icon: Network },
  { id: 'providers', label: '模型', icon: Boxes },
  { id: 'permissions', label: '权限', icon: Shield },
  { id: 'benchmarks', label: '回放', icon: History },
] satisfies { id: NavSection; label: string; icon: typeof Network }[];

export function ActivityRail({ children }: { children?: ReactNode }) {
  const activeNav = useAppStore((s) => s.activeNav);
  const setActiveNav = useAppStore((s) => s.setActiveNav);
  const backendConnected = useAppStore((s) => s.backendConnected);
  const pendingApprovals = useAppStore((s) => s.tasks.reduce(
    (count, task) => task.archived ? count : count + task.stream.filter(
      (item) => item.kind === 'permission' && item.permission?.decision === 'pending',
    ).length, 0,
  ));
  const [expanded, setExpanded] = useState(false);
  const activeTaskId = useAppStore(s => s.activeTaskId);
  useEffect(() => setExpanded(false), [activeTaskId]);

  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [expanded]);

  return (
    <aside className="app-sidebar" data-expanded={expanded}>
      <button
        type="button"
        className="sidebar-toggle chrome-button"
        aria-label={expanded ? '收起导航' : '展开导航'}
        aria-expanded={expanded}
        aria-controls="workspace-navigation"
        onClick={() => setExpanded((open) => !open)}
      >
        {expanded ? <X size={17} /> : <PanelLeft size={17} />}
      </button>
      <nav id="workspace-navigation" className="app-navigation" aria-label="主导航">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className="navigation-row"
            aria-label={label}
            aria-current={activeNav === id ? 'page' : undefined}
            onClick={() => {
              setActiveNav(id);
              setExpanded(false);
            }}
            title={label}
          >
            <Icon size={17} strokeWidth={1.65} aria-hidden="true" />
            <span>{label}</span>
            {id === 'workbench' && pendingApprovals > 0 && (
              <span className="navigation-count tabular-nums" aria-label={`${pendingApprovals} 项待审批`}>
                {pendingApprovals}
              </span>
            )}
          </button>
        ))}
      </nav>
      {children}
      <div className="sidebar-status" title={backendConnected ? '本地执行引擎已连接' : '本地执行引擎未连接'}>
        <span className="connection-dot" data-connected={backendConnected} aria-hidden="true" />
        <span>{backendConnected ? '本地引擎已连接' : '本地引擎未连接'}</span>
      </div>
    </aside>
  );
}
