import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';

// The one VENTS Wallet: two real tabs in one screen (Wallet Balance /
// Earnings), separate balances never mixed, Send / Receive only when the
// server says transfers are on, a truthful history, and Send Money that
// cannot send twice.

const rpcCalls: { name: string; params: any }[] = [];
let rpcResult: Record<string, (p: any) => any> = {};
let rpcGate: Promise<void> | null = null;

let earningsRow: any = { balance_kobo: 990000 };
// The summary card's Earnings figure comes from the embedded Earnings panel
// (one source, after settlement). The mock reports what the real panel would.
let earningsFails = false;
vi.mock('../../../lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: table === 'organizer_wallets' ? earningsRow : null, error: null }) };
      return q;
    },
    rpc: async (name: string, params: any) => {
      rpcCalls.push({ name, params });
      if (rpcGate && name === 'transfer_wallet_funds') await rpcGate;
      const f = rpcResult[name];
      return f ? f(params) : { data: null, error: null };
    },
  },
  getAuthToken: async () => 'tok',
}));
vi.mock('../../../lib/apiBase', () => ({ apiUrl: (p: string) => p }));
vi.mock('../../../lib/paystack', () => ({ openPaystackPopup: vi.fn() }));
vi.mock('../../../lib/sentry', () => ({ Sentry: { captureException: () => {} } }));
vi.mock('../../../lib/vcBalanceCache', () => ({ getVcBalance: async () => ({ spendable: 1234, expired_this_call: 0 }) }));
vi.mock('../WalletScreen', async () => {
  const React = await import('react');
  return { WalletScreen: (p: any) => {
    React.useEffect(() => {
      p.onEarningsChange?.(earningsFails ? { kind: 'error' } : { kind: 'ok', kobo: Number(earningsRow?.balance_kobo ?? 0) });
    }, [p.refreshSignal]); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="earnings-body" data-refresh={p.refreshSignal}>EARNINGS {p.embedded ? 'embedded' : 'full'}</div>;
  } };
});
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,QR' } }));

import { UnifiedWalletScreen } from './UnifiedWalletScreen';
import walletSource from './UnifiedWalletScreen.tsx?raw';

const user = { id: 'u1', email: 'a@example.test', full_name: 'Ada', role: 'user', username: 'ada' };
const statusOn = { enabled: true, username: 'ada', sent_today_kobo: 0, sent_today_count: 0, remaining_today_kobo: 50000000, account_ok: true, account_old_enough: true,
  email_verified: true, has_pin: true, pin_locked: false, pin_paused_until: null,
  policy: { min_kobo: 10000, max_kobo: 20000000, daily_kobo: 50000000, daily_count: 20, min_account_age_hours: 24, note_max_length: 140 } };
const row = (id: string, type: string, amount: number, extra: any = {}) => ({ id, type, amount_kobo: amount, description: null, reference_id: `ref-${id}`, metadata: {}, created_at: '2026-11-10T10:00:00Z', ...extra });
const ROWS = [
  row('d', 'deposit', 500000),
  row('s', 'spend', 104000, { reference_id: 'VNT-1' }),
  row('b', 'spend', 200000, { reference_id: 'BKG-1' }),
  row('r', 'refund', 104000),
  row('v', 'vc_conversion', 100000),
  row('i', 'transfer_in', 250000, { reference_id: 'VTIN', metadata: { counterparty_username: 'bola', note: 'Dinner' } }),
  row('o', 'transfer_out', 50000, { reference_id: 'VTOUT', metadata: { counterparty_username: 'chi' } }),
];

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = async (el: Element | null) => { expect(el).toBeTruthy(); await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); await flush(); }); };
const type = async (el: HTMLElement | null, value: string) => {
  expect(el).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(el, value); el!.dispatchEvent(new Event('input', { bubbles: true })); await flush(); });
};
async function render(props: any = {}) {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(<UnifiedWalletScreen currentUser={user} onBack={() => {}} {...props} />); await flush(); });
  await act(async () => { await flush(); });
}

beforeEach(() => {
  rpcCalls.length = 0; rpcGate = null; earningsFails = false; earningsRow = { balance_kobo: 990000 };
  rpcResult = {
    get_my_wallet: () => ({ data: [{ balance_kobo: 750000 }], error: null }),
    get_my_wallet_transactions: () => ({ data: ROWS, error: null }),
    get_my_wallet_transfer_status: () => ({ data: statusOn, error: null }),
    get_my_wallet_transfer: () => ({ data: { reference: 'VTIN', status: 'completed', amount_kobo: 250000, note: 'Dinner', created_at: '2026-11-10T10:00:00Z', direction: 'in', sender: { username: 'bola', name: 'Bola' }, recipient: { username: 'ada', name: 'Ada' } }, error: null }),
    find_wallet_transfer_recipient: () => ({ data: { ok: true, recipient: { id: 'u2', username: 'bola', name: 'Bola', avatar_url: null, is_verified: true } }, error: null }),
    transfer_wallet_funds: (p: any) => ({ data: { ok: true, replayed: false, transfer_id: 't1', reference: 'VT123', amount_kobo: p.p_amount_kobo, balance_kobo: 750000 - p.p_amount_kobo }, error: null }),
  };
  try { sessionStorage.clear(); } catch { /* */ }
});
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; });

describe('two tabs in one screen', () => {
  it('both tabs are always visible; Wallet Balance is active by default and clearly selected', async () => {
    await render();
    expect(q('wallet-tab-balance')!.getAttribute('aria-selected')).toBe('true');
    expect(q('wallet-tab-earnings')!.getAttribute('aria-selected')).toBe('false');
    expect(q('wallet-panel-balance')!.hidden).toBe(false);
    expect(q('wallet-panel-earnings')!.hidden).toBe(true);
  });

  it('switching tabs never navigates away or reloads: both panels stay mounted', async () => {
    await render();
    const loads = rpcCalls.filter((c) => c.name === 'get_my_wallet').length;
    await click(q('wallet-tab-earnings'));
    expect(q('wallet-tab-earnings')!.getAttribute('aria-selected')).toBe('true');
    expect(q('wallet-panel-earnings')!.hidden).toBe(false);
    expect(q('earnings-body')!.textContent).toBe('EARNINGS embedded');
    expect(q('wallet-panel-balance')!.hidden).toBe(true);
    expect(q('wallet-balance-amount')).toBeTruthy(); // still mounted, state kept
    await click(q('wallet-tab-balance'));
    expect(rpcCalls.filter((c) => c.name === 'get_my_wallet').length).toBe(loads);
    expect(q('unified-wallet')).toBeTruthy();
  });

  it('opens on Earnings when asked (organizer entry points), and arrow keys switch tabs', async () => {
    await render({ initialTab: 'earnings' });
    expect(q('wallet-panel-earnings')!.hidden).toBe(false);
    await act(async () => { q('wallet-tab-earnings')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); await flush(); });
    expect(q('wallet-tab-balance')!.getAttribute('aria-selected')).toBe('true');
  });

  it("a representative who is not an organizer, provider or admin lands on Earnings from 'earnings-wallet'", async () => {
    // App.tsx renders 'earnings-wallet' with initialTab="earnings" for anyone
    // (src/lib/unifiedWalletWiring.security.test.ts pins that wiring).
    await render({ currentUser: { ...user, isOrganizer: false, is_service_provider: false, role: 'user' }, initialTab: 'earnings' });
    expect(q('wallet-tab-earnings')!.getAttribute('aria-selected')).toBe('true');
    expect(q('wallet-panel-earnings')!.hidden).toBe(false);
    expect(q('earnings-body')!.textContent).toBe('EARNINGS embedded');   // the withdrawal screen itself
    expect(q('wallet-panel-balance')!.hidden).toBe(true);
  });

  it('touch targets are at least 44px', async () => {
    await render();
    for (const id of ['wallet-tab-balance', 'wallet-tab-earnings']) expect(parseInt(q(id)!.style.minHeight)).toBeGreaterThanOrEqual(44);
  });
});

describe('Wallet Balance', () => {
  it('mockup layout: title, Unified pill, two separate balance cards with Spendable / Withdrawable', async () => {
    await render();
    expect(q('wallet-card')!.textContent).toMatch(/^VENTS WalletUnified/);
    expect(q('wallet-balance-card')!.textContent).toMatch(/Wallet Balance₦7,500Spendable/);
    expect(q('wallet-earnings-card')!.textContent).toMatch(/Earnings₦9,900Withdrawable/);
    expect(q('wallet-tab-balance')!.textContent).toBe('Wallet');
    expect(q('wallet-tab-earnings')!.textContent).toBe('Earnings');
    // the two balances are never added together anywhere
    expect(container!.textContent).not.toMatch(/₦17,400/);
  });

  it('tapping the Earnings card switches to the Earnings tab (same screen)', async () => {
    await render();
    await click(q('wallet-earnings-card'));
    expect(q('wallet-tab-earnings')!.getAttribute('aria-selected')).toBe('true');
    expect(q('wallet-balance-card')).toBeTruthy();
  });

  it('someone with no earnings sees ₦0 withdrawable', async () => {
    earningsRow = null;
    await render();
    expect(q('wallet-earnings-amount')!.textContent).toBe('₦0');
    earningsRow = { balance_kobo: 990000 };
  });

  it('shows only the spendable balance, explains it, and keeps VENTS Cents separate', async () => {
    await render();
    expect(q('wallet-balance-amount')!.textContent).toBe('₦7,500');
    expect(q('wallet-balance-card')!.textContent).toMatch(/spend on VENTS tickets and services/);
    expect(q('wallet-balance-card')!.textContent).toMatch(/can't be withdrawn/);
    expect(q('wallet-vc-card')!.textContent).toMatch(/1,234 VC/);
    expect(q('wallet-vc-card')!.textContent).toMatch(/not naira/);
    expect(q('wallet-vc-card')!.textContent).toMatch(/can't be withdrawn or sent/);
  });

  it('Deposit, Send and Receive are always shown; Send and Receive only work when the server says transfers are on', async () => {
    rpcResult.get_my_wallet_transfer_status = () => ({ data: { ...statusOn, enabled: false }, error: null });
    await render();
    for (const id of ['wallet-deposit', 'wallet-send', 'wallet-receive']) expect(q(id)).toBeTruthy();
    expect(q('wallet-send')!.dataset.unavailable).toBe('true');
    expect(q('wallet-receive')!.dataset.unavailable).toBe('true');
    act(() => root!.unmount()); container!.remove(); container = null; root = null;
    rpcResult.get_my_wallet_transfer_status = () => ({ data: statusOn, error: null });
    await render();
    expect(q('wallet-send')!.dataset.unavailable).toBe('false');
    expect(q('wallet-receive')!.dataset.unavailable).toBe('false');
    expect(q('wallet-transfers-note')).toBeNull();
  });

  it('history: every type has the right label, sign and colour; VC conversions are money in', async () => {
    await render();
    const amt = (id: string) => q(`wallet-txn-amount-${id}`)!.textContent;
    expect(amt('d')).toBe('+₦5,000');
    expect(amt('s')).toBe('−₦1,040');
    expect(amt('r')).toBe('+₦1,040');
    expect(amt('v')).toBe('+₦1,000');
    expect(amt('i')).toBe('+₦2,500');
    expect(amt('o')).toBe('−₦500');
  });

  it('history rows: title and subtitle like the mockup; date and status are in the accessible label and the receipt', async () => {
    await render();
    expect(q('wallet-txn-i')!.textContent).toMatch(/^Money receivedFrom @bola/);
    expect(q('wallet-txn-o')!.textContent).toMatch(/^Money sentTo @chi/);
    expect(q('wallet-txn-s')!.textContent).toMatch(/^Ticket purchaseWallet payment/);
    expect(q('wallet-txn-b')!.textContent).toMatch(/^Service bookingWallet payment/);
    expect(q('wallet-txn-d')!.textContent).toMatch(/^DepositAdded via Paystack/);
    expect(q('wallet-txn-v')!.textContent).toMatch(/^VENTS Cents convertedAdded from VENTS Cents/);
    expect(q('wallet-txn-i')!.getAttribute('aria-label')).toMatch(/plus ₦2,500, .*2026.*completed/);
  });

  it('kobo are never rounded away', async () => {
    rpcResult.get_my_wallet = () => ({ data: [{ balance_kobo: 119050050 }], error: null });
    await render();
    expect(q('wallet-balance-amount')!.textContent).toBe('₦1,190,500.50');
  });

  it('a transfer receipt shows status, reference, counterparty and note from the server', async () => {
    await render();
    await click(q('wallet-txn-i'));
    expect(rpcCalls.find((c) => c.name === 'get_my_wallet_transfer')!.params).toEqual({ p_reference: 'VTIN' });
    expect(q('wallet-receipt-status')!.textContent).toMatch(/Completed/);
    expect(q('wallet-receipt-ref')!.textContent).toMatch(/VTIN/);
    expect(q('wallet-receipt-counterparty')!.textContent).toMatch(/Bola \(@bola\)/);
    expect(q('wallet-receipt-body')!.textContent).toMatch(/Dinner/);
  });

  it('older transactions load by offset without duplicates', async () => {
    const page = Array.from({ length: 50 }, (_, i) => row(`p${i}`, 'deposit', 100));
    rpcResult.get_my_wallet_transactions = (p: any) => ({ data: p.p_offset === 0 ? page : [row('older', 'spend', 100)], error: null });
    await render();
    await click(q('wallet-load-more'));
    expect(rpcCalls.filter((c) => c.name === 'get_my_wallet_transactions').pop()!.params).toEqual({ p_limit: 50, p_offset: 50 });
    expect(q('wallet-txn-older')).toBeTruthy();
    expect(q('wallet-load-more')).toBeNull();
  });

  it('a load failure is shown with a retry, not as an empty wallet', async () => {
    rpcResult.get_my_wallet = () => ({ data: null, error: { message: 'boom' } });
    await render();
    expect(q('wallet-load-error')).toBeTruthy();
    expect(q('wallet-empty')).toBeNull();
  });
});

describe('Send Money', () => {
  async function toReview() {
    await render();
    await click(q('wallet-send'));
    await type(q('send-username'), '@Bola');
    await act(async () => { (q('send-username')!.closest('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush(); });
    expect(rpcCalls.find((c) => c.name === 'find_wallet_transfer_recipient')!.params).toEqual({ p_username: 'bola' });
    expect(q('send-recipient')!.textContent).toMatch(/Bola.*@bola/);
    await click(q('send-next'));
    await type(q('send-amount'), '1,500');
    await type(q('send-note'), 'Tickets');
    await click(q('send-review'));
  }

  it('review shows the recipient, amount and source before the PIN', async () => {
    await toReview();
    expect(q('send-review-amount')!.textContent).toBe('₦1,500.00');
    expect(q('send-review-to')!.textContent).toMatch(/Bola.*@bola/);
    expect(q('send-money-sheet')!.textContent).toMatch(/cannot be reversed/);
  });

  it('confirm sends once with an idempotency key, even on a double click, then shows the receipt', async () => {
    await toReview();
    await type(q('send-pin'), '7391');
    let release!: () => void;
    rpcGate = new Promise<void>((r) => { release = r; });
    const btn = q('send-confirm')!;
    await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); await flush(); });
    release();
    await act(async () => { await flush(); });
    const sends = rpcCalls.filter((c) => c.name === 'transfer_wallet_funds');
    expect(sends).toHaveLength(1);
    expect(sends[0].params).toMatchObject({ p_recipient_id: 'u2', p_amount_kobo: 150000, p_note: 'Tickets', p_pin: '7391' });
    expect(sends[0].params.p_idempotency_key).toMatch(/^[A-Za-z0-9_-]{16,100}$/);
    expect(q('send-done-ref')!.textContent).toMatch(/VT123/);
  });

  it('a wrong PIN is explained and the retry reuses the same key (cannot send twice)', async () => {
    rpcResult.transfer_wallet_funds = () => ({ data: { ok: false, code: 'wrong_pin', attempts_left: 4, message: 'Wrong PIN. 4 attempts left' }, error: null });
    await toReview();
    await type(q('send-pin'), '0000');
    await click(q('send-confirm'));
    expect(q('send-error')!.textContent).toMatch(/4 attempts left/);
    expect((q('send-pin') as HTMLInputElement).value).toBe('');
    await type(q('send-pin'), '7391');
    await click(q('send-confirm'));
    const keys = rpcCalls.filter((c) => c.name === 'transfer_wallet_funds').map((c) => c.params.p_idempotency_key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a network failure keeps the key, so a retry is safe', async () => {
    let n = 0;
    rpcResult.transfer_wallet_funds = (p: any) => { n++; if (n === 1) throw new Error('Failed to fetch'); return { data: { ok: true, replayed: true, reference: 'VT123', amount_kobo: p.p_amount_kobo }, error: null }; };
    await toReview();
    await type(q('send-pin'), '7391');
    await click(q('send-confirm'));
    expect(q('send-error')!.textContent).toMatch(/cannot send twice/);
    await type(q('send-pin'), '7391');
    await click(q('send-confirm'));
    const keys = rpcCalls.filter((c) => c.name === 'transfer_wallet_funds').map((c) => c.params.p_idempotency_key);
    expect(keys[0]).toBe(keys[1]);
    expect(q('send-done')!.textContent).toMatch(/already gone through/);
  });

  it('insufficient funds is refused before the PIN and explained by the server after', async () => {
    await render();
    await click(q('wallet-send'));
    await type(q('send-username'), 'bola');
    await act(async () => { (q('send-username')!.closest('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush(); });
    await click(q('send-next'));
    await type(q('send-amount'), '9000');
    expect(q('send-amount-problem')!.textContent).toMatch(/More than your VENTS Wallet balance/);
    expect((q('send-review') as HTMLButtonElement).disabled).toBe(true);
  });

  it('an unknown username is explained; nothing can be sent', async () => {
    rpcResult.find_wallet_transfer_recipient = () => ({ data: { ok: false, code: 'not_found', message: 'No VENTS user has that username' }, error: null });
    await render();
    await click(q('wallet-send'));
    await type(q('send-username'), 'nobody');
    await act(async () => { (q('send-username')!.closest('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush(); });
    expect(q('send-lookup-error')!.textContent).toMatch(/No VENTS user/);
    expect((q('send-next') as HTMLButtonElement).disabled).toBe(true);
  });

  it('without a PIN the user creates one in the flow (existing PIN function), then confirms', async () => {
    rpcResult.get_my_wallet_transfer_status = () => ({ data: { ...statusOn, has_pin: false }, error: null });
    rpcResult.set_my_withdrawal_pin = () => ({ data: { has_pin: true }, error: null });
    await toReview();
    expect(q('send-create-pin')).toBeTruthy();
    await type(q('send-new-pin'), '1111');
    await type(q('send-new-pin2'), '1111');
    await click(q('send-create-pin-submit'));
    expect(rpcCalls.some((c) => c.name === 'set_my_withdrawal_pin')).toBe(false); // weak PIN refused client-side
    await type(q('send-new-pin'), '7391');
    await type(q('send-new-pin2'), '7391');
    await click(q('send-create-pin-submit'));
    expect(rpcCalls.find((c) => c.name === 'set_my_withdrawal_pin')!.params).toEqual({ p_pin: '7391', p_pin_confirm: '7391' });
    expect(q('send-pin')).toBeTruthy();
  });

  it('a ?pay=<username> link opens Send Money with that user looked up', async () => {
    sessionStorage.setItem('vents_pay_to', 'bola');
    await render();
    expect(q('send-money-sheet')).toBeTruthy();
    expect(q('send-recipient')!.textContent).toMatch(/@bola/);
    expect(sessionStorage.getItem('vents_pay_to')).toBeNull();
  });
});

describe('Receive Money', () => {
  it('shows the username and a QR code that opens Send Money to it', async () => {
    await render();
    await click(q('wallet-receive'));
    expect(q('receive-username')!.textContent).toBe('@ada');
    expect((q('receive-qr') as HTMLImageElement).src).toMatch(/^data:image\/png/);
  });
  it('without a username it says how to get one', async () => {
    rpcResult.get_my_wallet_transfer_status = () => ({ data: { ...statusOn, username: null }, error: null });
    await act(async () => {});
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
    await act(async () => { root!.render(<UnifiedWalletScreen currentUser={{ ...user, username: null }} onBack={() => {}} />); await flush(); });
    await act(async () => { await flush(); });
    await click(q('wallet-receive'));
    expect(q('receive-no-username')).toBeTruthy();
  });
});

// Regression: the Wallet/Earnings switch moved while scrolling and on tab
// switch (it was sticky inside a padded scroller), and Send / Receive were
// silently missing whenever transfers were unavailable.
describe('one stable screen (layout regressions)', () => {
  it('one scroll container for the whole wallet; nothing inside it is sticky or fixed, and it has no top padding', async () => {
    await render();
    const sc = q('wallet-scroll')!;
    expect(sc.style.overflowY).toBe('auto');
    expect(sc.style.paddingTop).toBe('0px');
    const positioned = [...sc.querySelectorAll<HTMLElement>('*')].filter((el) => ['sticky', 'fixed'].includes(el.style.position));
    expect(positioned).toEqual([]);
    const innerScrollers = [...sc.querySelectorAll<HTMLElement>('*')].filter((el) => ['auto', 'scroll'].includes(el.style.overflowY) || ['auto', 'scroll'].includes(el.style.overflow));
    expect(innerScrollers).toEqual([]);
    expect(q('wallet-tabs')!.style.position).toBe('');
    // jsdom drops env() values, so this rule is checked in the source: the safe area pads the root, never the scroller.
    expect(walletSource).toMatch(/data-testid="unified-wallet"[^>]*paddingTop: 'env\(safe-area-inset-top\)'/);
    expect(walletSource).not.toMatch(/data-testid="wallet-scroll"[\s\S]{0,300}safe-area-inset-top/);
    expect(walletSource).not.toMatch(/position: 'sticky'/);
  });

  it('switching tabs never moves the page, in either direction', async () => {
    await render();
    const sc = q('wallet-scroll')!;
    sc.scrollTop = 240;
    await click(q('wallet-tab-earnings'));
    expect(sc.scrollTop).toBe(240);
    await click(q('wallet-tab-balance'));
    expect(sc.scrollTop).toBe(240);
    await click(q('wallet-earnings-card'));               // the balance cards switch tabs too
    expect(q('wallet-panel-earnings')!.hidden).toBe(false);
    expect(sc.scrollTop).toBe(240);
  });

  it('each panel is at least one viewport below the switch, so a short tab cannot make the browser pull the page up', async () => {
    const ch = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const oh = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return (this as HTMLElement).dataset.testid === 'wallet-scroll' ? 800 : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return (this as HTMLElement).dataset.testid === 'wallet-tabs' ? 72 : 0; } });
    try {
      await render();
      expect(q('wallet-panel-balance')!.style.minHeight).toBe('728px');
      expect(q('wallet-panel-earnings')!.style.minHeight).toBe('728px');
    } finally {
      if (ch) Object.defineProperty(HTMLElement.prototype, 'clientHeight', ch);
      if (oh) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', oh);
    }
  });

  it('the three actions share one row with identical sizing', async () => {
    await render();
    expect(q('wallet-actions')!.style.gridTemplateColumns).toBe('repeat(3, minmax(0, 1fr))');
    const sizes = ['wallet-deposit', 'wallet-send', 'wallet-receive'].map((id) => `${q(id)!.style.minHeight}|${q(id)!.style.fontSize}`);
    expect(new Set(sizes).size).toBe(1);
    expect(parseInt(q('wallet-send')!.style.minHeight)).toBeGreaterThanOrEqual(44);
  });
});

describe('Send / Receive availability is explained, never silently hidden', () => {
  const NOT_DEPLOYED = () => ({ data: null, error: { message: 'Could not find the function public.get_my_wallet_transfer_status without parameters in the schema cache', code: 'PGRST202' } });
  const cases: [string, () => any, RegExp][] = [
    ['not_deployed', NOT_DEPLOYED, /isn't live yet/],
    ['disabled', () => ({ data: { ...statusOn, enabled: false }, error: null }), /paused by VENTS/],
    ['error', () => ({ data: null, error: { message: 'permission denied', code: '42501' } }), /couldn't check/],
  ];
  for (const [kind, status, text] of cases) {
    it(`${kind}: Send and Receive stay visible, the reason is on screen, tapping shows it, and nothing is sent`, async () => {
      rpcResult.get_my_wallet_transfer_status = status;
      await render();
      expect(q('wallet-transfers-note')!.dataset.reason).toBe(kind);
      expect(q('wallet-transfers-note')!.textContent).toMatch(text);
      expect(q('wallet-send')!.getAttribute('aria-label')).toBe('Send, not available right now');
      expect(q('wallet-send')!.hasAttribute('disabled')).toBe(false);
      await click(q('wallet-send'));
      expect(q('send-money-sheet')).toBeNull();
      expect(q('transfers-unavailable-reason')!.textContent).toMatch(text);
      expect(q('transfers-unavailable-staff')).toBeNull();            // technical detail is staff-only
      expect(q('transfers-unavailable-sheet')!.textContent).toMatch(/Balance is unchanged/);
      await click(q('transfers-unavailable-sheet')!.querySelector('button:last-of-type'));
      await click(q('wallet-receive'));
      expect(q('receive-money-sheet')).toBeNull();
      expect(q('transfers-unavailable-sheet')).toBeTruthy();
      expect(rpcCalls.some((c) => ['find_wallet_transfer_recipient', 'transfer_wallet_funds'].includes(c.name))).toBe(false);
    });
  }

  it('staff also see the technical reason (migration missing vs kill switch)', async () => {
    rpcResult.get_my_wallet_transfer_status = NOT_DEPLOYED;
    await render({ currentUser: { ...user, role: 'admin' } });
    await click(q('wallet-send'));
    expect(q('transfers-unavailable-staff')!.textContent).toMatch(/0215.*not applied/);
    act(() => root!.unmount()); container!.remove(); container = null; root = null;
    rpcResult.get_my_wallet_transfer_status = () => ({ data: { ...statusOn, enabled: false }, error: null });
    await render({ currentUser: { ...user, role: 'admin' } });
    await click(q('wallet-send'));
    expect(q('transfers-unavailable-staff')!.textContent).toMatch(/kill switch is on/);
  });

  it('a failed status check can be retried from the wallet', async () => {
    let calls = 0;
    rpcResult.get_my_wallet_transfer_status = () => (++calls === 1 ? { data: null, error: { message: 'timeout', code: '57014' } } : { data: statusOn, error: null });
    await render();
    expect(q('wallet-transfers-note')!.dataset.reason).toBe('error');
    await click(q('wallet-transfers-retry'));
    await act(async () => { await flush(); });
    expect(q('wallet-transfers-note')).toBeNull();
    expect(q('wallet-send')!.dataset.unavailable).toBe('false');
  });

  it('a payment link opened while transfers are unavailable says so (with the payee) instead of doing nothing', async () => {
    rpcResult.get_my_wallet_transfer_status = NOT_DEPLOYED;
    sessionStorage.setItem('vents_pay_to', 'bola');
    await render();
    expect(q('transfers-unavailable-sheet')).toBeTruthy();
    expect(q('transfers-unavailable-payee')!.textContent).toMatch(/@bola/);
    expect(q('send-money-sheet')).toBeNull();
  });

  it('a payment link opens Send Money with the recipient looked up when transfers are on', async () => {
    sessionStorage.setItem('vents_pay_to', 'bola');
    await render();
    expect(q('send-money-sheet')).toBeTruthy();
    expect(rpcCalls.find((c) => c.name === 'find_wallet_transfer_recipient')!.params).toEqual({ p_username: 'bola' });
  });

  it('a payment link opened while the wallet is ALREADY on screen: App re-keys it, and the remount opens Send Money', async () => {
    await render();                                            // wallet already open, no link yet
    expect(q('send-money-sheet')).toBeNull();
    sessionStorage.setItem('vents_pay_to', 'chi');             // App's openPayLink (native appUrlOpen)
    // App renders <UnifiedWalletScreen key={`${screen}:${walletLinkNonce}`}>; the nonce bump remounts it.
    await act(async () => { root!.render(<UnifiedWalletScreen key="customer-wallet:1" currentUser={user} onBack={() => {}} />); await flush(); });
    await act(async () => { await flush(); });
    expect(q('send-money-sheet')).toBeTruthy();
    expect(rpcCalls.filter((c) => c.name === 'find_wallet_transfer_recipient').map((c) => c.params)).toEqual([{ p_username: 'chi' }]);
  });

  it('a "Money received" notification opens that transfer\'s receipt', async () => {
    sessionStorage.setItem('vents_wallet_receipt', 'VTIN');
    await render();
    await act(async () => { await flush(); });
    expect(q('wallet-receipt')).toBeTruthy();
    expect(q('wallet-receipt-ref')!.textContent).toMatch(/VTIN/);
    expect(q('wallet-panel-balance')!.hidden).toBe(false);
  });

  it('Send is blocked up front, with the reason, when the account cannot send (email not verified)', async () => {
    rpcResult.get_my_wallet_transfer_status = () => ({ data: { ...statusOn, email_verified: false }, error: null });
    await render();
    await click(q('wallet-send'));
    expect(q('send-blocked')!.textContent).toMatch(/Verify your email/);
    expect(q('send-money-sheet')!.querySelector('input')).toBeNull();
  });
});

describe('hide balances (global, device-level)', () => {
  const KEY = 'vents:balance-privacy:hidden';
  afterEach(() => { try { localStorage.removeItem(KEY); } catch { /* */ } });

  it('when hidden is saved, the first render masks Wallet Balance, Earnings and VENTS Cents (no flash)', async () => {
    localStorage.setItem(KEY, '1');
    await render();
    expect(q('wallet-balance-amount')!.textContent).toBe('₦••••••');
    expect(q('wallet-earnings-amount')!.textContent).not.toMatch(/\d/);
    expect(container!.textContent).not.toContain('7,500');
    expect(q('balance-visibility-toggle')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('the eye reveals and hides; transaction amounts stay visible either way', async () => {
    await render();
    expect(q('wallet-balance-amount')!.textContent).toBe('₦7,500');
    const txnText = () => Array.from(container!.querySelectorAll('[data-testid^="wallet-txn-"]')).map((e) => e.textContent).join(' ');
    const before = txnText();
    await click(q('balance-visibility-toggle'));
    expect(q('wallet-balance-amount')!.textContent).toBe('₦••••••');
    expect(localStorage.getItem(KEY)).toBe('1');
    expect(txnText()).toBe(before); // purchases/transfers remain identifiable
    await click(q('balance-visibility-toggle'));
    expect(q('wallet-balance-amount')!.textContent).toBe('₦7,500');
  });

  it('tapping the eye does not switch tabs or open the balance card', async () => {
    await render();
    await click(q('wallet-tab-earnings'));
    await click(q('balance-visibility-toggle'));
    expect(q('wallet-tab-earnings')!.getAttribute('aria-selected')).toBe('true');
  });
});
