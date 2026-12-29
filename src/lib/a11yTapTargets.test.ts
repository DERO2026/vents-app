import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A11Y-016 (text rows grow instead of clipping) and A11Y-018 (44px targets).
// Source-level checks on the specific elements: these screens are too heavy
// to mount here. A device pass is still required.
const src = (f: string) => readFileSync(join(__dirname, '..', 'app', 'components', f), 'utf8');

describe('A11Y-018 tap targets', () => {
  it('EventDetails text actions (Read more, Copy link, Report, Add to calendar, ...) are at least 44px tall', () => {
    const block = src('EventDetailsScreen.tsx').match(/const textAction: React\.CSSProperties = \{[\s\S]*?\n\};/)?.[0] ?? '';
    expect(block).toMatch(/minHeight: '44px'/);
  });
  it('Home "See all" is at least 44 x 44', () => {
    const btn = src('HomeScreen.tsx').match(/<button onClick=\{onServicesPress\}[^>]*>\s*See all/)?.[0] ?? '';
    expect(btn).toMatch(/minHeight: '44px'/); expect(btn).toMatch(/minWidth: '44px'/);
  });
});

describe('A11Y-016 text rows use min-height, not fixed height', () => {
  it('MyTickets Transfer and Show QR buttons', () => {
    const s = src('MyTicketsScreen.tsx');
    const transfer = s.match(/setTransferTicket\(ticket\); \}\}\s*style=\{\{[\s\S]*?\}\}/)?.[0] ?? '';
    const view = s.match(/onViewTicket\(ticket\); \}\}\s*style=\{\{[\s\S]*?\}\}/)?.[0] ?? '';
    for (const b of [transfer, view]) { expect(b).toMatch(/minHeight: '44px'/); expect(b).not.toMatch(/[^A-Za-z]height: '44px'/); }
  });
  it('Checkout has no fixed-height text button or field row left', () => {
    const s = src('CheckoutScreen.tsx');
    // Fixed heights remaining must be decorative (images, spinners, dividers, the round back button).
    const fixed = [...s.matchAll(/[^A-Za-z]height: '(\d+)px'/g)].map((m) => Number(m[1]));
    expect(fixed.filter((h) => h >= 44).sort((a, b) => a - b)).toEqual([56, 84]); // event thumbnail 56, error badge 84
  });
});
