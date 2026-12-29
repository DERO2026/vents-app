// A11Y-010 (screen-local overlays): the panel of a modal or full-screen
// overlay. Rendered only while the overlay is open, so the shared hook runs
// with open: true -- focus moves in, Tab stays inside, Escape closes, focus
// returns to whatever opened it.
import type { CSSProperties, MouseEventHandler, ReactNode } from 'react';
import { useDialogA11y } from '../../../lib/useDialogA11y';

export interface DialogPanelProps {
  /** Accessible name, e.g. "Transfer ticket". */
  label: string;
  onClose?: () => void;
  /** false for flows that must not be dismissed by Escape mid-step. */
  closeOnEscape?: boolean;
  style?: CSSProperties;
  className?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
  'data-testid'?: string;
  children?: ReactNode;
}

export function DialogPanel({ label, onClose, closeOnEscape = true, style, className, onClick, children, ...rest }: DialogPanelProps) {
  const { dialogProps } = useDialogA11y({ open: true, onClose, closeOnEscape });
  const { ['aria-labelledby']: _unused, ...props } = dialogProps;
  return (
    <div {...props} aria-label={label} style={style} className={className} onClick={onClick} data-testid={rest['data-testid']}>
      {children}
    </div>
  );
}
