import { describe, it, expect, vi, beforeEach } from 'vitest';
const rpc = vi.fn();
vi.mock('./supabase', () => ({ supabase: { rpc: (...a: any[]) => rpc(...a) } }));
import { serverLockRemainingMs, serverRecordCredentialFailure, serverRecordLoginSuccess } from './serverLoginBackoff';

describe('serverLoginBackoff (0260 client)', () => {
  beforeEach(() => rpc.mockReset());
  it('converts the server seconds to ms and normalizes the identifier', async () => {
    rpc.mockResolvedValue({ data: 30, error: null });
    expect(await serverLockRemainingMs('  Ada@Example.com ')).toBe(30_000);
    expect(rpc).toHaveBeenCalledWith('login_backoff_check', { p_identifier: 'ada@example.com' });
  });
  it('never trusts more than the 5-minute cap, or garbage', async () => {
    rpc.mockResolvedValueOnce({ data: 99999, error: null }); expect(await serverLockRemainingMs('a')).toBe(300_000);
    rpc.mockResolvedValueOnce({ data: -5, error: null }); expect(await serverLockRemainingMs('a')).toBe(0);
    rpc.mockResolvedValueOnce({ data: 'x', error: null }); expect(await serverLockRemainingMs('a')).toBe(0);
  });
  it('fails open: missing function (0260 not applied), error or throw -> 0', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
    expect(await serverRecordCredentialFailure('a')).toBe(0);
    rpc.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await serverLockRemainingMs('a')).toBe(0);
  });
  it('empty identifier makes no call', async () => {
    expect(await serverLockRemainingMs('  ')).toBe(0);
    await serverRecordLoginSuccess('');
    expect(rpc).not.toHaveBeenCalled();
  });
  it('success is best effort and never throws', async () => {
    rpc.mockRejectedValueOnce(new Error('down'));
    let threw: unknown = null;
    try { await serverRecordLoginSuccess('a@b.c'); } catch (e) { threw = e; }
    expect(threw).toBeNull();
    expect(rpc).toHaveBeenCalledWith('login_backoff_record_success', { p_identifier: 'a@b.c' });
  });
});
