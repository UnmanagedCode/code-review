/** How long after a card lands its scroll is re-applied as the layout around it settles. */
export const SETTLE_MS = 2000;
const USER_ACTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Re-applies `land` whenever anything holding `el` resizes (context opened or rows added above it), until the user
 * scrolls, touches, presses a pointer or a key, or `SETTLE_MS` pass. Answers the cleanup.
 */
export function keepInView(el: HTMLElement, land: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  const observer = new ResizeObserver(() => land());
  for (let a = el.parentElement; a; a = a.parentElement) observer.observe(a);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    USER_ACTS.forEach((e) => window.removeEventListener(e, stop, true));
  };
  const timer = setTimeout(stop, SETTLE_MS);
  USER_ACTS.forEach((e) => window.addEventListener(e, stop, { capture: true, passive: true }));
  return stop;
}
