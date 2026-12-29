import { describe, it, expect, vi, beforeEach } from 'vitest';

// N-10 (cold start): a notification tap delivered before App.tsx registered
// its router used to be dropped, so opening the app from a push landed on
// the home screen. It is now held and delivered when the router registers.

vi.mock('./supabase', () => ({ supabase: { rpc: vi.fn(async () => ({ data: null, error: null })) } }));
vi.mock('./sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('./analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('./permissionPrimer', () => ({ askPermission: vi.fn(async () => 'proceed'), notifyPermissionDenied: vi.fn() }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' } }));
const listeners: Record<string, (e: any) => void> = {};
vi.mock('@capacitor-firebase/messaging', () => ({
  FirebaseMessaging: {
    checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
    requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
    getToken: vi.fn(async () => ({ token: 'tok' })),
    addListener: vi.fn((name: string, cb: (e: any) => void) => { listeners[name] = cb; }),
    removeAllListeners: vi.fn(),
    deleteToken: vi.fn(),
  },
}));

beforeEach(() => { vi.resetModules(); for (const k of Object.keys(listeners)) delete listeners[k]; });

describe('push tap before the router is registered', () => {
  it('is delivered once the router registers (not dropped)', async () => {
    const m = await import('./pushNotifications');
    await m.registerPushNotifications('u1');
    listeners.notificationActionPerformed({ notification: { title: 't', data: { screen: 'chat', userId: 'x' } } });
    const handler = vi.fn();
    m.setPushActionHandler(handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ screen: 'chat', userId: 'x' });
    m.setPushActionHandler(null);
    const again = vi.fn();
    m.setPushActionHandler(again);
    expect(again).not.toHaveBeenCalled();
  });

  it('with the router registered, the tap goes straight to it', async () => {
    const m = await import('./pushNotifications');
    const handler = vi.fn();
    m.setPushActionHandler(handler);
    await m.registerPushNotifications('u1');
    listeners.notificationActionPerformed({ notification: { data: { eventId: 'e' } } });
    expect(handler).toHaveBeenCalledWith({ eventId: 'e' });
  });

  it('a held tap is discarded on sign-out, never delivered to the next account', async () => {
    const m = await import('./pushNotifications');
    await m.registerPushNotifications('u1');
    listeners.notificationActionPerformed({ notification: { data: { screen: 'chat', userId: 'x' } } });
    await m.unregisterPushNotifications('u1');
    const handler = vi.fn();
    m.setPushActionHandler(handler);
    expect(handler).not.toHaveBeenCalled();
  });
});
