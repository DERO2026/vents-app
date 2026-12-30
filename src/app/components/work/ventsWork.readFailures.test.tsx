import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import type { ReactElement } from 'react';
import { VentsWorkScreen } from './VentsWorkScreen';
import { VentsEarningsScreen } from './VentsEarningsScreen';

// WORK-01/02/04: a failed read is shown as unknown (with a retry), never as
// a real "Start" / "Join" / ₦0 / nothing. Three controls (organizer account,
// 0201 not applied, genuine non-representative) pass on main by design.

const fromMock = vi.fn();
const rpcMock = vi.fn();
vi.mock('../../../lib/supabase', () => ({
  supabase: {
    from: (...args: any[]) => fromMock(...args),
    rpc: (...args: any[]) => rpcMock(...args),
  },
}));
const getVcBalanceMock = vi.fn();
vi.mock('../../../lib/vcBalanceCache', () => ({ getVcBalance: (...a: any[]) => getVcBalanceMock(...a) }));
vi.mock('../SettingsScreen', () => ({ CACVerificationScreen: () => <div data-testid="cac-screen" /> }));

const ERR = { code: '08006', message: 'network error' };
function chain(result: any) {
  const failed = result && result.__error;
  const data = failed ? null : result;
  const error = failed ? result.__error : null;
  const obj: any = {
    select: () => obj, eq: () => obj, order: () => obj, limit: () => obj, in: () => obj, is: () => obj,
    maybeSingle: () => Promise.resolve({ data: Array.isArray(data) ? data[0] ?? null : data, error }),
    then: (resolve: any, reject: any) => Promise.resolve({ data, error }).then(resolve, reject),
  };
  return obj;
}

let tables: Record<string, any>;
let rpcs: Record<string, any>;
const tableReads: string[] = [];

beforeEach(() => {
  tableReads.length = 0;
  tables = {
    organizer_requests: null, service_provider_requests: null, service_providers: null, recruiters: null,
    organizer_wallets: null, organizer_withdrawal_requests: [], recruiter_partnerships: [], earnings_recoveries: [],
  };
  rpcs = {
    vc_tier_and_multiplier_for_user: { data: [{ tier: 'silver', lifetime_earned: 4900 }], error: null },
    get_my_referral_confirmations: { data: [], error: null },
    get_my_wallet: { data: [{ balance_kobo: 320000 }], error: null },
    get_my_representative_performance: { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } },
    get_earnings_holds: { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } },
    settle_my_earnings: { data: null, error: null },
  };
  getVcBalanceMock.mockResolvedValue({ spendable: 1250 });
  fromMock.mockImplementation((t: string) => {
    if (!(t in tables)) throw new Error(`unexpected table ${t}`);
    tableReads.push(t);
    return chain(tables[t]);
  });
  rpcMock.mockImplementation((name: string) => Promise.resolve(rpcs[name] ?? { data: null, error: { message: `missing ${name}` } }));
});

let container: HTMLDivElement;
let root: Root;
async function render(el: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container); root.render(el); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}
afterEach(() => { act(() => root.unmount()); container.remove(); });
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const user = { id: 'u1', role: 'user', isOrganizer: false, is_service_provider: false, is_verified: false };
const hub = (onNavigate = vi.fn()) => <VentsWorkScreen currentUser={user} onBack={() => {}} onNavigate={onNavigate} onOpenCreatorStudio={() => {}} />;

describe('VENTS Work hub: failed status reads', () => {
  it('a failed representative read is not shown as "Join", and tapping reads it again instead of opening the join screen', async () => {
    tables.recruiters = { __error: ERR };
    const onNavigate = vi.fn();
    await render(hub(onNavigate));
    const row = byTestId('work-role-representative')!;
    expect(row.textContent).not.toContain('Join');
    expect(row.textContent).toContain('Check again');
    tables.recruiters = { status: 'active', created_at: '2026-10-01T00:00:00Z' };
    const before = tableReads.filter((t) => t === 'recruiters').length;
    await click(row);
    expect(onNavigate).not.toHaveBeenCalledWith('representatives');
    expect(tableReads.filter((t) => t === 'recruiters').length).toBe(before + 1);
    expect(byTestId('work-role-representative')!.textContent).toContain('Active');
  });

  it('a failed provider application read is not shown as "Start" (no second application offered)', async () => {
    tables.service_provider_requests = { __error: ERR };
    await render(hub());
    expect(byTestId('work-role-provider')!.textContent).not.toContain('Start');
    expect(byTestId('work-role-provider')!.textContent).toContain('Check again');
  });

  it('an organizer account is decided by the account, so a failed application read does not matter', async () => {
    tables.organizer_requests = { __error: ERR };
    await render(<VentsWorkScreen currentUser={{ ...user, isOrganizer: true }} onBack={() => {}} onNavigate={() => {}} onOpenCreatorStudio={() => {}} />);
    expect(byTestId('work-role-organizer')!.textContent).toContain('Active');
  });

  it('a failed read of referrals awaiting the organizer is reported with a retry', async () => {
    rpcs.get_my_referral_confirmations = { data: null, error: ERR };
    await render(hub());
    expect(byTestId('work-confirmations-error')?.textContent).toContain("Couldn't check for referrals");
    rpcs.get_my_referral_confirmations = { data: [{ id: 'c1', status: 'pending_organizer', representative_name: 'Ada', event_title: 'Gala' }], error: null };
    await click(byTestId('work-confirmations-retry')!);
    expect(byTestId('work-confirmations-error')).toBeNull();
    expect(byTestId('work-confirmations')?.textContent).toContain('Ada says they referred you');
  });

  it('without the rewards backend (0201 not applied) there is nothing to report', async () => {
    rpcs.get_my_referral_confirmations = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
    await render(hub());
    expect(byTestId('work-confirmations-error')).toBeNull();
  });
});

describe('VENTS Earn: failed reads', () => {
  it('pending payout shows "—", not ₦0 "None requested", when withdrawal requests cannot be read', async () => {
    tables.organizer_wallets = { balance_kobo: 500000 };
    tables.organizer_withdrawal_requests = { __error: ERR };
    await render(<VentsEarningsScreen currentUser={{ id: 'u1' }} onBack={() => {}} onNavigate={() => {}} />);
    const tile = byTestId('earn-tile-pending')!;
    expect(tile.textContent).not.toContain('₦0');
    expect(tile.textContent).not.toContain('None requested');
    expect(tile.textContent).toContain('—');
    expect(tile.textContent).toContain('Could not load payouts');
  });

  it('representative tile is unknown, not "Not joined", when neither rewards nor the representative record can be read', async () => {
    tables.organizer_wallets = { balance_kobo: 0 };
    tables.recruiters = { __error: ERR };
    rpcs.get_my_representative_performance = { data: null, error: ERR };
    await render(<VentsEarningsScreen currentUser={{ id: 'u1' }} onBack={() => {}} onNavigate={() => {}} />);
    const tile = byTestId('earn-tile-rep')!;
    expect(tile.textContent).not.toContain('Not joined');
    expect(tile.textContent).toContain('Could not load rewards');
  });

  it('a person who is genuinely not a representative still sees "Not joined"', async () => {
    tables.organizer_wallets = { balance_kobo: 0 };
    await render(<VentsEarningsScreen currentUser={{ id: 'u1' }} onBack={() => {}} onNavigate={() => {}} />);
    expect(byTestId('earn-tile-rep')!.textContent).toContain('Not joined');
    expect(byTestId('earn-tile-pending')!.textContent).toContain('None requested');
  });
});

describe('Become an Organizer (WORK-05)', () => {
  it('tells the app once organizer tools are on, so the account (and the hub row) update without a restart', async () => {
    rpcs.set_signup_role = { data: null, error: null };
    const onBecameOrganizer = vi.fn();
    await render(<VentsWorkScreen currentUser={user} onBack={() => {}} onNavigate={() => {}} onOpenCreatorStudio={() => {}}
      openOrganizerApplicationSignal={1} onBecameOrganizer={onBecameOrganizer} />);
    await click(byTestId('org-sheet-become-organizer')!);
    expect(rpcMock).toHaveBeenCalledWith('set_signup_role', { p_role: 'organizer' });
    expect(onBecameOrganizer).toHaveBeenCalledTimes(1);
  });

  it('a refused request does not report success', async () => {
    rpcs.set_signup_role = { data: null, error: { message: 'Staff accounts cannot turn on organizer tools here.' } };
    const onBecameOrganizer = vi.fn();
    await render(<VentsWorkScreen currentUser={user} onBack={() => {}} onNavigate={() => {}} onOpenCreatorStudio={() => {}}
      openOrganizerApplicationSignal={1} onBecameOrganizer={onBecameOrganizer} />);
    await click(byTestId('org-sheet-become-organizer')!);
    expect(onBecameOrganizer).not.toHaveBeenCalled();
    expect(container.ownerDocument.body.textContent).toContain('Staff accounts cannot turn on organizer tools here.');
  });
});
