import { describe, it, expect } from 'vitest';
import { classifyPurchaseFailure } from './paymentOutcome';

describe('DEF-016: classify a failed purchase step by what is known about the money', () => {
  it('confirmed payment (wallet debit or Paystack verify success) -> paid', () => {
    expect(classifyPurchaseFailure({ isFree: false, paymentConfirmed: true })).toBe('paid');
  });
  it('Paystack says failed -> not_paid', () => {
    expect(classifyPurchaseFailure({ isFree: false, paymentConfirmed: false, verifyStatus: 'failed' })).toBe('not_paid');
  });
  it('verify could not answer -> unconfirmed', () => {
    expect(classifyPurchaseFailure({ isFree: false, paymentConfirmed: false })).toBe('unconfirmed');
  });
  it('abandoned keeps the hedge -> unconfirmed', () => {
    expect(classifyPurchaseFailure({ isFree: false, paymentConfirmed: false, verifyStatus: 'abandoned' })).toBe('unconfirmed');
  });
  it('free ticket -> not_paid (no payment exists)', () => {
    expect(classifyPurchaseFailure({ isFree: true, paymentConfirmed: false })).toBe('not_paid');
  });
});
