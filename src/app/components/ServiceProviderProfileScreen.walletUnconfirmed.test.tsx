import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { ServiceProviderProfileScreen } from './ServiceProviderProfileScreen';
import type { ServiceProvider, ProviderService } from './types';

// DEF-013 for service bookings: a Wallet payment whose answer is lost is
// re-checked by the SAME booking reference -- even after the app is closed --
// never booked and debited again.
// (Mocks below shared with the re-entrancy test.)
// Regression tests for audit issue #3: handleBookAndPay relied only on the
// `booking` React state to guard against re-entrancy, which doesn't become
// true until the next render -- a rapid mobile double-tap could invoke it
// twice before that commits. Fixed with a synchronous `bookingRef`, the same
// pattern CheckoutScreen.tsx already uses (`payingRef`) for ticket purchase.

const createServiceBooking = vi.fn();
const verifyServiceBookingPayment = vi.fn();
const logServiceMarketplaceEvent = vi.fn();
vi.mock('../../lib/serviceBookings', () => ({
  createServiceBooking: (...args: any[]) => createServiceBooking(...args),
  verifyServiceBookingPayment: (...args: any[]) => verifyServiceBookingPayment(...args),
  logServiceMarketplaceEvent: (...args: any[]) => logServiceMarketplaceEvent(...args),
  fetchProviderReviews: vi.fn(async () => []),
}));

const payServiceBookingWithWallet = vi.fn();
const fetchMyWalletBalanceKobo = vi.fn(async () => 100_000_00); // plenty
vi.mock('../../lib/userWallet', () => ({
  fetchMyWalletBalanceKobo: () => fetchMyWalletBalanceKobo(),
  payServiceBookingWithWallet: (...args: any[]) => payServiceBookingWithWallet(...args),
}));

vi.mock('../../lib/paystack', () => ({ openPaystackPopup: vi.fn() }));
vi.mock('../../lib/serviceProviders', () => ({
  // The screen now always refetches on mount rather than trusting the
  // initialProvider snapshot forever (see the "stale cached provider
  // data" fix), so this must resolve the same provider, not null.
  fetchServiceProviderById: vi.fn(async () => ({
    id: 'prov-1',
    userId: 'owner-1',
    businessName: 'Glow Studio',
    category: 'Photography',
    country: 'NG',
    photoUrls: [],
    servicesOffered: [],
    offersHomeService: false,
    offersDelivery: false,
    offersSameDay: false,
    status: 'approved',
    createdAt: '',
    updatedAt: '',
  })),
  withProviderRatings: vi.fn(async (rows: any[]) => rows),
}));
vi.mock('../../lib/serviceProviderCategories', () => ({
  fetchServiceProviderCategories: vi.fn(async () => []),
}));

const service: ProviderService = {
  id: 'svc-1',
  providerId: 'prov-1',
  name: 'Photography',
  price: 50000,
  currency: 'NGN',
  isActive: true,
  createdAt: '',
  updatedAt: '',
};
vi.mock('../../lib/providerServices', () => ({
  fetchActiveServicesForProvider: vi.fn(async () => [service]),
}));

const provider: ServiceProvider = {
  id: 'prov-1',
  userId: 'owner-1',
  businessName: 'Glow Studio',
  category: 'Photography',
  country: 'NG',
  photoUrls: [],
  servicesOffered: [],
  offersHomeService: false,
  offersDelivery: false,
  offersSameDay: false,
  status: 'approved' as ServiceProvider['status'],
  createdAt: '',
  updatedAt: '',
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  container = null;
  root = null;
  createServiceBooking.mockReset();
  verifyServiceBookingPayment.mockReset();
  payServiceBookingWithWallet.mockReset();
  localStorage.clear();
});

async function renderScreen() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ServiceProviderProfileScreen
        providerId="prov-1"
        initialProvider={provider}
        onBack={() => {}}
        currentUserId="user-1"
        currentUserEmail="user@example.com"
      />
    );
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function selectServiceAndWalletMethod() {
  // Select the one listed service (toggles it into the booking cart) by
  // clicking its name <p> -- the click bubbles up to the card div's
  // onClick, same as a real tap anywhere on the card.
  const serviceName = Array.from(container!.querySelectorAll('p')).find((p) => p.textContent === 'Photography');
  act(() => { serviceName!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

  // Switch to VENTS Wallet so the flow resolves without a Paystack popup.
  const walletButton = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('VENTS Wallet'));
  act(() => { walletButton!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

function getBookButton() {
  return Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Book & Pay') || b.textContent === 'Processing…')!;
}


const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const tapBook = async () => { await act(async () => { getBookButton().dispatchEvent(new MouseEvent('click', { bubbles: true })); await flush(); }); };
const closeApp = () => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; };

describe('DEF-013: service booking Wallet payment with a lost answer', () => {
  it('after an unconfirmed payment and an app restart, the next tap re-checks the same booking and never books again', async () => {
    await renderScreen(); await selectServiceAndWalletMethod();
    createServiceBooking.mockResolvedValueOnce({ paymentRef: 'ref-1', bookingId: 'b-1', totalKobo: 5250000 });
    payServiceBookingWithWallet.mockResolvedValueOnce({ status: 'unconfirmed', error: "We couldn't confirm your Wallet payment yet." });
    await tapBook();
    expect(container!.textContent).toMatch(/couldn't confirm your Wallet payment/);
    closeApp();
    await renderScreen(); await selectServiceAndWalletMethod();
    payServiceBookingWithWallet.mockResolvedValueOnce({ status: 'success' });   // server: already_paid
    await tapBook();
    expect(createServiceBooking).toHaveBeenCalledTimes(1);
    expect(payServiceBookingWithWallet.mock.calls.map((c) => c[0])).toEqual(['ref-1', 'ref-1']);
    expect(localStorage.getItem('vents.unconfirmedWalletPins.v1')).toBe('{}');
  });
  it('while a payment is unconfirmed, switching to Paystack does not start a new booking', async () => {
    await renderScreen(); await selectServiceAndWalletMethod();
    createServiceBooking.mockResolvedValueOnce({ paymentRef: 'ref-2', bookingId: 'b-2', totalKobo: 5250000 });
    payServiceBookingWithWallet.mockResolvedValueOnce({ status: 'unconfirmed' });
    await tapBook();
    const paystack = Array.from(container!.querySelectorAll('button')).find((b) => /Paystack|Card/i.test(b.textContent || ''));
    if (paystack) await act(async () => { paystack.dispatchEvent(new MouseEvent('click', { bubbles: true })); await flush(); });
    await tapBook();
    expect(createServiceBooking).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toMatch(/could not be confirmed yet/);
  });
  it('a definite failure leaves nothing pinned: the next tap books normally', async () => {
    await renderScreen(); await selectServiceAndWalletMethod();
    createServiceBooking.mockResolvedValueOnce({ paymentRef: 'ref-3', bookingId: 'b-3', totalKobo: 5250000 });
    payServiceBookingWithWallet.mockResolvedValueOnce({ status: 'insufficient_balance' });
    await tapBook();
    createServiceBooking.mockResolvedValueOnce({ paymentRef: 'ref-4', bookingId: 'b-4', totalKobo: 5250000 });
    payServiceBookingWithWallet.mockResolvedValueOnce({ status: 'success' });
    await tapBook();
    expect(createServiceBooking).toHaveBeenCalledTimes(2);
    expect(payServiceBookingWithWallet.mock.calls.map((c) => c[0])).toEqual(['ref-3', 'ref-4']);
  });
});
