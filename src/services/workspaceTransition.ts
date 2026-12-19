import { flushSync } from 'react-dom';

let activeTransition: ViewTransition | undefined;

export function transitionWorkspace(update: () => void, animate = true) {
  activeTransition?.skipTransition();
  activeTransition = undefined;

  if (!animate || typeof document === 'undefined' || !document.startViewTransition ||
      document.visibilityState === 'hidden' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    update();
    return;
  }

  const transition = document.startViewTransition(() => {
    // Skipping the animation does not cancel the browser's pending update.
    if (activeTransition !== transition) return;
    // Capture only the outgoing page so the destination remains clickable.
    transition.types?.add('live-workspace');
    flushSync(update);
  });
  activeTransition = transition;
  // An interrupted capture rejects ready, even when the update succeeds.
  void transition.ready.catch(() => {});
  void transition.updateCallbackDone?.catch(() => {});
  void transition.finished.catch(() => {}).finally(() => {
    if (activeTransition === transition) activeTransition = undefined;
  });
}
