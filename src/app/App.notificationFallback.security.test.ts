import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// N-10: notification taps that cannot be resolved used to do nothing.
// - "New organizer referred" (0209: { type, attributionId, organizerId }) and
//   VENTS Admin payout notices (0213: screen 'admin_payouts') matched no
//   branch of the router at all.
// - When the event / user / booking a notification points at is gone or no
//   longer visible, the lookup's early `return` left the user where they were.
// Now: those two payloads route to their screens; an unresolved notification
// tap opens the notification centre (or, from inside the centre, says the
// item is no longer available). Shared links are unchanged: they do not pass
// fromNotification, so an unknown ?screen= link still does nothing.
// No React-render harness exists for App.tsx (see
// App.representativesNotificationRouting.security.test.ts), so this is static.

let src: string;
let router: string;
beforeAll(() => {
  src = readFileSync(join(__dirname, 'App.tsx'), 'utf8');
  const start = src.indexOf('pushActionRef.current = (data: Record<string, any>, opts?: { fromNotification?: boolean }) => {');
  const end = src.indexOf('const routeNotification = useCallback(', start);
  router = src.slice(start, end);
});

describe('notification router fallback', () => {
  it('fallback only applies to notification taps; inside the centre it shows a message', () => {
    expect(router.length).toBeGreaterThan(0);
    const fb = router.match(/const openNotificationCentre = \(\) => \{([\s\S]*?)\n    \};/)?.[1] ?? '';
    expect(fb).toMatch(/if \(!opts\?\.fromNotification\) return;/);
    expect(fb).toMatch(/if \(screen === 'notifications'\) \{ setAppToastError\('That item is no longer available\.'\); return; \}/);
    expect(fb).toMatch(/setScreenStack\(\[\]\); setScreen\('notifications'\);/);
  });

  it('an unmatched payload ends in the fallback', () => {
    expect(router).toMatch(/      openNotificationCentre\(\);\n      return;\n    \}\n    openNotificationCentre\(\);\n  \};\n/);
  });

  it('every lookup that fails or finds nothing falls back instead of returning silently', () => {
    expect(router).not.toMatch(/if \((rowError|evtError|userError) \|\| ![a-zA-Z]+( \|\| evtData\.deleted_at)?\) return;/);
    // 5 lookups from N-10, plus the reward-claim lookup (WORK-03).
    expect(router.match(/\{ openNotificationCentre\(\); return; \}/g)?.length).toBe(6);
    expect(router).toMatch(/setScreen\('provider-service-bookings'\);\n          \} else \{\n            openNotificationCentre\(\);/);
  });

  it('representative_referral opens Representatives, before the generic userId branch', () => {
    const at = router.indexOf("if (data.type === 'representative_referral') {");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(router.indexOf('if (data.userId) {'));
    expect(router.slice(at, at + 600)).toMatch(/setScreen\('representatives'\);\n      return;/);
  });

  it('admin_payouts opens the Admin Console for admin tier only', () => {
    const b = router.slice(router.indexOf("if (data.screen === 'admin_payouts') {"));
    expect(b).toMatch(/const adminTier = currentUser\?\.role === 'admin' \|\| currentUser\?\.role === 'sub-admin' \|\| currentUser\?\.id === ROOT_UID;/);
    expect(b).toMatch(/if \(adminTier\) \{ setScreenStack\(\[\]\); setScreen\('admin-console'\); return; \}\n      openNotificationCentre\(\);/);
  });

  it('notification taps (in-app and native) pass fromNotification; shared links do not', () => {
    expect(src).toMatch(/pushActionRef\.current\(data, \{ fromNotification: true \}\);\n  \}, \[\]\);/);
    expect(src).toMatch(/setPushActionHandler\(\(data\) => pushActionRef\.current\(data, \{ fromNotification: true \}\)\);/);
    expect(src).toMatch(/case 'screen':\n            pushActionRef\.current\(\{ screen: route\.screen \}\);/);
  });
});
