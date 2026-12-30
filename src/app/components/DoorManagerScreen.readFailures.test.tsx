import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { DoorManagerScreen } from './DoorManagerScreen';
import type { Event } from './types';
import type { Attendee } from '../../lib/useDoorManager';

// Regression tests for the large-event scalability audit finding #6: a
// rapid double-tap on "Confirm Entry" invoked doManualCheckIn a second
// time before React's `acting` state (which only updates on the next
// render) could disable the button, firing two manual_check_in RPC calls
// for the same ticket. Fixed with the same synchronous-ref re-entrancy
// guard already used elsewhere in this codebase (payingRef, bookingRef).
// The RPC itself is already atomic/idempotent (verified in the backend
// check-in audit) so this was never a double-check-in correctness bug --
// it's wasted network calls and inconsistency with the established
// double-submit-guard pattern.

const manualCheckInMock = vi.fn();
const ATTENDEE: Attendee = {
  ticket_id: 'ticket-1',
  holder_name: 'Jane Doe',
  holder_email: 'jane@example.com',
  buyer_phone: null,
  ticket_type: 'Regular',
  status: 'active',
  payment_status: 'paid',
  amount: 5000,
  checked_in: false,
  checked_in_at: null,
  is_manual_override: false,
  gate_name: null,
  purchased_at: '2026-01-01T00:00:00Z',
  order_ref: 'order-1',
  user_id: 'user-1',
  buyer_name: 'Jane Doe',
  avatar_url: null,
  scanner_name: null,
  device_id: null,
};

function mockUseDoorManager(overrides: Partial<ReturnType<typeof baseDm>> = {}) {
  return { ...baseDm(), ...overrides };
}
function baseDm() {
  return {
    stats: { total: 1, checked_in: 0, remaining: 1, attendance_pct: 0, duplicate_attempts: 0, invalid_attempts: 0 },
    feed: [],
    attendees: [ATTENDEE],
    search: '', setSearch: vi.fn(),
    filter: 'all' as const, setFilter: vi.fn(),
    gateName: '', setGateName: vi.fn(),
    loadingList: false, loadingMore: false, hasMore: false, live: true,
    loadMore: vi.fn(), refresh: vi.fn(),
    manualCheckIn: (...args: any[]) => manualCheckInMock(...args),
    scanLog: [], scanLogFilter: 'all' as const, setScanLogFilter: vi.fn(),
    loadingScanLog: false, loadingMoreScanLog: false, hasMoreScanLog: false, loadMoreScanLog: vi.fn(),
  };
}

let overrides: Record<string, any> = {};
vi.mock('../../lib/useDoorManager', () => ({
  useDoorManager: () => ({ ...mockUseDoorManager(), ...overrides }),
}));
vi.mock('../../lib/useDesktopWideShell', () => ({ useDesktopWideShell: vi.fn() }));

(globalThis as any).IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const EVENT: Event = {
  id: 'event-1', title: 'Test Event', category: 'Music', categoryIcon: '🎵',
  date: '2099-01-01', time: '20:00', endTime: '23:00', venue: 'Venue', area: 'Area',
  city: 'Lagos', state: 'Lagos', country: 'NG', price: 5000, image: '',
  description: '', organizer: 'Org', isFeatured: false, isTrending: false,
  attendees: 0, capacity: 100, rating: 0, reviewCount: 0, ticketTypes: [],
  organizer_id: 'organizer-1',
};

// QR-08: Door Manager shows failed reads as failures.
let container: HTMLDivElement;
let root: Root;
async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container); root.render(<DoorManagerScreen event={EVENT} currentUser={{ id: 'organizer-1', isOrganizer: true }} onBack={() => {}} onOpenScanner={() => {}} />); });
}
afterEach(() => { act(() => root.unmount()); container.remove(); overrides = {}; });
const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`);

describe('DoorManagerScreen: failed reads', () => {
  it('counts that never loaded show "—" with a retry, not zeros', async () => {
    const refresh = vi.fn();
    overrides = { statsError: true, statsLoaded: false, refresh, stats: { total: 0, checked_in: 0, remaining: 0, attendance_pct: 0, duplicate_attempts: 0, invalid_attempts: 0 } };
    await render();
    expect(byId('door-stats-error')?.textContent).toContain("Couldn't load the counts.");
    expect(container.textContent).toContain('—');
    await act(async () => { (byId('door-stats-error')!.querySelector('button') as HTMLButtonElement).click(); });
    expect(refresh).toHaveBeenCalled();
  });

  it('a failed guest list says so instead of "No attendees match this view."', async () => {
    const retryList = vi.fn();
    overrides = { listError: true, attendees: [], retryList };
    await render();
    expect(container.textContent).not.toContain('No attendees match this view.');
    expect(byId('door-list-error')).not.toBeNull();
  });

  it('a failed scan history says so instead of "No scans recorded yet"', async () => {
    overrides = { scanLogError: true, retryScanLog: vi.fn() };
    await render();
    expect(container.textContent).not.toContain('No scans recorded yet');
    expect(byId('door-scanlog-error')).not.toBeNull();
  });
});
