import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { useState } from 'react';
import { useDialogA11y } from './useDialogA11y';

vi.mock('./supabase', () => ({ supabase: { from: () => ({ insert: async () => ({ error: null }) }) } }));
vi.mock('./externalLink', () => ({ openExternalUrl: () => {} }));
import { ReportModal } from '../app/components/ReportModal';
import { VentsCentsInfoModal } from '../app/components/VentsCentsInfoModal';
import { AdminMoreSheet } from '../app/components/admin/AdminMoreSheet';
import { ConfirmModal } from '../app/components/admin/adminShared';
import { PickerSheet } from '../app/components/shared/PickerSheet';
import { useExternalLinkWarning } from '../app/components/ExternalLinkWarningModal';

// A11Y-010: labelled modal dialogs; focus in, Tab trapped, Escape closes,
// focus returns to the opener.

let c: HTMLDivElement | null = null; let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); c?.remove(); c = null; root = null; });
function mount(el: React.ReactElement) {
  c = document.createElement('div'); document.body.appendChild(c); root = createRoot(c);
  act(() => { root!.render(el); });
}
const key = (k: string, shift = false) => act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey: shift, bubbles: true })); });
const dialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]') as HTMLElement | null;

function Harness() {
  const [open, setOpen] = useState(false);
  const { dialogProps, titleId } = useDialogA11y({ open, onClose: () => setOpen(false) });
  return (<>
    <button data-testid="opener" onClick={() => setOpen(true)}>Open</button>
    {open && <div {...dialogProps}><h2 id={titleId}>Title</h2><button>One</button><button>Two</button></div>}
  </>);
}

describe('useDialogA11y behaviour', () => {
  it('moves focus in, traps Tab both ways, closes on Escape and restores focus to the opener', () => {
    mount(<Harness />);
    const opener = c!.querySelector('[data-testid="opener"]') as HTMLButtonElement;
    opener.focus();
    act(() => { opener.click(); });
    const d = dialog()!;
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-labelledby')!)?.textContent).toBe('Title');
    expect(document.activeElement?.textContent).toBe('One');
    (d.querySelectorAll('button')[1] as HTMLElement).focus();
    key('Tab'); expect(document.activeElement?.textContent).toBe('One');
    key('Tab', true); expect(document.activeElement?.textContent).toBe('Two');
    key('Escape');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

const TIERS = { tierLadder: [], ngnPer1000Vc: 500, tierLabels: {}, tierColors: {}, fmtMultiplier: (m: any) => String(m) };
const cases: [string, (onClose: () => void) => React.ReactElement, RegExp][] = [
  ['ReportModal', (f) => <ReportModal reporterId="u" targetType="event" targetId="e" targetName="Gig" onClose={f} />, /Report Event/],
  ['VentsCentsInfoModal', (f) => <VentsCentsInfoModal onClose={f} profileAward={1} referredAward={1} checkinAward={1} referrerCheckinAward={1} {...TIERS} />, /About VENTS Cents/],
  ['ConfirmModal', (f) => <ConfirmModal title="Delete?" message="m" onConfirm={() => {}} onCancel={f} />, /Delete\?/],
  ['PickerSheet', (f) => <PickerSheet title="Choose state" options={[{ value: 'a', label: 'A' }]} value="" onSelect={() => {}} onClose={f} />, /Choose state/],
];

describe('A11Y-010 dialogs', () => {
  for (const [name, make, label] of cases) {
    it(`${name}: labelled modal dialog, Escape closes`, () => {
      const onClose = vi.fn();
      mount(make(onClose));
      const d = dialog();
      expect(d, name).toBeTruthy();
      expect(d!.getAttribute('aria-modal')).toBe('true');
      expect(document.getElementById(d!.getAttribute('aria-labelledby')!)?.textContent).toMatch(label);
      expect(d!.contains(document.activeElement)).toBe(true);
      key('Escape');
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  }
  it('AdminMoreSheet: named modal dialog, Escape closes, nothing rendered when closed', () => {
    const onClose = vi.fn();
    mount(<AdminMoreSheet open={false} onClose={onClose} onNavigate={() => {}} activeView={'overview' as any} isRoot={false} isSuperAdmin={false} />);
    expect(dialog()).toBeNull();
    act(() => root!.render(<AdminMoreSheet open onClose={onClose} onNavigate={() => {}} activeView={'overview' as any} isRoot={false} isSuperAdmin={false} />));
    expect(dialog()?.getAttribute('aria-label')).toBe('More admin sections');
    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    key('Escape'); expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('ExternalLinkWarningModal: labelled dialog; Escape cancels', () => {
    function H() { const { requestOpen, modal } = useExternalLinkWarning(); return <><button onClick={() => requestOpen('https://example.org')}>go</button>{modal}</>; }
    mount(<H />);
    act(() => { (c!.querySelector('button') as HTMLButtonElement).click(); });
    expect(document.getElementById(dialog()!.getAttribute('aria-labelledby')!)?.textContent).toMatch(/leaving VENTS/);
    key('Escape'); expect(dialog()).toBeNull();
  });
});
