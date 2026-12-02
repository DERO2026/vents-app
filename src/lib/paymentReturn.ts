// What a Paystack return (?reference= / vents://payment?ref=) was for, and what
// the person is told once the server has verified it (wallet batch W6).
// The reference prefixes are the ones the server mints and the webhook routes on.
export type PaymentReturnKind = 'wallet_deposit' | 'transfer_fee' | 'service_booking' | 'ai_subscription' | 'ticket';

export function paymentReturnKind(reference: string): PaymentReturnKind {
  if (reference.startsWith('wdep_')) return 'wallet_deposit';
  if (reference.startsWith('txf_')) return 'transfer_fee';
  if (reference.startsWith('BKG-')) return 'service_booking';
  if (reference.startsWith('aisub_')) return 'ai_subscription';
  return 'ticket';
}

/** Only ever called after the server's answer: 'success' means verified, 'pending' means still processing. */
export function paymentReturnMessage(kind: PaymentReturnKind, outcome: 'success' | 'pending'): string {
  if (outcome === 'pending') {
    return kind === 'wallet_deposit'
      ? 'Your deposit is still being processed by Paystack. Your wallet balance will update as soon as it is confirmed.'
      : 'Your payment is still being processed by Paystack. We will update it as soon as it is confirmed.';
  }
  switch (kind) {
    case 'wallet_deposit': return 'Deposit received. Your VENTS Wallet balance is updated.';
    case 'transfer_fee': return 'Transfer fee payment confirmed.';
    case 'service_booking': return 'Payment confirmed. Your booking is paid.';
    case 'ai_subscription': return 'Subscription payment confirmed.';
    case 'ticket': return 'Payment confirmed! Your ticket is in Tix.';
  }
}
