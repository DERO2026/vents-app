// VENTS Wallet deposits (customer wallet, user_wallets): the ONE client path.
//
// initiate_wallet_deposit (server) mints the reference and validates the
// amount; Paystack takes the payment; the server then verifies the reference
// with Paystack and credits only Paystack's verified amount
// (/api/webhook/paystack?action=verify-deposit, and the webhook as a
// fallback). A deposit is never reported as received until that server
// verification says so.
import { supabase, getAuthToken } from './supabase';
import { apiUrl } from './apiBase';

// After a deposit that may still complete (bank transfer, USSD, Paystack window
// closed early), check the balance again at these delays.
export const PENDING_DEPOSIT_RECHECK_MS = [15_000, 45_000, 120_000];

export type DepositVerification =
  | { kind: 'verified' }
  /** Paystack is still processing it (bank transfer, USSD): it will be credited when it completes. */
  | { kind: 'pending' }
  /** No completed payment for this reference (yet). */
  | { kind: 'not_completed' }
  | { kind: 'failed' }
  | { kind: 'error'; message: string };

export async function verifyWalletDeposit(reference: string): Promise<DepositVerification> {
  try {
    const token = await getAuthToken();
    const res = await fetch(apiUrl('/api/webhook/paystack?action=verify-deposit'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reference }),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json?.status === 'success') return { kind: 'verified' };
    if (json?.status === 'pending') return { kind: 'pending' };
    if (json?.status === 'abandoned') return { kind: 'not_completed' };
    if (json?.status === 'failed') return { kind: 'failed' };
    return { kind: 'error', message: json?.error || 'Could not verify this deposit. If you were charged, contact support with your reference.' };
  } catch {
    return { kind: 'error', message: 'Could not verify this deposit. If you were charged, contact support with your reference.' };
  }
}

export async function initiateWalletDeposit(amountKobo: number): Promise<{ reference: string; amountKobo: number }> {
  const { data, error } = await supabase.rpc('initiate_wallet_deposit', { p_amount_kobo: amountKobo });
  if (error) throw error;
  const reference: string = (data as any)?.reference;
  const confirmed = Number((data as any)?.amountKobo);
  if (!reference || !(confirmed > 0)) throw new Error('Could not start this deposit.');
  return { reference, amountKobo: confirmed };
}

/** What the person is told after each verification answer. */
export function depositOutcomeMessage(v: DepositVerification, closedEarly: boolean): string {
  switch (v.kind) {
    case 'verified': return 'Deposit received.';
    case 'pending': return 'Your payment is still being processed by Paystack. Your balance will update as soon as it is confirmed.';
    case 'not_completed': return closedEarly
      ? 'No completed payment yet. If you finished paying (for example by bank transfer), your balance will update automatically once Paystack confirms it.'
      : 'Payment was not completed. If you were charged, contact support with your reference.';
    case 'failed': return 'Payment failed. You have not been charged.';
    case 'error': return v.message;
  }
}
