// One consistent source for withdrawable earnings (wallet batch W3).
//
// Withdrawable earnings are organizer_wallets.balance_kobo AFTER matured
// settlement holds have been moved into it (0203 settle_my_earnings: ticket
// earnings 48 hours after the event ends, service earnings 48 hours after the
// booking is completed). Every screen that shows a withdrawable figure calls
// this first, so the Earnings tab, the wallet summary card, VENTS Earn and the
// representative dashboard never disagree.
//
// Best effort and never throws: the RPC is refused in the read-only Preview
// and absent on a database without 0203. The settlement rules themselves are
// server-side and unchanged; this only asks the server to apply them now
// instead of waiting for the daily job.
import { supabase } from './supabase';

export interface SettleResult {
  /** True when the server moved held earnings or recovered a refund shortfall. */
  moved: boolean;
}

export async function settleMyEarnings(): Promise<SettleResult> {
  try {
    const { data, error } = await supabase.rpc('settle_my_earnings' as any);
    if (error || !data) return { moved: false };
    const d = data as { released_kobo?: number; recovered_kobo?: number };
    return { moved: Number(d.released_kobo ?? 0) > 0 || Number(d.recovered_kobo ?? 0) > 0 };
  } catch {
    return { moved: false };
  }
}

/** A balance that may still be loading or may have failed: never shown as 0 when unknown. */
export type BalanceState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ok'; kobo: number };
