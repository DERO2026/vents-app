import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { useState } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DialogPanel } from './DialogPanel';

let container: HTMLDivElement | null = null; let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; });

function Host({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button id="opener" onClick={() => setOpen(true)}>Open</button>
      {open && (
        <div style={{ position: 'fixed', inset: 0 }}>
          <DialogPanel label="Transfer ticket" onClose={() => { onClose(); setOpen(false); }}>
            <button id="first">First</button><input id="mid" /><button id="last">Last</button>
          </DialogPanel>
        </div>
      )}
    </div>
  );
}
const press = async (k: string, shift = false) => { await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey: shift, bubbles: true })); }); };

describe('A11Y-010 screen-local overlays: DialogPanel', () => {
  it('named modal dialog; focus moves in, Tab wraps, Escape closes, focus returns to the opener', async () => {
    const onClose = vi.fn();
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
    await act(async () => { root!.render(<Host onClose={onClose} />); });
    const opener = document.getElementById('opener') as HTMLButtonElement;
    opener.focus();
    await act(async () => { opener.click(); });
    const dlg = container.querySelector('[role="dialog"]')!;
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(dlg.getAttribute('aria-label')).toBe('Transfer ticket');
    expect(dlg.hasAttribute('aria-labelledby')).toBe(false);   // no dangling id
    expect(document.activeElement?.id).toBe('first');
    (document.getElementById('last') as HTMLElement).focus();
    await press('Tab');
    expect(document.activeElement?.id).toBe('first');
    await press('Tab', true);
    expect(document.activeElement?.id).toBe('last');
    await press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('the screen-local overlays named in the tracker use it', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
    const expectPanel = (f: string, labels: string[]) => labels.forEach((l) => expect(src(f), `${f}: ${l}`).toContain(`<DialogPanel label="${l}" onClose={`));
    expectPanel('MyTicketsScreen.tsx', ['Transfer ticket']);
    expectPanel('WalletScreen.tsx', ['Withdraw', 'Change withdrawal PIN', 'Bank account', 'Confirm your password']);
    expectPanel('ConversationScreen.tsx', ['Image', 'Message actions', 'Search messages']);
    expectPanel('ExploreScreen.tsx', ['Message requests']);
  });

  it('icon-only close buttons have a name; text buttons keep their visible text as their name', () => {
    const t = readFileSync(join(__dirname, '..', 'MyTicketsScreen.tsx'), 'utf8');
    expect(t.match(/onClick=\{closeTransferModal\} aria-label="Close"/g)).toHaveLength(1);
    expect(readFileSync(join(__dirname, '..', 'ExploreScreen.tsx'), 'utf8')).toContain('onClick={() => setShowRequests(false)} aria-label="Back"');
  });
});
