import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FREE_ATTEMPTS, LOCK_STEPS_MS, MAX_LOCK_MS, DECAY_MS, lockDurationMs, lockRemainingMs,
  recordCredentialFailure, recordLoginSuccess, lockMessage, hashIdentifier, type BackoffStore,
} from './loginBackoff';

// AUTH-08: owner thresholds -- 3 free, then 30/60/120/240 s, cap 5 min,
// decaying count, network errors never count, success resets.
function mem(): BackoffStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); }, removeItem: (k) => { data.delete(k); } };
}
const T0 = 1_800_000_000_000;

describe('AUTH-08 thresholds (literal owner values)', () => {
  it('3 free attempts, then 30/60/120/240 s, capped at 5 min', () => {
    expect(FREE_ATTEMPTS).toBe(3);
    expect([...LOCK_STEPS_MS]).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(MAX_LOCK_MS).toBe(300_000);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map(lockDurationMs)).toEqual([0, 0, 0, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
  });
});

describe('AUTH-08 behaviour', () => {
  it('the 4th wrong password locks for 30 s; the lock expires', () => {
    const s = mem();
    for (let i = 0; i < 3; i++) expect(recordCredentialFailure('a@x.io', T0 + i, s)).toBe(0);
    expect(lockRemainingMs('a@x.io', T0 + 3, s)).toBe(0);
    expect(recordCredentialFailure('a@x.io', T0 + 10, s)).toBe(30_000);
    expect(lockRemainingMs('a@x.io', T0 + 10 + 29_999, s)).toBe(1);
    expect(lockRemainingMs('a@x.io', T0 + 10 + 30_000, s)).toBe(0);
  });
  it('success resets the count', () => {
    const s = mem();
    for (let i = 0; i < 5; i++) recordCredentialFailure('a@x.io', T0 + i, s);
    recordLoginSuccess('a@x.io', s);
    expect(lockRemainingMs('a@x.io', T0 + 10, s)).toBe(0);
    expect(recordCredentialFailure('a@x.io', T0 + 20, s)).toBe(0);
  });
  it('the count decays by one per 10 minutes without a failure', () => {
    const s = mem();
    for (let i = 0; i < 4; i++) recordCredentialFailure('a@x.io', T0, s);   // 4 -> locked 30 s
    expect(DECAY_MS).toBe(600_000);
    // 20 min later two failures are forgiven (4 -> 2): the next failure is the 3rd, still free.
    expect(recordCredentialFailure('a@x.io', T0 + 2 * DECAY_MS, s)).toBe(0);
  });
  it('is per identifier, case- and whitespace-insensitive', () => {
    const s = mem();
    for (let i = 0; i < 4; i++) recordCredentialFailure('A@X.io ', T0, s);
    expect(lockRemainingMs('a@x.io', T0 + 1, s)).toBeGreaterThan(0);
    expect(lockRemainingMs('b@x.io', T0 + 1, s)).toBe(0);
  });
  it('never stores the identifier in clear', () => {
    const s = mem();
    recordCredentialFailure('someone@example.org', T0, s);
    const all = [...s.data.keys(), ...s.data.values()].join(' ');
    expect(all).not.toMatch(/someone|example/);
    expect([...s.data.keys()][0]).toContain(hashIdentifier('someone@example.org'));
  });
  it('message names the wait and offers reset', () => {
    expect(lockMessage(30_000)).toMatch(/^Too many attempts\..*30 seconds.*reset your password/);
    expect(lockMessage(300_000)).toMatch(/5 minutes/);
  });
});

describe('AUTH-08 wiring in AuthScreen (static, repo convention for this screen)', () => {
  let src = '';
  beforeAll(() => { src = readFileSync(join(__dirname, '..', 'app', 'components', 'AuthScreen.tsx'), 'utf8'); });
  it('checks the lock before the server rate limit and before signInWithPassword', () => {
    const lock = src.indexOf('lockRemainingMs(email.trim())');
    const server = src.indexOf("await checkAuthRateLimit('login'");
    const sign = src.indexOf('supabase.auth.signInWithPassword(');
    expect(lock).toBeGreaterThan(0); expect(lock).toBeLessThan(server); expect(server).toBeLessThan(sign);
  });
  it('resets on success immediately after a successful signInWithPassword', () => {
    expect(src).toMatch(/signInWithPassword\(\{ email: loginEmail, password \}\);\s*if \(error\) throw error;\s*recordLoginSuccess\(email\.trim\(\)\);/);
  });
  it('counts only a genuine credential rejection, never lookup/network failures', () => {
    const block = src.match(/if \(msgL\.includes\('invalid login credentials'\) && !\(err instanceof LoginLookupError\)\) \{\s*const lock = Math\.max\(recordCredentialFailure\(email\.trim\(\)\), await serverRecordCredentialFailure\(email\.trim\(\)\)\)/);
    expect(block).toBeTruthy();
    expect(src.match(/\brecordCredentialFailure\(/g)?.length).toBe(1);
    expect(src.match(/serverRecordCredentialFailure\(/g)?.length).toBe(1);
  });
});
