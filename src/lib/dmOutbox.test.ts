import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn();
vi.mock('./supabase', () => ({ supabase: { rpc: (...a: any[]) => rpc(...a) } }));

import {
  isTransientSendError, isUnknownClientIdParam, loadOutbox, saveOutbox, clearAllOutboxes,
  removeFromOutbox, sendDirectMessageOnce, __resetOutboxServerSupport, type OutboxItem,
} from './dmOutbox';

const item = (id: string, over: Partial<OutboxItem> = {}): OutboxItem => ({
  id, sender_id: 'me', recipient_id: 'you', body: 'b', reply_to_id: null, event_id: null,
  created_at: '2026-12-29T00:00:00Z', _pending: 'sending', ...over,
});

beforeEach(() => { localStorage.clear(); rpc.mockReset(); __resetOutboxServerSupport(); });

describe('isTransientSendError', () => {
  it.each([
    [{ message: 'TypeError: Failed to fetch' }, true],
    [{ code: '57014', message: 'canceling statement due to statement timeout' }, true],
    [{ code: '40P01' }, true],
    [{ code: '08006' }, true],
    [{ code: 'PGRST301' }, true],
    [{ status: 503 }, true],
    [{ code: 'P0001', message: 'Message cannot be empty' }, false],
    [{ code: 'P0001', message: 'Too many messages, slow down' }, false],
    [{ code: '42501', message: 'permission denied' }, false],
    [{ code: 'PGRST116' }, false],
  ])('%j -> %s', (e, want) => { expect(isTransientSendError(e)).toBe(want); });
});

describe('outbox storage', () => {
  it('round-trips, resumes in-flight items as queued, keeps failed, and scopes to the pair', () => {
    saveOutbox('me', 'you', [item('a'), item('b', { _pending: 'failed' }), { ...item('c'), sender_id: 'other' }]);
    expect(loadOutbox('me', 'you').map((m) => [m.id, m._pending])).toEqual([['a', 'queued'], ['b', 'failed']]);
    expect(loadOutbox('me', 'someone')).toEqual([]);
  });
  it('removeFromOutbox drops one; empty outbox removes the key; clearAll removes every outbox', () => {
    saveOutbox('me', 'you', [item('a'), item('b')]);
    removeFromOutbox('me', 'you', 'a');
    expect(loadOutbox('me', 'you').map((m) => m.id)).toEqual(['b']);
    removeFromOutbox('me', 'you', 'b');
    expect(localStorage.getItem('vents:dm-outbox:v1:me:you')).toBeNull();
    saveOutbox('me', 'x', [item('z', { recipient_id: 'x' })]);
    localStorage.setItem('unrelated', '1');
    clearAllOutboxes();
    expect(Object.keys(localStorage)).toEqual(['unrelated']);
  });
  it('corrupt storage yields an empty outbox', () => {
    localStorage.setItem('vents:dm-outbox:v1:me:you', '{nope');
    expect(loadOutbox('me', 'you')).toEqual([]);
  });
});

describe('sendDirectMessageOnce', () => {
  const args = { recipientId: 'you', body: 'hi', eventId: null, replyToId: null, clientMessageId: 'cid-1' };
  it('sends the client id', async () => {
    rpc.mockResolvedValueOnce({ data: {}, error: null });
    await sendDirectMessageOnce(args);
    expect(rpc.mock.calls[0][1].p_client_message_id).toBe('cid-1');
  });
  it('falls back to the old call once when the server predates 0268, and stays on it', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.send_direct_message(p_body, p_client_message_id, ...)' } });
    rpc.mockResolvedValue({ data: {}, error: null });
    const r = await sendDirectMessageOnce(args);
    expect(r.error).toBeNull();
    expect(rpc.mock.calls[1][1]).not.toHaveProperty('p_client_message_id');
    await sendDirectMessageOnce(args);
    expect(rpc.mock.calls[2][1]).not.toHaveProperty('p_client_message_id');
    expect(isUnknownClientIdParam({ code: 'P0001', message: 'blocked' })).toBe(false);
  });
});
