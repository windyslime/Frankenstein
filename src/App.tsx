import { useEffect, useState } from 'react';
import { ActivityRail } from './components/layout/ActivityRail';
import { DesktopTitlebar } from './components/layout/DesktopTitlebar';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { BenchmarksPage } from './features/benchmarks/BenchmarksPage';
import { OnboardingPage } from './features/onboarding/OnboardingPage';
import { PermissionsPage } from './features/permissions/PermissionsPage';
import { ProvidersPage } from './features/providers/ProvidersPage';
import { RigStudioPage } from './features/rig-studio/RigStudioPage';
import { WorkbenchPage } from './features/workbench/WorkbenchPage';
import { transitionWorkspace } from './services/workspaceTransition';
import { useAppStore } from './store/useAppStore';
import type { NavSection } from './types/domain';

export function App() {
  const activeNav = useAppStore((s) => s.activeNav);
  const onboardingCompleted = useAppStore((s) => s.onboardingCompleted);
  const completeOnboarding = useAppStore((s) => s.completeOnboarding);
  const [guideRequested, setGuideRequested] = useState(false);
  const isOnboarding = !onboardingCompleted || guideRequested;
  const [startAdding, setStartAdding] = useState(false);
  const mode = useAppStore((s) => s.mode);
  const theme = useAppStore((s) => s.theme);
  const hydrateFromBackend = useAppStore((s) => s.hydrateFromBackend);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    void hydrateFromBackend();
  }, [hydrateFromBackend]);

  useEffect(() => {
    if (activeNav !== 'providers') setStartAdding(false);
  }, [activeNav]);

  const openGuide = () => transitionWorkspace(() => setGuideRequested(true));

  const finishOnboarding = (destination?: NavSection) => {
    transitionWorkspace(() => {
      setStartAdding(destination === 'providers' && !useAppStore.getState().providers.length);
      if (destination) useAppStore.setState({ activeNav: destination });
      completeOnboarding();
      setGuideRequested(false);
    });
  };

  return (
    <div className="app-shell" data-mode={mode} data-studio={!isOnboarding && activeNav === 'rig' ? 'rig' : undefined}>
      <DesktopTitlebar isOnboarding={isOnboarding} onOpenGuide={openGuide} />
      <div className="app-body">
        {isOnboarding ? (
          <ErrorBoundary key="onboarding" scopeLabel="新手引导">
            <OnboardingPage onFinish={finishOnboarding} />
          </ErrorBoundary>
        ) : activeNav === 'workbench' ? (
          <ErrorBoundary key="workbench" scopeLabel="会话工作台">
            <WorkbenchPage />
          </ErrorBoundary>
        ) : (
          <>
            <ActivityRail />
            <div className="app-content">
              <ErrorBoundary key={activeNav} scopeLabel={activeNav === 'rig' ? '分工工作台' : activeNav === 'providers' ? '模型设置' : activeNav === 'permissions' ? '权限设置' : '回放与评分'}>
                {activeNav === 'rig' && <RigStudioPage />}
                {activeNav === 'providers' && <ProvidersPage startAdding={startAdding} />}
                {activeNav === 'permissions' && <PermissionsPage />}
                {activeNav === 'benchmarks' && <BenchmarksPage />}
              </ErrorBoundary>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default App;
