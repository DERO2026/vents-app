import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

// Wallet batch static wiring (W3, W6, W7, W8, W9, W13): the structural
// guarantees that are cheapest to pin by reading the source.
const src = (p: string) => readFileSync(p, 'utf8');
const app = src('src/app/App.tsx');

describe('W3: every withdrawable-earnings screen settles before it reads', () => {
  it.each([
    'src/app/components/WalletScreen.tsx',
    'src/app/components/work/VentsEarningsScreen.tsx',
    'src/app/components/work/representativePanels.tsx',
  ])('%s calls settleMyEarnings()', (f) => { expect(src(f)).toMatch(/await settleMyEarnings\(\)/); });
  it('the wallet summary card does not read organizer_wallets itself (one source: the Earnings panel)', () => {
    const code = src('src/app/components/wallet/UnifiedWalletScreen.tsx').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/organizer_wallets/);
  });
});

describe('W6: payment return routing', () => {
  it('App routes the Paystack return by reference kind and only after the server answers', () => {
    expect(app).toMatch(/const kind = paymentReturnKind\(reference\)/);
    expect(app).toMatch(/paymentReturnMessage\(kind, 'success'\)/);
    // The return resolver never hard-codes the ticket message (a wallet deposit was told "your ticket is in Tix").
    const resolver = app.slice(app.indexOf('const kind = paymentReturnKind(reference)'), app.indexOf("paymentReturnMessage(kind, 'success')"));
    expect(resolver.length).toBeGreaterThan(0);
    expect(resolver).not.toMatch(/Your ticket is in Tix/);
    expect(resolver).toMatch(/kind === 'wallet_deposit'/);
  });
});

describe('W7: Back restores the wallet tab the user was on', () => {
  it('both wallet renders restore from memory and report tab changes', () => {
    expect(app.match(/initialTab=\{walletRestore\?\.screen === screen \? walletRestore\.tab :/g)).toHaveLength(2);
    expect(app.match(/onTabChange=\{\(t\) => \{ walletTabMemoryRef\.current\[screen\] = t; \}\}/g)).toHaveLength(2);
  });
});

describe('W8: customer entry points open the customer wallet', () => {
  it.each([
    ['src/app/components/SettingsScreen.tsx', /onNavigate\?\.\('customer-wallet'\)/],
    ['src/app/components/work/VentsEarningsScreen.tsx', /onNavigate\('customer-wallet'\)/],
    ['src/app/components/ProfileScreen.tsx', /screen: 'customer-wallet'/],
  ])('%s', (f, re) => { expect(src(f)).toMatch(re); });
  it('ReferralScreen and ticket confirmation go to customer-wallet', () => {
    expect(app).toMatch(/onGoToWallet=\{\(\) => navigateTo\('customer-wallet'\)\}/);
    expect(app).toMatch(/onViewWallet=\{\(\) => navigateTo\('customer-wallet'\)\}/);
  });
});

describe('W9: checkout reads the wallet balance through one guarded function', () => {
  it('no direct get_my_wallet read in CheckoutScreen', () => {
    expect(src('src/app/components/CheckoutScreen.tsx')).not.toMatch(/rpc\(['"]get_my_wallet['"]/);
  });
});

describe('W13: one deposit path', () => {
  it('depositToWallet is gone from the codebase', () => {
    const hits = execSync("git grep --untracked -lE '(function|const) depositToWallet|depositToWallet\\(' -- src api ':!*.test.*' || true", { encoding: 'utf8' }).trim();
    expect(hits).toBe('');
  });
  it('only lib/walletDeposit.ts calls the verify-deposit endpoint', () => {
    const hits = execSync("git grep --untracked -l \"apiUrl('/api/webhook/paystack?action=verify-deposit')\" -- src ':!*.test.*' || true", { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    expect(hits).toEqual(['src/lib/walletDeposit.ts']);
  });
});
