import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// WORK-03: VENTS Earn reward notifications (0201: "Confirm your VENTS
// representative" to the organizer; "Organizer confirmed / declined your
// referral" and "Reward approved" to the representative) carry only
// { rewardClaimId }. No router branch handled it, so tapping did nothing.
// Static, as App.tsx has no render harness (see the representatives test).

let src: string;
let router: string;
beforeAll(() => {
  src = readFileSync(join(__dirname, 'App.tsx'), 'utf8');
  const start = src.indexOf('pushActionRef.current = (data: Record<string, any>');
  router = src.slice(start, src.indexOf('const routeNotification = useCallback(', start));
});

describe('reward notification routing', () => {
  it('a rewardClaimId branch reads the claim through RLS and routes by the reader\'s side', () => {
    const at = router.indexOf('if (data.rewardClaimId) {');
    expect(at).toBeGreaterThan(-1);
    const b = router.slice(at, router.indexOf("if (data.type === 'representative_referral') {", at));
    expect(b).toMatch(/\.from\('representative_reward_claims' as any\)\s*\.select\('representative_id, organizer_id'\)\s*\.eq\('id', data\.rewardClaimId\)/);
    expect(b).toMatch(/if \(claim\.representative_id === currentUser\.id\) \{\s*setRepDashboardFocus\(\{ tab: 'rewards', nonce: Date\.now\(\) \}\);\s*setScreenStack\(\[\]\);\s*setScreen\('representative-dashboard'\);/);
    expect(b).toMatch(/if \(claim\.organizer_id === currentUser\.id\) \{\s*setScreenStack\(\[\]\);\s*setScreen\('vents-work'\);/);
    expect(b).toMatch(/if \(claimError \|\| !claim \|\| !currentUser\?\.id\) \{ openNotificationCentre\(\); return; \}/);
    expect(b.trimEnd()).toMatch(/openNotificationCentre\(\);\s*\}\);\s*return;\s*\}$/);
  });

  it('runs before the generic eventId / userId branches', () => {
    expect(router.indexOf('if (data.rewardClaimId) {')).toBeGreaterThan(-1);
    expect(router.indexOf('if (data.rewardClaimId) {')).toBeLessThan(router.indexOf('if (data.eventId) {'));
    expect(router.indexOf('if (data.rewardClaimId) {')).toBeLessThan(router.indexOf('if (data.userId) {'));
  });

  it('the dashboard opens on the focused tab, and the focus resets when the user leaves', () => {
    expect(src).toMatch(/<RepresentativeDashboardScreen key=\{repDashboardFocus\.nonce\} initialTab=\{repDashboardFocus\.tab\}/);
    expect(src).toMatch(/if \(screen !== 'representative-dashboard'\) setRepDashboardFocus\(\(f\) => \(f\.tab === 'overview' \? f : \{ tab: 'overview', nonce: f\.nonce \}\)\);/);
  });
});
