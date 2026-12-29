// Account deletion is blocked while obligations are unresolved (migration
// 0261). The server is authoritative: delete_own_account refuses with
//   ACCOUNT_DELETION_BLOCKED: code[,code...]
// and get_my_account_deletion_blockers() lists the caller's codes so the
// app can explain before the user types DELETE. Codes only, no amounts.

import { supabase } from './supabase';

export const DELETION_BLOCKER_MESSAGES: Record<string, string> = {
  customer_wallet_balance: 'Your VENTS Wallet still has money in it. Spend it or contact support to settle it.',
  organizer_wallet_balance: 'Your organizer earnings (available or pending) have not been paid out yet.',
  pending_withdrawal: 'A withdrawal is still being processed.',
  upcoming_event_with_tickets: 'You have an upcoming event with tickets sold. It must end or be cancelled (with refunds) first.',
  refund_in_progress: 'A refund to you, or for one of your events, is still being processed.',
  service_booking_in_progress: 'A service booking (as customer or provider) has not been completed yet.',
  open_dispute: 'A service booking dispute is still open.',
  representative_reward_pending: 'A representative reward claim is still on hold or being reviewed.',
  payment_under_review: 'One of your payments is being reviewed by our team.',
  payout_exception_open: 'A payout issue on your organizer account is still being resolved.',
};

const UNKNOWN = 'There is an open item on your account that must be resolved first. Contact support@getvents.com.';

export function deletionBlockerMessage(code: string): string {
  return DELETION_BLOCKER_MESSAGES[code] ?? UNKNOWN;
}

/** Codes from a delete_own_account error, or null if it was not a block. */
export function parseDeletionBlocked(err: unknown): string[] | null {
  const msg = typeof err === 'object' && err !== null && 'message' in err ? String((err as any).message) : String(err ?? '');
  const m = /ACCOUNT_DELETION_BLOCKED:\s*([a-z_,]+)/.exec(msg);
  if (!m) return null;
  return m[1].split(',').filter(Boolean);
}

/**
 * The signed-in user's blockers. [] when there are none OR when the server
 * does not have 0261 yet (the delete call itself stays authoritative).
 */
export async function fetchDeletionBlockers(): Promise<string[]> {
  try {
    const { data, error } = await supabase.rpc('get_my_account_deletion_blockers' as any);
    if (error || !Array.isArray(data)) return [];
    return (data as unknown[]).filter((c): c is string => typeof c === 'string');
  } catch {
    return [];
  }
}
