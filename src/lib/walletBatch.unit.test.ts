import { describe, it, expect, vi, beforeEach } from 'vitest';

// Wallet batch unit regressions: W6 (payment-return routing/messages),
// W11 (VENTS Cents read failure is unknown, not 0, and not cached),
// W3 (settlement helper), and the API's in-progress-is-not-failed mapping.

let rpcImpl: (name: string) => any = () => ({ data: null, error: null });
let rpcCount = 0;
vi.mock('./supabase', () => ({
  supabase: { rpc: (name: string) => { rpcCount++; return Promise.resolve(rpcImpl(name)); } },
  getAuthToken: async () => 'tok',
}));
vi.mock('./apiBase', () => ({ apiUrl: (p: string) => p }));

import { paymentReturnKind, paymentReturnMessage } from './paymentReturn';
import { getVcBalance, invalidateVcBalanceCache } from './vcBalanceCache';
import { settleMyEarnings } from './earningsSettlement';
import { verifyWalletDeposit, depositOutcomeMessage } from './walletDeposit';

beforeEach(() => { rpcCount = 0; invalidateVcBalanceCache(); vi.unstubAllGlobals(); });

describe('W6: a Paystack return is routed and described by what was paid for', () => {
  it.each([
    ['wdep_123', 'wallet_deposit'], ['txf_9', 'transfer_fee'], ['BKG-77', 'service_booking'],
    ['aisub_1', 'ai_subscription'], ['vnt_abc', 'ticket'],
  ])('%s → %s', (ref, kind) => { expect(paymentReturnKind(ref)).toBe(kind); });
  it('a wallet deposit is never told "your ticket is in Tix"', () => {
    expect(paymentReturnMessage('wallet_deposit', 'success')).not.toMatch(/ticket|Tix/i);
    expect(paymentReturnMessage('wallet_deposit', 'success')).toMatch(/Deposit received/);
  });
  it('pending is never worded as success', () => {
    for (const k of ['wallet_deposit', 'ticket', 'service_booking'] as const) {
      expect(paymentReturnMessage(k, 'pending')).toMatch(/still being processed/);
      expect(paymentReturnMessage(k, 'pending')).not.toMatch(/confirmed!|received\./);
    }
  });
});

describe('W11: VENTS Cents failure is unknown, never 0, and not cached', () => {
  it('an RPC error resolves to null and the next call reads again', async () => {
    rpcImpl = () => ({ data: null, error: { message: 'boom' } });
    expect(await getVcBalance('u1')).toBeNull();
    rpcImpl = () => ({ data: { spendable: 40, expired_this_call: 0 }, error: null });
    expect(await getVcBalance('u1')).toEqual({ spendable: 40, expired_this_call: 0 });
    expect(rpcCount).toBe(2);
  });
  it('a successful read is cached', async () => {
    rpcImpl = () => ({ data: { spendable: 5, expired_this_call: 0 }, error: null });
    await getVcBalance('u1'); await getVcBalance('u1');
    expect(rpcCount).toBe(1);
  });
});

describe('W3: settleMyEarnings is best effort and reports movement', () => {
  it('reports moved when holds were released', async () => {
    rpcImpl = () => ({ data: { released_kobo: 100, recovered_kobo: 0 }, error: null });
    expect(await settleMyEarnings()).toEqual({ moved: true });
  });
  it('never throws on error (e.g. read-only preview)', async () => {
    rpcImpl = () => ({ data: null, error: { message: 'read only' } });
    expect(await settleMyEarnings()).toEqual({ moved: false });
    rpcImpl = () => { throw new Error('network'); };
    expect(await settleMyEarnings()).toEqual({ moved: false });
  });
});

describe('W5: deposit verification mapping', () => {
  const answer = (ok: boolean, body: any) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => body })));
  it.each([
    ['success', 'verified'], ['pending', 'pending'], ['abandoned', 'not_completed'], ['failed', 'failed'],
  ])('server %s → %s', async (status, kind) => { answer(true, { status }); expect((await verifyWalletDeposit('wdep_1')).kind).toBe(kind); });
  it('a network failure is an error, never verified', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect((await verifyWalletDeposit('wdep_1')).kind).toBe('error');
  });
  it('"success" without HTTP ok is not verified', async () => {
    answer(false, { status: 'success' });
    expect((await verifyWalletDeposit('wdep_1')).kind).toBe('error');
  });
  it('only a verified deposit is described as received', () => {
    expect(depositOutcomeMessage({ kind: 'verified' }, false)).toBe('Deposit received.');
    for (const v of [{ kind: 'pending' }, { kind: 'not_completed' }, { kind: 'failed' }] as const) {
      expect(depositOutcomeMessage(v, true)).not.toMatch(/received/);
    }
  });
});
