import { flushSync } from 'react-dom';

// Snapshot the outgoing workspace before React unmounts its navigation and canvas.
export function transitionStudio(update: () => void) {
  if (typeof document === 'undefined' || !document.startViewTransition ||
      document.visibilityState === 'hidden' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    update();
    return;
  }
  document.startViewTransition(() => flushSync(update));
}
