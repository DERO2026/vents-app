import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// DEF-015: the ticket Wallet confirm call is bounded at 25 s.
// DEF-013: a timeout or a transport failure is 'unconfirmed' (retry with the
// same reference), never a definite 'error'.
const rpc = vi.fn();
vi.mock('./supabase', () => ({ supabase: { rpc: (n: string, a: any) => rpc(n, a) } }));

import { payTicketWithWallet, payServiceBookingWithWallet, WALLET_CONFIRM_TIMEOUT_MS } from './userWallet';

beforeEach(() => { rpc.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe('DEF-015: bounded Wallet confirm', () => {
  it('the bound is exactly 25 seconds (literal, so a changed constant is caught)', () => {
    expect(WALLET_CONFIRM_TIMEOUT_MS).toBe(25_000);
  });
  it('a call that never answers resolves as unconfirmed at 25 s, not before', async () => {
    vi.useFakeTimers();
    rpc.mockReturnValue(new Promise(() => {}));
    let settled: any = null;
    payTicketWithWallet('vnt_order_1').then((r) => { settled = r; });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled?.status).toBe('unconfirmed');
  });
});

describe('DEF-013: only a server-raised error is a definite failure', () => {
  it('transport failure (error without a Postgres code) is unconfirmed', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'TypeError: Failed to fetch', code: '' } });
    expect((await payTicketWithWallet('r')).status).toBe('unconfirmed');
  });
  it('a thrown network error is unconfirmed', async () => {
    rpc.mockRejectedValue(new TypeError('Failed to fetch'));
    expect((await payTicketWithWallet('r')).status).toBe('unconfirmed');
  });
  it('a server-raised error (has a code) is a definite error', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'Event is not live', code: 'P0001' } });
    expect(await payTicketWithWallet('r')).toEqual({ status: 'error', error: 'Event is not live' });
  });
  it('already_paid on a retry is success', async () => {
    rpc.mockResolvedValue({ data: 'already_paid', error: null });
    expect((await payTicketWithWallet('r')).status).toBe('success');
  });
  it('calls confirm_ticket_payment_via_wallet with the given reference', async () => {
    rpc.mockResolvedValue({ data: 'confirmed', error: null });
    await payTicketWithWallet('vnt_order_9');
    expect(rpc).toHaveBeenCalledWith('confirm_ticket_payment_via_wallet', { p_payment_ref: 'vnt_order_9' });
  });
});

describe('service booking Wallet confirm: same 25 s bound and unconfirmed outcome', () => {
  it('a call that never answers is unconfirmed at 25 s, not before', async () => {
    vi.useFakeTimers();
    rpc.mockReturnValue(new Promise(() => {}));
    let settled: any = null;
    payServiceBookingWithWallet('bk_1').then((r) => { settled = r; });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled?.status).toBe('unconfirmed');
  });
  it('a transport failure is unconfirmed; a server error is a definite error', async () => {
    rpc.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect((await payServiceBookingWithWallet('bk')).status).toBe('unconfirmed');
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Not authorized for this booking', code: 'P0001' } });
    expect((await payServiceBookingWithWallet('bk')).status).toBe('error');
  });
  it('calls confirm_service_booking_payment_via_wallet with p_reference', async () => {
    rpc.mockResolvedValue({ data: 'already_paid', error: null });
    expect((await payServiceBookingWithWallet('bk_9')).status).toBe('success');
    expect(rpc).toHaveBeenCalledWith('confirm_service_booking_payment_via_wallet', { p_reference: 'bk_9' });
  });
});
