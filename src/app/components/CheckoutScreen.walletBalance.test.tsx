import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { CheckoutScreen } from './CheckoutScreen';
import { __clearQuoteCache } from '../../lib/ticketQuote';
import type { Event, TicketType } from './types';

// Wallet batch W9 / W10: checkout reads the customer wallet balance once,
// never turns a failed read into "₦0 available", and an insufficient balance
// can be topped up in place (server-verified deposit, then the balance is read
// again) instead of being a dead end.

const popup = vi.fn();
vi.mock('../../lib/paystack', () => ({ openPaystackPopup: (o: any) => popup(o) }));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { checkoutStarted: () => {}, ticketPurchased: () => {} } }));
vi.mock('../../lib/haptics', () => ({ haptics: { medium: () => {}, light: () => {}, success: () => {} } }));
vi.mock('../../lib/operationalStatus', () => ({ friendlyOperationalError: (e: any) => String(e) }));
vi.mock('../../lib/apiBase', () => ({ apiUrl: (p: string) => p }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: () => {} } }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' } }));

let balanceReads = 0;
let balanceAnswers: (() => Promise<number>)[] = [];
vi.mock('../../lib/userWallet', () => ({
  fetchMyWalletBalanceKobo: () => { balanceReads++; const f = balanceAnswers.length > 1 ? balanceAnswers.shift()! : balanceAnswers[0]; return f(); },
  payTicketWithWallet: () => Promise.resolve({ status: 'error', error: 'not used' }),
}));
const rpc = vi.fn();
vi.mock('../../lib/supabase', () => ({ supabase: { rpc: (name: string, args: any) => rpc(name, args) }, getAuthToken: async () => 'tok' }));
const fetchMock = vi.fn();

const UNIT = 500000; const FEE = 7500;   // ₦5,000 face + 1.5% service fee
beforeEach(() => {
  __clearQuoteCache(); popup.mockReset(); rpc.mockReset(); fetchMock.mockReset();
  balanceReads = 0;
  balanceAnswers = [() => Promise.resolve(100000)];   // ₦1,000: not enough
  rpc.mockImplementation((name: string) => {
    if (name === 'ticket_fee_quote') return Promise.resolve({ data: { fee_model: 'v3_15_35', quantity: 1, unit_face_kobo: UNIT, face_kobo: UNIT, service_fee_kobo: FEE,
      discount_kobo: 0, total_kobo: UNIT + FEE, organizer_deduction_kobo: 17500, organizer_net_kobo: UNIT - 17500, vents_revenue_kobo: FEE + 17500, service_fee_bps: 150, organizer_deduction_bps: 350 }, error: null });
    if (String(name).startsWith('create_pending_purchase')) return Promise.resolve({ data: { payment_ref: 'vnt_order_1', amount_kobo: UNIT + FEE }, error: null });
    if (name === 'initiate_ticket_payment_attempt') return Promise.resolve({ data: { reference: 'vnt_attempt_1', amount_kobo: UNIT + FEE }, error: null });
    if (name === 'initiate_wallet_deposit') return Promise.resolve({ data: { reference: 'wdep_top', amountKobo: 412500 }, error: null });
    return Promise.resolve({ data: null, error: null });
  });
  vi.stubGlobal('fetch', fetchMock);
});
let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove(); container = null; root = null;
  vi.unstubAllGlobals();
});

const EVENT = { id: 'event-1', title: 'Test Event', image: '', price: 5000 } as unknown as Event;
const PAID: TicketType = { id: 'tt-1', name: 'Regular', price: 5000, description: '', available: 50 };
const USER = { id: 'user-1', email: 'buyer@example.com', full_name: 'Buyer Person' };
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
async function mount() {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(<CheckoutScreen event={EVENT} ticketType={PAID} quantity={1} currentUser={USER} onBack={() => {}} onSuccess={() => {}} />); });
  await act(async () => { await tick(); });
}
const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const buttons = () => Array.from(container!.querySelectorAll('button'));
const clickEl = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(); }); };
const payButton = () => buttons().find((b) => /^Pay ₦|Insufficient Balance — See Options/.test(b.textContent || ''))!;

describe('W9: one balance read, and a failed read is never ₦0', () => {
  it('reads the balance once on open (no second racing read)', async () => {
    await mount();
    expect(balanceReads).toBe(1);
    expect(rpc.mock.calls.filter((c) => c[0] === 'get_my_wallet')).toHaveLength(0);
  });
  it('a failed read shows "Balance unavailable · tap to retry", never "₦0 available"', async () => {
    balanceAnswers = [() => Promise.reject(new Error('boom'))];
    await mount();
    expect(q('pay-method-wallet')!.textContent).toMatch(/Balance unavailable · tap to retry/);
    expect(container!.textContent).not.toMatch(/₦0(\.00)? available|Insufficient \(₦0/);
  });
  it('tapping the wallet option retries the read and shows the real balance', async () => {
    balanceAnswers = [() => Promise.reject(new Error('boom')), () => Promise.resolve(900000)];
    await mount();
    await clickEl(q('pay-method-wallet'));
    expect(balanceReads).toBe(2);
    expect(q('pay-method-wallet')!.textContent).toMatch(/9,000(\.00)? available/);
  });
});

describe('W10: insufficient balance can be topped up in place', () => {
  it('Pay with too little opens the shortfall sheet with "Top up wallet", which opens the deposit sheet prefilled with the shortfall', async () => {
    await mount();
    await clickEl(q('pay-method-wallet'));
    await clickEl(payButton());
    expect(q('checkout-topup')).toBeTruthy();
    await clickEl(q('checkout-topup'));
    expect(q('deposit-sheet')).toBeTruthy();
    // ₦5,075 total − ₦1,000 balance = ₦4,075 shortfall.
    expect((q('deposit-amount') as HTMLInputElement).value).toBe('4075');
  });
  it('after a server-verified top-up the balance is read again and the shortfall is gone', async () => {
    balanceAnswers = [() => Promise.resolve(100000), () => Promise.resolve(600000)];
    await mount();
    await clickEl(q('pay-method-wallet'));
    await clickEl(payButton());
    await clickEl(q('checkout-topup'));
    await clickEl(q('deposit-continue'));
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'success' }) });
    const opts = popup.mock.calls[popup.mock.calls.length - 1][0];
    await act(async () => { opts.onSuccess(); await tick(); });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/webhook/paystack?action=verify-deposit');
    expect(balanceReads).toBe(2);
    expect(q('deposit-sheet')).toBeNull();
    expect(container!.textContent).not.toMatch(/Insufficient wallet balance/);
  });
  it('an unverified top-up (still processing) does not refresh as if paid and says it is processing', async () => {
    await mount();
    await clickEl(q('pay-method-wallet'));
    await clickEl(payButton());
    await clickEl(q('checkout-topup'));
    await clickEl(q('deposit-continue'));
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'pending' }) });
    const opts = popup.mock.calls[popup.mock.calls.length - 1][0];
    await act(async () => { opts.onSuccess(); await tick(); });
    expect(q('deposit-pending')).toBeTruthy();
    expect(q('deposit-sheet')).toBeTruthy();
    expect(balanceReads).toBe(1);
  });
  it('after a failed card payment, "Use a different method" shows the shortfall instead of switching to an unaffordable wallet payment', async () => {
    await mount();
    await clickEl(payButton());   // Paystack (default)
    const opts = popup.mock.calls[popup.mock.calls.length - 1][0];
    await act(async () => { opts.onError('Card declined'); await tick(); });
    await clickEl(buttons().find((b) => /Use a different method/.test(b.textContent || '')));
    expect(q('checkout-topup')).toBeTruthy();
  });
});
