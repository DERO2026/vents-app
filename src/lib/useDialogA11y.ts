import { useEffect, useId, useRef } from 'react';

// A11Y-010: one behaviour for every modal dialog and bottom sheet.
//  - the panel is a labelled modal dialog (role, aria-modal, aria-labelledby);
//  - on open, focus moves into it (first focusable control, else the panel);
//  - Tab and Shift+Tab stay inside it;
//  - Escape closes it (unless `closeOnEscape` is false, e.g. a step that must
//    not be dismissed mid-submit);
//  - on close, focus returns to the control that opened it.

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',');

export interface DialogA11yOptions {
  open: boolean;
  onClose?: () => void;
  closeOnEscape?: boolean;
}

export function useDialogA11y<T extends HTMLElement = HTMLDivElement>({ open, onClose, closeOnEscape = true }: DialogA11yOptions) {
  const panelRef = useRef<T | null>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    if (panel) {
      const first = panel.querySelector<HTMLElement>(FOCUSABLE);
      if (first) first.focus({ preventScroll: true });
      else { if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1'); panel.focus({ preventScroll: true }); }
    }
    const onKey = (e: KeyboardEvent) => {
      const p = panelRef.current;
      if (!p) return;
      if (e.key === 'Escape' && closeOnEscape && onCloseRef.current) {
        e.stopPropagation(); onCloseRef.current(); return;
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(p.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) { e.preventDefault(); return; }
      const firstEl = items[0]; const lastEl = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === firstEl || !p.contains(active))) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && (active === lastEl || !p.contains(active))) { e.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
  }, [open, closeOnEscape]);

  const dialogProps = {
    ref: panelRef,
    role: 'dialog' as const,
    'aria-modal': true as const,
    'aria-labelledby': titleId,
  };
  return { dialogProps, titleId, panelRef };
}
