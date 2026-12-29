import { describe, it, expect, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { PaymentFailedScreen } from './PaymentFailedScreen';

let c: HTMLDivElement | null = null; let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); c?.remove(); c = null; root = null; });
function render(kind?: any) {
  c = document.createElement('div'); document.body.appendChild(c); root = createRoot(c);
  act(() => { root!.render(<PaymentFailedScreen eventTitle="Gig" reference="vnt_1" message="m" kind={kind} onGoHome={() => {}} />); });
  return c!.textContent || '';
}

describe('DEF-016: the failure screen never claims a payment that was not confirmed', () => {
  it('paid (default) keeps the original wording', () => {
    const t = render(); expect(t).toMatch(/Payment Received, Ticket Pending/); expect(t).toMatch(/went through/);
  });
  it('unconfirmed does not say the payment went through', () => {
    const t = render('unconfirmed');
    expect(t).toMatch(/We Couldn't Confirm Your Payment/);
    expect(t).not.toMatch(/Payment Received|went through, but/);
    expect(t).toMatch(/don't pay again yet/);
  });
  it('not_paid says it was not completed and never claims receipt', () => {
    const t = render('not_paid');
    expect(t).toMatch(/Payment Not Completed/);
    expect(t).not.toMatch(/Payment Received|went through/);
  });
  it('the reference is still shown for support in every variant', () => {
    for (const k of [undefined, 'unconfirmed', 'not_paid']) { expect(render(k)).toMatch(/vnt_1/); act(() => root!.unmount()); root = null; }
  });
});
