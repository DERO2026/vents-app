import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// QR-01 (wrong event), QR-02 (a check-in that went through while its answer
// was lost), QR-03 (event name), QR-04 (server counts), QR-05 (device id).

const rpcMock = vi.fn();
const ticketRead = vi.fn();
vi.mock('../../../lib/supabase', () => ({
  supabase: {
    rpc: (...args: any[]) => rpcMock(...args),
    from: (t: string) => {
      if (t !== 'tickets') throw new Error('unexpected table ' + t);
      const q: any = { select: () => q, eq: () => q, maybeSingle: () => ticketRead() };
      return q;
    },
  },
}));
vi.mock('../../../lib/ticketCode', () => ({
  parseTicketDisplayCode: (code: string) => (code === 'VT-CODE' ? 'ticket-1' : null),
}));

type Mod = typeof import('./ticketValidation');
let m: Mod;
const EV_A = '11111111-1111-4111-8111-111111111111';
const EV_B = '22222222-2222-4222-8222-222222222222';
const pass = (eventId: string) => {
  const json = JSON.stringify({ ticketId: 't1', eventId, purchaserId: 'p', version: '2' });
  return btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.sig';
};
const neverResolves = () => new Promise(() => {});

beforeEach(async () => {
  vi.resetModules();
  rpcMock.mockReset();
  ticketRead.mockReset();
  vi.useFakeTimers();
  m = await import('./ticketValidation');
});
afterEach(() => { vi.useRealTimers(); });

describe('QR-01: a ticket for another event is refused before anything is checked in', () => {
  it('reads the event out of the pass', () => {
    expect(m.tokenEventId(pass(EV_B))).toBe(EV_B);
    expect(m.tokenEventId('garbage')).toBeNull();
    expect(m.tokenEventId('!!.x')).toBeNull();
  });

  it('QR: a pass for event B at event A\'s door never reaches the server', async () => {
    const r = await m.validateTicket(pass(EV_B), 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(r.status).toBe('denied');
    expect(r.headline).toBe('WRONG EVENT');
    expect(r.errorMsg).toContain('has not been checked in');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('QR: a pass for this event goes to the server as before', async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: true, holder_name: 'Ada', ticket_type: 'VIP', event_title: 'Event A' }, error: null });
    const r = await m.validateTicket(pass(EV_A), 'org-1', 'Event A', { expectedEventId: EV_A, deviceId: 'dev-1' });
    expect(r.status).toBe('valid');
    expect(r.ticketType).toBe('VIP');
    expect(rpcMock).toHaveBeenCalledWith('verify_entry_pass_at_event', { p_event_id: EV_A, p_ticket_id: pass(EV_A), p_device_id: 'dev-1' });
  });

  it('QR: an unreadable pass is left to the server (which verifies the signature)', async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'invalid_signature', message: 'This QR code failed cryptographic verification.' }, error: null });
    const r = await m.validateTicket('not-a-pass', 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(r.headline).toBe('INVALID TICKET');
  });

  it('manual code: a ticket of another event is refused before manual_check_in', async () => {
    ticketRead.mockResolvedValueOnce({ data: { event_id: EV_B }, error: null });
    const r = await m.validateManualCode('VT-CODE', 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(r.headline).toBe('WRONG EVENT');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('manual code: if the ticket\'s event cannot be read, nothing is checked in', async () => {
    ticketRead.mockResolvedValueOnce({ data: null, error: { message: 'network' } });
    const r = await m.validateManualCode('VT-CODE', 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(r.status).toBe('offline');
    expect(r.errorMsg).toContain('Nothing was checked in');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('manual code: this event\'s ticket is checked in, with the device recorded', async () => {
    ticketRead.mockResolvedValueOnce({ data: { event_id: EV_A }, error: null });
    rpcMock.mockResolvedValueOnce({ data: { ok: true, holder_name: 'Ada', event_title: 'Event A' }, error: null });
    const r = await m.validateManualCode('VT-CODE', 'org-1', 'Event A', { expectedEventId: EV_A, deviceId: 'dev-1' });
    expect(r.status).toBe('valid');
    expect(rpcMock).toHaveBeenCalledWith('manual_check_in_at_event', { p_event_id: EV_A, p_ticket_id: 'ticket-1', p_device_id: 'dev-1' });
  });
});

describe('QR-02: a check-in that went through while its answer was lost is not a duplicate', () => {
  it('first attempt times out (but committed); the automatic retry says already scanned by me just now → confirmed', async () => {
    rpcMock.mockReturnValueOnce(neverResolves());
    rpcMock.mockImplementationOnce(async () => ({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date().toISOString(), scanner_id: 'org-1' }, error: null }));
    const p = m.validateTicket(pass(EV_A), 'org-1', 'Event A', { expectedEventId: EV_A });
    await vi.advanceTimersByTimeAsync(9000);
    await vi.advanceTimersByTimeAsync(400);
    const r = await p;
    expect(r.status).toBe('valid');
    expect(r.headline).toBe('CHECK-IN CONFIRMED');
    expect(r.note).toContain('went through');
  });

  it('both attempts fail → offline; the staff member rescans → confirmed, not "ALREADY CHECKED IN"', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const p = m.validateTicket(pass(EV_A), 'org-1', 'Event A');
    await vi.advanceTimersByTimeAsync(400);
    expect((await p).status).toBe('offline');
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date().toISOString(), scanner_id: 'org-1' }, error: null });
    const r = await m.validateTicket(pass(EV_A), 'org-1', 'Event A');
    expect(r.headline).toBe('CHECK-IN CONFIRMED');
  });

  it('a real duplicate (no lost answer on this device) is still refused', async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date().toISOString(), scanner_id: 'org-1' }, error: null });
    const r = await m.validateTicket(pass(EV_A), 'org-1', 'Event A');
    expect(r.status).toBe('already_scanned');
  });

  it('after a lost answer, a check-in by another account, or an older one, is still a duplicate', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date().toISOString(), scanner_id: 'someone-else' }, error: null });
    const p = m.validateTicket(pass(EV_A), 'org-1', 'Event A');
    await vi.advanceTimersByTimeAsync(400);
    expect((await p).status).toBe('already_scanned');

    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(), scanner_id: 'org-1' }, error: null });
    const p2 = m.validateTicket(pass(EV_A) + 'x', 'org-1', 'Event A');
    await vi.advanceTimersByTimeAsync(400);
    expect((await p2).status).toBe('already_scanned');
  });

  it('the confirmation is used once: a further scan of the same pass is a duplicate', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date().toISOString(), scanner_id: 'org-1' }, error: null });
    const p = m.validateTicket(pass(EV_A), 'org-1', 'Event A');
    await vi.advanceTimersByTimeAsync(400);
    expect((await p).headline).toBe('CHECK-IN CONFIRMED');
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', checked_in_at: new Date().toISOString(), scanner_id: 'org-1' }, error: null });
    expect((await m.validateTicket(pass(EV_A), 'org-1', 'Event A')).status).toBe('already_scanned');
  });
});

describe('QR-03/04: what the result shows', () => {
  it('shows the server\'s event title and passes on its door counts', async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: true, holder_name: 'Ada', ticket_type: 'Regular', event_title: 'Real Event', stats: { total: 120, checked_in: 41 } }, error: null });
    const r = await m.validateTicket(pass(EV_A), 'org-1', 'Screen Title');
    expect(r.eventName).toBe('Real Event');
    expect(r.stats).toEqual({ total: 120, checkedIn: 41 });
  });
});

describe('QR-09: the server is told the door\'s event when it can be (0273)', () => {
  const missing = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };

  it('before 0273 is applied: falls back to the existing call once, then stops asking', async () => {
    rpcMock.mockResolvedValueOnce(missing);
    rpcMock.mockResolvedValueOnce({ data: { ok: true, holder_name: 'Ada' }, error: null });
    const r1 = await m.validateTicket(pass(EV_A), 'org-1', 'Event A', { expectedEventId: EV_A, deviceId: 'dev-1' });
    expect(r1.status).toBe('valid');
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual(['verify_entry_pass_at_event', 'verify_entry_pass']);
    expect(rpcMock.mock.calls[1][1]).toEqual({ p_ticket_id: pass(EV_A), p_actor_id: 'org-1', p_device_id: 'dev-1' });
    rpcMock.mockResolvedValueOnce({ data: { ok: true }, error: null });
    await m.validateTicket(pass(EV_A).replace('sig', 'sig2'), 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(rpcMock.mock.calls[2][0]).toBe('verify_entry_pass');
  });

  it('a server refusal for another event shows WRONG EVENT', async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'other_event', message: 'This ticket is for a different event. It has not been checked in.' }, error: null });
    ticketRead.mockResolvedValueOnce({ data: null, error: null }); // RLS hides it: only the server knows
    const r = await m.validateManualCode('VT-CODE', 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(r.headline).toBe('WRONG EVENT');
    expect(r.errorMsg).toContain('has not been checked in');
  });

  it('a duplicate now shows the ticket type and holder the server sends', async () => {
    ticketRead.mockResolvedValueOnce({ data: { event_id: EV_A }, error: null });
    rpcMock.mockResolvedValueOnce({ data: { ok: false, reason: 'already_scanned', ticket_type: 'VIP', holder_name: 'Ada', checked_in_at: new Date().toISOString(), scanner_id: 'x' }, error: null });
    const r = await m.validateManualCode('VT-CODE', 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(r.status).toBe('already_scanned');
    expect([r.ticketType, r.holderName]).toEqual(['VIP', 'Ada']);
  });

  it('a real error from the new function is not mistaken for "not deployed"', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'Not authorized to check in tickets for this event' } });
    const r = await m.validateTicket(pass(EV_A), 'org-1', 'Event A', { expectedEventId: EV_A });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(r.status).toBe('denied');
    expect(r.errorMsg).toContain('Not authorized');
  });
});
