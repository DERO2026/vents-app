// AUTH-08: client-side login backoff (one layer; the server keeps its own
// rate limit, checkAuthRateLimit, which this does not replace).
//
// Owner decisions:
//  - 3 free attempts; then lockouts of 30 s, 60 s, 120 s, 240 s, capped at 5 min.
//  - The failure count decays: one failure is forgiven for every
//    DECAY_MS that passes without a new failure.
//  - Only a real credential rejection counts. Network/server errors never do.
//  - A successful sign-in resets it.
// State is per identifier and per device (localStorage). The identifier is
// stored only as a short hash, never in clear.

export const FREE_ATTEMPTS = 3;
export const LOCK_STEPS_MS = [30_000, 60_000, 120_000, 240_000] as const;
export const MAX_LOCK_MS = 300_000;
export const DECAY_MS = 10 * 60_000;
const PREFIX = 'vents.loginBackoff.';

interface State { failures: number; lastFailureAt: number; lockedUntil: number }

export interface BackoffStore { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

function defaultStore(): BackoffStore | null {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

/** FNV-1a: not security; just keeps the address out of storage in clear. */
export function hashIdentifier(id: string): string {
  let h = 0x811c9dc5;
  const s = id.trim().toLowerCase();
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

export function lockDurationMs(failures: number): number {
  if (failures <= FREE_ATTEMPTS) return 0;
  const step = failures - FREE_ATTEMPTS - 1;
  return Math.min(MAX_LOCK_MS, LOCK_STEPS_MS[step] ?? MAX_LOCK_MS);
}

function read(store: BackoffStore, id: string, now: number): State {
  let st: State = { failures: 0, lastFailureAt: 0, lockedUntil: 0 };
  try { const raw = store.getItem(PREFIX + hashIdentifier(id)); if (raw) st = { ...st, ...JSON.parse(raw) }; } catch { /* corrupt: start clean */ }
  if (st.failures > 0 && st.lastFailureAt > 0 && now > st.lastFailureAt) {
    const forgiven = Math.floor((now - st.lastFailureAt) / DECAY_MS);
    if (forgiven > 0) st = { ...st, failures: Math.max(0, st.failures - forgiven), lastFailureAt: st.lastFailureAt + forgiven * DECAY_MS };
  }
  return st;
}

export function lockRemainingMs(id: string, now = Date.now(), store = defaultStore()): number {
  if (!store || !id.trim()) return 0;
  return Math.max(0, read(store, id, now).lockedUntil - now);
}

/** Call only for a genuine wrong-credentials rejection. Returns the new lock length. */
export function recordCredentialFailure(id: string, now = Date.now(), store = defaultStore()): number {
  if (!store || !id.trim()) return 0;
  const st = read(store, id, now);
  const failures = st.failures + 1;
  const lock = lockDurationMs(failures);
  store.setItem(PREFIX + hashIdentifier(id), JSON.stringify({ failures, lastFailureAt: now, lockedUntil: lock ? now + lock : 0 }));
  return lock;
}

export function recordLoginSuccess(id: string, store = defaultStore()): void {
  if (!store || !id.trim()) return;
  store.removeItem(PREFIX + hashIdentifier(id));
}

export function lockMessage(remainingMs: number): string {
  const s = Math.ceil(remainingMs / 1000);
  const when = s >= 60 ? `${Math.ceil(s / 60)} minute${Math.ceil(s / 60) === 1 ? '' : 's'}` : `${s} second${s === 1 ? '' : 's'}`;
  return `Too many attempts. For your security, please wait ${when} before trying again, or reset your password.`;
}
