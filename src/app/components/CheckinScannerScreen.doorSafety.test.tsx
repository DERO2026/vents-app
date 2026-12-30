import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { CheckinScannerScreen } from './CheckinScannerScreen';

// QR-07 (only this event's organizer or staff), QR-04 (counts: the server's,
// and "—" when unknown), QR-01/05 wired in the screen.

const rpcMock = vi.fn();
let countResult: { count: number | null; error: any } = { count: 0, error: null };
vi.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (...a: any[]) => rpcMock(...a),
    from: () => {
      const q: any = { select: () => q, eq: () => q, then: (res: any, rej: any) => Promise.resolve(countResult).then(res, rej) };
      return q;
    },
  },
}));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { ticketScanned: () => {} } }));
vi.mock('../../lib/doorDevice', () => ({ getDoorDeviceId: () => 'dev-test' }));
vi.mock('./scanner/useCamera', () => ({
  useCamera: () => ({ videoRef: { current: null }, status: 'ready', error: null, torchSupported: false, torchOn: false, toggleTorch: () => {}, canSwitchCamera: false, facing: 'environment', switchCamera: () => {}, retry: () => {} }),
}));
let onDecode: ((v: string) => void) | null = null;
vi.mock('./scanner/useQrScanner', () => ({ useQrScanner: (o: any) => { onDecode = o.onDecode; } }));

const EV = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const pass = (eventId: string) => btoa(JSON.stringify({ ticketId: 't1', eventId, version: '2' })).replace(/=+$/, '') + '.sig';
const org = { id: 'org-1', isOrganizer: true, role: 'user' };

let container: HTMLDivElement;
let root: Root;
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };
async function render(user: any, event: any) {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container); root.render(<CheckinScannerScreen onBack={() => {}} currentUser={user} selectedEvent={event} />); });
  await flush();
}
beforeEach(() => { rpcMock.mockReset(); countResult = { count: 0, error: null }; onDecode = null; });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const text = () => container.textContent || '';

describe('CheckinScannerScreen door safety', () => {
  it('an organizer opening the scanner for someone else\'s event is stopped up front', async () => {
    await render(org, { id: EV, title: 'Gala', organizer_id: 'org-2' });
    expect(text()).toContain('Not Your Event');
  });

  it('staff can scan any event; the owner can scan their own', async () => {
    await render({ id: 'adm', role: 'admin' }, { id: EV, title: 'Gala', organizer_id: 'org-2' });
    expect(text()).not.toContain('Not Your Event');
    act(() => root.unmount()); container.remove();
    await render(org, { id: EV, title: 'Gala', organizer_id: 'org-1' });
    expect(text()).not.toContain('Not Your Event');
  });

  it('a failed count read shows "— / —", not "0 / 0"', async () => {
    countResult = { count: null, error: { message: 'network' } };
    await render(org, { id: EV, title: 'Gala', organizer_id: 'org-1' });
    expect(container.querySelector('[data-testid="scanner-stats-unknown"]')).not.toBeNull();
    expect(text()).not.toContain('0 / 0');
  });

  it('a scan uses the server\'s door counts and records the device', async () => {
    countResult = { count: 3, error: null };
    rpcMock.mockResolvedValueOnce({ data: { ok: true, holder_name: 'Ada', ticket_type: 'VIP', event_title: 'Gala', stats: { total: 200, checked_in: 57 } }, error: null });
    await render(org, { id: EV, title: 'Gala', organizer_id: 'org-1' });
    await act(async () => { onDecode!(pass(EV)); });
    await flush();
    expect(rpcMock).toHaveBeenCalledWith('verify_entry_pass_at_event', expect.objectContaining({ p_event_id: EV, p_device_id: 'dev-test' }));
    expect(text()).toContain('57 / 200');
    expect(container.querySelector('[data-testid="scan-result-valid"]')?.getAttribute('role')).toBe('status');
  });

  it('a pass for another event is refused on screen without calling the server', async () => {
    await render(org, { id: EV, title: 'Gala', organizer_id: 'org-1' });
    await act(async () => { onDecode!(pass(OTHER)); });
    await flush();
    expect(rpcMock).not.toHaveBeenCalled();
    expect(text()).toContain('WRONG EVENT');
    expect(container.querySelector('[data-testid="scan-result-denied"]')?.getAttribute('role')).toBe('alert');
  });
});
