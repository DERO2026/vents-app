import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { useState, type ReactElement } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTabs } from '../../lib/useTabs';
import { StateSelectScreen } from './StateSelectScreen';

vi.mock('../../lib/supabase', () => ({ supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }), upsert: async () => ({ error: null }), update: () => ({ eq: async () => ({ error: null }) }) }), rpc: async () => ({ data: null, error: null }) } }));
import { InterestsScreen } from './InterestsScreen';

let container: HTMLDivElement | null = null; let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; });
const mount = async (el: ReactElement) => {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => { root!.render(el); });
};
const key = async (el: Element, k: string) => { await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); }); };
const src = (f: string) => readFileSync(join(__dirname, f), 'utf8');

function Tabs() {
  const [t, setT] = useState<'a' | 'b' | 'c'>('a');
  const tabs = useTabs(['a', 'b', 'c'] as const, t, setT, 'x');
  return <div {...tabs.tabListProps('Demo')}>{(['a', 'b', 'c'] as const).map((k) => <button key={k} {...tabs.tabProps(k)} onClick={() => setT(k)}>{k}</button>)}</div>;
}

describe('A11Y-013: tab strips are real tabs', () => {
  it('roles, selection, roving tabindex and arrow keys', async () => {
    await mount(<Tabs />);
    const list = container!.querySelector('[role="tablist"]')!;
    expect(list.getAttribute('aria-label')).toBe('Demo');
    const tabs = () => Array.from(container!.querySelectorAll('[role="tab"]')) as HTMLElement[];
    expect(tabs().map((t) => [t.getAttribute('aria-selected'), t.tabIndex])).toEqual([['true', 0], ['false', -1], ['false', -1]]);
    tabs()[0].focus();
    await key(tabs()[0], 'ArrowRight');
    expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs()[1]);
    await key(tabs()[1], 'End'); expect(tabs()[2].getAttribute('aria-selected')).toBe('true');
    await key(tabs()[2], 'ArrowRight'); expect(tabs()[0].getAttribute('aria-selected')).toBe('true');   // wraps
    await key(tabs()[0], 'ArrowLeft'); expect(tabs()[2].getAttribute('aria-selected')).toBe('true');
  });
  it('My Tickets, Organizer Dashboard and Provider profile tab strips use it', () => {
    for (const [f, v] of [['MyTicketsScreen.tsx', 'ticketTabs'], ['OrganizerDashboard.tsx', 'dashTabs'], ['ServiceProviderProfileScreen.tsx', 'profileTabs']]) {
      expect(src(f)).toContain(`{...${v}.tabListProps(`);
      expect(src(f)).toContain(`{...${v}.tabProps(`);
    }
  });
  it('Home filter toggles announce on/off; section shortcuts do not pretend to be toggles', () => {
    const s = src('HomeScreen.tsx');
    expect(s).toContain("aria-pressed={isToggle ? active : undefined}");
    expect(s).toContain("const isToggle = label === 'This Weekend' || label === 'Free Events';");
    expect(s).toMatch(/aria-pressed=\{active\}\s*onClick=\{\(\) => setTempCategory/);
  });
});

describe('Sign-in: state picker is a keyboard-usable radio group', () => {
  it('radiogroup labelled by the heading; arrows select and move focus; Space selects', async () => {
    await mount(<StateSelectScreen onContinue={() => {}} />);
    const group = container!.querySelector('[role="radiogroup"]')!;
    expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toMatch(/Where are you/);
    const radios = () => Array.from(container!.querySelectorAll('[role="radio"]')) as HTMLElement[];
    expect(radios().length).toBeGreaterThan(30);
    expect(radios().filter((r) => r.tabIndex === 0)).toHaveLength(1);
    const cont = Array.from(container!.querySelectorAll('button')).find((b) => /Select your state/.test(b.textContent || ''))!;
    expect(cont.disabled).toBe(true);
    expect(document.getElementById(cont.getAttribute('aria-describedby')!)?.textContent).toMatch(/Choose your state/);
    radios()[0].focus();
    await key(radios()[0], 'ArrowDown');
    expect(radios()[1].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(radios()[1]);
    await key(radios()[1], 'ArrowUp'); await key(radios()[0], ' ');
    expect(radios()[0].getAttribute('aria-checked')).toBe('true');
    expect(cont.disabled).toBe(false);
    expect(cont.getAttribute('aria-describedby')).toBeNull();
  });
});

describe('A11Y-024: interest cards are checkboxes', () => {
  it('reachable by Tab, toggled by Space/Enter, state announced', async () => {
    await mount(<InterestsScreen userId="u1" onDone={() => {}} />);
    const group = container!.querySelector('[role="group"][aria-labelledby="interests-heading"]');
    expect(group).toBeTruthy();
    const boxes = Array.from(container!.querySelectorAll('[role="checkbox"]')) as HTMLElement[];
    expect(boxes.length).toBeGreaterThan(3);
    expect(boxes.every((b) => b.tabIndex === 0 && b.getAttribute('aria-checked') === 'false')).toBe(true);
    await key(boxes[0], ' ');
    expect(boxes[0].getAttribute('aria-checked')).toBe('true');
    await key(boxes[0], 'Enter');
    expect(boxes[0].getAttribute('aria-checked')).toBe('false');
  });
});

describe('A11Y-022: errors are announced', () => {
  it('form and banner errors are role="alert" on the main screens', () => {
    const expectAlert = (f: string, v: string, n: number) => {
      const re = new RegExp(`\\{${v} && \\(\\s*<(div|p|span) role="alert"`, 'g');
      expect((src(f).match(re) || []).length, `${f} ${v}`).toBe(n);
    };
    expectAlert('AuthScreen.tsx', 'errorMessage', 4);
    expectAlert('CheckoutScreen.tsx', 'payError', 1);
    expectAlert('ServiceProviderProfileScreen.tsx', 'bookingError', 1);
    expectAlert('EventDetailsScreen.tsx', 'bookingError', 1);
    expectAlert('WalletScreen.tsx', 'error', 1);
    expectAlert('SettingsScreen.tsx', 'errorMessage', 1);
    expectAlert('CreateEventScreen.tsx', 'errorMessage', 1);
  });
  it('the resend countdown is announced once, not every second', () => {
    const s = src('AuthScreen.tsx');
    expect(s).toContain("aria-label={resending ? 'Sending code' : resendCooldown > 0 ? `Resend code, available in ${cooldownStartSeconds} seconds` : 'Resend code'}");
    expect(s).toContain('aria-live="polite" data-testid="resend-ready-notice">{resendReadyNotice}</span>');
    expect(s).toContain("if (prev > 0 && resendCooldown <= 0) setResendReadyNotice('You can resend the code now.');");
  });
});

describe('A11Y-025: disabled controls say why', () => {
  it('checkout Pay names the reason when it is disabled', () => {
    const s = src('CheckoutScreen.tsx');
    expect(s).toContain('aria-describedby={disabledReason ?? undefined}');
    expect(s).toContain('<span id="checkout-pay-reason" className="sr-only">Calculating your total. Pay will be available in a moment.</span>');
    expect(s).toContain('<div id="checkout-quote-unavailable" role="alert"');
  });
  it('checkout policy links are buttons, not clickable text', () => {
    const s = src('CheckoutScreen.tsx');
    expect(s).not.toMatch(/<span onClick=\{\(\) => openExternalUrl\('https:\/\/getvents\.com\/(refunds|terms)'\)/);
  });
});
