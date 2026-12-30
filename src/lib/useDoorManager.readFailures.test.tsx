import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { useDoorManager } from './useDoorManager';

// QR-08: the Door Manager showed failed reads as real data: counts stayed
// 0 / 0, the guest list said "No attendees match this view" and the scan
// history "No scans recorded yet". Each failure is now reported.

const ERR = { message: 'network error' };
let answers: Record<string, any>;
const rpcMock = vi.fn((name: string) => Promise.resolve(answers[name]));
const channelMock = { on: vi.fn(function (this: any) { return this; }), subscribe: vi.fn() };
vi.mock('./supabase', () => ({
  supabase: { rpc: (...a: any[]) => (rpcMock as any)(...a), channel: () => channelMock, removeChannel: vi.fn() },
}));

let dm: ReturnType<typeof useDoorManager>;
function Harness() { dm = useDoorManager('event-1', 'actor-1'); return null; }
let container: HTMLDivElement;
let root: Root;
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(400); }); for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };

beforeEach(() => {
  vi.useFakeTimers();
  answers = {
    get_door_stats: { data: { total: 10, checked_in: 4, remaining: 6, attendance_pct: 40, duplicate_attempts: 1, invalid_attempts: 0 }, error: null },
    get_recent_checkins: { data: [], error: null },
    get_event_attendees: { data: [], error: null },
    get_scan_log: { data: [], error: null },
  };
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });
async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container); root.render(<Harness />); });
  await settle();
}

describe('useDoorManager: failed reads are reported', () => {
  it('counts that never loaded are unknown', async () => {
    answers.get_door_stats = { data: null, error: ERR };
    await mount();
    expect(dm.statsError).toBe(true);
    expect(dm.statsLoaded).toBe(false);
  });

  it('counts that loaded and then failed to refresh are kept but marked stale', async () => {
    await mount();
    expect(dm.statsLoaded).toBe(true);
    answers.get_door_stats = { data: null, error: ERR };
    await act(async () => { await dm.refresh(); });
    expect(dm.statsError).toBe(true);
    expect(dm.stats.checked_in).toBe(4);
  });

  it('a failed guest-list read is an error, not an empty list; retry recovers', async () => {
    answers.get_event_attendees = { data: null, error: ERR };
    await mount();
    expect(dm.listError).toBe(true);
    answers.get_event_attendees = { data: [], error: null };
    await act(async () => { dm.retryList(); });
    await settle();
    expect(dm.listError).toBe(false);
  });

  it('a failed scan-history read is an error, not "no scans"', async () => {
    answers.get_scan_log = { data: null, error: ERR };
    await mount();
    expect(dm.scanLogError).toBe(true);
  });

  it('successful reads report no error', async () => {
    await mount();
    expect([dm.statsError, dm.listError, dm.scanLogError]).toEqual([false, false, false]);
  });
});
