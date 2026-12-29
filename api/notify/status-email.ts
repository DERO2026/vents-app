import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import QRCode from 'qrcode';
import { sendOrganizerRequestDecisionEmail, sendOrganizerVerificationDecisionEmail, sendPayoutDecisionEmail, sendVerifyAccountEmail } from '../_lib/mailer.js';
import { applyCors } from '../_lib/cors.js';
import { verifyInsforgeSession } from '../_lib/verifyAuth.js';
import { refuseInPreview } from '../_lib/previewGuard.js';
import { formatEventDateTime } from '../_lib/eventTime.js';

function fmtNaira(kobo: number): string {
  return '₦' + (kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 });
}

// Resend/Sendchamp billing audit finding: every send path already had a
// per-user (or per-email) ceiling, but nothing capped AGGREGATE volume
// across all users combined -- these three are that backstop. Each is a
// REQUEST-level ceiling, not an email-count one: the ticket-resend path can
// still fan out to up to 20 Resend emails per passing request (see its own
// per-attendee loop below), so this global cap's theoretical worst case is
// TICKET_RESEND_GLOBAL_MAX_PER_HOUR * 20 Resend emails/hour -- 10,000 at the
// starting value below. Deliberately conservative starting numbers, easy to
// raise once real production volume justifies it (same philosophy as
// AI_GLOBAL_RATE_MAX in aiAssistantHandler.ts).
const TICKET_RESEND_GLOBAL_MAX_PER_HOUR = 500;
const VERIFY_ACCOUNT_GLOBAL_MAX_PER_HOUR = 500;
const ADMIN_NOTIFICATION_GLOBAL_MAX_PER_HOUR = 500;

// Server-side-only SMS send. SENDCHAMP_API_KEY is a plain (non-VITE_) env var
// so Vite never inlines it into the client bundle — the key that used to ship
// in vercel.json's `env` block (and therefore in every client build) has been
// rotated and removed; only this server function holds the new one now.
// Best-effort: SMS never blocks the caller's real action (purchase, admin
// decision) if Sendchamp is unreachable or misconfigured.
async function sendSmsViaSendchamp(to: string, message: string): Promise<boolean> {
  const apiKey = process.env.SENDCHAMP_API_KEY;
  if (!apiKey || !to) return false;
  const base = process.env.SENDCHAMP_BASE_URL || 'https://api.sendchamp.com/api/v1';
  try {
    const res = await fetch(`${base}/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      body: JSON.stringify({ to, message, sender_name: 'VENTS', route: 'dnd' }),
    });
    if (!res.ok) console.warn('[sms] Sendchamp send failed', { status: res.status });
    return res.ok;
  } catch (e) {
    console.warn('[sms] Sendchamp send threw', { e: String(e) });
    return false;
  }
}

// Friendly ticket code — same deterministic derivation as src/lib/ticketCode.ts
// so the email matches what the app shows on the pass.
function ticketDisplayCode(ticketId: string): string {
  const hex = (ticketId || '').replace(/[^0-9a-fA-F]/g, '');
  if (hex.length < 8) return (ticketId || '').toUpperCase();
  let n: bigint;
  try { n = BigInt('0x' + hex); } catch { return ticketId.toUpperCase(); }
  const out = n.toString(36).toUpperCase().padStart(25, '0');
  return 'VT-' + (out.match(/.{1,5}/g) || [out]).join('-');
}

const escapeHtml = (s: string) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

// Self-contained Resend send (mirrors _lib/mailer.ts's config) so this
// non-admin, self-serve ticket path doesn't depend on that module. Logs the
// actual Resend error on failure — this used to return a bare `false` with no
// diagnostic trail at all, making a real delivery failure indistinguishable
// from a config gap. One retry on a 429 (rate limit), since we're intentionally
// sending several of these back-to-back for a group purchase.
// idempotencyKey: one key per (request, recipient), sent on BOTH attempts.
// The retry below fires on a thrown network error -- which includes a
// timeout AFTER Resend accepted the first attempt -- so without a shared key
// that retry could deliver the same ticket email twice. Resend honours the
// key for 24h; it is generated per request (not derived from the tickets) so
// a user's deliberate "resend my ticket" later still sends a new email.
export async function sendTicketEmailResend(to: string, subject: string, html: string, idempotencyKey?: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) { console.warn('[ticket-email] RESEND_API_KEY not set — skipping', { to }); return false; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify({ from: 'Vents <support@getvents.com>', to: [to], subject, html }),
      });
      if (res.ok) return true;
      const body = await res.text().catch(() => '');
      console.warn('[ticket-email] Resend send failed', { to, status: res.status, body: body.slice(0, 300), attempt });
      // Never retry a 429 -- Resend is telling us we're already over our
      // rate limit, so retrying immediately just adds a second counted
      // request into the same limit window instead of helping (this used
      // to retry once here; billing audit flagged that as a cost-
      // amplification risk under load). The transient-failure retry in the
      // catch block below (network error) is unaffected -- that's a
      // genuinely different, legitimate case.
      return false;
    } catch (e) {
      console.warn('[ticket-email] Resend send threw', { to, attempt, e: String(e) });
      if (attempt === 0) { await new Promise((r) => setTimeout(r, 400)); continue; }
      return false;
    }
  }
  return false;
}

// Real signed pass token — same generate_ticket_token() RPC the app itself
// uses (src/lib/ticketToken.ts), so the QR emailed to an attendee is a
// genuine, scanner-valid v2 signed token, not a placeholder. A couple of
// quick retries absorb transient network blips without failing the whole send.
async function mintTicketToken(ticketId: string, baseUrl: string, headers: Record<string, string>): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/rest/v1/rpc/generate_ticket_token`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_ticket_id: ticketId }),
      });
      if (res.ok) {
        const token = await res.json().catch(() => null);
        if (typeof token === 'string' && token) return token;
      }
      console.warn('[ticket-email] mint token failed', { ticketId, attempt, status: res.status });
    } catch (e) {
      console.warn('[ticket-email] mint token threw', { ticketId, attempt, e });
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  return null;
}

// Render the signed token as a PNG QR and host it so it can be embedded as a
// normal <img src> — the only email image approach that reliably renders
// across Gmail/Apple Mail/Outlook without relying on data-URI or
// attachment/cid support we can't verify from here.
//
// Hosted in the `events` bucket (not a dedicated `tickets` bucket): a fresh
// bucket was created for this, but authenticated user uploads to it 403'd on
// a "row-level security policy" error even after the matching Postgres RLS
// policy was extended to include it (verified correct in pg_catalog, and an
// identical predicate already permits the same token on `events`) — strong
// signal the storage gateway enforces its own bucket allowlist independent of
// the RLS we can edit, which we have no visibility into from here. `events`
// is proven to accept authenticated uploads (used for flyers), so QR images
// are namespaced under a `ticket-qr-` key prefix there instead of leaving
// this feature on a bucket that silently can't be written to.
// Best-effort: a failure here degrades to a text code in the email, it never
// blocks the send.
async function renderAndHostQr(token: string, ticketId: string, baseUrl: string, headers: Record<string, string>): Promise<string | null> {
  try {
    const png = await QRCode.toBuffer(token, { width: 480, margin: 2, errorCorrectionLevel: 'L', color: { dark: '#0A0B14', light: '#ffffff' } });
    const key = `ticket-qr-${ticketId}-${Date.now()}.png`;
    const res = await fetch(`${baseUrl}/storage/v1/object/events/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'image/png', 'x-upsert': 'false' },
      body: png,
    });
    if (!res.ok) { console.warn('[ticket-email] QR upload failed', { ticketId, status: res.status }); return null; }
    return `${baseUrl}/storage/v1/object/public/events/${encodeURIComponent(key)}`;
  } catch (e) {
    console.warn('[ticket-email] QR render/upload threw', { ticketId, e });
    return null;
  }
}

// Fires the approval/rejection email for an organizer-role request or a CAC
// brand-verification request. Called by the admin client right after the
// status-changing RPC succeeds — never blocks the admin action if it fails.
//
// Admin-ness is verified with a real server-side check (the is_admin() RPC,
// forwarded with the caller's own token) rather than relying on RLS to fail
// closed — organizer_requests/organizer_verification_requests/
// organizer_withdrawal_requests all have an "OR own-user" SELECT policy
// alongside the admin one, so a non-admin owner could otherwise read their
// own request row here and trigger a fake "approved"/"completed" decision
// email to themselves with any decision value they chose.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyCors(req, res);

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (refuseInPreview(res, 'email/SMS notification')) return;

  // ── Verify-account companion email (unauthenticated) ───────────────────────
  // Fires during signup/resend, before the user has a session — called
  // unauthenticated on purpose (mirrors verify-account-email.ts, merged in
  // here to stay under Vercel Hobby's 12-serverless-function cap, same
  // consolidation pattern already used for admin-payout-action.ts). The
  // verify link and template are fixed server-side; the only client input
  // is the destination address, so there's nothing an abuser could use to
  // send arbitrary content.
  if ((req.body || {}).request_type === 'verify_account') {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }

    // Emergency cost-hardening pass (production billing audit): this
    // branch is deliberately unauthenticated (fires pre-signup, no session
    // exists yet) and previously had NO rate limit at all -- a script could
    // call it repeatedly with arbitrary addresses to spend Resend sends at
    // will. check_verify_account_rate_limit (0163_emergency_cost_hardening.sql)
    // is keyed per-email, project_admin-only (no anon/authenticated grant,
    // since there's no session here to call it as), and FAILS CLOSED: any
    // exception here -- a genuine limit hit OR an unexpected error -- stops
    // the send. Never caught/softened into "send anyway".
    try {
      const { callProjectAdminRpc } = await import('../_lib/projectAdminDb.js');
      await callProjectAdminRpc('check_verify_account_rate_limit', [email]);
      // Global backstop (billing audit finding): the per-email check above
      // is untouched -- this is an ADDITIONAL aggregate-across-all-callers
      // ceiling, checked before the Resend send. Same fail-closed RPC call,
      // same project_admin connection, so an RPC/infra failure here blocks
      // the send exactly like a genuine limit hit does, below.
      await callProjectAdminRpc('check_rate_limit', ['verify_account_global', VERIFY_ACCOUNT_GLOBAL_MAX_PER_HOUR, 3600]);
    } catch {
      // Deliberately generic -- never reveal whether this is a rate limit,
      // a config problem, or anything else about the backend to the caller.
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }

    const origin = (req.headers.origin as string) || 'https://getvents.com';
    const verifyUrl = `${origin}/?verify_email=${encodeURIComponent(email)}`;
    try {
      const sent = await sendVerifyAccountEmail(email, verifyUrl);
      return res.status(200).json({ sent });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Could not send verification email' });
    }
  }

  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: 'Not authenticated' });

  const baseUrlEarly = process.env.VITE_SUPABASE_URL;
  const anonKeyEarly = process.env.VITE_SUPABASE_ANON_KEY;

  // ── Self-serve ticket confirmation (non-admin) ─────────────────────────────
  // The buyer triggers this right after a group purchase. We authenticate
  // THEM, verify the tickets belong to their purchase, then send ONE email PER
  // UNIQUE ATTENDEE EMAIL — each containing only that attendee's own ticket(s)
  // with a real, scanner-valid signed QR — never all tickets bundled into the
  // buyer's inbox. Every detail (event, holder, ticket type, QR) is pulled
  // server-side from the DB; nothing here trusts client-supplied content.
  if ((req.body || {}).request_type === 'ticket') {
    const { event_id } = req.body || {};
    if (!event_id || typeof event_id !== 'string') return res.status(400).json({ error: 'event_id required' });
    if (!baseUrlEarly || !anonKeyEarly) return res.status(500).json({ error: 'Not configured' });

    const session = await verifyInsforgeSession(authHeader);
    if (!session) return res.status(401).json({ error: 'Not authenticated' });

    // Billing-audit finding: this path had no server-side cooldown at
    // all -- a signed-in caller could hit it repeatedly and fan out to
    // Resend (per attendee), Sendchamp SMS, generate_ticket_token (up to
    // 3 retries each), and a Storage upload per ticket, every single
    // time. Checked BEFORE any of that work starts, using the same
    // check_rate_limit primitive every other cost-sensitive endpoint in
    // this codebase already uses (via the trusted project_admin
    // connection -- check_rate_limit has no anon/authenticated grant).
    // Two keys, layered the same way the AI assistant's per-user +
    // global caps are:
    //   - a short per-user+event cooldown (1 per 120s) stops a double-
    //     tap or a tight scripted retry loop for the SAME event, without
    //     penalizing a buyer who genuinely has tickets to two different
    //     events;
    //   - a broader per-user hourly ceiling (5/hr) is the real backstop
    //     against cycling through many event_ids to dodge the cooldown.
    // FAILS CLOSED like check_verify_account_rate_limit above: a genuine
    // limit hit OR any unexpected error (network blip, missing env var)
    // both stop the send here -- never softened into "send anyway". A
    // legitimate buyer who just bought tickets only ever needs one
    // resend; 5/hour is generous headroom above that, not a trap.
    try {
      const { callProjectAdminRpc } = await import('../_lib/projectAdminDb.js');
      await callProjectAdminRpc('check_rate_limit', [`ticket_resend_cooldown:${session.userId}:${event_id}`, 1, 120]);
      await callProjectAdminRpc('check_rate_limit', [`ticket_resend_hourly:${session.userId}`, 5, 3600]);
      // Global backstop (billing audit finding): neither per-user check
      // above caps AGGREGATE volume across all buyers combined. Checked
      // last, still before any ticket lookup/QR/token/storage work or
      // Resend/Sendchamp call below -- a REQUEST-level ceiling, not an
      // email-count one (see this constant's own comment for the resulting
      // worst-case email volume).
      await callProjectAdminRpc('check_rate_limit', ['ticket_resend_global', TICKET_RESEND_GLOBAL_MAX_PER_HOUR, 3600]);
    } catch {
      return res.status(429).json({ error: 'Too many requests. Please try again in a bit.' });
    }

    const h = { Authorization: authHeader, apikey: anonKeyEarly } as Record<string, string>;
    try {
      // The caller's own tickets for this event (RLS also restricts to owner —
      // only the buyer can trigger delivery, but each ticket is then routed to
      // the attendee email that was entered for IT at checkout).
      const tRes = await fetch(`${baseUrlEarly}/rest/v1/tickets?event_id=eq.${encodeURIComponent(event_id)}&user_id=eq.${encodeURIComponent(session.userId)}&select=id,ticket_type,holder_name,holder_email,created_at,status&order=created_at.desc&limit=20`, { headers: h });
      if (!tRes.ok) return res.status(tRes.status).json({ error: 'Could not load tickets' });
      const tickets = (await tRes.json().catch(() => [])) as any[];
      if (!Array.isArray(tickets) || tickets.length === 0) return res.status(404).json({ error: 'No tickets found' });

      // Group to just the latest purchase batch (within ~10 min of the newest).
      const newest = new Date(tickets[0].created_at).getTime();
      const batch = tickets.filter((t) => Math.abs(new Date(t.created_at).getTime() - newest) < 10 * 60 * 1000);

      const evRes = await fetch(`${baseUrlEarly}/rest/v1/events?id=eq.${encodeURIComponent(event_id)}&select=title,event_date,location`, { headers: h });
      const ev = (await evRes.json().catch(() => []))?.[0] || {};
      const dateStr = formatEventDateTime(ev.event_date);

      // Confirmation SMS to the buyer's own on-file number — pulled server-side
      // (never client-supplied), same text the client used to send directly
      // with the now-revoked Sendchamp key. Best-effort, never blocks the email.
      fetch(`${baseUrlEarly}/rest/v1/users?id=eq.${encodeURIComponent(session.userId)}&select=phone_number`, { headers: h })
        .then((r) => r.json().catch(() => []))
        .then((rows: any[]) => {
          const phone = Array.isArray(rows) ? rows[0]?.phone_number : null;
          if (phone) return sendSmsViaSendchamp(phone, `Your ticket for ${ev.title || 'your event'} has been confirmed! Check the Vents app for your QR code. - Vents`);
        })
        .catch(() => {});

      // Group tickets by the UNIQUE email entered for each attendee — this is
      // the actual fix. Previously every ticket in the batch, regardless of
      // whose name/email was on it, was summarized into one email sent only to
      // the buyer. Falls back to the buyer's own session email only for a row
      // that (should never, but defensively) has no holder_email on file.
      const groups = new Map<string, any[]>();
      for (const t of batch) {
        const key = (t.holder_email || session.email || '').trim().toLowerCase();
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(t);
      }
      if (groups.size === 0) return res.status(400).json({ error: 'No attendee email on file' });

      let sentCount = 0;
      const results: Array<{ email: string; sent: boolean }> = [];
      const requestKey = crypto.randomUUID();

      for (const [attendeeEmail, myTickets] of groups) {
        // One real signed QR per ticket, hosted so it renders as a normal
        // inline image in any mail client (see renderAndHostQr). Best-effort
        // per ticket — a failed QR degrades that row to a text code instead of
        // failing the whole recipient's email.
        const blocks = await Promise.all(myTickets.map(async (t) => {
          const token = await mintTicketToken(t.id, baseUrlEarly, h);
          const qrUrl = token ? await renderAndHostQr(token, t.id, baseUrlEarly, h) : null;
          return { ticket: t, qrUrl };
        }));

        const isBuyer = attendeeEmail === (session.email || '').trim().toLowerCase();
        const ticketBlocksHtml = blocks.map(({ ticket: t, qrUrl }) => `
          <div style="border:1px solid #eee;border-radius:12px;padding:16px;margin-top:14px;text-align:center;">
            <p style="margin:0 0 2px;font-weight:700;font-size:14px;">${escapeHtml(t.holder_name || 'Guest')}</p>
            <p style="margin:0 0 12px;color:#888;font-size:12px;text-transform:uppercase;letter-spacing:0.04em;">${escapeHtml(t.ticket_type || 'General')}</p>
            ${qrUrl
              ? `<img src="${qrUrl}" alt="Ticket QR code" width="220" height="220" style="display:block;margin:0 auto;border-radius:8px;border:1px solid #eee;" />`
              : `<div style="padding:20px;background:#F7F7F9;border-radius:8px;color:#888;font-size:12px;">QR unavailable — open My Tickets in the app to view it.</div>`}
            <p style="margin:12px 0 0;font-family:monospace;font-size:13px;letter-spacing:0.03em;">${escapeHtml(ticketDisplayCode(t.id))}</p>
          </div>`).join('');

        const html = `
          <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#111;">
            <div style="background:linear-gradient(135deg,#7B2FBE,#4F46E5);padding:24px;border-radius:14px 14px 0 0;color:#fff;">
              <div style="font-size:13px;letter-spacing:1px;opacity:.85;">VENTS · TICKET CONFIRMED</div>
              <div style="font-size:22px;font-weight:800;margin-top:6px;">${escapeHtml(ev.title || 'Your event')}</div>
            </div>
            <div style="border:1px solid #eee;border-top:none;border-radius:0 0 14px 14px;padding:20px;">
              <p style="margin:0 0 4px;"><strong>📅 ${escapeHtml(dateStr)}</strong></p>
              <p style="margin:0 0 16px;color:#555;">📍 ${escapeHtml(ev.location || 'See app for venue')}</p>
              <p style="margin:0 0 4px;font-weight:700;">${isBuyer && blocks.length !== batch.length ? `Your ${blocks.length} ticket${blocks.length > 1 ? 's' : ''}` : `Your ticket${blocks.length > 1 ? 's' : ''}`}:</p>
              ${ticketBlocksHtml}
              <div style="margin-top:18px;padding:14px;background:#F5F1FF;border-radius:10px;font-size:13px;color:#4B2E83;">
                <strong>Entry &amp; validation:</strong> Present this QR code at the door, or open the Vents app → <em>My Tickets</em>. Each QR is signed and single-use — screenshots that don't match will be declined.
              </div>
            </div>
          </div>`;

        const sent = await sendTicketEmailResend(attendeeEmail, `🎟️ Your ticket${blocks.length > 1 ? 's' : ''} for ${ev.title || 'your event'}`, html, `ticket-email/${requestKey}/${crypto.createHash('sha256').update(attendeeEmail).digest('hex').slice(0, 32)}`);
        if (sent) sentCount++;
        results.push({ email: attendeeEmail, sent });
      }

      return res.status(200).json({ sent: sentCount > 0, recipients: results.length, delivered: sentCount, results });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Ticket email failed' });
    }
  }

  const { request_type, request_id, decision, reason } = req.body || {};
  if (!['organizer', 'cac', 'payout'].includes(request_type)) {
    return res.status(400).json({ error: 'request_type must be "organizer", "cac", or "payout"' });
  }
  if (!request_id || typeof request_id !== 'string') {
    return res.status(400).json({ error: 'request_id is required' });
  }
  if (!['approved', 'rejected', 'completed', 'failed'].includes(decision)) {
    return res.status(400).json({ error: 'Invalid decision' });
  }

  const baseUrl = process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
  if (!baseUrl || !anonKey) return res.status(500).json({ error: 'Not configured' });

  const supabaseHeaders = { Authorization: authHeader, apikey: anonKey };

  try {
    const adminCheckRes = await fetch(`${baseUrl}/rest/v1/rpc/is_admin`, {
      method: 'POST',
      headers: { ...supabaseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const isAdmin = adminCheckRes.ok && (await adminCheckRes.json().catch(() => false)) === true;
    if (!isAdmin) return res.status(403).json({ error: 'Admin access required' });

    // Global backstop (billing audit finding): this does not replace or
    // weaken the is_admin() check above -- authorization is still
    // mandatory and checked first. This only caps AGGREGATE admin-
    // notification volume across all admins combined, before any
    // Resend/Sendchamp call below. Fails closed like every other global
    // check in this file: a genuine limit hit OR an RPC/infra failure both
    // block the send, generically, without revealing which to the caller.
    try {
      const { callProjectAdminRpc } = await import('../_lib/projectAdminDb.js');
      await callProjectAdminRpc('check_rate_limit', ['admin_notification_global', ADMIN_NOTIFICATION_GLOBAL_MAX_PER_HOUR, 3600]);
    } catch {
      return res.status(429).json({ error: 'Too many requests. Please try again in a bit.' });
    }

    const table = request_type === 'organizer' ? 'organizer_requests'
      : request_type === 'cac' ? 'organizer_verification_requests'
      : 'organizer_withdrawal_requests';
    const ownerCol = request_type === 'payout' ? 'organizer_id' : 'user_id';
    const extraSelect = request_type === 'cac' ? ',company_name' : request_type === 'payout' ? ',amount_kobo' : '';
    const reqRes = await fetch(
      `${baseUrl}/rest/v1/${table}?id=eq.${encodeURIComponent(request_id)}&select=${ownerCol}${extraSelect}`,
      { headers: supabaseHeaders }
    );
    if (!reqRes.ok) return res.status(reqRes.status).json({ error: 'Could not load request' });
    const reqRows = await reqRes.json();
    const reqRow = Array.isArray(reqRows) ? reqRows[0] : null;
    const ownerId = reqRow?.[ownerCol];
    if (!ownerId) return res.status(404).json({ error: 'Request not found' });

    const userRes = await fetch(
      `${baseUrl}/rest/v1/users?id=eq.${encodeURIComponent(ownerId)}&select=full_name,email,phone_number`,
      { headers: supabaseHeaders }
    );
    if (!userRes.ok) return res.status(userRes.status).json({ error: 'Could not load user' });
    const userRows = await userRes.json();
    const user = Array.isArray(userRows) ? userRows[0] : null;
    if (!user?.email) return res.status(404).json({ error: 'User not found' });

    // Organizer-request decision SMS — mirrors the text the client used to
    // send directly with the now-revoked Sendchamp key. Admin-ness and the
    // request itself were already verified above; best-effort, never blocks.
    if (request_type === 'organizer' && user.phone_number && (decision === 'approved' || decision === 'rejected')) {
      const smsMsg = decision === 'approved'
        ? 'Congratulations! Your request to become an organizer on Vents has been approved. You can now create and manage events. - Vents'
        : 'Your organizer request on Vents was not approved at this time. Contact support@getvents.com for more information. - Vents';
      sendSmsViaSendchamp(user.phone_number, smsMsg).catch(() => {});
    }

    const sent = request_type === 'organizer'
      ? await sendOrganizerRequestDecisionEmail({
          to: user.email,
          name: user.full_name || 'there',
          decision: decision as 'approved' | 'rejected',
          reason: decision === 'rejected' ? reason : undefined,
        })
      : request_type === 'cac'
      ? await sendOrganizerVerificationDecisionEmail({
          to: user.email,
          name: user.full_name || 'there',
          companyName: reqRow.company_name || 'your organization',
          decision: decision as 'approved' | 'rejected',
          reason: decision === 'rejected' ? reason : undefined,
        })
      : await sendPayoutDecisionEmail({
          to: user.email,
          name: user.full_name || 'there',
          amountNaira: fmtNaira(Number(reqRow.amount_kobo) || 0),
          decision: decision as 'completed' | 'rejected' | 'failed',
          reason: decision !== 'completed' ? reason : undefined,
        });
    return res.status(200).json({ sent });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Notification failed' });
  }
}
