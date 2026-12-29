import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { CheckoutScreen } from './CheckoutScreen';
import { __clearQuoteCache } from '../../lib/ticketQuote';
import type { Event, TicketType } from './types';

// DEF-013: after a Wallet payment whose outcome is unknown (timeout / no
// answer), Pay must re-check the SAME reference. create_pending_purchase only
// reuses a reference while the purchase is still 'pending'; if the first debit
// committed, a new purchase would get a new reference and debit the Wallet again.

vi.mock('../../lib/paystack', () => ({ openPaystackPopup: () => {} }));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { checkoutStarted: () => {}, ticketPurchased: () => {} } }));
vi.mock('../../lib/haptics', () => ({ haptics: { medium: () => {}, light: () => {}, success: () => {} } }));
vi.mock('../../lib/operationalStatus', () => ({ friendlyOperationalError: (e: any) => String(e) }));
vi.mock('../../lib/apiBase', () => ({ apiUrl: (p: string) => p }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: () => {} } }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' } }));

const walletPay = vi.fn();
vi.mock('../../lib/userWallet', () => ({
  fetchMyWalletBalanceKobo: () => Promise.resolve(10_000_000),
  payTicketWithWallet: (ref: string) => walletPay(ref),
}));
const rpc = vi.fn();
vi.mock('../../lib/supabase', () => ({ supabase: { rpc: (n: string, a: any) => rpc(n, a) }, getAuthToken: async () => 'tok' }));

const UNIT = 500000; const FEE = 7500;
let orders = 0;
beforeEach(() => {
  __clearQuoteCache(); rpc.mockReset(); walletPay.mockReset(); orders = 0;
  rpc.mockImplementation((name: string) => {
    if (name === 'ticket_fee_quote') return Promise.resolve({ data: { fee_model: 'v3_15_35', quantity: 1, unit_face_kobo: UNIT, face_kobo: UNIT, service_fee_kobo: FEE,
      discount_kobo: 0, total_kobo: UNIT + FEE, organizer_deduction_kobo: 17500, organizer_net_kobo: UNIT - 17500, vents_revenue_kobo: FEE + 17500, service_fee_bps: 150, organizer_deduction_bps: 350 }, error: null });
    // The server mints a NEW reference each time (the first purchase is no longer 'pending').
    if (String(name).startsWith('create_pending_purchase')) { orders++; return Promise.resolve({ data: { payment_ref: `vnt_order_${orders}`, amount_kobo: UNIT + FEE }, error: null }); }
    return Promise.resolve({ data: null, error: null });
  });
});
let container: HTMLDivElement | null = null; let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; });

const EVENT = { id: 'event-1', title: 'Test Event', image: '', price: 5000 } as unknown as Event;
const PAID: TicketType = { id: 'tt-1', name: 'Regular', price: 5000, description: '', available: 50 };
const USER = { id: 'user-1', email: 'buyer@example.com', full_name: 'Buyer Person' };
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const onSuccess = vi.fn();
async function mount() {
  onSuccess.mockReset();
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(<CheckoutScreen event={EVENT} ticketType={PAID} quantity={1} currentUser={USER} onBack={() => {}} onSuccess={onSuccess} />); });
  await act(async () => { await tick(); });
}
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(); }); };
const pay = () => Array.from(container!.querySelectorAll('button')).find((b) => /^Pay ₦/.test(b.textContent || ''))!;
const chooseWallet = () => click(container!.querySelector('[data-testid="pay-method-wallet"]'));
const creates = () => rpc.mock.calls.filter((c) => String(c[0]).startsWith('create_pending_purchase')).length;

describe('DEF-013: an unconfirmed Wallet payment is re-checked, never re-bought', () => {
  it('second tap re-confirms the SAME reference and does not create a new purchase', async () => {
    walletPay.mockResolvedValueOnce({ status: 'unconfirmed', error: "We couldn't confirm your Wallet payment yet." })
             .mockResolvedValueOnce({ status: 'success' });
    await mount(); await chooseWallet();
    await click(pay());
    expect(container!.textContent).toMatch(/couldn't confirm your Wallet payment/);
    expect(onSuccess).not.toHaveBeenCalled();
    await click(pay());
    expect(creates()).toBe(1);
    expect(walletPay.mock.calls.map((c) => c[0])).toEqual(['vnt_order_1', 'vnt_order_1']);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][0].ticketId).toBe('vnt_order_1');
  });
  it('while unconfirmed, switching to Paystack does not start a second purchase', async () => {
    walletPay.mockResolvedValueOnce({ status: 'unconfirmed' });
    await mount(); await chooseWallet();
    await click(pay());
    await click(container!.querySelector('[data-testid="pay-method-paystack"]'));
    await click(pay());
    expect(creates()).toBe(1);
    expect(container!.textContent).toMatch(/could not be confirmed yet/);
  });
  it('a definite server error clears the pin: the next tap starts normally', async () => {
    walletPay.mockResolvedValueOnce({ status: 'error', error: 'Event is not live' })
             .mockResolvedValueOnce({ status: 'success' });
    await mount(); await chooseWallet();
    await click(pay());
    expect(container!.textContent).toMatch(/Event is not live/);
    await click(pay());
    expect(creates()).toBe(2);
    expect(walletPay.mock.calls.map((c) => c[0])).toEqual(['vnt_order_1', 'vnt_order_2']);
  });
  it('first-time success is unchanged: one purchase, one confirm', async () => {
    walletPay.mockResolvedValueOnce({ status: 'success' });
    await mount(); await chooseWallet();
    await click(pay());
    expect(creates()).toBe(1); expect(walletPay).toHaveBeenCalledTimes(1); expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});
