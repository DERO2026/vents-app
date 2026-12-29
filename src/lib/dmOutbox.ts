// Direct-message outbox: makes a sent message arrive exactly once even when
// the network drops, the response is lost, or the user leaves the chat.
//
// Defects this replaces (ConversationScreen on main):
//  * Duplicates: a send whose response was lost (timeout after the server
//    committed) was retried as a brand-new message; and the 'online' handler
//    re-sent every pending message, including ones already in flight or with
//    a retry timer armed, so one message could be inserted twice or more.
//  * Loss: the queue lived only in component state -- leaving the chat (or
//    the app being killed) while offline silently dropped queued messages.
//  * Endless retries: every error, including permanent ones (rate limit,
//    "message cannot be empty", not authenticated), was retried forever.
//
// Each message carries one client_message_id for its whole life; the server
// (migration 0268) returns the existing row for a repeated id instead of
// inserting again. Until 0268 is applied the RPC does not know the
// parameter; the first such refusal switches this module to the old call so
// sending keeps working (without server de-duplication).

import { supabase } from './supabase';

export interface OutboxItem {
  id: string;               // client_message_id, also the optimistic row id
  sender_id: string;
  recipient_id: string;
  body: string;
  reply_to_id: string | null;
  event_id: string | null;
  created_at: string;
  _pending: 'sending' | 'queued' | 'failed';
  error?: string;
}

const KEY_PREFIX = 'vents:dm-outbox:v1:';
const outboxKey = (me: string, other: string) => `${KEY_PREFIX}${me}:${other}`;

export function newClientMessageId(): string {
  return crypto.randomUUID();
}

export function loadOutbox(me: string, other: string): OutboxItem[] {
  try {
    const raw = localStorage.getItem(outboxKey(me, other));
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    // Whatever was mid-flight when the app closed is retried as queued.
    return parsed
      .filter((m) => m && typeof m.id === 'string' && typeof m.body === 'string' && m.sender_id === me && m.recipient_id === other)
      .map((m) => ({ ...m, _pending: m._pending === 'failed' ? 'failed' : 'queued' }));
  } catch {
    return [];
  }
}

export function saveOutbox(me: string, other: string, items: OutboxItem[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(outboxKey(me, other));
    else localStorage.setItem(outboxKey(me, other), JSON.stringify(items));
  } catch { /* storage full/unavailable: the in-memory queue still works */ }
}

/** Sign-out on a shared device: unsent message text must not stay behind. */
export function clearAllOutboxes(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(KEY_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch { /* ignore */ }
}

// SQLSTATE classes/codes worth retrying: connection exceptions (08),
// insufficient resources (53), operator intervention incl. statement timeout
// (57), serialization/deadlock (40001/40P01), lock_not_available (55P03).
const TRANSIENT_SQLSTATE = /^(08|53|57)|^(40001|40P01|55P03)$/;

/** True when retrying the same send later can succeed. */
export function isTransientSendError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; status?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : '';
  const status = typeof e?.status === 'number' ? e.status : 0;
  if (status >= 500 || status === 429 || status === 408) return true;
  if (/^[0-9A-Z]{5}$/.test(code)) return TRANSIENT_SQLSTATE.test(code);
  if (code === 'PGRST301' || code === 'PGRST303') return true; // expired JWT: the client refreshes it
  if (code.startsWith('PGRST')) return false;
  return true; // no code: fetch/network failure
}

export function isBlockedSendError(err: unknown): boolean {
  const m = String((err as any)?.message ?? err ?? '');
  return m.includes('blocked') || m.includes('not accepting');
}

/** PostgREST could not match the call -- the server predates 0268. */
export function isUnknownClientIdParam(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 'PGRST202' || String(e?.message ?? '').includes('p_client_message_id');
}

let serverSupportsClientId = true;
/** Test hook. */
export function __resetOutboxServerSupport(): void { serverSupportsClientId = true; }

export interface SendArgs {
  recipientId: string;
  body: string;
  eventId: string | null;
  imageUrl?: string | null;
  mediaType?: string | null;
  replyToId: string | null;
  clientMessageId: string;
}

export async function sendDirectMessageOnce(a: SendArgs): Promise<{ error: any }> {
  const base = {
    p_recipient_id: a.recipientId, p_body: a.body, p_event_id: a.eventId,
    p_image_url: a.imageUrl ?? null, p_media_type: a.mediaType ?? null, p_reply_to_id: a.replyToId,
  };
  if (serverSupportsClientId) {
    const { error } = await supabase.rpc('send_direct_message', { ...base, p_client_message_id: a.clientMessageId } as any);
    if (!error || !isUnknownClientIdParam(error)) return { error };
    serverSupportsClientId = false;
  }
  const { error } = await supabase.rpc('send_direct_message', base as any);
  return { error };
}

/** Drops one sent message from storage without touching the others. */
export function removeFromOutbox(me: string, other: string, id: string): void {
  try {
    const raw = localStorage.getItem(outboxKey(me, other));
    if (!raw) return;
    const items = (JSON.parse(raw) as OutboxItem[]).filter((m) => m.id !== id);
    saveOutbox(me, other, items);
  } catch { /* ignore */ }
}
