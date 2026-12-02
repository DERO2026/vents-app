import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { WalletScreen } from './WalletScreen';

// Wallet batch W2 / W3 / W12: the Earnings panel never shows ₦0 for a balance
// it could not read, offers a retry, reports the ONE withdrawable figure
// (after settlement) to the wallet's summary card, and reloads when asked.

let walletReads = 0;
let walletResults: { data: any; error: any }[] = [];
let settleResult: { data: any; error: any } = { data: { released_kobo: 0, recovered_kobo: 0 }, error: null };
function makeQuery(result: () => { data: any; error: any }) {
  const chain: any = {
    select: () => chain, eq: () => chain, in: () => chain, order: () => chain, range: () => chain, is: () => chain,
    maybeSingle: () => Promise.resolve(result()),
    then: (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject),
  };
  return chain;
}
vi.mock('../../lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      if (table === 'organizer_wallets') return makeQuery(() => { walletReads++; return walletResults.length > 1 ? walletResults.shift()! : walletResults[0]; });
      return makeQuery(() => ({ data: [], error: null }));
    },
    rpc: (name: string) => {
      if (name === 'settle_my_earnings') return Promise.resolve(settleResult);
      if (name === 'is_email_verified') return Promise.resolve({ data: true, error: null });
      if (name === 'get_earnings_holds') return Promise.resolve({ data: [], error: null });
      return Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'missing ' + name } });
    },
  },
  getAuthToken: vi.fn(async () => 'token'),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' } }));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { withdrawalRequested: vi.fn() } }));
vi.mock('../../lib/apiBase', () => ({ apiUrl: (p: string) => p }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));

const organizer = { id: 'org-1', email: 'o@example.test', full_name: 'Org', role: 'user', isOrganizer: true };
let container: HTMLDivElement | null = null;
let root: Root | null = null;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
async function render(props: any = {}) {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(<WalletScreen currentUser={organizer} onBack={() => {}} embedded {...props} />); await flush(); });
  await act(async () => { await flush(); });
}
const OK = (kobo: number) => ({ data: { balance_kobo: kobo, total_earned_kobo: kobo, pending_kobo: 0, on_hold_kobo: 0 }, error: null });

beforeEach(() => {
  walletReads = 0;
  walletResults = [OK(250000)];
  settleResult = { data: { released_kobo: 0, recovered_kobo: 0 }, error: null };
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove(); container = null; root = null;
});

describe('Earnings balance: never ₦0 when it could not be read (W12)', () => {
  it('a failed read shows Unavailable with a retry, not ₦0, and Withdraw is disabled', async () => {
    walletResults = [{ data: null, error: { message: 'boom' } }];
    await render();
    expect(q('earnings-balance-unavailable')).toBeTruthy();
    expect(q('earnings-balance-amount')).toBeNull();
    expect(container!.textContent).not.toMatch(/₦0\b/);
    const withdraw = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('Withdraw')) as HTMLButtonElement;
    expect(withdraw.disabled).toBe(true);
    expect(container!.textContent).not.toMatch(/Pull to retry/);
  });

  it('Retry reads again and shows the real balance', async () => {
    walletResults = [{ data: null, error: { message: 'boom' } }, OK(250000)];
    await render();
    await act(async () => { q('earnings-balance-retry')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); await flush(); });
    expect(q('earnings-balance-unavailable')).toBeNull();
    expect(q('earnings-balance-amount')!.textContent).toMatch(/2,500/);
  });
});

describe('one withdrawable figure for the wallet summary card (W2/W3)', () => {
  it('reports the balance it shows, and an error (not 0) when it cannot read it', async () => {
    const reports: any[] = [];
    walletResults = [{ data: null, error: { message: 'boom' } }];
    await render({ onEarningsChange: (s: any) => reports.push(s) });
    expect(reports[reports.length - 1]).toEqual({ kind: 'error' });
    expect(reports.some((r) => r.kind === 'ok')).toBe(false);
  });

  it('after settlement moves matured holds, the reported figure is the settled balance', async () => {
    const reports: any[] = [];
    settleResult = { data: { released_kobo: 100000, recovered_kobo: 0 }, error: null };
    walletResults = [OK(250000), OK(350000)];
    await render({ onEarningsChange: (s: any) => reports.push(s) });
    expect(reports[reports.length - 1]).toEqual({ kind: 'ok', kobo: 350000 });
    expect(q('earnings-balance-amount')!.textContent).toMatch(/3,500/);
  });

  it('reloads when the wallet asks (refreshSignal), e.g. on app resume', async () => {
    await render({ refreshSignal: 0 });
    const before = walletReads;
    await act(async () => { root!.render(<WalletScreen currentUser={organizer} onBack={() => {}} embedded refreshSignal={1} />); await flush(); });
    await act(async () => { await flush(); });
    expect(walletReads).toBeGreaterThan(before);
  });
});
