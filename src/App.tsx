import { useEffect, useState } from 'react';
import { ActivityRail } from './components/layout/ActivityRail';
import { DesktopTitlebar } from './components/layout/DesktopTitlebar';
import { BenchmarksPage } from './features/benchmarks/BenchmarksPage';
import { OnboardingPage } from './features/onboarding/OnboardingPage';
import { PermissionsPage } from './features/permissions/PermissionsPage';
import { ProvidersPage } from './features/providers/ProvidersPage';
import { RigStudioPage } from './features/rig-studio/RigStudioPage';
import { WorkbenchPage } from './features/workbench/WorkbenchPage';
import { transitionStudio } from './services/studioTransition';
import { useAppStore } from './store/useAppStore';
import type { NavSection } from './types/domain';

export function App() {
  const activeNav = useAppStore((s) => s.activeNav);
  const onboardingCompleted = useAppStore((s) => s.onboardingCompleted);
  const completeOnboarding = useAppStore((s) => s.completeOnboarding);
  const [guideRequested, setGuideRequested] = useState(false);
  const isOnboarding = !onboardingCompleted || guideRequested;
  const mode = useAppStore((s) => s.mode);
  const theme = useAppStore((s) => s.theme);
  const hydrateFromBackend = useAppStore((s) => s.hydrateFromBackend);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    void hydrateFromBackend();
  }, [hydrateFromBackend]);

  const openGuide = () => {
    if (activeNav === 'rig') transitionStudio(() => setGuideRequested(true));
    else setGuideRequested(true);
  };

  const finishOnboarding = (destination?: NavSection) => {
    const finish = () => {
      if (destination) useAppStore.setState({ activeNav: destination });
      completeOnboarding();
      setGuideRequested(false);
    };
    if ((destination ?? activeNav) === 'rig') transitionStudio(finish);
    else finish();
  };

  return (
    <div className="app-shell" data-mode={mode} data-studio={!isOnboarding && activeNav === 'rig' ? 'rig' : undefined}>
      <DesktopTitlebar isOnboarding={isOnboarding} onOpenGuide={openGuide} />
      <div className="app-body">
        {isOnboarding ? <OnboardingPage onFinish={finishOnboarding} /> : activeNav === 'workbench' ? <WorkbenchPage /> : (
          <>
            <ActivityRail />
            <div className="app-content">
              {activeNav === 'rig' && <RigStudioPage />}
              {activeNav === 'providers' && <ProvidersPage />}
              {activeNav === 'permissions' && <PermissionsPage />}
              {activeNav === 'benchmarks' && <BenchmarksPage />}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default App;
