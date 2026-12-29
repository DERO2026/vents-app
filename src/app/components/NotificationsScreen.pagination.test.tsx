import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';

// N-08: notification list paging. On main, Load more used offset paging
// (.range(items.length, ...)): a notification removed or added between pages
// made the next page skip or repeat a row, and a realtime refresh replaced
// the whole list with the first page, dropping rows already loaded.
// The fake below evaluates the screen's filters (eq, or with lt/eq on
// created_at/id, limit, range) against an in-memory table.

type Row = { id: string; user_id: string; type: string; title: string; body: string; read: boolean; icon: string; created_at: string; push_data: any };
let rows: Row[] = [];

function makeQuery() {
  const eqs: [string, any][] = [];
  const ors: string[] = [];
  let range: [number, number] | null = null; let limit: number | null = null; let head = false;
  const cmp = (r: any, cond: string) => {
    const m = /^(\w+)\.(lt|eq)\.(?:"(.*)"|(.*))$/.exec(cond);
    if (!m) throw new Error('unsupported cond ' + cond);
    const v = m[3] ?? m[4]; const cur = String(r[m[1]]);
    return m[2] === 'lt' ? cur < v : cur === v;
  };
  const evalOr = (r: any, expr: string) => {
    const parts: string[] = []; let depth = 0; let cur = ''; let inQ = false;
    for (const ch of expr) { if (ch === '"') inQ = !inQ; if (!inQ && ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; } if (!inQ && ch === '(') depth++; if (!inQ && ch === ')') depth--; cur += ch; }
    parts.push(cur);
    return parts.some((p) => p.startsWith('and(') ? p.slice(4, -1).split(/,(?=\w+\.)/).every((c) => cmp(r, c)) : cmp(r, p));
  };
  const run = () => {
    const matched = rows.filter((r) => eqs.every(([c, v]) => (r as any)[c] === v) && ors.every((o) => evalOr(r, o)));
    if (head) return { data: null, count: matched.length, error: null };
    const sorted = [...matched].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    const sliced = range ? sorted.slice(range[0], range[1] + 1) : limit != null ? sorted.slice(0, limit) : sorted;
    return { data: sliced.map((r) => ({ ...r })), error: null };
  };
  const q: any = {
    select: (_c?: string, o?: any) => { if (o?.head) head = true; return q; },
    eq: (c: string, v: any) => { eqs.push([c, v]); return q; },
    or: (e: string) => { ors.push(e); return q; },
    order: () => q,
    limit: (n: number) => { limit = n; return q; },
    range: (a: number, b: number) => { range = [a, b]; return q; },
    then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
  };
  return q;
}

vi.mock('../../lib/supabase', () => ({ supabase: { from: () => makeQuery() } }));
let rtHandler: (() => void) | null = null;
vi.mock('../../lib/userRealtime', () => ({ onUserRealtime: (_u: any, _e: any, h: () => void) => { rtHandler = h; return () => {}; } }));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { notificationOpened: () => {} } }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: () => {} } }));

import { NotificationsScreen } from './NotificationsScreen';

const ME = 'user-1';
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const at = (i: number) => new Date(T0 + i * 60000).toISOString();
const mk = (i: number): Row => ({ id: `n-${String(i).padStart(3, '0')}`, user_id: ME, type: 'social', title: `Note ${i}`, body: 'b', read: true, icon: 'x', created_at: at(i), push_data: null });

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  rows = Array.from({ length: 60 }, (_, i) => mk(i + 1)); // Note 60 newest
  container = document.createElement('div'); document.body.appendChild(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const flush = async () => { await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); }); };
async function mount() {
  root = createRoot(container);
  act(() => { root.render(<NotificationsScreen onBack={() => {}} currentUser={{ id: ME }} />); });
  await flush();
}
const titles = () => Array.from(container.querySelectorAll('[data-testid="notification-row"]')).map((r) => r.querySelector('span')?.textContent);
const loadMore = async () => {
  const b = Array.from(container.querySelectorAll('button')).find((x) => /Load more/.test(x.textContent || ''))!;
  expect(b).toBeTruthy();
  await act(async () => { b.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); await flush();
};
const expected = (ids: number[]) => ids.map((i) => `Note ${i}`);
const range = (hi: number, lo: number) => Array.from({ length: hi - lo + 1 }, (_, k) => hi - k);

describe('Notification list paging', () => {
  it('first page: 50 newest', async () => {
    await mount();
    expect(titles()).toEqual(expected(range(60, 11)));
  });

  it('a notification removed before Load more does not make the next page skip one', async () => {
    await mount();
    rows = rows.filter((r) => r.title !== 'Note 30'); // removed elsewhere (another device / swipe)
    await loadMore();
    const t = titles();
    expect(t.filter((x) => x === 'Note 10')).toHaveLength(1); // first row of page 2 not skipped
    expect(t.slice(50)).toEqual(expected(range(10, 1)));
  });

  it('a notification added before Load more does not repeat a row', async () => {
    await mount();
    rows.push(mk(61));
    await loadMore();
    const t = titles();
    expect(new Set(t).size).toBe(t.length);
    expect(t.slice(50)).toEqual(expected(range(10, 1)));
  });

  it('a realtime refresh keeps the older rows already loaded', async () => {
    await mount();
    await loadMore();
    expect(titles()).toHaveLength(60);
    rows.push(mk(61));
    await act(async () => { rtHandler!(); }); await flush();
    const t = titles();
    expect(t[0]).toBe('Note 61');
    expect(t).toHaveLength(61);
    expect(new Set(t).size).toBe(61);
  });

  it('rows with the same timestamp are neither skipped nor repeated across pages', async () => {
    rows = Array.from({ length: 55 }, (_, i) => ({ ...mk(i + 1), created_at: at(1) })); // all tie on created_at
    await mount();
    await loadMore();
    const t = titles();
    expect(t).toHaveLength(55);
    expect(new Set(t).size).toBe(55);
  });
});
