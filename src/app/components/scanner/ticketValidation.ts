// ── Ticket validation (backend communication layer) ─────────────────────────
// The ONE place that talks to the VENTS backend for check-in. Preserves the
// existing server-authoritative flow: the signed v2 pass string scanned from
// the QR is handed verbatim to the `verify_entry_pass` RPC, which performs all
// cryptographic verification, event-ownership checks, and the atomic check-in
// write. The client never trusts or parses the token itself — it only presents
// the RPC's verdict. Kept deliberately free of any React/UI concerns so it can
// be unit-exercised and reused.

import { supabase } from '../../../lib/supabase';
import { parseTicketDisplayCode } from '../../../lib/ticketCode';

export type ScanStatus = 'valid' | 'already_scanned' | 'denied' | 'offline';

export interface ScanOutcome {
  status: ScanStatus;
  headline: string;
  holderName?: string;
  ticketType?: string;
  eventName?: string;
  checkinTime?: string;   // localized time string, ready to display
  errorMsg?: string;
  originalScannerId?: string;
  // Extra line under the result (e.g. "the earlier scan went through").
  note?: string;
  // door_stats from the server's own response, when it sent them: the
  // authoritative count for the counter (QR-04).
  stats?: { total: number; checkedIn: number };
}

export interface ValidateOptions {
  // QR-01: the event this door is checking in. A ticket for any other event
  // is refused here, BEFORE the server is asked: the server checks only that
  // the scanner is the ticket's organizer (or an admin), so an organizer with
  // two events on the same night would otherwise check in, and use up, the
  // other event's ticket while the screen showed this event's name.
  expectedEventId?: string;
  // QR-05: per-install scanning device, recorded with every check-in and
  // scan-log row (the Door Manager already sends it; the scanner did not).
  deviceId?: string;
}

// QR-01: read the event id out of a signed pass WITHOUT trusting it. This is
// only ever used to REFUSE (a forged payload can at most make us refuse a
// ticket); admission is still decided by the server, which verifies the
// signature. Returns null when the pass can't be read, and the caller then
// leaves the decision to the server.
export function tokenEventId(token: string): string | null {
  const seg = token.split('.')[0] || '';
  if (!seg || !/^[A-Za-z0-9_-]+$/.test(seg)) return null;
  try {
    const b64 = seg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (seg.length % 4)) % 4);
    const json = decodeURIComponent(Array.from(atob(b64), (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
    const id = JSON.parse(json)?.eventId;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

const WRONG_EVENT: ScanOutcome = {
  status: 'denied',
  headline: 'WRONG EVENT',
  errorMsg: 'This ticket is for a different event. Do not admit. It has not been checked in.',
};

// QR-02: a check-in whose answer never arrived (timeout / network drop) may
// still have been committed. Remember such tickets on this device for a
// while, so that when the same ticket is scanned again and the server says
// "already scanned" by this same account, inside that window, we show the
// truth (the earlier scan went through) instead of turning the guest away
// as a duplicate.
const UNCERTAIN_TTL_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 2 * 60 * 1000;
const uncertain = new Map<string, number>();
function markUncertain(key: string, startedAt: number) {
  const now = Date.now();
  for (const [k, at] of uncertain) if (now - at > UNCERTAIN_TTL_MS) uncertain.delete(k);
  if (!uncertain.has(key)) uncertain.set(key, startedAt);
  while (uncertain.size > 200) uncertain.delete(uncertain.keys().next().value as string);
}
function ownEarlierCheckIn(key: string, result: any, actorId: string): boolean {
  const since = uncertain.get(key);
  if (since === undefined || Date.now() - since > UNCERTAIN_TTL_MS) return false;
  if (!result?.scanner_id || result.scanner_id !== actorId || !result.checked_in_at) return false;
  const at = Date.parse(result.checked_in_at);
  return Number.isFinite(at) && at >= since - CLOCK_SKEW_MS;
}
export function __resetUncertainForTests() { uncertain.clear(); atEventMissing = false; }

// QR-09: with migration 0273 the server is told the door's event
// (verify_entry_pass_at_event / manual_check_in_at_event): it refuses and
// logs another event's ticket itself. Until 0273 is applied those functions
// don't exist (PGRST202); then, once per session, fall back to the existing
// calls, which the client-side check above still guards.
let atEventMissing = false;
async function checkInCall(
  atEvent: { fn: string; args: Record<string, unknown> } | null,
  legacy: { fn: string; args: Record<string, unknown> },
): Promise<any> {
  if (atEvent && !atEventMissing) {
    const res: any = await supabase.rpc(atEvent.fn as any, atEvent.args as any);
    if (res?.error?.code !== 'PGRST202') return res;
    atEventMissing = true;
  }
  return supabase.rpc(legacy.fn as any, legacy.args as any);
}

function statsOf(result: any): ScanOutcome['stats'] {
  const s = result?.stats;
  if (!s || typeof s.total !== 'number' || typeof s.checked_in !== 'number') return undefined;
  return { total: s.total, checkedIn: s.checked_in };
}

// Reject the verify promise if the backend hangs, so a slow/dead network can
// never freeze the scanning loop in its "verifying" state.
const VERIFY_TIMEOUT_MS = 9000;

function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p), // the PostgREST builder is a thenable, not a real Promise
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('verify_timeout')), ms)),
  ]);
}

function isTransientFailure(err: any): boolean {
  const raw = String(err?.message || '');
  const isTimeout = /verify_timeout/.test(raw);
  const isNetworkError = /failed to fetch|networkerror|network request failed|load failed|internet|err_network/i.test(raw)
    || err?.name === 'TypeError';
  return isTimeout || isNetworkError;
}

// Congested Wi-Fi/cellular at a busy gate is the single biggest source of a
// staffer having to manually rescan today -- a dropped request or a slow
// response surfaces as "offline — retry" even though the ticket itself was
// never invalid. One automatic retry, after a short backoff, covers exactly
// that transient case before asking a human to intervene. Never retries a
// real server response (a denial, an already-scanned duplicate, or a
// business-rule exception) -- only a timeout or a network-layer failure
// throws here, so a genuine "ENTRY DENIED"/"ALREADY CHECKED IN" is still
// shown on the very first attempt, exactly as before. Safe to retry at all
// because verify_entry_pass/manual_check_in are already idempotent (a
// request that actually succeeded server-side just before the client gave
// up cleanly returns "already_scanned" on retry, never a double check-in).
const RETRY_BACKOFF_MS = 400;

async function withOneRetry<T>(call: () => PromiseLike<T>, onTransient?: () => void): Promise<T> {
  try {
    return await withTimeout(call(), VERIFY_TIMEOUT_MS);
  } catch (err: any) {
    if (!isTransientFailure(err)) throw err;
    onTransient?.();
    await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
    return await withTimeout(call(), VERIFY_TIMEOUT_MS);
  }
}

// Map a verify_entry_pass denial reason into an exact, glanceable headline +
// detail. Server messages/reasons are unchanged; this only presents them.
function deniedInfo(result: any): { headline: string; detail: string } {
  const reason = result?.reason as string | undefined;
  const msg = (result?.message as string | undefined) || '';
  const low = msg.toLowerCase();
  switch (reason) {
    case 'expired':
      return { headline: 'EXPIRED TICKET', detail: msg || 'This pass has expired.' };
    case 'not_paid':
      // Migration 0220: a ticket without a confirmed payment never checks in.
      return { headline: 'NOT PAID', detail: 'This ticket has no confirmed payment. Do not admit.' };
    case 'other_event':
      return { headline: 'WRONG EVENT', detail: 'This ticket is for a different event. Do not admit. It has not been checked in.' };
    case 'wrong_organizer':
    case 'payload_mismatch':
      return { headline: 'WRONG EVENT', detail: msg || 'This ticket is for a different event.' };
    case 'not_active':
      if (low.includes('refund')) return { headline: 'REFUNDED', detail: 'This ticket was refunded.' };
      if (low.includes('cancel')) return { headline: 'CANCELLED', detail: 'This ticket was cancelled.' };
      return { headline: 'INVALID TICKET', detail: msg || 'This ticket is not active.' };
    case 'invalid_signature':
    case 'invalid_token':
    case 'unsigned_ticket':
    case 'legacy_token':
    case 'not_found':
      return { headline: 'INVALID TICKET', detail: msg || 'This ticket could not be validated.' };
    default:
      return { headline: 'ENTRY DENIED', detail: msg || 'This ticket could not be validated.' };
  }
}

function fmtTime(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  try {
    return new Date(iso).toLocaleTimeString('en-NG', { timeStyle: 'short' });
  } catch {
    return undefined;
  }
}

/**
 * Validate a scanned ticket token against the backend and return a
 * display-ready outcome. Never throws — network/timeout failures resolve to a
 * `denied` outcome with an actionable message so the caller's loop keeps moving.
 */
export async function validateTicket(
  rawTicketId: string,
  actorId: string,
  eventName?: string,
  opts: ValidateOptions = {},
): Promise<ScanOutcome> {
  const ticketId = rawTicketId.trim();
  if (opts.expectedEventId) {
    const passEvent = tokenEventId(ticketId);
    if (passEvent && passEvent !== opts.expectedEventId) return WRONG_EVENT;
  }
  const key = 'qr:' + ticketId;
  const startedAt = Date.now();
  try {
    const device = opts.deviceId ? { p_device_id: opts.deviceId } : {};
    const { data, error } = (await withOneRetry(() =>
      checkInCall(
        opts.expectedEventId ? { fn: 'verify_entry_pass_at_event', args: { p_event_id: opts.expectedEventId, p_ticket_id: ticketId, ...device } } : null,
        { fn: 'verify_entry_pass', args: { p_ticket_id: ticketId, p_actor_id: actorId, ...device } },
      ),
      () => markUncertain(key, startedAt),
    )) as any;

    if (error) throw error;
    const result = data as any;

    if (result?.ok) {
      uncertain.delete(key);
      return {
        status: 'valid',
        headline: 'CHECKED IN',
        holderName: result.holder_name || 'Verified Attendee',
        ticketType: result.ticket_type || undefined,
        // the server sends event_title (event_name was never sent)
        eventName: result.event_title || result.event_name || eventName,
        checkinTime: fmtTime(result.checked_in_at),
        stats: statsOf(result),
      };
    }

    if (result?.reason === 'already_scanned' && ownEarlierCheckIn(key, result, actorId)) {
      uncertain.delete(key);
      const t = fmtTime(result.checked_in_at);
      return {
        status: 'valid',
        headline: 'CHECK-IN CONFIRMED',
        eventName,
        checkinTime: t,
        note: `The earlier scan${t ? ` at ${t}` : ''} went through when the connection dropped. Same guest: admit.`,
        stats: statsOf(result),
      };
    }
    uncertain.delete(key);

    if (result?.reason === 'already_scanned') {
      const t = fmtTime(result.checked_in_at);
      return {
        status: 'already_scanned',
        headline: 'ALREADY CHECKED IN',
        holderName: result.holder_name || undefined,
        ticketType: result.ticket_type || undefined,
        eventName: result.event_name || eventName,
        errorMsg: t ? `First scanned at ${t}` : 'This ticket was already scanned.',
        checkinTime: t,
        originalScannerId: result.scanner_id || undefined,
        stats: statsOf(result),
      };
    }

    const info = deniedInfo(result);
    return { status: 'denied', headline: info.headline, errorMsg: info.detail, stats: statsOf(result) };
  } catch (err: any) {
    const raw = String(err?.message || '');
    if (isTransientFailure(err)) markUncertain(key, startedAt);
    if (/verify_timeout/.test(raw)) {
      return { status: 'offline', headline: 'CONNECTION SLOW', errorMsg: 'Network is slow — try again.' };
    }
    if (raw.includes('rate_limited')) {
      return { status: 'denied', headline: 'SLOW DOWN', errorMsg: 'Scanning too fast — pause a moment and try again.' };
    }
    // A network-layer failure (dropped Wi-Fi, DNS hiccup, offline) throws a
    // generic fetch/TypeError, not a structured server response describing
    // a real denial reason. Rendering that identically to "ENTRY DENIED"
    // makes a legitimate ticket and a forged one look the same at the
    // door — the one thing a door staffer must never be told incorrectly.
    // This also stops the raw error string (which could be a stack-trace-
    // shaped message) from leaking onto the scan screen.
    const isNetworkError = /failed to fetch|networkerror|network request failed|load failed|internet|err_network/i.test(raw)
      || err?.name === 'TypeError';
    if (isNetworkError) {
      return { status: 'offline', headline: 'OFFLINE — RETRY', errorMsg: 'No connection. Check your network and scan again.' };
    }
    return { status: 'denied', headline: 'ENTRY DENIED', errorMsg: raw || 'Could not verify. Try again.' };
  }
}

/**
 * Manual-entry fallback for when a guest's QR won't scan / their phone is
 * dead. `code` is the short "VT-XXXXX-…" reference a guest can read off
 * their ticket (or paste in from memory) -- NOT a cryptographic credential;
 * decoding it client-side (parseTicketDisplayCode) only recovers the ticket
 * UUID, proving nothing about validity on its own. The server RPC
 * (manual_check_in) re-derives ownership, ticket status, and duplicate
 * check-in from the database itself, exactly like the QR path does — this
 * fallback is never a locally-decided "looks valid" shortcut.
 */
export async function validateManualCode(
  code: string,
  actorId: string,
  eventName?: string,
  opts: ValidateOptions = {},
): Promise<ScanOutcome> {
  const ticketId = parseTicketDisplayCode(code);
  if (!ticketId) {
    return { status: 'denied', headline: 'INVALID CODE', errorMsg: "That code doesn't look right. Double-check it and try again." };
  }
  if (opts.expectedEventId) {
    // QR-01: a typed code carries no event, so look the ticket up first (the
    // organizer can read their own events' tickets). A different event is
    // refused before anything is checked in; if the lookup fails we do not
    // guess, because manual_check_in would admit it for any of the
    // organizer's events.
    try {
      const { data: row, error: readError } = (await withTimeout(
        supabase.from('tickets').select('event_id').eq('id', ticketId).maybeSingle(),
        VERIFY_TIMEOUT_MS,
      )) as any;
      if (readError) throw readError;
      if (row && row.event_id !== opts.expectedEventId) return WRONG_EVENT;
    } catch {
      return { status: 'offline', headline: 'COULD NOT CHECK', errorMsg: "Couldn't confirm which event this ticket is for. Nothing was checked in. Try again." };
    }
  }
  const key = 'manual:' + ticketId;
  const startedAt = Date.now();
  try {
    const device = opts.deviceId ? { p_device_id: opts.deviceId } : {};
    const { data, error } = (await withOneRetry(() =>
      checkInCall(
        opts.expectedEventId ? { fn: 'manual_check_in_at_event', args: { p_event_id: opts.expectedEventId, p_ticket_id: ticketId, ...device } } : null,
        { fn: 'manual_check_in', args: { p_ticket_id: ticketId, p_actor_id: actorId, ...device } },
      ),
      () => markUncertain(key, startedAt),
    )) as any;

    if (error) throw error;
    const result = data as any;

    if (result?.ok) {
      uncertain.delete(key);
      return {
        status: 'valid',
        headline: 'CHECKED IN',
        holderName: result.holder_name || 'Verified Attendee',
        ticketType: result.ticket_type || undefined,
        eventName: result.event_title || eventName,
        checkinTime: fmtTime(result.checked_in_at),
        stats: statsOf(result),
      };
    }

    if (result?.reason === 'already_scanned' && ownEarlierCheckIn(key, result, actorId)) {
      uncertain.delete(key);
      const t = fmtTime(result.checked_in_at);
      return {
        status: 'valid',
        headline: 'CHECK-IN CONFIRMED',
        eventName,
        checkinTime: t,
        note: `The earlier check-in${t ? ` at ${t}` : ''} went through when the connection dropped. Same guest: admit.`,
        stats: statsOf(result),
      };
    }
    uncertain.delete(key);

    if (result?.reason === 'already_scanned') {
      const t = fmtTime(result.checked_in_at);
      return {
        status: 'already_scanned',
        headline: 'ALREADY CHECKED IN',
        holderName: result.holder_name || undefined,
        ticketType: result.ticket_type || undefined,
        errorMsg: t ? `First scanned at ${t}` : 'This ticket was already scanned.',
        checkinTime: t,
        stats: statsOf(result),
      };
    }

    const info = deniedInfo(result);
    return { status: 'denied', headline: info.headline, errorMsg: info.detail, stats: statsOf(result) };
  } catch (err: any) {
    const raw = String(err?.message || '');
    if (isTransientFailure(err)) markUncertain(key, startedAt);
    if (/verify_timeout/.test(raw)) {
      return { status: 'offline', headline: 'CONNECTION SLOW', errorMsg: 'Network is slow — try again.' };
    }
    const isNetworkError = /failed to fetch|networkerror|network request failed|load failed|internet|err_network/i.test(raw)
      || err?.name === 'TypeError';
    if (isNetworkError) {
      return { status: 'offline', headline: 'OFFLINE — RETRY', errorMsg: 'No connection. Check your network and try again.' };
    }
    return { status: 'denied', headline: 'ENTRY DENIED', errorMsg: raw || 'Could not check in. Try again.' };
  }
}
