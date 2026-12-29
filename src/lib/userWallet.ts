// Data-layer helpers for the customer-facing VENTS Wallet (0065_user_wallets.sql).
// Deliberately separate from anything organizer/provider-earnings-related
// (organizer_wallets, WalletScreen.tsx) and from VENTS Cents
// (vents_wallets/vc_transactions) -- this is a third, independent system:
// a deposit-funded, spendable, NEVER-withdrawable NGN balance.

import { supabase } from './supabase';
export { classifyWalletTransaction, type WalletTransactionKind } from './walletTransactionClassifier';

export interface UserWalletTransaction {
  id: string;
  type: 'deposit' | 'spend' | 'refund';
  amountKobo: number;
  description: string | null;
  referenceId: string | null;
  createdAt: string;
  // get_my_wallet_transactions returns SETOF user_wallet_transactions, whose
  // metadata column already carries real, authoritative fields depending on
  // type -- confirm_wallet_deposit writes paystack_reference/paystack_
  // verified_amount_kobo (0065), refund_ticket writes ticket_id/
  // platform_fee_absorbed_kobo (0075). Previously fetched but silently
  // dropped by this mapper -- never shown anywhere, even though it was
  // already authoritative, server-written data.
  metadata: Record<string, unknown>;
}

function mapTransactionRow(row: any): UserWalletTransaction {
  return {
    id: row.id,
    type: row.type,
    amountKobo: Number(row.amount_kobo),
    description: row.description ?? null,
    referenceId: row.reference_id ?? null,
    createdAt: row.created_at,
    metadata: (row.metadata && typeof row.metadata === 'object') ? row.metadata : {},
  };
}

// Lazily creates the wallet row on first call (get_my_wallet, 0065) --
// there is no separate "does my wallet exist" check needed anywhere else.
export async function fetchMyWalletBalanceKobo(): Promise<number> {
  const { data, error } = await supabase.rpc('get_my_wallet');
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return Number(row?.balance_kobo ?? 0);
}

export async function fetchMyWalletTransactions(limit = 50, offset = 0): Promise<UserWalletTransaction[]> {
  const { data, error } = await supabase.rpc('get_my_wallet_transactions', { p_limit: limit, p_offset: offset });
  if (error) throw error;
  return (data || []).map(mapTransactionRow);
}

// Deposits: see src/lib/walletDeposit.ts and wallet/DepositSheet.tsx -- the
// ONE client deposit path (server-minted reference, Paystack, then
// ?action=verify-deposit). The old depositToWallet helper here was unused and
// verified through a different endpoint; it was removed (wallet batch W13).

export interface WalletPaymentResult {
  /**
   * 'unconfirmed': the call timed out or never
   * got an answer from the server, so the debit MAY have happened. The caller
   * must not call it a failure and must retry with the SAME payment_ref --
   * the server answers 'already_paid' if the first attempt went through
   * (DEF-013, DEF-015).
   */
  status: 'success' | 'insufficient_balance' | 'error' | 'unconfirmed';
  /** Only set for status === 'insufficient_balance'. */
  balanceKobo?: number;
  neededKobo?: number;
  error?: string;
}

function parseWalletConfirmStatus(raw: string): WalletPaymentResult {
  if (raw === 'confirmed' || raw === 'already_paid') return { status: 'success' };
  if (raw === 'not_found') return { status: 'error', error: 'No matching purchase was found for this payment.' };
  if (typeof raw === 'string' && raw.startsWith('insufficient_balance')) {
    const [, have, need] = raw.split(':');
    return { status: 'insufficient_balance', balanceKobo: Number(have), neededKobo: Number(need) };
  }
  return { status: 'error', error: 'Wallet payment could not be completed.' };
}

// Pay for an existing ticket purchase (payment_ref from create_pending_
// purchase) directly out of the caller's own VENTS Wallet balance --
// 0066_wallet_payments.sql's confirm_ticket_payment_via_wallet. No
// Paystack popup involved: the wallet balance itself, checked and debited
// server-side under a row lock, is the proof of payment. Scoped to the
// ticket owner paying for themselves -- not available for a "Someone Else
// Pays" request (see that migration's header comment for why).
//
// DEF-015: the call is bounded. Without a bound a hung request left checkout
// on "Processing" forever. After WALLET_CONFIRM_TIMEOUT_MS the result is
// 'unconfirmed', never 'error': the server may still commit the debit.
// DEF-013: an error without a Postgres error code is a transport failure
// (no answer from the server), which is also 'unconfirmed'. Only an error the
// server itself raised (it has a code) is a definite 'error'.
export const WALLET_CONFIRM_TIMEOUT_MS = 25_000;

const UNCONFIRMED: WalletPaymentResult = {
  status: 'unconfirmed',
  error: "We couldn't confirm your Wallet payment yet. Tap Pay again to check it -- it will not charge you a second time.",
};

async function boundedWalletConfirm(
  rpcName: string,
  args: Record<string, string>,
  timeoutMs: number,
): Promise<WalletPaymentResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
  try {
    const call = Promise.resolve(supabase.rpc(rpcName, args));
    const outcome = await Promise.race([call, timeout]);
    if (outcome === 'timeout') return UNCONFIRMED;
    const { data, error } = outcome as { data: unknown; error: { message: string; code?: string } | null };
    if (error) {
      if (!error.code) return UNCONFIRMED;
      return { status: 'error', error: error.message };
    }
    return parseWalletConfirmStatus(data as string);
  } catch {
    // A thrown fetch/network error: no answer from the server either.
    return UNCONFIRMED;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function payTicketWithWallet(
  paymentRef: string,
  timeoutMs: number = WALLET_CONFIRM_TIMEOUT_MS,
): Promise<WalletPaymentResult> {
  return boundedWalletConfirm('confirm_ticket_payment_via_wallet', { p_payment_ref: paymentRef }, timeoutMs);
}

// Same bound and the same 'unconfirmed' outcome as payTicketWithWallet:
// confirm_service_booking_payment_via_wallet (0066) is idempotent per
// reference (row lock; 'already_paid' on a repeat), so the caller must
// re-check the SAME booking reference after an unconfirmed answer instead of
// creating a new booking (which would be debited again).
export async function payServiceBookingWithWallet(
  paymentRef: string,
  timeoutMs: number = WALLET_CONFIRM_TIMEOUT_MS,
): Promise<WalletPaymentResult> {
  return boundedWalletConfirm('confirm_service_booking_payment_via_wallet', { p_reference: paymentRef }, timeoutMs);
}

// Resolves the first ticket id for a wallet-ticket-purchase's payment_ref,
// so a wallet transaction receipt can deep-link into My Tickets. A single
// purchase can create several ticket rows sharing one payment_ref (a group
// buy) -- the first (by created_at) is used as the representative ticket,
// same convention confirm_ticket_payment_via_wallet itself uses internally
// (v_first_ticket_id) for its own notification. Scoped implicitly by
// select_tickets' RLS (own rows only) -- never trusts or needs an explicit
// user_id filter here. Returns null on no match rather than throwing, since
// "can't deep-link" is a normal, safe outcome this caller already handles.
export async function findTicketIdForPaymentRef(paymentRef: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('tickets')
    .select('id')
    .eq('payment_ref', paymentRef)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return data.id as string;
}
