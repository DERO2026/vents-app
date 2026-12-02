import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// One wallet: every entry point lands on the same unified screen; the old
// separate customer wallet screen is gone; ?pay= only pre-fills Send Money.
const root = join(__dirname, '..', '..');
const app = readFileSync(join(root, 'src', 'app', 'App.tsx'), 'utf8');
const m15 = readFileSync(join(root, 'supabase', 'migrations', '0215_wallet_transfers.sql'), 'utf8');

describe('wallet entry points', () => {
  it("both 'wallet' and 'customer-wallet' render UnifiedWalletScreen; the old screens are not rendered", () => {
    expect(app).toMatch(/\(screen === 'wallet' \|\| screen === 'customer-wallet'\) && \(\s*<UnifiedWalletScreen/);
    expect(app).not.toMatch(/<CustomerWalletScreen/);
    expect(app).not.toMatch(/<WalletScreen /);
    expect(existsSync(join(root, 'src', 'app', 'components', 'CustomerWalletScreen.tsx'))).toBe(false);
  });
  it("'wallet' opens Earnings only for people who earn; everyone else gets Wallet Balance", () => {
    // A tab restored on Back (W7) comes first; otherwise the entry point's default.
    expect(app).toMatch(/initialTab=\{walletRestore\?\.screen === screen \? walletRestore\.tab : screen === 'wallet' && \(\s*!!currentUser\?\.isOrganizer \|\| currentUser\?\.is_service_provider === true \|\|\s*currentUser\?\.role === 'admin' \|\| currentUser\?\.role === 'sub-admin'\s*\) \? 'earnings' : 'balance'\}/);
  });
  it("'earnings-wallet' always opens the Earnings tab, for anyone (a representative need not be an organizer)", () => {
    const block = app.slice(app.indexOf("{screen === 'earnings-wallet' && ("), app.indexOf('{/* ── VENTS WORK (hub)'));
    expect(block).toMatch(/^\{screen === 'earnings-wallet' && \(\s*<UnifiedWalletScreen/);
    expect(block).toMatch(/initialTab=\{walletRestore\?\.screen === screen \? walletRestore\.tab : 'earnings'\}/);
    expect(block).not.toMatch(/isOrganizer|is_service_provider|role ===/);   // no role decides the tab
    expect(block).toMatch(/onBack=\{goBack\}/);
    // Navigation only: gated exactly like 'wallet' (not at all in the client;
    // balance, PIN, bank and two-admin payout rules live on the server).
    const perms = readFileSync(join(root, 'src', 'lib', 'permissions.ts'), 'utf8');
    expect(perms).not.toMatch(/'earnings-wallet'|'wallet':/);
  });
  it("every VENTS Work earnings link opens 'earnings-wallet'; organizer screens keep 'wallet'", () => {
    const work = (f: string) => readFileSync(join(root, 'src', 'app', 'components', 'work', f), 'utf8');
    for (const f of ['VentsEarningsScreen.tsx', 'RepresentativeDashboardScreen.tsx', 'VentsWorkScreen.tsx', 'representativePanels.tsx']) {
      expect(work(f), f).not.toContain("onNavigate('wallet')");
      expect(work(f), f).toContain("onNavigate('earnings-wallet')");
    }
    const org = readFileSync(join(root, 'src', 'app', 'components', 'OrganizerDashboard.tsx'), 'utf8');
    expect(org).toContain("onNavigate('wallet')");
  });
  it('wallet notifications open the wallet', () => {
    expect(app).toMatch(/if \(data\.screen === 'customer-wallet'\) \{[\s\S]{0,400}setScreenStack\(\[\]\); setScreen\('customer-wallet'\); return;/);
  });
  it('a transfer notification opens its receipt (reference handed over in sessionStorage only)', () => {
    expect(app).toMatch(/data\.type === 'wallet_transfer' && data\.reference\) \{\s*try \{ sessionStorage\.setItem\(WALLET_RECEIPT_STORAGE_KEY, data\.reference\)/);
  });
  it('a confirmed ticket payment never routes to the money wallet (organizers would land on Earnings)', () => {
    expect(app).not.toMatch(/Your ticket is in Wallet/);
    expect(app).toMatch(/Your ticket is in Tix\.'\);\s*setScreenStack\(\[\]\);\s*setScreen\('my-tickets'\)/);
  });
  it('?pay= is validated, stripped from the URL and only stored for the Send Money sheet', () => {
    expect(app).toMatch(/const payTo = usernameFromPayParam\(params\.get\(PAY_PARAM\)\)/);
    expect(app).toMatch(/sessionStorage\.setItem\(PAY_TO_STORAGE_KEY, payTo\)/);
    expect(app).not.toMatch(/transfer_wallet_funds/);
  });
});

describe('0215 boundaries (static)', () => {
  it('transfers start disabled and only the VENTS Admin can enable them', () => {
    expect(m15).toMatch(/ADD COLUMN IF NOT EXISTS disable_wallet_transfers boolean NOT NULL DEFAULT true/);
    expect(m15).toMatch(/admin_set_wallet_transfers_enabled[\s\S]*?IF NOT public\.is_root\(\) THEN RAISE EXCEPTION/);
  });
  it('touches only the spendable wallet: never earnings, VENTS Cents or withdrawals', () => {
    const code = m15.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(code).not.toMatch(/organizer_wallets|organizer_transactions|organizer_withdrawal_requests|vents_wallets|vc_transactions|earnings_holds/);
  });
  it('the PIN is checked with the existing counted check, and never by a raise that would roll the count back', () => {
    expect(m15).toMatch(/v_check := public\.withdrawal_pin_check\(v_uid, p_pin\);\s*IF NOT COALESCE\(\(v_check->>'ok'\)::boolean, false\) THEN\s*RETURN/);
  });
  it('both wallets are locked in a fixed order before any balance moves', () => {
    const lock = m15.indexOf('ORDER BY user_id FOR UPDATE');
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(m15.indexOf('UPDATE public.user_wallets SET balance_kobo = balance_kobo - p_amount_kobo'));
  });
});
