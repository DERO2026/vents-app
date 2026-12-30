import { useEffect, useState } from 'react';
import { supabase } from '../../../lib/supabase';
import { getVcBalance } from '../../../lib/vcBalanceCache';
import { settleMyEarnings } from '../../../lib/earningsSettlement';
import { formatNaira, isBackendUnavailable } from '../../../lib/workRoles';
import { workPage, workScroll, WorkBar, Tiles, Tile, WorkButton, ErrorNote } from './workUi';
import { PrivateAmount, BalanceVisibilityToggle } from '../BalancePrivacy';
import { ventsColors } from '../../../lib/ventsDesignTokens';
import { MASK_VC, privateAmount, useBalanceHidden } from '../../../lib/balancePrivacy';

interface Earnings {
  withdrawableKobo: number;
  // 0203: earned but not withdrawable yet (48 h after the event ends or the
  // booking completes). Null on a database without 0203.
  onHoldKobo: number | null;
  nextRelease: { kobo: number; at: string } | null;
  owedKobo: number | null;
  // Null when the withdrawal requests could not be read (WORK-02): '—',
  // never ₦0 / "None requested".
  pendingPayoutKobo: number | null;
  pendingPayoutSince: string | null;
  ventsWalletKobo: number | null;
  vcSpendable: number | null;
  vcLifetime: number | null;
  // 'not_live': the rewards functions are missing (0201 not applied) or the
  // read-only Preview refuses them; 'error': a real read failure. Neither
  // shows a reward figure.
  rep: null | { state: 'live' | 'not_live' | 'error'; creditedKobo: number; payoutsEnabled: boolean; open: number };
  // Neither the rewards summary nor the representative record could be
  // read: whether the person is a representative is unknown (WORK-02).
  repUnknown: boolean;
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

// VENTS Earn (approved mockup C): separately labelled balances, never
// added together. Withdraw and Statement open the existing earnings wallet
// (WalletScreen) -- for organizers AND service providers.
export function VentsEarningsScreen({ currentUser, onBack, onNavigate }: {
  currentUser: { id: string } | null;
  onBack: () => void;
  onNavigate: (screen: string) => void;
}) {
  const [data, setData] = useState<Earnings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!currentUser?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const settle = <T,>(p: PromiseLike<T>) => Promise.resolve(p).then((v) => v, (e) => ({ data: null, error: e }));
        // Apply matured settlement holds first, so "Withdrawable" here is the
        // same figure as the Earnings tab (one source, wallet batch W3).
        await settleMyEarnings();
        if (cancelled) return;
        const [wallet, payouts, vw, vc, tier, rep, recruiter, holds, owed] = await Promise.all([
          // '*' so on_hold_kobo (0203) is read when the column exists.
          settle(supabase.from('organizer_wallets').select('*').eq('organizer_id', currentUser.id).maybeSingle()),
          settle(supabase.from('organizer_withdrawal_requests').select('amount_kobo, created_at')
            .eq('organizer_id', currentUser.id).in('status', ['pending', 'processing']).order('created_at', { ascending: false })),
          settle(supabase.rpc('get_my_wallet')),
          settle(getVcBalance(currentUser.id)),
          settle(supabase.rpc('vc_tier_and_multiplier_for_user' as any, { p_user_id: currentUser.id })),
          // Server totals (0201), not a client sum over a paged list.
          settle(supabase.rpc('get_my_representative_performance' as any)),
          settle(supabase.from('recruiters').select('id').eq('id', currentUser.id).maybeSingle()),
          settle(supabase.rpc('get_earnings_holds' as any)),
          settle(supabase.from('earnings_recoveries' as any).select('amount_kobo, recovered_kobo').eq('owner_id', currentUser.id).is('settled_at', null)),
        ]);
        if (cancelled) return;
        if ((wallet as any)?.error) throw (wallet as any).error;
        const payoutsFailed = !!(payouts as any)?.error;
        const payoutRows: { amount_kobo: number; created_at: string }[] = payoutsFailed ? [] : ((payouts as any)?.data ?? []);
        const vwRow = Array.isArray((vw as any)?.data) ? (vw as any).data[0] : (vw as any)?.data;
        const tierRow = Array.isArray((tier as any)?.data) ? (tier as any).data[0] : (tier as any)?.data;
        const repData = (rep as any)?.data;
        const life: Record<string, { count: number; amount_kobo: number }> = repData?.lifecycle ?? {};
        const holdRows: { amount_kobo: number; release_at: string | null; blockers: string[] }[] = (holds as any)?.error ? [] : ((holds as any)?.data ?? []);
        const nextHold = holdRows
          .filter((h) => h.release_at && Array.isArray(h.blockers) && h.blockers.every((b) => b === 'not_yet'))
          .sort((a, b) => Date.parse(a.release_at!) - Date.parse(b.release_at!))[0];
        const onHold = (wallet as any)?.data?.on_hold_kobo;
        setData({
          withdrawableKobo: (wallet as any)?.data?.balance_kobo ?? 0,
          onHoldKobo: typeof onHold === 'number' ? onHold : null,
          nextRelease: nextHold ? { kobo: Number(nextHold.amount_kobo), at: nextHold.release_at! } : null,
          owedKobo: (owed as any)?.error ? null
            : ((owed as any)?.data ?? []).reduce((t: number, x: any) => t + Number(x.amount_kobo) - Number(x.recovered_kobo), 0),
          pendingPayoutKobo: payoutsFailed ? null : payoutRows.reduce((s, r) => s + (r.amount_kobo || 0), 0),
          pendingPayoutSince: payoutRows[0]?.created_at ?? null,
          ventsWalletKobo: typeof vwRow?.balance_kobo === 'number' ? vwRow.balance_kobo : null,
          vcSpendable: (vc as any)?.spendable ?? null,
          vcLifetime: tierRow?.lifetime_earned ?? null,
          // Before the rewards backend is deployed the RPC is missing:
          // a representative still shows as one, with no reward figure.
          rep: repData?.representative || ((rep as any)?.error && (recruiter as any)?.data)
            ? {
                state: !(rep as any)?.error ? 'live' : isBackendUnavailable((rep as any).error) ? 'not_live' : 'error',
                creditedKobo: Number(life.credited?.amount_kobo ?? 0),
                payoutsEnabled: !!repData?.payouts_enabled,
                open: ['pending_organizer', 'pending_review', 'approved', 'funded'].reduce((t, st) => t + Number(life[st]?.count ?? 0), 0),
              }
            : null,
          repUnknown: !repData?.representative && !!(rep as any)?.error && !isBackendUnavailable((rep as any).error) && !!(recruiter as any)?.error,
        });
      } catch (e: any) {
        if (!cancelled) setError(e?.message || 'Could not load your earnings.');
      }
    })();
    return () => { cancelled = true; };
  }, [currentUser?.id]);

  const dash = '—';
  const hidden = useBalanceHidden();
  const rep = data?.rep;

  return (
    <div data-testid="vents-earnings-screen" style={workPage}>
      <WorkBar title="Earnings" sub="Across your VENTS roles" onBack={onBack} right={<span style={{ marginLeft: 'auto' }}><BalanceVisibilityToggle size={18} color={ventsColors.ink2} /></span>} />
      <div style={workScroll}>
        {error && <ErrorNote>{error}</ErrorNote>}
        <Tiles>
          <Tile wide testId="earn-tile-withdrawable" k="Withdrawable · Earnings wallet"
            v={data ? <PrivateAmount>{formatNaira(data.withdrawableKobo)}</PrivateAmount> : dash} s="From ticket sales, bookings and rewards" />
          {data?.onHoldKobo != null && data.onHoldKobo > 0 && (
            <Tile wide testId="earn-tile-on-hold" k="On hold · not withdrawable yet" v={<PrivateAmount>{formatNaira(data.onHoldKobo)}</PrivateAmount>}
              s={data.nextRelease
                ? `Next ${privateAmount(formatNaira(data.nextRelease.kobo), hidden)} on ${new Date(data.nextRelease.at).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })} · 48 h after the event or booking`
                : '48 hours after the event ends or the booking is completed'} />
          )}
          {data?.owedKobo != null && data.owedKobo > 0 && (
            <Tile wide testId="earn-tile-owed" k="Owed from a refund" v={<PrivateAmount>{formatNaira(data.owedKobo)}</PrivateAmount>} s="Taken from your next earnings" />
          )}
          <Tile testId="earn-tile-pending" k="Pending payout"
            v={data && data.pendingPayoutKobo !== null ? <PrivateAmount>{formatNaira(data.pendingPayoutKobo)}</PrivateAmount> : dash}
            s={data && data.pendingPayoutKobo === null ? 'Could not load payouts'
              : data?.pendingPayoutSince ? `Requested ${shortDate(data.pendingPayoutSince)}` : 'None requested'} />
          <Tile testId="earn-tile-vents-wallet" k="VENTS Wallet"
            v={data?.ventsWalletKobo != null ? <PrivateAmount>{formatNaira(data.ventsWalletKobo)}</PrivateAmount> : dash} s="Spendable, not withdrawable"
            onClick={() => onNavigate('customer-wallet')} />
          <Tile testId="earn-tile-vc" k="VENTS Cents"
            v={data?.vcSpendable != null ? <PrivateAmount mask={MASK_VC}>{`${data.vcSpendable.toLocaleString()} VC`}</PrivateAmount> : dash}
            s={data?.vcLifetime != null ? `Lifetime ${privateAmount(`${data.vcLifetime.toLocaleString()} VC`, hidden, MASK_VC)}` : undefined}
            onClick={() => onNavigate('referral')} />
          {rep ? (
            rep.state !== 'live' ? (
              <Tile testId="earn-tile-rep" k="Representative" small v={rep.state === 'error' ? dash : 'Not live yet'}
                s={rep.state === 'error' ? 'Could not load rewards' : 'Rewards are not switched on yet'}
                onClick={() => onNavigate('representative-dashboard')} />
            ) : rep.creditedKobo > 0 ? (
              <Tile testId="earn-tile-rep" k="Representative" v={<PrivateAmount>{formatNaira(rep.creditedKobo)}</PrivateAmount>}
                s="Paid into your earnings wallet" onClick={() => onNavigate('representative-dashboard')} />
            ) : (
              <Tile testId="earn-tile-rep" k="Representative" small v="Not paid yet"
                s={rep.payoutsEnabled ? `${rep.open} reward${rep.open === 1 ? '' : 's'} in progress` : 'Payouts not open yet'}
                onClick={() => onNavigate('representative-dashboard')} />
            )
          ) : data?.repUnknown ? (
            <Tile testId="earn-tile-rep" k="Representative" small v={dash} s="Could not load rewards"
              onClick={() => onNavigate('representatives')} />
          ) : (
            <Tile testId="earn-tile-rep" k="Representative" small v="Not joined" s="₦50,000 per qualifying organizer"
              onClick={() => onNavigate('representatives')} />
          )}
        </Tiles>
        <WorkButton testId="earn-withdraw" onClick={() => onNavigate('earnings-wallet')}>Withdraw earnings</WorkButton>
        <div style={{ fontSize: 10.5, color: '#9AA0B8', padding: '0 4px' }}>
          Ticket earnings become withdrawable 48 hours after the event ends; service earnings 48 hours after the booking is
          completed. Each withdrawal is approved by two VENTS admins before it is sent to your bank.
        </div>
        <WorkButton ghost onClick={() => onNavigate('earnings-wallet')}>Statement</WorkButton>
      </div>
    </div>
  );
}
