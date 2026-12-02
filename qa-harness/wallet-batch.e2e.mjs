// Wallet batch end-to-end check, in a real browser against the REAL App.tsx
// and CheckoutScreen (fixture-backed fakeSupabase.ts: no network, no
// Production, no writes, no payments), at phone (390) and desktop (1280)
// widths. ?walletFail=1 makes the balance reads fail.
//
// Usage: node qa-harness/wallet-batch.e2e.mjs [screenshotDir]
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';

let chromium;
try { ({ chromium } = await import('playwright')); } catch { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); }

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.argv[2] || null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let server = null;
async function up() { try { return (await fetch('http://localhost:5199/full-app/')).ok; } catch { return false; } }
if (!(await up())) {
  server = spawn('npx', ['vite', '--config', 'qa-harness/vite.harness.config.ts', '--port', '5199', '--strictPort'], { cwd: ROOT, stdio: 'ignore', detached: true });
  for (let i = 0; i < 60 && !(await up()); i++) await new Promise((r) => setTimeout(r, 500));
  if (!(await up())) { console.error('harness server did not start'); process.exit(2); }
}

let fails = 0, passes = 0;
const check = (label, ok, detail = '') => { if (ok) { passes++; console.log(`PASS: ${label}`); } else { fails++; console.error(`FAIL: ${label} ${detail}`); } };
const browser = await chromium.launch();
const VIEWPORTS = { mobile: { width: 390, height: 844 }, desktop: { width: 1280, height: 900 } };
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };

async function app(vp, extra = '') {
  const page = await browser.newPage({ viewport: VIEWPORTS[vp], deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:5199/full-app/?screen=full-app${extra}`, { waitUntil: 'load', timeout: 30000 });
  await page.getByText('You', { exact: true }).last().click();
  await page.getByTestId('profile-vents-work-card').waitFor({ timeout: 15000 });
  return { page, errors };
}
async function openCustomerWallet(page) {
  await page.getByText('Wallet', { exact: true }).first().click();
  await page.getByTestId('unified-wallet').waitFor({ timeout: 15000 });
  await page.waitForTimeout(600);
}
const selected = (page, t) => page.getByTestId(`wallet-tab-${t}`).getAttribute('aria-selected');

for (const vp of Object.keys(VIEWPORTS)) {
  // 1. Healthy reads: real figures, three separate balances, never summed.
  {
    const { page, errors } = await app(vp);
    await openCustomerWallet(page);
    const bal = await page.getByTestId('wallet-balance-amount').innerText();
    check(`[${vp}] W1 Wallet Balance shows the real figure (₦3,200)`, /3,200/.test(bal), bal);
    const earn = await page.getByTestId('wallet-earnings-amount').innerText();
    check(`[${vp}] W2 Earnings card shows a figure from the Earnings panel`, /₦/.test(earn) && !/Unavailable/.test(earn), earn);
    check(`[${vp}] Balance tab is selected for the customer wallet (W8)`, (await selected(page, 'balance')) === 'true');
    const vcText = await page.getByTestId('wallet-vc-card').innerText();
    check(`[${vp}] VENTS Cents shown separately (1,250 VC)`, /1,250/.test(vcText), vcText);
    await shot(page, `${vp}-wallet-balance`);
    await page.getByTestId('wallet-deposit').click();
    await page.getByTestId('deposit-sheet').waitFor({ timeout: 5000 });
    const box = await page.getByTestId('deposit-sheet').boundingBox();
    check(`[${vp}] deposit sheet opens and fits the viewport`, !!box && box.width <= VIEWPORTS[vp].width + 1, JSON.stringify(box));
    await shot(page, `${vp}-deposit-sheet`);
    check(`[${vp}] healthy wallet: no page errors`, errors.length === 0, errors.join('; '));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    check(`[${vp}] no horizontal page scroll`, !overflow);
    await page.close();
  }

  // 2. Failed reads: Unavailable everywhere, never ₦0 / 0 VC, Withdraw disabled.
  {
    const { page, errors } = await app(vp, '&walletFail=1');
    await openCustomerWallet(page);
    check(`[${vp}] W1 failed balance read shows Unavailable`, await page.getByTestId('wallet-balance-unavailable').isVisible());
    check(`[${vp}] W1 ... and no ₦ figure on the Balance card`, !/₦/.test(await page.getByTestId('wallet-balance-amount').innerText()));
    check(`[${vp}] W2 failed earnings read shows Unavailable on the summary card`, await page.getByTestId('wallet-earnings-unavailable').isVisible());
    check(`[${vp}] W11 failed VENTS Cents read says unavailable, not 0 VC`, (await page.getByTestId('wallet-vc-unavailable').count()) === 1 && !/\b0 VC/.test(await page.getByTestId('wallet-vc-card').innerText()));
    await shot(page, `${vp}-wallet-balance-failed`);
    await page.getByTestId('wallet-tab-earnings').click();
    await page.getByTestId('earnings-balance-unavailable').waitFor({ timeout: 5000 });
    check(`[${vp}] W12 Earnings tab shows Unavailable with Retry`, await page.getByTestId('earnings-balance-retry').isVisible());
    const withdraw = page.getByTestId('wallet-panel-earnings').getByRole('button', { name: /^Withdraw/ }).first();
    check(`[${vp}] W12 Withdraw is disabled while the balance is unknown`, await withdraw.isDisabled());
    check(`[${vp}] W12 no "₦0" anywhere on the Earnings panel`, !/₦0(?![\d,])/.test(await page.getByTestId('wallet-panel-earnings').innerText()));
    await shot(page, `${vp}-earnings-failed`);
    check(`[${vp}] failed wallet: no page errors`, errors.length === 0, errors.join('; '));
    await page.close();
  }

  // 3. W7: organizer opens the Earnings wallet, picks Balance, leaves via VENTS Cents, presses Back.
  {
    const { page, errors } = await app(vp);
    await page.getByTestId('profile-vents-work-card').click();
    await page.getByTestId('shortcut-wallet').click();
    await page.getByTestId('unified-wallet').waitFor({ timeout: 15000 });
    check(`[${vp}] organizer earnings shortcut opens Earnings`, (await selected(page, 'earnings')) === 'true');
    await page.getByTestId('wallet-tab-balance').click();
    await page.getByTestId('wallet-vc-open').click();
    await page.getByTestId('unified-wallet').waitFor({ state: 'detached', timeout: 10000 });
    // ReferralScreen's Back is an unlabelled icon button: the first button on the screen.
    await page.locator('button:visible').first().click();
    await page.getByTestId('unified-wallet').waitFor({ timeout: 10000 });
    await page.waitForTimeout(400);
    check(`[${vp}] W7 Back restores the Balance tab the user had chosen (not the Earnings default)`, (await selected(page, 'balance')) === 'true');
    check(`[${vp}] W7 path: no page errors`, errors.length === 0, errors.join('; '));
    await page.close();
  }

  // 4. Checkout W9 / W10.
  {
    const page = await browser.newPage({ viewport: VIEWPORTS[vp], deviceScaleFactor: 2 });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('http://localhost:5199/?screen=checkout&walletFail=1', { waitUntil: 'load', timeout: 30000 });
    await page.getByTestId('pay-method-wallet').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const w = await page.getByTestId('pay-method-wallet').innerText();
    check(`[${vp}] W9 checkout: failed balance read says "Balance unavailable · tap to retry", not ₦0`, /Balance unavailable · tap to retry/.test(w) && !/₦0(?![\d,])/.test(w), w);
    await shot(page, `${vp}-checkout-balance-failed`);
    await page.close();

    const p2 = await browser.newPage({ viewport: VIEWPORTS[vp], deviceScaleFactor: 2 });
    p2.on('pageerror', (e) => errors.push(e.message));
    await p2.goto('http://localhost:5199/?screen=checkout', { waitUntil: 'load', timeout: 30000 });
    await p2.getByTestId('pay-method-wallet').waitFor({ timeout: 15000 });
    await p2.waitForTimeout(500);
    await p2.getByTestId('pay-method-wallet').click();
    await p2.getByRole('button', { name: /Insufficient Balance — See Options/ }).click();
    await p2.getByTestId('checkout-topup').waitFor({ timeout: 5000 });
    await shot(p2, `${vp}-checkout-insufficient`);
    await p2.getByTestId('checkout-topup').click();
    await p2.getByTestId('deposit-sheet').waitFor({ timeout: 5000 });
    const amt = await p2.getByTestId('deposit-amount').inputValue();
    check(`[${vp}] W10 "Top up wallet" opens the deposit sheet prefilled with the shortfall`, Number(amt) > 0, amt);
    await shot(p2, `${vp}-checkout-topup`);
    check(`[${vp}] checkout: no page errors`, errors.length === 0, errors.join('; '));
    await p2.close();
  }
}

await browser.close();
if (server) { try { process.kill(-server.pid); } catch {} }
console.log(fails === 0 ? `ALL ${passes} WALLET BATCH CHECKS PASSED` : `${fails} CHECK(S) FAILED (${passes} passed)`);
process.exit(fails === 0 ? 0 : 1);
