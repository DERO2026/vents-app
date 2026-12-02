// Refresh a screen's data when the user comes back to the app (wallet batch W4):
// the tab becomes visible again, the window regains focus, or the native app
// returns to the foreground (bank-app and Paystack flows on phones). Throttled
// so the three signals for one return cause one refresh.
import { useEffect, useRef } from 'react';
import { Capacitor } from '@capacitor/core';

export const REFRESH_ON_RETURN_MIN_INTERVAL_MS = 5000;

export function useRefreshOnReturn(refresh: () => void, minIntervalMs = REFRESH_ON_RETURN_MIN_INTERVAL_MS): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const lastRef = useRef(Date.now());

  useEffect(() => {
    const fire = () => {
      const now = Date.now();
      if (now - lastRef.current < minIntervalMs) return;
      lastRef.current = now;
      refreshRef.current();
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') fire(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', fire);

    let removeNative: (() => void) | undefined;
    let disposed = false;
    if (Capacitor.isNativePlatform()) {
      (async () => {
        try {
          const { App: CapacitorApp } = await import('@capacitor/app');
          const sub = await CapacitorApp.addListener('appStateChange', ({ isActive }) => { if (isActive) fire(); });
          if (disposed) sub.remove(); else removeNative = () => sub.remove();
        } catch { /* plugin unavailable: web signals still work */ }
      })();
    }
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', fire);
      removeNative?.();
    };
  }, [minIntervalMs]);
}
