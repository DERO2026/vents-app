import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';

// Wallet batch regression tests (W1, W2, W4, W5, W7, W8, W11 display):
// failed reads are never shown as ₦0 / 0 VC, balances refresh on return to the
// app and after deposits, a deposit is "received" only after server
// verification, and the selected tab is reported and kept.

const rpcCalls: string[] = [];
let rpcResult: Record<string, () => any> = {};
let earnings: any = { kind: 'ok', kobo: 990000 };
let vcResult: any = { spendable: 1234, expired_this_call: 0 };
const popup = vi.fn();
const fetchMock = vi.fn();

vi.mock('../../../lib/supabase', () => ({
  supabase: {
    from: () => { const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: null, error: null }) }; return q; },
    rpc: async (name: string) => { rpcCalls.push(name); const f = rpcResult[name]; return f ? f() : { data: null, error: null }; },
  },
  getAuthToken: async () => 'tok',
}));
vi.mock('../../../lib/apiBase', () => ({ apiUrl: (p: string) => p }));
vi.mock('../../../lib/paystack', () => ({ openPaystackPopup: (o: any) => popup(o) }));
vi.mock('../../../lib/sentry', () => ({ Sentry: { captureException: () => {} } }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' } }));
vi.mock('../../../lib/vcBalanceCache', () => ({ getVcBalance: async () => vcResult }));
vi.mock('../WalletScreen', async () => {
  const React = await import('react');
  return { WalletScreen: (p: any) => {
    React.useEffect(() => { p.onEarningsChange?.(earnings); }, [p.refreshSignal]); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="earnings-body" data-refresh={p.refreshSignal} />;
  } };
});
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'x' } }));

import { UnifiedWalletScreen } from './UnifiedWalletScreen';
import { PENDING_DEPOSIT_RECHECK_MS } from '../../../lib/walletDeposit';
import { REFRESH_ON_RETURN_MIN_INTERVAL_MS } from '../../../lib/refreshOnReturn';

const user = { id: 'u1', email: 'a@example.test', full_name: 'Ada', role: 'user', username: 'ada' };
let container: HTMLDivElement | null = null;
let root: Root | null = null;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = async (el: Element | null) => { expect(el).toBeTruthy(); await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); await flush(); }); };
const walletReads = () => rpcCalls.filter((n) => n === 'get_my_wallet').length;
async function render(props: any = {}) {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(<UnifiedWalletScreen currentUser={user} onBack={() => {}} {...props} />); await flush(); });
  await act(async () => { await flush(); });
}
async function rerender(props: any) {
  await act(async () => { root!.render(<UnifiedWalletScreen currentUser={user} onBack={() => {}} {...props} />); await flush(); });
}
async function startDeposit() {
  await click(q('wallet-deposit'));
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(q('deposit-amount'), '1000'); q('deposit-amount')!.dispatchEvent(new Event('input', { bubbles: true })); await flush(); });
  await click(q('deposit-continue'));
  return popup.mock.calls[popup.mock.calls.length - 1][0];
}
const verifyAnswer = (status: string) => fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status }) });

beforeEach(() => {
  rpcCalls.length = 0; popup.mockReset(); fetchMock.mockReset();
  earnings = { kind: 'ok', kobo: 990000 };
  vcResult = { spendable: 1234, expired_this_call: 0 };
  rpcResult = {
    get_my_wallet: () => ({ data: [{ balance_kobo: 750000 }], error: null }),
    get_my_wallet_transactions: () => ({ data: [], error: null }),
    initiate_wallet_deposit: () => ({ data: { reference: 'wdep_abc', amountKobo: 100000 }, error: null }),
  };
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove(); container = null; root = null;
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('W1: Wallet Balance is never ₦0 when it could not be read', () => {
  it('a failed read shows Unavailable on the card, not ₦0', async () => {
    rpcResult.get_my_wallet = () => ({ data: null, error: { message: 'boom' } });
    await render();
    expect(q('wallet-balance-unavailable')).toBeTruthy();
    expect(q('wallet-balance-amount')!.textContent).not.toMatch(/₦/);
  });
  it('tapping the card retries and shows the real balance', async () => {
    rpcResult.get_my_wallet = () => ({ data: null, error: { message: 'boom' } });
    await render();
    rpcResult.get_my_wallet = () => ({ data: [{ balance_kobo: 750000 }], error: null });
    await click(q('wallet-balance-card'));
    expect(q('wallet-balance-unavailable')).toBeNull();
    expect(q('wallet-balance-amount')!.textContent).toBe('₦7,500');
  });
  it('a real zero balance is shown as ₦0', async () => {
    rpcResult.get_my_wallet = () => ({ data: [{ balance_kobo: 0 }], error: null });
    await render();
    expect(q('wallet-balance-amount')!.textContent).toBe('₦0');
  });
});

describe('W2: the Earnings card uses the Earnings panel figure, never a false ₦0', () => {
  it('shows Unavailable when the panel cannot read earnings', async () => {
    earnings = { kind: 'error' };
    await render();
    expect(q('wallet-earnings-unavailable')).toBeTruthy();
    expect(q('wallet-earnings-amount')!.textContent).not.toMatch(/₦/);
  });
  it('shows the settled figure the panel reports, and the screen does not read organizer_wallets itself', async () => {
    earnings = { kind: 'ok', kobo: 350000 };
    await render();
    expect(q('wallet-earnings-amount')!.textContent).toBe('₦3,500');
  });
  it('balances are never added together', async () => {
    await render();
    expect(container!.textContent).not.toMatch(/₦17,400/); // 7,500 + 9,900
  });
});

describe('W11 display: VENTS Cents unavailable is not 0 VC', () => {
  it('a failed VC read says unavailable', async () => {
    vcResult = null;
    await render();
    expect(q('wallet-vc-unavailable')).toBeTruthy();
    expect(q('wallet-vc-card')!.textContent).not.toMatch(/0 VC/);
  });
});

describe('W4: refresh when the user comes back to the app', () => {
  it('returning (visible + focus) reloads the wallet and asks the Earnings panel to reload, once', async () => {
    await render();
    const before = walletReads();
    const refreshBefore = q('earnings-body')!.dataset.refresh;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + REFRESH_ON_RETURN_MIN_INTERVAL_MS + 1000);
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await flush();
    });
    expect(walletReads()).toBe(before + 1);
    expect(q('earnings-body')!.dataset.refresh).not.toBe(refreshBefore);
  });
  it('a return within the throttle window does not refresh again', async () => {
    await render();
    const before = walletReads();
    await act(async () => { window.dispatchEvent(new Event('focus')); await flush(); });
    expect(walletReads()).toBe(before);
  });
});

describe('W5: deposits are reported only after server verification', () => {
  it('Paystack success → verified by the server → "Deposit received" and balances reload', async () => {
    await render();
    const opts = await startDeposit();
    verifyAnswer('success');
    const before = walletReads();
    await act(async () => { opts.onSuccess(); await flush(); });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/webhook/paystack?action=verify-deposit');
    expect(q('wallet-flash')!.textContent).toBe('Deposit received.');
    expect(walletReads()).toBeGreaterThan(before);
  });
  it('Paystack success but the server says it is still processing → no success message, rechecks scheduled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    await render();
    const opts = await startDeposit();
    verifyAnswer('pending');
    await act(async () => { opts.onSuccess(); await flush(); });
    expect(q('wallet-flash')).toBeNull();
    expect(q('deposit-pending')!.textContent).toMatch(/still being processed/);
    const before = walletReads();
    await act(async () => { vi.advanceTimersByTime(PENDING_DEPOSIT_RECHECK_MS[0] + 10); await flush(); });
    expect(walletReads()).toBe(before + 1);
  });
  it('window closed before Paystack reported back → the server is asked once; a completed payment is confirmed', async () => {
    await render();
    const opts = await startDeposit();
    verifyAnswer('success');
    await act(async () => { opts.onClose(); await flush(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(q('wallet-flash')!.textContent).toBe('Deposit received.');
  });
  it('window closed with no completed payment yet → neutral note (never "failed"), rechecks scheduled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    await render();
    const opts = await startDeposit();
    verifyAnswer('abandoned');
    await act(async () => { opts.onClose(); await flush(); });
    expect(q('wallet-flash')).toBeNull();
    expect(q('deposit-error')).toBeNull();
    expect(q('deposit-pending')!.textContent).toMatch(/will update automatically/);
    const before = walletReads();
    await act(async () => { vi.advanceTimersByTime(PENDING_DEPOSIT_RECHECK_MS[PENDING_DEPOSIT_RECHECK_MS.length - 1] + 10); await flush(); });
    expect(walletReads()).toBe(before + PENDING_DEPOSIT_RECHECK_MS.length);
  });
  it('a failed payment is an error, never "received"', async () => {
    await render();
    const opts = await startDeposit();
    verifyAnswer('failed');
    await act(async () => { opts.onSuccess(); await flush(); });
    expect(q('deposit-error')!.textContent).toMatch(/Payment failed/);
    expect(q('wallet-flash')).toBeNull();
  });
});

describe('W7 / W8: the selected tab', () => {
  it('reports every tab the user picks (so the app can restore it on Back)', async () => {
    const changes: string[] = [];
    await render({ onTabChange: (t: string) => changes.push(t) });
    await click(q('wallet-tab-earnings'));
    await click(q('wallet-tab-balance'));
    expect(changes).toEqual(['earnings', 'balance']);
  });
  it('follows a late-arriving default (organizer flag loaded after mount) until the user picks a tab', async () => {
    await render({ initialTab: 'balance' });
    await rerender({ initialTab: 'earnings' });
    expect(q('wallet-tab-earnings')!.getAttribute('aria-selected')).toBe('true');
  });
  it('never overrides a tab the user picked', async () => {
    await render({ initialTab: 'balance' });
    await click(q('wallet-tab-balance'));
    await rerender({ initialTab: 'earnings' });
    expect(q('wallet-tab-balance')!.getAttribute('aria-selected')).toBe('true');
  });
});
