import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';

// Behaviour tests for the push sender's FCM failure handling (N-01).
// Defect on main: a 400 INVALID_ARGUMENT caused by the PAYLOAD (not the
// token) pruned the device token, silently switching off every future push
// for that device; null push_data values were sent as the string "null";
// reserved FCM data keys made the whole send fail.

const rpc = vi.fn();
const tableRpc = vi.fn();
vi.mock('./projectAdminDb.js', () => ({
  callProjectAdminRpc: (...a: unknown[]) => rpc(...a),
  callProjectAdminTableRpc: (...a: unknown[]) => tableRpc(...a),
}));
vi.mock('./previewGuard.js', () => ({ previewBlockReason: () => null }));

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
const SA = JSON.stringify({
  project_id: 'p',
  client_email: 'svc@p.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
});

const row = (over: Record<string, unknown> = {}) => ({
  notification_id: 'n1', user_id: 'u1', title: 'T', body: 'B',
  push_data: { eventId: 'e1' }, token: 'tok-1', platform: 'android', ...over,
});

let fcmResponses: Array<{ status: number; body: unknown }>;
const sentBodies: any[] = [];

beforeEach(() => {
  rpc.mockReset(); tableRpc.mockReset(); sentBodies.length = 0;
  rpc.mockResolvedValue(null);
  process.env.FCM_SERVICE_ACCOUNT_JSON = SA;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'at' }), { status: 200 });
    }
    sentBodies.push(JSON.parse(init.body));
    const r = fcmResponses.shift() ?? { status: 200, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.FCM_SERVICE_ACCOUNT_JSON; });

const pruneCalls = () => rpc.mock.calls.filter((c) => c[0] === 'prune_push_token');
const markedIds = () => rpc.mock.calls.filter((c) => c[0] === 'mark_notifications_pushed').flatMap((c) => c[1][0]);

describe('deliverPendingPushesForUser: FCM failure handling', () => {
  it('a payload INVALID_ARGUMENT keeps the device token (marks the message done, no prune)', async () => {
    const { deliverPendingPushesForUser } = await import('./pushDelivery');
    tableRpc.mockResolvedValueOnce([row()]);
    fcmResponses = [{ status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received.',
      details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'INVALID_ARGUMENT' }] } } }];
    await deliverPendingPushesForUser('u1');
    expect(pruneCalls()).toHaveLength(0);
    expect(markedIds()).toEqual(['n1']);
  });

  it('an INVALID_ARGUMENT naming message.token prunes the token', async () => {
    const { deliverPendingPushesForUser } = await import('./pushDelivery');
    tableRpc.mockResolvedValueOnce([row()]);
    fcmResponses = [{ status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token',
      details: [{ errorCode: 'INVALID_ARGUMENT' }, { fieldViolations: [{ field: 'message.token' }] }] } } }];
    await deliverPendingPushesForUser('u1');
    expect(pruneCalls()).toEqual([['prune_push_token', ['tok-1']]]);
  });

  it('UNREGISTERED prunes even when the FcmError is not the first detail', async () => {
    const { deliverPendingPushesForUser } = await import('./pushDelivery');
    tableRpc.mockResolvedValueOnce([row()]);
    fcmResponses = [{ status: 404, body: { error: { status: 'NOT_FOUND', details: [{ '@type': 'x' }, { errorCode: 'UNREGISTERED' }] } } }];
    await deliverPendingPushesForUser('u1');
    expect(pruneCalls()).toHaveLength(1);
    expect(markedIds()).toEqual(['n1']);
  });

  it('a 503 is retried later: not marked, not pruned', async () => {
    const { deliverPendingPushesForUser } = await import('./pushDelivery');
    tableRpc.mockResolvedValueOnce([row()]);
    fcmResponses = [{ status: 503, body: { error: { status: 'UNAVAILABLE' } } }];
    await deliverPendingPushesForUser('u1');
    expect(pruneCalls()).toHaveLength(0);
    expect(markedIds()).toEqual([]);
  });

  it('sends a clean data map: no "null" strings, no reserved keys', async () => {
    const { deliverPendingPushesForUser } = await import('./pushDelivery');
    tableRpc.mockResolvedValueOnce([row({ push_data: { eventId: 'e1', ticketId: null, from: 'x', 'google.c': 'y', n: 3 } })]);
    fcmResponses = [{ status: 200, body: {} }];
    await deliverPendingPushesForUser('u1');
    expect(sentBodies[0].message.data).toEqual({ eventId: 'e1', n: '3' });
  });
});

describe('the daily sweep uses the same classifier', () => {
  it('api/cron/run.ts no longer prunes on a bare INVALID_ARGUMENT', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'cron', 'run.ts'), 'utf8');
    expect(src).toMatch(/classifyFcmFailure\(resp\.status, errJson\)/);
    expect(src).not.toMatch(/code === 'UNREGISTERED' \|\| code === 'INVALID_ARGUMENT'/);
  });
});
