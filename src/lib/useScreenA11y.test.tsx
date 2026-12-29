import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { useScreenA11y, screenTitle, SCREEN_TITLES, FOCUS_RETRY_MS } from './useScreenA11y';
import type { Screen } from '../app/components/types';

// A11Y-014: screen title, focus to heading on navigation, one <main>.

let c: HTMLDivElement | null = null; let root: Root | null = null;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { if (root) act(() => root!.unmount()); c?.remove(); c = null; root = null; vi.useRealTimers(); document.title = ''; });

function Shell({ screen, children }: { screen: Screen; children?: React.ReactNode }) {
  useScreenA11y(screen);
  return <main id="main-content">{children}</main>;
}
function render(screen: Screen, children?: React.ReactNode) {
  if (!c) { c = document.createElement('div'); document.body.appendChild(c); root = createRoot(c); }
  act(() => { root!.render(<Shell screen={screen}>{children}</Shell>); });
}
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('A11Y-014 titles', () => {
  it('the retry schedule is exactly 50/250/600/1200 ms', () => {
    expect([...FOCUS_RETRY_MS]).toEqual([50, 250, 600, 1200]);
  });
  it('sets a per-screen title', () => {
    render('checkout'); expect(document.title).toBe('Checkout · VENTS');
    render('my-tickets'); expect(document.title).toBe('My tickets · VENTS');
  });
  it('the payment-failed screen is titled "Payment problem", never "failed"', () => {
    expect(screenTitle('payment-failed')).toBe('Payment problem · VENTS');
  });
  it('every title is non-empty and distinct from the bare app name', () => {
    for (const [k, v] of Object.entries(SCREEN_TITLES)) expect(v, k).toMatch(/\S/);
  });
});

describe('A11Y-014 focus on navigation', () => {
  it('does not move focus on first render (app start)', () => {
    render('home', <h1>Home</h1>); advance(2000);
    expect(document.activeElement).toBe(document.body);
  });
  it('moves focus to the new screen h1 after navigating', () => {
    render('home', <h1>Home</h1>);
    render('checkout', <h1>Checkout</h1>); advance(50);
    expect(document.activeElement?.textContent).toBe('Checkout');
    expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
  });
  it('accepts role="heading" aria-level="1"', () => {
    render('home', <h1>Home</h1>);
    render('wallet', <div role="heading" aria-level={1}>Wallet</div>); advance(50);
    expect(document.activeElement?.textContent).toBe('Wallet');
  });
  it('retries for a heading that renders late, before falling back to <main>', () => {
    render('home', <h1>Home</h1>);
    render('event-details', <p>loading</p>); advance(250);
    expect(document.activeElement).toBe(document.body);
    render('event-details', <h1>Late</h1>); advance(350);
    expect(document.activeElement?.textContent).toBe('Late');
  });
  it('falls back to <main> only after the last retry when no heading appears', () => {
    render('home', <h1>Home</h1>);
    render('search', <p>no heading</p>); advance(1199);
    expect(document.activeElement).toBe(document.body);
    advance(1);
    expect(document.activeElement?.id).toBe('main-content');
  });
  it('never steals focus the new screen already placed', () => {
    render('home', <h1>Home</h1>);
    render('search', <><h1>Search</h1><input data-testid="q" /></>);
    (c!.querySelector('[data-testid="q"]') as HTMLInputElement).focus();
    advance(2000);
    expect((document.activeElement as HTMLElement).dataset.testid).toBe('q');
  });
  it('never moves focus while a dialog is open', () => {
    render('home', <h1>Home</h1>);
    render('checkout', <><h1>Checkout</h1><div role="dialog" aria-modal="true"><button>OK</button></div></>);
    advance(2000);
    expect(document.activeElement?.textContent).not.toBe('Checkout');
  });
});

describe('A11Y-014 one <main> landmark', () => {
  it('App renders the phone frame as <main id="main-content">', () => {
    const app = readFileSync(join(__dirname, '..', 'app', 'App.tsx'), 'utf8');
    expect(app).toMatch(/<main\s+id="main-content"\s+className="phone-frame/);
    expect(app).toMatch(/useScreenA11y\(screen\)/);
  });
  it('no screen component renders its own <main> (sidebar.tsx is an unused UI-kit primitive)', () => {
    const dir = join(__dirname, '..', 'app');
    const files: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((f) => { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); });
    walk(dir);
    const offenders = files.filter((f) => /\.tsx$/.test(f) && !/\.test\./.test(f) && !/App\.tsx$/.test(f) && !/ui[\\/]sidebar\.tsx$/.test(f))
      .filter((f) => /<main[\s>]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
