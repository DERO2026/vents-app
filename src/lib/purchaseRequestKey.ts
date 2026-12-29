import { supabase } from './supabase';

// DEF-013 (server side, migration 0267): one purchase per checkout request.
//
// The app keeps one request key per order intent ON THE DEVICE, so it
// survives the app being closed or killed mid-payment. The server maps
// (user, key) to exactly one payment reference: reopening checkout and
// paying again reuses that reference (the wallet confirm is idempotent per
// reference) or, if it was already paid, reports already_paid without
// charging. The key is forgotten once the order is known to be paid.
//
// If the server does not have create_pending_purchase_once yet (0267 not
// applied), this falls back to create_pending_purchase -- today's behaviour.

const STORE = 'vents.purchaseRequestKeys.v1';
export const KEY_TTL_MS = 24 * 60 * 60 * 1000;

interface Entry { key: string; at: number }
type Store = Record<string, Entry>;

export interface PurchaseIntent {
  userId: string;
  eventId: string;
  ticketType: string;
  attendees: unknown;
  promoCode: string | null;
}

function load(): Store {
  try { const raw = localStorage.getItem(STORE); return raw ? JSON.parse(raw) as Store : {}; } catch { return {}; }
}
function save(s: Store) {
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* storage full or blocked: in-memory pin still applies */ }
}

/** FNV-1a over the canonical intent; the attendee names never go to storage in clear. */
export function intentId(i: PurchaseIntent): string {
  const s = JSON.stringify([i.userId, i.eventId, i.ticketType, i.attendees, i.promoCode ? i.promoCode.trim().toUpperCase() : null]);
  let h = 0x811c9dc5;
  for (let n = 0; n < s.length; n++) { h ^= s.charCodeAt(n); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${h.toString(36)}.${s.length.toString(36)}`;
}

export function newRequestKey(): string {
  const c: Crypto | undefined = (globalThis as any).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let n = 0; n < 16; n++) b[n] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function requestKeyFor(i: PurchaseIntent, now = Date.now()): string {
  const s = load();
  for (const [k, e] of Object.entries(s)) if (!e || now - e.at > KEY_TTL_MS) delete s[k];
  const id = intentId(i);
  if (!s[id]) s[id] = { key: newRequestKey(), at: now };
  save(s);
  return s[id].key;
}

export function forgetRequestKey(i: PurchaseIntent): void {
  const s = load();
  delete s[intentId(i)];
  save(s);
}

export interface PendingPurchaseResult {
  payment_ref?: string;
  amount_kobo?: number;
  already_paid?: boolean;
  payer_not_found?: boolean;
  reused?: boolean;
}

function missingFunction(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return err.code === 'PGRST202' || err.code === '42883' || /could not find the function/i.test(err.message || '');
}

/** create_pending_purchase_once when available, else create_pending_purchase. Throws on error. */
export async function createPendingPurchaseOnce(
  intent: PurchaseIntent,
  args: { p_event_id: string; p_ticket_type: string; p_attendees: unknown; p_promo_code: string | null },
): Promise<PendingPurchaseResult> {
  const key = requestKeyFor(intent);
  const once = await supabase.rpc('create_pending_purchase_once', { p_request_key: key, ...args });
  if (!once.error) return (once.data || {}) as PendingPurchaseResult;
  if (!missingFunction(once.error)) throw once.error;
  const legacy = await supabase.rpc('create_pending_purchase', args);
  if (legacy.error) throw legacy.error;
  return (legacy.data || {}) as PendingPurchaseResult;
}
