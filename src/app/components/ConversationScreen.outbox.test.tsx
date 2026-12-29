import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';

// N-05/N-06/N-07: direct-message delivery reliability.
// On main: a send whose response was lost was retried as a NEW message
// (duplicate); the 'online' event re-sent messages already in flight
// (duplicate); a queued message was lost when the chat closed; permanent
// errors were retried forever.

const h = vi.hoisted(() => ({
  rpcCalls: [] as any[],
  rpcImpl: null as null | ((args: any) => Promise<any>),
  online: true,
}));

vi.mock('../../lib/supabase', () => {
  const chain = (): any => new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve({ data: [], error: null }) : chain()),
    apply: () => chain(),
  });
  const ch: any = { on: () => ch, subscribe: () => ch, send: async () => 'ok' };
  return {
    supabase: {
      from: () => chain(),
      rpc: (name: string, args: any) => {
        if (name !== 'send_direct_message') return Promise.resolve({ data: null, error: null });
        h.rpcCalls.push(args);
        return h.rpcImpl ? h.rpcImpl(args) : Promise.resolve({ data: {}, error: null });
      },
      storage: { from: () => chain() },
      channel: () => ch,
      removeChannel: () => {},
    },
  };
});
vi.mock('../../lib/isOnline', () => ({ isOnline: async () => h.online }));
vi.mock('../../lib/haptics', () => ({ haptics: { light: vi.fn(), medium: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn(), captureMessage: vi.fn() } }));

import { ConversationScreen } from './ConversationScreen';

const ME = '0000000b-0000-0000-0000-00000000000b';
const OTHER = '0000000a-0000-0000-0000-00000000000a';
let container: HTMLDivElement; let root: Root;

const flush = async () => { await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); }); };
async function mount() {
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<ConversationScreen currentUser={{ id: ME }} otherUser={{ id: OTHER, name: 'Ada' }} onBack={() => {}} />); });
  await flush();
}
function unmount() { act(() => root.unmount()); container.remove(); }
async function type(text: string) {
  const input = container.querySelector('textarea, input[placeholder="Type a message…"]') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  act(() => { setter.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })); });
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await flush();
}
const idOf = (a: any) => a.p_client_message_id;

beforeEach(() => {
  h.rpcCalls.length = 0; h.rpcImpl = null; h.online = true;
  localStorage.clear();
  if (!(Element.prototype as any).scrollIntoView) (Element.prototype as any).scrollIntoView = () => {};
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.useRealTimers(); try { unmount(); } catch { /* already */ } });

describe('direct message delivery', () => {
  it('a retry after a lost response re-sends the SAME client_message_id (server de-duplicates)', async () => {
    let n = 0;
    h.rpcImpl = async () => (++n === 1 ? { data: null, error: { message: 'TypeError: Failed to fetch' } } : { data: {}, error: null });
    await mount();
    await type('hello');
    await act(async () => { vi.advanceTimersByTime(1500); }); await flush();
    expect(h.rpcCalls.length).toBe(2);
    expect(idOf(h.rpcCalls[0])).toBeTruthy();
    expect(idOf(h.rpcCalls[1])).toBe(idOf(h.rpcCalls[0]));
  });

  it("the 'online' event does not re-send a message that is already in flight", async () => {
    let release: (v: any) => void = () => {};
    h.rpcImpl = () => new Promise((r) => { release = r; });
    await mount();
    await type('hello');
    expect(h.rpcCalls.length).toBe(1);
    await act(async () => { window.dispatchEvent(new Event('online')); }); await flush();
    expect(h.rpcCalls.length).toBe(1);
    await act(async () => { release({ data: {}, error: null }); }); await flush();
    expect(h.rpcCalls.length).toBe(1);
  });

  it('a message queued offline survives leaving the chat and is sent on return', async () => {
    h.online = false;
    await mount();
    await type('sent later');
    expect(h.rpcCalls.length).toBe(0);
    expect(container.textContent).toContain('Waiting for connection');
    unmount();
    h.online = true;
    await mount();
    expect(h.rpcCalls.length).toBe(1);
    expect(h.rpcCalls[0].p_body).toBe('sent later');
  });

  it('a permanent error stops retrying and offers Retry / Remove', async () => {
    h.rpcImpl = async () => ({ data: null, error: { code: 'P0001', message: 'Message cannot be empty' } });
    await mount();
    await type('x');
    await act(async () => { vi.advanceTimersByTime(120000); }); await flush();
    expect(h.rpcCalls.length).toBe(1);
    expect(container.textContent).toContain('Not sent');
    const remove = container.querySelector('[data-testid="dm-discard"]') as HTMLButtonElement;
    expect(remove).toBeTruthy();
    await act(async () => { remove.click(); }); await flush();
    expect(container.textContent).not.toContain('Not sent');
    expect(Object.keys(localStorage).filter((k) => k.startsWith('vents:dm-outbox'))).toEqual([]);
  });
});
