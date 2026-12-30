import { describe, it, expect } from 'vitest';
import { workRoleRows, type WorkRolesInput } from './workRoles';

// WORK-01: a role is unknown only when a read its state depends on failed.
const ok = { organizerRequest: false, providerRequest: false, providerProfile: false, representative: false };
const base: WorkRolesInput = {
  isOrganizer: false, isProvider: false, isStaff: false, isVerified: false,
  organizerRequest: 'none', providerRequest: 'none', providerProfileStatus: null, representative: 'none', failed: ok,
};

describe('workRoleRows', () => {
  it('no failures: same rows as before (Start / Start / Join)', () => {
    const r = workRoleRows(base);
    expect([r.organizer.pill.label, r.provider.pill.label, r.representative.pill.label]).toEqual(['Start', 'Start', 'Join']);
  });
  it('a failed representative read is unknown, with a recheck action', () => {
    const r = workRoleRows({ ...base, failed: { ...ok, representative: true } });
    expect(r.representative.pill.label).toBe('Check again');
    expect(r.representative.action).toBe('recheck');
  });
  it('organizer: unknown only for a non-organizer, non-staff account', () => {
    const f = { ...ok, organizerRequest: true };
    expect(workRoleRows({ ...base, failed: f }).organizer.action).toBe('recheck');
    expect(workRoleRows({ ...base, isOrganizer: true, failed: f }).organizer.action).toBe('organizer-studio');
    expect(workRoleRows({ ...base, isStaff: true, failed: f }).organizer.action).toBe('none');
  });
  it('provider: a provider account needs its listing; anyone else needs the application', () => {
    expect(workRoleRows({ ...base, isProvider: true, failed: { ...ok, providerRequest: true } }).provider.action).toBe('provider-setup');
    expect(workRoleRows({ ...base, isProvider: true, failed: { ...ok, providerProfile: true } }).provider.action).toBe('recheck');
    expect(workRoleRows({ ...base, failed: { ...ok, providerRequest: true } }).provider.action).toBe('recheck');
    // a failed listing read could hide a suspension, so it is unknown for everyone
    expect(workRoleRows({ ...base, failed: { ...ok, providerProfile: true } }).provider.action).toBe('recheck');
  });
});
