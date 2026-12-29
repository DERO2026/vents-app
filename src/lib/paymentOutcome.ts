// DEF-016: what we actually know about the money when a ticket purchase step
// fails after checkout. The failure screen used to say "Payment Received,
// Ticket Pending" for every failure, including a Paystack charge that FAILED
// and a verification we could not complete -- telling buyers they had paid
// when they had not, or when nobody knew.
export type PurchaseFailureKind = 'paid' | 'not_paid' | 'unconfirmed';

export interface PurchaseOutcomeFacts {
  /** A free ticket: no payment exists. */
  isFree: boolean;
  /** True once payment is confirmed: wallet debit done, or Paystack verify returned success. */
  paymentConfirmed: boolean;
  /** Paystack verify status, when verify answered. */
  verifyStatus?: string;
}

export function classifyPurchaseFailure(f: PurchaseOutcomeFacts): PurchaseFailureKind {
  if (f.paymentConfirmed) return 'paid';
  if (f.isFree) return 'not_paid';
  // Only an explicit 'failed' from Paystack means no charge. 'abandoned' keeps
  // the existing hedge ("if you were charged, contact support").
  if (f.verifyStatus === 'failed') return 'not_paid';
  return 'unconfirmed';
}
