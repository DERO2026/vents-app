// Shared FCM v1 helpers for the two push senders (api/cron/run.ts's daily
// sweep and api/_lib/pushDelivery.ts's immediate per-user delivery), so the
// two can never disagree about what a failure means.
//
// Why this exists: both senders used to prune the device token on ANY
// 400 INVALID_ARGUMENT. FCM returns INVALID_ARGUMENT for a bad *payload*
// as well as for a bad token (a reserved data key such as "from", an
// oversized message, a non-string value). Pruning on a payload error
// deleted a perfectly good device token, so one malformed notification
// silently switched off every future push for that device until the app
// re-registered. Only an error that names the token (UNREGISTERED, a token
// field violation, SENDER_ID_MISMATCH) now prunes it.

/** Keys FCM rejects in the `data` map (FCM v1 reference: reserved words and
 * the google./gcm. prefixes). Sending one fails the WHOLE message with
 * INVALID_ARGUMENT, so they are dropped rather than sent. */
const RESERVED_EXACT = new Set(['from', 'notification', 'message_type', 'collapse_key']);
const RESERVED_PREFIXES = ['google.', 'gcm.'];

export function isReservedFcmDataKey(key: string): boolean {
  const k = key.toLowerCase();
  return RESERVED_EXACT.has(k) || RESERVED_PREFIXES.some((p) => k.startsWith(p));
}

/** notifications.push_data (jsonb) -> FCM's flat string->string data map.
 * null/undefined values are omitted (String(null) used to send the literal
 * "null", which App.tsx's deep-link router then treated as a real id);
 * objects are JSON-encoded; reserved keys are dropped. */
export function toFcmData(pushData: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!pushData || typeof pushData !== 'object') return out;
  for (const [k, v] of Object.entries(pushData)) {
    if (v === null || v === undefined || isReservedFcmDataKey(k)) continue;
    out[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

export type FcmFailureAction =
  /** Token is dead or belongs elsewhere: mark the notification done and delete the token. */
  | 'drop_and_prune'
  /** The message itself can never succeed (payload error): mark it done, KEEP the token. */
  | 'drop'
  /** Transient (429, 5xx, auth hiccup, unknown): leave unsent so a later sweep retries. */
  | 'retry';

export interface FcmFailure { action: FcmFailureAction; code: string | null }

function fcmErrorCode(errJson: any): string | null {
  const details: any[] = Array.isArray(errJson?.error?.details) ? errJson.error.details : [];
  for (const d of details) if (typeof d?.errorCode === 'string') return d.errorCode;
  return typeof errJson?.error?.status === 'string' ? errJson.error.status : null;
}

function namesToken(errJson: any): boolean {
  const details: any[] = Array.isArray(errJson?.error?.details) ? errJson.error.details : [];
  for (const d of details) {
    const violations: any[] = Array.isArray(d?.fieldViolations) ? d.fieldViolations : [];
    if (violations.some((v) => typeof v?.field === 'string' && v.field.toLowerCase() === 'message.token')) return true;
  }
  const msg = typeof errJson?.error?.message === 'string' ? errJson.error.message.toLowerCase() : '';
  return msg.includes('registration token');
}

/** Classifies a NON-OK FCM v1 send response. */
export function classifyFcmFailure(httpStatus: number, errJson: any): FcmFailure {
  const code = fcmErrorCode(errJson);
  if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH') return { action: 'drop_and_prune', code };
  if (httpStatus === 404 && (code === null || code === 'NOT_FOUND')) return { action: 'drop_and_prune', code };
  if (code === 'INVALID_ARGUMENT' || httpStatus === 400) {
    return { action: namesToken(errJson) ? 'drop_and_prune' : 'drop', code };
  }
  return { action: 'retry', code };
}

/** One conversation = one tray entry: chat pushes from the same sender
 * replace each other (Android notification tag, APNs collapse id) instead of
 * stacking one entry per message. Every message is still in the app. */
export function chatCollapseKey(pushData: Record<string, unknown> | null | undefined): string | null {
  if (!pushData || pushData.screen !== 'chat') return null;
  const uid = typeof pushData.userId === 'string' ? pushData.userId : '';
  return /^[0-9a-f-]{36}$/i.test(uid) ? `chat-${uid.toLowerCase()}` : null;
}

/** The FCM v1 message both senders send. */
export function buildFcmMessage(row: { token: string; title: string; body: string | null; push_data: Record<string, unknown> | null }) {
  const collapse = chatCollapseKey(row.push_data);
  return {
    token: row.token,
    notification: { title: row.title, body: row.body || '' },
    data: toFcmData(row.push_data),
    android: { priority: 'high', notification: { sound: 'default', ...(collapse ? { tag: collapse } : {}) } },
    // Without an explicit apns block, FCM sends this to APNs at normal
    // priority with no content-available flag -- delivery to a fully killed
    // iOS app is then unreliable/delayed. apns-priority 10 +
    // content-available:1 matches the android high-priority treatment.
    apns: {
      headers: { 'apns-priority': '10', ...(collapse ? { 'apns-collapse-id': collapse } : {}) },
      payload: { aps: { 'content-available': 1, sound: 'default' } },
    },
  };
}
