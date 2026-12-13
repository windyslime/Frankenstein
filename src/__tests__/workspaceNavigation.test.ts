import { afterEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/useAppStore';

afterEach(() => {
  Reflect.deleteProperty(document, 'startViewTransition');
  vi.unstubAllGlobals();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

function simulateTransitions() {
  const frames: { update: () => void; skipTransition: () => void }[] = [];
  Object.defineProperty(document, 'startViewTransition', {
    configurable: true,
    value: (update: () => void) => {
      const frame = { update, skipTransition: vi.fn() };
      frames.push(frame);
      return { ...frame, ready: Promise.resolve(), finished: Promise.resolve() };
    },
  });
  useAppStore.setState({ onboardingCompleted: true, activeNav: 'benchmarks' });
  return frames;
}

it('transitions from replay to permissions and ignores an interrupted navigation callback', () => {
  const frames = simulateTransitions();
  const { setActiveNav } = useAppStore.getState();
  setActiveNav('permissions');
  expect(frames).toHaveLength(1);
  setActiveNav('workbench');
  expect(frames[0].skipTransition).toHaveBeenCalled();
  // A skipped view transition can still run its update callback.
  frames[0].update();
  expect(useAppStore.getState().activeNav).toBe('benchmarks');
  frames[1].update();
  expect(useAppStore.getState().activeNav).toBe('workbench');
});

it('stays on the original page if it is clicked again before the next capture', () => {
  const frames = simulateTransitions();
  const { setActiveNav } = useAppStore.getState();
  setActiveNav('rig');
  setActiveNav('benchmarks');
  expect(frames).toHaveLength(1);
  frames[0].update();
  expect(useAppStore.getState().activeNav).toBe('benchmarks');
});

it('honors reduced motion even when switching from an in-flight transition', () => {
  const frames = simulateTransitions();
  const { setActiveNav } = useAppStore.getState();
  setActiveNav('providers');
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
  setActiveNav('permissions');
  expect(frames).toHaveLength(1);
  expect(useAppStore.getState().activeNav).toBe('permissions');
  frames[0].update();
  expect(useAppStore.getState().activeNav).toBe('permissions');
});
