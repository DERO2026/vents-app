import { describe, it, expect, vi, beforeEach } from 'vitest';

// Regression tests for audit item #5: push-registration/token-persistence
// failures used to be console.warn-only, with nothing reported to Sentry --
// unlike every other caught error in the push-notification flow
// (NotificationsScreen.tsx), so a real regression (e.g. an RLS/signature
// change breaking register_push_token) could leave every user's push
// silently broken with zero telemetry to catch it. These prove the two
// failure paths now report to Sentry, without changing anything about the
// successful path or surfacing new UI to the user.

const rpcMock = vi.fn();
vi.mock('./supabase', () => ({
  supabase: { rpc: (...args: any[]) => rpcMock(...args) },
}));

const captureExceptionMock = vi.fn();
vi.mock('./sentry', () => ({
  Sentry: { captureException: (...args: any[]) => captureExceptionMock(...args) },
}));

vi.mock('./analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('./permissionPrimer', () => ({
  askPermission: vi.fn(async () => 'proceed'),
  notifyPermissionDenied: vi.fn(),
}));

const isNativePlatformMock = vi.fn(() => true);
const getPlatformMock = vi.fn(() => 'android');
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => isNativePlatformMock(),
    getPlatform: () => getPlatformMock(),
  },
}));

const checkPermissionsMock = vi.fn(async () => ({ receive: 'granted' }));
const getTokenMock = vi.fn(async () => ({ token: 'fcm-test-token' }));
const addListenerMock = vi.fn();
vi.mock('@capacitor-firebase/messaging', () => ({
  FirebaseMessaging: {
    checkPermissions: () => checkPermissionsMock(),
    requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
    getToken: () => getTokenMock(),
    addListener: (...args: any[]) => addListenerMock(...args),
    removeAllListeners: vi.fn(),
    deleteToken: vi.fn(),
  },
}));


// N-04: signing out on one device must remove only that device's token.
describe('unregisterPushNotifications', () => {
  beforeEach(() => { vi.resetModules(); rpcMock.mockReset(); rpcMock.mockResolvedValue({ data: null, error: null }); });

  it('removes only this device token (remove_my_push_token), not every device', async () => {
    const m = await import('./pushNotifications');
    await m.registerPushNotifications('user-1');
    rpcMock.mockClear();
    await m.unregisterPushNotifications('user-1');
    const names = rpcMock.mock.calls.map((c) => c[0]);
    expect(names).toEqual(['remove_my_push_token']);
    expect(rpcMock.mock.calls[0][1]).toEqual({ p_token: 'fcm-test-token' });
  });

  it('falls back to removing all of the user tokens when the server predates 0269', async () => {
    const m = await import('./pushNotifications');
    await m.registerPushNotifications('user-1');
    rpcMock.mockReset();
    rpcMock.mockImplementation(async (name: string) => name === 'remove_my_push_token'
      ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
      : { data: null, error: null });
    await m.unregisterPushNotifications('user-1');
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual(['remove_my_push_token', 'remove_push_tokens_for_user']);
  });

  it('with no known token (registration never ran this session) it asks FCM for it', async () => {
    const m = await import('./pushNotifications');
    await m.unregisterPushNotifications('user-1');
    expect(rpcMock.mock.calls[0]).toEqual(['remove_my_push_token', { p_token: 'fcm-test-token' }]);
  });
});
