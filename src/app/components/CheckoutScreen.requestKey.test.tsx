import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { CheckoutScreen } from './CheckoutScreen';
import { __clearQuoteCache } from '../../lib/ticketQuote';
import type { Event, TicketType } from './types';

// DEF-013 end to end (client + a server model of 0267): a Wallet payment
// whose answer is lost, then the app is CLOSED and checkout opened again.
// The server model mirrors production: create_pending_purchase mints a new
// reference once the first order is paid; create_pending_purchase_once maps
// a request key to one reference and reports already_paid.

vi.mock('../../lib/paystack', () => ({ openPaystackPopup: () => {} }));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { checkoutStarted: () => {}, ticketPurchased: () => {} } }));
vi.mock('../../lib/haptics', () => ({ haptics: { medium: () => {}, light: () => {}, success: () => {} } }));
vi.mock('../../lib/operationalStatus', () => ({ friendlyOperationalError: (e: any) => String(e) }));
vi.mock('../../lib/apiBase', () => ({ apiUrl: (p: string) => p }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: () => {} } }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' } }));

const UNIT = 500000; const FEE = 7500;
let balance = 0; let debits = 0; let orders = 0;
const paid = new Set<string>();
const keys = new Map<string, string>();
let onceAvailable = true;
const walletPay = vi.fn(async (ref: string, lose = false) => {
  if (!paid.has(ref)) { paid.add(ref); balance -= UNIT + FEE; debits++; }
  return lose ? { status: 'unconfirmed' } : { status: 'success' };
});
let loseNextAnswer = false;
vi.mock('../../lib/userWallet', () => ({
  fetchMyWalletBalanceKobo: () => Promise.resolve(balance),
  payTicketWithWallet: (ref: string) => { const l = loseNextAnswer; loseNextAnswer = false; return walletPay(ref, l); },
}));
const rpc = vi.fn();
vi.mock('../../lib/supabase', () => ({ supabase: { rpc: (n: string, a: any) => rpc(n, a) }, getAuthToken: async () => 'tok' }));

const mint = () => { orders++; return `VNT-${orders}`; };
beforeEach(() => {
  __clearQuoteCache(); rpc.mockReset(); walletPay.mockClear(); localStorage.clear();
  balance = 10_000_000; debits = 0; orders = 0; paid.clear(); keys.clear(); onceAvailable = true; loseNextAnswer = false;
  rpc.mockImplementation((name: string, a: any) => {
    if (name === 'ticket_fee_quote') return Promise.resolve({ data: { fee_model: 'v3_15_35', quantity: 1, unit_face_kobo: UNIT, face_kobo: UNIT, service_fee_kobo: FEE,
      discount_kobo: 0, total_kobo: UNIT + FEE, organizer_deduction_kobo: 17500, organizer_net_kobo: UNIT - 17500, vents_revenue_kobo: FEE + 17500, service_fee_bps: 150, organizer_deduction_bps: 350 }, error: null });
    if (name === 'create_pending_purchase') return Promise.resolve({ data: { payment_ref: mint(), amount_kobo: UNIT + FEE }, error: null });
    if (name === 'create_pending_purchase_once') {
      if (!onceAvailable) return Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
      const ref = keys.get(a.p_request_key);
      if (ref && paid.has(ref)) return Promise.resolve({ data: { payment_ref: ref, already_paid: true, reused: true }, error: null });
      if (ref) return Promise.resolve({ data: { payment_ref: ref, amount_kobo: UNIT + FEE, reused: true }, error: null });
      const r = mint(); keys.set(a.p_request_key, r);
      return Promise.resolve({ data: { payment_ref: r, amount_kobo: UNIT + FEE, reused: false }, error: null });
    }
    return Promise.resolve({ data: null, error: null });
  });
});
let container: HTMLDivElement | null = null; let root: Root | null = null;
const unmount = () => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; };
afterEach(unmount);

const EVENT = { id: 'event-1', title: 'Test Event', image: '', price: 5000 } as unknown as Event;
const PAID: TicketType = { id: 'tt-1', name: 'Regular', price: 5000, description: '', available: 50 };
const USER = { id: 'user-1', email: 'buyer@example.com', full_name: 'Buyer Person' };
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const onSuccess = vi.fn();
async function openCheckout() {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(<CheckoutScreen event={EVENT} ticketType={PAID} quantity={1} currentUser={USER} onBack={() => {}} onSuccess={onSuccess} />); });
  await act(async () => { await tick(); });
  await click(container.querySelector('[data-testid="pay-method-wallet"]'));
}
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(); }); };
const pay = () => click(Array.from(container!.querySelectorAll('button')).find((b) => /^Pay ₦/.test(b.textContent || '')));

describe('DEF-013: leaving checkout and coming back never debits twice', () => {
  it('answer lost, app closed, checkout reopened: the paid order is shown, not bought again', async () => {
    onSuccess.mockReset();
    await openCheckout();
    loseNextAnswer = true;
    await pay();                                   // debit commits, answer lost
    expect(debits).toBe(1);
    expect(onSuccess).not.toHaveBeenCalled();
    unmount();                                     // app closed: in-memory state gone
    await openCheckout();                          // reopened later
    await pay();
    expect(debits).toBe(1);                        // never a second debit
    expect(balance).toBe(10_000_000 - (UNIT + FEE));
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][0].ticketId).toBe('VNT-1');
    expect(onSuccess.mock.calls[0][0].skipPaymentVerification).toBe(true);
  });
  it('the request key survives a restart and is forgotten after success', async () => {
    onSuccess.mockReset();
    await openCheckout(); loseNextAnswer = true; await pay(); unmount();
    await openCheckout(); await pay();
    const k = rpc.mock.calls.filter((c) => c[0] === 'create_pending_purchase_once').map((c) => c[1].p_request_key);
    expect(k.length).toBe(2); expect(k[0]).toBe(k[1]);
    expect(localStorage.getItem('vents.purchaseRequestKeys.v1')).toBe('{}');
  });
  it('the stored key never contains attendee names or email', async () => {
    await openCheckout(); loseNextAnswer = true; await pay();
    expect(localStorage.getItem('vents.purchaseRequestKeys.v1') || '').not.toMatch(/Buyer|buyer@example/);
  });
  it('a server without 0267 falls back to create_pending_purchase (today\'s behaviour)', async () => {
    onceAvailable = false; onSuccess.mockReset();
    await openCheckout(); await pay();
    expect(rpc.mock.calls.filter((c) => c[0] === 'create_pending_purchase')).toHaveLength(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
  it('an unrelated server error is shown, not silently retried through the old path', async () => {
    rpc.mockImplementation((name: string) => name === 'create_pending_purchase_once'
      ? Promise.resolve({ data: null, error: { code: 'P0001', message: 'purchases_disabled' } })
      : name === 'ticket_fee_quote' ? Promise.resolve({ data: { fee_model: 'v3_15_35', quantity: 1, unit_face_kobo: UNIT, face_kobo: UNIT, service_fee_kobo: FEE, discount_kobo: 0, total_kobo: UNIT + FEE, organizer_deduction_kobo: 17500, organizer_net_kobo: UNIT - 17500, vents_revenue_kobo: FEE + 17500, service_fee_bps: 150, organizer_deduction_bps: 350 }, error: null })
      : Promise.resolve({ data: null, error: null }));
    await openCheckout(); await pay();
    expect(rpc.mock.calls.filter((c) => c[0] === 'create_pending_purchase')).toHaveLength(0);
    expect(container!.textContent).toMatch(/purchases_disabled/);
  });
});
