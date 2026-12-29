// AUTH-08 server layer (migration 0260). The lock lives on the server, so
// clearing app storage, reinstalling or changing device does not reset it.
// Same owner-approved schedule as loginBackoff.ts (the local layer, kept so
// the lock still shows when the server cannot be reached).
//
// Fails open: if the server cannot answer (offline, or 0260 not yet
// applied), the local layer and check_auth_rate_limit still apply. A lock
// is never invented from a network error.
import { supabase } from './supabase';

const norm = (id: string) => id.trim().toLowerCase();

async function seconds(fn: string, id: string): Promise<number> {
  if (!id.trim()) return 0;
  try {
    const { data, error } = await supabase.rpc(fn, { p_identifier: norm(id) });
    if (error || typeof data !== 'number' || !Number.isFinite(data) || data < 0) return 0;
    return Math.min(data, 300) * 1000;
  } catch {
    return 0;
  }
}

/** Milliseconds the server says this identifier must still wait (0 = may try). */
export const serverLockRemainingMs = (id: string) => seconds('login_backoff_check', id);

/** After a genuine wrong-credentials rejection; returns the server's new lock (ms). */
export const serverRecordCredentialFailure = (id: string) => seconds('login_backoff_record_failure', id);

/** After a successful sign-in (the caller is now authenticated). Best effort. */
export async function serverRecordLoginSuccess(id: string): Promise<void> {
  if (!id.trim()) return;
  try { await supabase.rpc('login_backoff_record_success', { p_identifier: norm(id) }); } catch { /* best effort */ }
}
