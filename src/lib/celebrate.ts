// A11Y-020: celebration effects respect the user's "reduce motion" setting
// (iOS: Settings > Accessibility > Motion; Android: Remove animations).
// Every confetti burst in the app goes through here.
import confetti from 'canvas-confetti';

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Fire confetti unless the user asked for reduced motion. Returns whether it fired. */
export function celebrate(options: confetti.Options): boolean {
  if (prefersReducedMotion()) return false;
  // disableForReducedMotion: the library's own check too, in case the
  // setting changes between our check and the animation frame.
  void confetti({ ...options, disableForReducedMotion: true });
  return true;
}
