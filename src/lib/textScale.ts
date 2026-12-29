// A11Y-016: follow the operating system's text size on iOS.
//
// The app sizes text in inline px, which WKWebView does not scale with the
// iOS Dynamic Type setting. A hidden probe styled `font: -apple-system-body`
// reports the user's preferred body size (17px at the default setting). The
// ratio to 17 is applied with -webkit-text-size-adjust on <html>, which scales
// every px font size with no per-component change.
//
// Owner decisions: capped at 200% (what WCAG 1.4.4 requires); never shrinks
// text below the designed size. Web and Android: nothing is applied (Android
// WebView follows the system font scale itself; to be confirmed on device).

export const BASE_BODY_PX = 17;
export const MIN_SCALE = 1;
export const MAX_SCALE = 2;

export function clampScale(bodyPx: number): number {
  if (!Number.isFinite(bodyPx) || bodyPx <= 0) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, bodyPx / BASE_BODY_PX));
}

export function readOsBodyPx(doc: Document = document): number | null {
  const probe = doc.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;font:-apple-system-body;';
  probe.textContent = 'A';
  doc.body.appendChild(probe);
  try {
    const px = parseFloat(getComputedStyle(probe).fontSize);
    return Number.isFinite(px) && px > 0 ? px : null;
  } finally {
    probe.remove();
  }
}

export function applyTextScale(scale: number, doc: Document = document): void {
  const html = doc.documentElement;
  const pct = `${Math.round(scale * 100)}%`;
  html.style.setProperty('-webkit-text-size-adjust', pct);
  html.style.setProperty('text-size-adjust', pct);
  html.style.setProperty('--os-text-scale', String(scale));
  html.setAttribute('data-text-scale', String(scale));
}

/** Call once at startup. `platform` is Capacitor.getPlatform(). */
export function installTextScale(platform: string, doc: Document = document): () => void {
  if (platform !== 'ios') return () => {};
  const update = () => {
    const px = readOsBodyPx(doc);
    if (px !== null) applyTextScale(clampScale(px), doc);
  };
  update();
  // Re-read when the app returns to the foreground, so a changed setting
  // applies without a restart.
  const onVis = () => { if (doc.visibilityState === 'visible') update(); };
  doc.addEventListener('visibilitychange', onVis);
  return () => doc.removeEventListener('visibilitychange', onVis);
}
