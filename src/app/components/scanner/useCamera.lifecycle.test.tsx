import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { useCamera } from './useCamera';

// QR-06: when the OS stops the camera (backgrounding on iOS, another app
// taking it), the scanner showed a frozen preview that still said "ready"
// and never scanned again until reopened. A dead track now restarts.

vi.mock('../../../lib/permissionPrimer', () => ({ askPermission: async () => 'proceed' }));

function fakeTrack() {
  const listeners: Record<string, () => void> = {};
  return {
    readyState: 'live' as 'live' | 'ended',
    stop: vi.fn(),
    addEventListener: (ev: string, fn: () => void) => { listeners[ev] = fn; },
    fire: (ev: string) => listeners[ev]?.(),
  };
}
const tracks: ReturnType<typeof fakeTrack>[] = [];
const getUserMedia = vi.fn(async () => {
  const t = fakeTrack();
  tracks.push(t);
  return { getTracks: () => [t], getVideoTracks: () => [t] };
});

let container: HTMLDivElement;
let root: Root;
let status = '';
function Harness() {
  const cam = useCamera(true);
  status = cam.status;
  return <video ref={cam.videoRef} />;
}
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };
let hidden = false;

beforeEach(async () => {
  tracks.length = 0;
  getUserMedia.mockClear();
  (navigator as any).mediaDevices = { getUserMedia, enumerateDevices: vi.fn().mockResolvedValue([]) };
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  hidden = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container); root.render(<Harness />); });
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (navigator as any).mediaDevices;
  vi.restoreAllMocks();
});

const setVisibility = async (h: boolean) => {
  hidden = h;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await flush();
};

describe('useCamera: camera lifecycle (QR-06)', () => {
  it('returning from the background with a live camera just resumes (no restart, no new prompt)', async () => {
    expect(status).toBe('ready');
    await setVisibility(true);
    await setVisibility(false);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('returning with a camera the OS stopped starts a fresh stream', async () => {
    await setVisibility(true);
    tracks[0].readyState = 'ended';
    await setVisibility(false);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(status).toBe('ready');
  });

  it('a camera that ends while visible restarts', async () => {
    tracks[0].readyState = 'ended';
    await act(async () => { tracks[0].fire('ended'); });
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('a camera that ends in the background waits for the return', async () => {
    hidden = true;
    tracks[0].readyState = 'ended';
    await act(async () => { tracks[0].fire('ended'); });
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
});
