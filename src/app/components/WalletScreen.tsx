import React, { useState, useEffect, useRef } from 'react';
import { DialogPanel } from './shared/DialogPanel';
import { ventsColors, ventsStatusColors } from '../../lib/ventsDesignTokens';
import { ArrowLeft, Wallet, TrendingUp, ArrowDownCircle, Plus, AlertCircle, Check, ChevronDown, Star, Trash2, Eye, EyeOff, ShieldCheck, Receipt, Ticket, Landmark } from 'lucide-react';
import { supabase, getAuthToken } from '../../lib/supabase';
import { PickerSheet } from './shared/PickerSheet';
import { analytics } from '../../lib/analyticsEvents';
import { apiUrl } from '../../lib/apiBase';
import { Sentry } from '../../lib/sentry';
import { friendlyOperationalError } from '../../lib/operationalStatus';
import { OtpCodeBoxes } from './OtpCodeBoxes';
import { isBackendUnavailable } from '../../lib/workRoles';
import { settleMyEarnings, type BalanceState } from '../../lib/earningsSettlement';
import {
  PIN_LENGTH, pinProblem, fetchPinStatus, createPin, requestWithdrawal, fetchMyWithdrawals,
  stageInfo, STAGE_TONE_COLORS, type WithdrawalPinStatus, type WithdrawalStage,
} from '../../lib/withdrawals';
import { PrivateAmount, BalanceVisibilityToggle } from './BalancePrivacy';
import { privateAmount, useBalanceHidden } from '../../lib/balancePrivacy';

interface WalletScreenProps {
  currentUser: { id: string; email: string; full_name: string | null; role: string; isOrganizer?: boolean; is_service_provider?: boolean } | null;
  onBack: () => void;
  /** Rendered inside the unified wallet's Earnings tab: no own header/back button. */
  embedded?: boolean;
  /** The withdrawable balance (after settlement) for the wallet's summary card: the one source (W2/W3). */
  onEarningsChange?: (state: BalanceState) => void;
  /** Incremented by the parent to ask for a fresh load (app resume, deposits, payments). */
  refreshSignal?: number;
}

interface WalletData {
  balance_kobo: number;
  total_earned_kobo: number;
  pending_kobo: number;
  // 0203: earned but not yet withdrawable -- ticket earnings until 48 hours
  // after the event ends, provider earnings until 48 hours after the
  // booking is completed. Absent before 0203 is applied (read as 0).
  on_hold_kobo?: number;
}

// 0203 settlement summary for the earnings card; null until loaded or when
// the tables are not there yet (database without 0203).
interface SettlementSummary {
  nextReleaseKobo: number;
  nextReleaseAt: string | null;
  // Held amounts that are paused by something other than time (a pending
  // refund, a review hold, a dispute, a booking not yet completed).
  pausedKobo: number;
  pausedReason: string | null;
  owedKobo: number;
}

// get_earnings_holds blockers -> what the earner is told.
const HOLD_BLOCKER_TEXT: Record<string, string> = {
  not_completed: 'waiting for the booking to be marked completed',
  refund_pending: 'a refund is being processed',
  admin_hold: 'under review by VENTS',
  payment_dispute: 'a payment dispute is open',
  event_deleted: 'the event was removed',
  event_hidden_by_admin: 'the event is under review',
  booking_cancelled: 'the booking was cancelled',
  refund_pending_unlinked: 'a refund on this event is being processed',
  customer_dispute: 'the customer reported a problem; VENTS is reviewing it',
  dispute_upheld: 'VENTS upheld the customer\'s complaint',
  event_end_unknown: 'the event has no end time',
};

// A ledger row's metadata is a free-form jsonb column -- older rows (or
// rows written before 0039_wallet_transaction_metadata.sql) may have none,
// or only the bank_name/account_number/account_name shape complete_organizer_payout
// has always written. Every field here is therefore optional -- the detail
// screen must show "Not available" rather than fabricate anything missing.
interface TxnMetadata {
  bank_name?: string;
  account_number?: string;
  account_name?: string;
  event_title?: string;
  ticket_type?: string;
  quantity?: number;
  gross_kobo?: number;
  buyer_fee_kobo?: number;
  // 0203/0208: the organizer platform deduction and the net actually credited.
  organizer_deduction_kobo?: number;
  net_kobo?: number;
  fee_model?: string;
  paystack_reference?: string;
  buyer_name?: string;
  buyer_email?: string;
  buyer_phone?: string;
}

interface Transaction {
  id: string;
  type: 'credit' | 'debit' | 'payout' | 'cancelled_payout_refund' | 'refund' | 'representative_reward' | 'representative_reward_reversal' | 'payout_reversal' | 'recovery_deduction';
  amount_kobo: number;
  description: string | null;
  withdrawal_request_id: string | null;
  metadata: TxnMetadata | null;
  created_at: string;
}

// organizer_withdrawal_requests rows that never generate an organizer_transactions
// ledger row (pending/processing -- no money has permanently moved yet; failed/
// rejected -- the debit was reversed, net wallet effect is zero) are shown
// directly from this table so a withdrawal's full lifecycle is visible even
// when the ledger itself has nothing to say about it. Per product decision:
// we do NOT fabricate ledger rows for these -- this table is the authoritative
// record of a withdrawal that didn't (yet, or ever) complete.
interface WithdrawalRequest {
  id: string;
  amount_kobo: number;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'rejected' | 'cancelled' | 'reversed';
  bank_name: string | null;
  bank_code: string | null;
  account_number: string | null;
  account_name: string | null;
  paystack_reference: string | null;
  transfer_code: string | null;
  admin_note: string | null;
  created_at: string;
  updated_at: string;
  /** 0211: the authoritative stage from get_my_withdrawals (first/second approval, ...). */
  stage?: WithdrawalStage | null;
}

// A unified, sortable feed item -- either a ledger row (organizer_transactions)
// or a still-pending/failed/rejected withdrawal request that has no ledger
// counterpart yet. Completed and cancelled withdrawal requests are NOT
// included as their own feed item -- they're already represented by the
// 'payout' / 'cancelled_payout_refund' ledger rows those functions write,
// and including both would show the same withdrawal twice.
type FeedItem =
  | { kind: 'ledger'; sortKey: string; row: Transaction }
  | { kind: 'withdrawal_request'; sortKey: string; row: WithdrawalRequest };

// Money actually leaving the wallet vs. coming into/back into it — used to
// pick the icon, color, and +/- sign for each transaction row.
const CREDIT_TYPES = new Set(['credit', 'cancelled_payout_refund', 'representative_reward', 'payout_reversal']);
const TYPE_LABELS: Record<string, string> = {
  credit: 'Ticket Sale',
  debit: 'Withdrawal',
  payout: 'Withdrawal',
  cancelled_payout_refund: 'Withdrawal Cancelled — Refunded',
  representative_reward: 'Representative Reward',
  representative_reward_reversal: 'Representative Reward Reversed',
  // The bank sent a completed withdrawal back (0202): money returned to available.
  payout_reversal: 'Withdrawal Reversed — Returned to Balance',
  refund: 'Ticket Refund',
  // 0203: a refund your balance could not cover at the time, recovered from
  // later earnings.
  recovery_deduction: 'Refund Recovered from Earnings',
};

const WITHDRAWAL_REQUEST_LABELS: Record<WithdrawalRequest['status'], string> = {
  pending: 'Withdrawal Requested',
  processing: 'Withdrawal Processing',
  failed: 'Withdrawal Failed — Refunded',
  rejected: 'Withdrawal Rejected — Refunded',
  completed: 'Withdrawal',
  cancelled: 'Withdrawal Cancelled — Refunded',
  reversed: 'Withdrawal Reversed — Returned to Balance',
};

// Masks a bank account number down to its last 4 digits (e.g. "0123456789"
// -> "•••••• 6789"). Never render a full account number anywhere in this
// screen -- the audit found no DB-layer masking, so it has to happen here.
function maskAccountNumber(acct: string | null | undefined): string {
  if (!acct) return 'Not available';
  const digits = acct.replace(/\s/g, '');
  if (digits.length <= 4) return digits;
  return '•'.repeat(Math.max(0, digits.length - 4)) + digits.slice(-4);
}

const PAGE_SIZE = 30;

interface BankAccount {
  id: string;
  bank_name: string;
  bank_code: string | null;
  account_number: string;
  account_name: string;
  recipient_code: string | null;
  is_default: boolean;
}

interface Bank {
  name: string;
  code: string;
}

function fmt(kobo: number) {
  return '₦' + (kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function authedFetch(path: string, body: any) {
  const token = await getAuthToken();
  const res = await fetch(apiUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Request failed');
  return json;
}

const sectionHeading: React.CSSProperties = { fontSize: '13px', fontWeight: 700, color: ventsColors.ink2, letterSpacing: '0.06em', textTransform: 'uppercase', marginBottom: '12px' };
// Inside the unified wallet: the same section heading as the Wallet tab's "Recent transactions".
const embeddedSectionHeading: React.CSSProperties = { margin: '0 0 12px', fontSize: 18, fontWeight: 600, color: ventsColors.white };

export function WalletScreen({ currentUser, onBack, embedded = false, onEarningsChange, refreshSignal }: WalletScreenProps) {
  const balanceHidden = useBalanceHidden();
  // Earnings/withdrawal/bank-account sections only apply to accounts that
  // can actually earn -- a plain attendee has no organizer_wallets row, so
  // showing an always-₦0.00 "Earnings" card and an "Add Bank" action they
  // can never use would be confusing, not just visually redundant.
  const [wallet, setWallet] = useState<WalletData | null>(null);
  // Representatives earn into this same wallet (VENTS Earn rewards, 0201)
  // without holding an organizer or provider capability, so anyone with an
  // earnings balance or history also gets the withdrawal and bank sections.
  // request_organizer_payout itself has no capability gate; this only
  // decides what the screen offers.
  const hasEarnings = !!wallet && (wallet.total_earned_kobo > 0 || wallet.balance_kobo > 0 || wallet.pending_kobo > 0 || (wallet.on_hold_kobo ?? 0) > 0);
  const [settlement, setSettlement] = useState<SettlementSummary | null>(null);
  const isEarner = !!currentUser?.isOrganizer || currentUser?.role === 'admin' || currentUser?.role === 'sub-admin' || currentUser?.is_service_provider === true || hasEarnings;
  const [txns, setTxns] = useState<Transaction[]>([]);
  const [withdrawalRequests, setWithdrawalRequests] = useState<WithdrawalRequest[]>([]);
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [txnsHasMore, setTxnsHasMore] = useState(true);
  const [txnsError, setTxnsError] = useState('');
  // The earnings balance itself could not be read (and no earlier value is known): never shown as ₦0 (W12).
  const [walletError, setWalletError] = useState(false);
  const [selectedItem, setSelectedItem] = useState<FeedItem | null>(null);

  // Which account a withdrawal pays out to (defaults to the org's default).
  const [withdrawAccountId, setWithdrawAccountId] = useState<string | null>(null);

  // Password confirmation gate for every bank mutation and for changing the
  // withdrawal PIN (0211: Face ID / biometrics removed from the withdrawal
  // flow). When set, a modal collects the password; on confirm we run
  // `action(password)`.
  const [confirm, setConfirm] = useState<{ label: string; action: (password: string) => Promise<void> } | null>(null);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmError, setConfirmError] = useState('');
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  // null while loading; the RPC checks auth.users.email_verified for the
  // caller — the same platform flag InsForge itself gates login on. Wallet
  // actions are also enforced server-side (request_organizer_payout /
  // add_bank_account_confirmed reject unverified callers); this is the
  // UI-side reflection of that gate.
  const [emailVerified, setEmailVerified] = useState<boolean | null>(null);

  // Withdraw flow
  const [showWithdraw, setShowWithdraw] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawError, setWithdrawError] = useState('');
  // Synchronous re-entrancy lock, same pattern as CheckoutScreen.tsx's
  // payingRef: `withdrawing` is React state, so it doesn't become true
  // until the next render, leaving a window where a rapid double-tap can
  // invoke handleWithdraw a second time before the button's disabled state
  // commits. This ref closes that window; `withdrawing` still drives the
  // visible disabled/loading UI.
  const withdrawingRef = useRef(false);
  // Synchronous re-entrancy lock for every confirm-gated wallet mutation
  // (Add Bank Account among them) -- confirmBusy below is React state, so
  // a fast double-tap (two clicks in the same event-loop turn, before
  // React re-renders the disabled button) could still invoke runConfirm
  // twice before setConfirmBusy(true) ever takes visible effect. Same
  // pattern withdrawingRef/payingRef already use elsewhere in this app
  // for the identical class of bug.
  const confirmBusyRef = useRef(false);
  // A fresh key per withdrawal attempt, reused across retries of that same
  // attempt (e.g. a network timeout) so the server-side idempotency check
  // in request_organizer_payout recognizes a resubmit as the same logical
  // withdrawal instead of creating a second one. Cleared on success/close
  // so the next withdrawal gets its own key.
  const withdrawIdempotencyKeyRef = useRef<string | null>(null);

  // Withdrawal PIN (0211). pinSupported is null until known; false only when
  // the database does not have 0211 yet, in which case the previous flow
  // (no PIN) is kept so a frontend deployed first never blocks withdrawals.
  const [pinSupported, setPinSupported] = useState<boolean | null>(null);
  const [pinStatus, setPinStatus] = useState<WithdrawalPinStatus | null>(null);
  const [withdrawPin, setWithdrawPin] = useState('');
  // Creating the first PIN: enter it, then enter it again.
  const [newPin, setNewPin] = useState('');
  const [newPinConfirm, setNewPinConfirm] = useState('');
  const [pinStep, setPinStep] = useState<'enter' | 'confirm'>('enter');
  const [pinError, setPinError] = useState('');
  const [pinBusy, setPinBusy] = useState(false);
  // Change / forgot PIN: new PIN twice, then the password gate.
  const [showChangePin, setShowChangePin] = useState(false);
  const [pinNotice, setPinNotice] = useState('');
  const loadPinStatus = async () => {
    try {
      setPinStatus(await fetchPinStatus());
      setPinSupported(true);
    } catch (e: any) {
      if (isBackendUnavailable(e)) { setPinSupported(false); return; }
      setPinSupported(true);
      console.error('Withdrawal PIN status error:', e);
    }
  };

  // Bank account flow
  const [showAddBank, setShowAddBank] = useState(false);
  const [banks, setBanks] = useState<Bank[]>([]);
  const [banksLoading, setBanksLoading] = useState(false);
  const [showBankPicker, setShowBankPicker] = useState(false);
  const [selectedBank, setSelectedBank] = useState<Bank | null>(null);
  const [accountNumber, setAccountNumber] = useState('');
  const [resolvedName, setResolvedName] = useState('');
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState('');
  const [savingBank, setSavingBank] = useState(false);
  const [bankSaveError, setBankSaveError] = useState('');
  const [banksError, setBanksError] = useState('');
  const resolveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Race guard between load() (a full refresh, e.g. pull-to-retry) and
  // loadMoreTxns() (append the next page). Without this, loadMoreTxns
  // computes its .range() offset from a `txns.length` snapshot that a
  // concurrent load() can invalidate before the response comes back --
  // appending the fetched page onto load()'s freshly-reset array at the
  // WRONG offset, producing gapped or duplicated rows. Every load() call
  // bumps this; loadMoreTxns captures it before fetching and discards its
  // own result if a newer load() completed in the meantime.
  const txnsGenerationRef = useRef(0);

  // 0203 settlement: move matured held earnings to the available balance
  // (reloading the balance if anything moved), then read the next release
  // and any refund still owed. Best effort and outside the main load: the
  // RPC is refused in the read-only Preview, and the tables do not exist on
  // a database without 0203 -- the card then shows the balance as stored.
  const loadSettlement = async () => {
    if (!currentUser?.id) return;
    try {
      const { moved } = await settleMyEarnings();
      if (moved) {
        const { data: w, error: wErr } = await supabase.from('organizer_wallets').select('*').eq('organizer_id', currentUser.id).maybeSingle();
        if (!wErr && w) { setWallet(w as WalletData); setWalletError(false); }
      }
      const [hRes, rRes] = await Promise.all([
        // Release time and blockers are computed by the database (event end
        // or booking completion + 48 hours), never by this screen.
        supabase.rpc('get_earnings_holds' as any),
        supabase.from('earnings_recoveries' as any).select('amount_kobo, recovered_kobo').eq('owner_id', currentUser.id).is('settled_at', null),
      ]);
      if (hRes.error || rRes.error) { setSettlement(null); return; }
      const holds = ((hRes.data as any[]) || []).map((h) => ({
        amount: Number(h.amount_kobo),
        releaseAt: h.release_at as string | null,
        blockers: (Array.isArray(h.blockers) ? h.blockers : []) as string[],
      }));
      const waiting = holds.filter((h) => h.blockers.length === 1 && h.blockers[0] === 'not_yet' && h.releaseAt)
        .sort((a, b) => Date.parse(a.releaseAt!) - Date.parse(b.releaseAt!));
      const paused = holds.filter((h) => h.blockers.some((b) => b !== 'not_yet'));
      const firstReason = paused[0]?.blockers.find((b) => b !== 'not_yet') ?? null;
      setSettlement({
        nextReleaseKobo: waiting[0] ? waiting.filter((h) => h.releaseAt === waiting[0].releaseAt).reduce((sum, h) => sum + h.amount, 0) : 0,
        nextReleaseAt: waiting[0]?.releaseAt ?? null,
        pausedKobo: paused.reduce((sum, h) => sum + h.amount, 0),
        pausedReason: firstReason ? (HOLD_BLOCKER_TEXT[firstReason] ?? 'paused') : null,
        owedKobo: ((rRes.data as any[]) || []).reduce((sum, x) => sum + Number(x.amount_kobo) - Number(x.recovered_kobo), 0),
      });
    } catch {
      setSettlement(null);
    }
  };

  const load = async () => {
    if (!currentUser?.id) return;
    txnsGenerationRef.current += 1;
    setLoading(true);
    setTxnsError('');
    try {
      const [wRes, tRes, wrRes, bRes, vRes] = await Promise.all([
        // '*' so the screen keeps working on a database without 0203's on_hold_kobo.
        supabase.from('organizer_wallets').select('*').eq('organizer_id', currentUser.id).maybeSingle(),
        supabase.from('organizer_transactions').select('id, type, amount_kobo, description, withdrawal_request_id, metadata, created_at').eq('organizer_id', currentUser.id).order('created_at', { ascending: false }).range(0, PAGE_SIZE - 1),
        // Only pending/processing/failed/rejected -- completed and cancelled
        // requests are already represented by their 'payout' / 'cancelled_
        // payout_refund' ledger rows above; including them here too would
        // show the same withdrawal twice in the feed.
        supabase.from('organizer_withdrawal_requests').select('id, amount_kobo, status, bank_name, bank_code, account_number, account_name, paystack_reference, transfer_code, admin_note, created_at, updated_at').eq('organizer_id', currentUser.id).in('status', ['pending', 'processing', 'failed', 'rejected']).order('created_at', { ascending: false }),
        supabase.from('organizer_bank_accounts').select('id, bank_name, bank_code, account_number, account_name, recipient_code, is_default').eq('organizer_id', currentUser.id).eq('is_active', true).order('is_default', { ascending: false }).order('created_at', { ascending: true }),
        supabase.rpc('is_email_verified'),
      ]);
      void loadSettlement();
      // A failed wallet read must not look like an empty wallet: that would
      // hide the withdrawal and bank sections from anyone whose access
      // depends on hasEarnings. Keep the last known value and say so.
      if (wRes.error) {
        setTxnsError('Could not load your earnings balance. Tap Retry.');
        setWalletError(true);
      } else {
        setWallet((wRes.data as WalletData | null) || { balance_kobo: 0, total_earned_kobo: 0, pending_kobo: 0 });
        setWalletError(false);
      }
      if (tRes.error) { setTxnsError(tRes.error.message); setTxns([]); } else {
        setTxns(tRes.data || []);
        setTxnsHasMore((tRes.data || []).length === PAGE_SIZE);
      }
      const requests: WithdrawalRequest[] = (wrRes.data as WithdrawalRequest[]) || [];
      setWithdrawalRequests(requests);
      void loadPinStatus();
      // The authoritative stage of each withdrawal (0211). Optional: without
      // it the feed still shows the plain status.
      fetchMyWithdrawals(100).then((mine) => {
        const byId = new Map(mine.map((m) => [m.request_id, m.stage]));
        setWithdrawalRequests((prev) => prev.map((r) => ({ ...r, stage: byId.get(r.id) ?? r.stage ?? null })));
      }).catch(() => {});
      const accounts: BankAccount[] = (bRes.data as BankAccount[]) || [];
      setBankAccounts(accounts);
      // Preselect the default (or first) account for withdrawals.
      setWithdrawAccountId(prev => prev && accounts.some(a => a.id === prev) ? prev : (accounts.find(a => a.is_default)?.id ?? accounts[0]?.id ?? null));
      setEmailVerified(vRes.data === true);
    } catch (e) {
      console.error('Wallet load error:', e);
      Sentry.captureException(e);
      setTxnsError('Failed to load wallet data. Tap Retry.');
      setWalletError(true);
    } finally {
      setLoading(false);
    }
  };

  const loadMoreTxns = async () => {
    // Also blocked while a full load() is in flight -- its own generation
    // bump plus the check below make this belt-and-suspenders, but there's
    // no reason to even start a fetch whose offset is about to be stale.
    if (!currentUser?.id || loadingMore || loading || !txnsHasMore) return;
    const generation = txnsGenerationRef.current;
    const offset = txns.length;
    setLoadingMore(true);
    try {
      const { data, error } = await supabase
        .from('organizer_transactions')
        .select('id, type, amount_kobo, description, withdrawal_request_id, metadata, created_at')
        .eq('organizer_id', currentUser.id)
        .order('created_at', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1);
      if (error) throw error;
      // A concurrent load() reset the list while this was in flight -- the
      // offset this fetch used no longer lines up with the current array.
      // Discard rather than append at the wrong position.
      if (generation !== txnsGenerationRef.current) return;
      setTxns(prev => {
        // Defense-in-depth de-dup: even with the generation guard above, a
        // fast double-tap or a retried request could re-fetch a page whose
        // rows are already present.
        const seen = new Set(prev.map(t => t.id));
        return [...prev, ...(data || []).filter(t => !seen.has(t.id))];
      });
      setTxnsHasMore((data || []).length === PAGE_SIZE);
    } catch (e) {
      console.error('Load more transactions error:', e);
      Sentry.captureException(e);
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => { load(); }, [currentUser?.id]);
  // Parent-requested refresh (app resume, deposit, payment). The first value is the initial load above.
  const firstRefreshSignalRef = useRef(true);
  useEffect(() => {
    if (firstRefreshSignalRef.current) { firstRefreshSignalRef.current = false; return; }
    void load();
  }, [refreshSignal]); // eslint-disable-line react-hooks/exhaustive-deps
  // The one withdrawable figure, reported to the wallet's summary card: the
  // value this screen shows after settlement, an error when it is unknown.
  useEffect(() => {
    if (!onEarningsChange) return;
    if (wallet) onEarningsChange({ kind: 'ok', kobo: Number(wallet.balance_kobo ?? 0) });
    else if (walletError) onEarningsChange({ kind: 'error' });
    else onEarningsChange({ kind: 'loading' });
  }, [wallet, walletError]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ledger rows + open/failed/rejected withdrawal requests, merged into one
  // reverse-chronological feed. Loading more ledger pages naturally
  // interleaves with the (unpaginated, typically small) request list.
  const feed: FeedItem[] = [
    ...txns.map((row): FeedItem => ({ kind: 'ledger', sortKey: row.created_at, row })),
    ...withdrawalRequests.map((row): FeedItem => ({ kind: 'withdrawal_request', sortKey: row.updated_at || row.created_at, row })),
  ].sort((a, b) => new Date(b.sortKey).getTime() - new Date(a.sortKey).getTime());

  // Open the password confirmation gate for a sensitive wallet action.
  const requestConfirm = (label: string, action: (password: string) => Promise<void>) => {
    setConfirmError('');
    setConfirmPassword('');
    setShowConfirmPw(false);
    setConfirm({ label, action });
  };

  const runConfirm = async (password: string) => {
    if (confirmBusyRef.current) return;
    if (!password) { setConfirmError('Please enter your password to continue.'); return; }
    confirmBusyRef.current = true;
    setConfirmBusy(true);
    setConfirmError('');
    try {
      await confirm!.action(password);
      setConfirm(null);
      setConfirmPassword('');
    } catch (e: any) {
      setConfirmError(e?.message || 'Confirmation failed. Please try again.');
    } finally {
      confirmBusyRef.current = false;
      setConfirmBusy(false);
    }
  };

  // Live account-number resolution, debounced, as soon as a bank is picked
  // and 10 digits are entered.
  useEffect(() => {
    setResolvedName('');
    setResolveError('');
    if (resolveTimer.current) clearTimeout(resolveTimer.current);
    if (!selectedBank || !/^\d{10}$/.test(accountNumber)) return;

    resolveTimer.current = setTimeout(async () => {
      setResolving(true);
      try {
        const result = await authedFetch('/api/v1/wallet/resolve-account', {
          account_number: accountNumber,
          bank_code: selectedBank.code,
        });
        setResolvedName(result.account_name);
      } catch (e: any) {
        setResolveError(e.message || 'Could not verify account');
      } finally {
        setResolving(false);
      }
    }, 500);
    return () => { if (resolveTimer.current) clearTimeout(resolveTimer.current); };
  }, [selectedBank, accountNumber]);

  const openAddBank = async () => {
    setBankSaveError('');
    setSelectedBank(null);
    setAccountNumber('');
    setResolvedName('');
    setResolveError('');
    setShowAddBank(true);
    if (banks.length === 0) {
      await loadBanks();
    }
  };

  // GET /api/v1/wallet/banks requires an authenticated session (it spends a
  // Paystack API call) — the previous version fetched it with no
  // Authorization header at all, so every request silently 401'd, the bank
  // list stayed empty forever, and nothing told the user why. Also used as
  // a manual retry from the "Couldn't load banks" state below.
  const loadBanks = async () => {
    setBanksLoading(true);
    setBanksError('');
    try {
      const token = await getAuthToken();
      const res = await fetch(apiUrl('/api/v1/wallet/banks'), {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to load bank list');
      setBanks(json.banks || []);
    } catch (e: any) {
      console.error('Failed to load bank list:', e);
      Sentry.captureException(e);
      setBanksError(e?.message || 'Failed to load bank list. Check your connection and try again.');
    } finally {
      setBanksLoading(false);
    }
  };

  const handleWithdraw = async () => {
    if (withdrawingRef.current) return;
    setWithdrawError('');
    if (!emailVerified) { setWithdrawError('Please verify your email before requesting a withdrawal'); return; }
    const amount = parseFloat(withdrawAmount.replace(/[^0-9.]/g, ''));
    if (!amount || amount < 100) { setWithdrawError('Minimum withdrawal is ₦100'); return; }
    const kobo = Math.floor(amount * 100);
    if (!wallet || kobo > wallet.balance_kobo) { setWithdrawError('Insufficient balance'); return; }
    const payoutAccountId = withdrawAccountId || bankAccounts.find(a => a.is_default)?.id || bankAccounts[0]?.id;
    if (!payoutAccountId) { setWithdrawError('Add a bank account first'); return; }
    const usePin = pinSupported !== false;
    if (usePin && withdrawPin.length !== PIN_LENGTH) { setWithdrawError('Enter your 4-digit withdrawal PIN'); return; }

    if (!withdrawIdempotencyKeyRef.current) {
      withdrawIdempotencyKeyRef.current = (crypto as any)?.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }

    withdrawingRef.current = true;
    setWithdrawing(true);
    try {
      if (usePin) {
        // The PIN goes only to the database, which compares it with its
        // hash; it is cleared from this screen whatever the outcome.
        const result = await requestWithdrawal(kobo, payoutAccountId, withdrawPin, withdrawIdempotencyKeyRef.current);
        setWithdrawPin('');
        if (!result.ok) {
          setWithdrawError(result.message);
          void loadPinStatus(); // attempts left, lock, reset required
          // A refusal that is not about the request itself keeps its key, so a
          // corrected retry is still recognised as the same withdrawal.
          return;
        }
      } else {
        const { error } = await supabase.rpc('request_organizer_payout', {
          p_amount_kobo: kobo,
          p_bank_account_id: payoutAccountId,
          p_idempotency_key: withdrawIdempotencyKeyRef.current,
        });
        if (error) throw new Error(error.message);
      }
      analytics.withdrawalRequested(kobo);
      withdrawIdempotencyKeyRef.current = null;
      setShowWithdraw(false);
      setWithdrawAmount('');
      await load();
    } catch (e: any) {
      setWithdrawPin('');
      setWithdrawError(friendlyOperationalError(e?.message) || e.message || 'Withdrawal failed');
    } finally {
      withdrawingRef.current = false;
      setWithdrawing(false);
    }
  };

  // First withdrawal PIN: entered twice, then saved (hashed) by the server.
  const handleCreatePin = async () => {
    setPinError('');
    if (pinStep === 'enter') {
      const problem = pinProblem(newPin);
      if (problem) { setPinError(problem); setNewPin(''); return; }
      setPinStep('confirm');
      return;
    }
    const problem = pinProblem(newPin, newPinConfirm);
    if (problem) { setPinError(problem); setNewPin(''); setNewPinConfirm(''); setPinStep('enter'); return; }
    setPinBusy(true);
    try {
      setPinStatus(await createPin(newPin, newPinConfirm));
      setPinNotice('Withdrawal PIN created. Enter it below to withdraw.');
    } catch (e: any) {
      setPinError(e?.message || 'Could not create your PIN');
      setPinStep('enter');
    } finally {
      setNewPin(''); setNewPinConfirm(''); setPinStep('enter'); setPinBusy(false);
    }
  };

  // Change or forgotten PIN: the new PIN twice here, then the password gate;
  // the API confirms the password and the database stores the new hash.
  const handleChangePin = () => {
    setPinError('');
    if (pinStep === 'enter') {
      const problem = pinProblem(newPin);
      if (problem) { setPinError(problem); setNewPin(''); return; }
      setPinStep('confirm');
      return;
    }
    const problem = pinProblem(newPin, newPinConfirm);
    if (problem) { setPinError(problem); setNewPin(''); setNewPinConfirm(''); setPinStep('enter'); return; }
    const pin = newPin, pinConfirm = newPinConfirm;
    setNewPin(''); setNewPinConfirm(''); setPinStep('enter');
    setShowChangePin(false);
    requestConfirm('Change your withdrawal PIN', async (password) => {
      const json = await authedFetch('/api/v1/wallet/save-bank', { action: 'reset_withdrawal_pin', password, pin, pin_confirm: pinConfirm });
      await loadPinStatus();
      setPinNotice(json?.pin_status?.withdrawals_paused_until
        ? 'Withdrawal PIN changed. For your security, new withdrawals are paused for 24 hours.'
        : 'Withdrawal PIN saved.');
    });
  };

  // Adding a bank account — gated by password confirmation.
  const handleSaveBank = () => {
    if (!selectedBank || !resolvedName || resolving) return;
    if (!emailVerified) { setBankSaveError('Please verify your email before adding a payout bank account'); return; }
    setShowAddBank(false);
    requestConfirm('Add this bank account', async (password) => {
      await authedFetch('/api/v1/wallet/save-bank', {
        account_number: accountNumber,
        bank_code: selectedBank.code,
        bank_name: selectedBank.name,
        password,
      });
      await load();
    });
  };

  // Set a linked account as the payout default — gated.
  const handleSetDefault = (acct: BankAccount) => {
    requestConfirm(`Make ${acct.bank_name} · ${acct.account_number} your default`, async (password) => {
      await authedFetch('/api/v1/wallet/save-bank', { action: 'set_default', account_id: acct.id, password });
      await load();
    });
  };

  // Remove a linked account — gated.
  const handleRemoveBank = (acct: BankAccount) => {
    requestConfirm(`Remove ${acct.bank_name} · ${acct.account_number}`, async (password) => {
      try {
        await authedFetch('/api/v1/wallet/save-bank', { action: 'remove', account_id: acct.id, password });
      } catch (err: any) {
        // "Bank account not found" means the server already doesn't have an
        // active row for this id — most likely a stale local list (an
        // earlier remove succeeded but this screen's state never refreshed,
        // or another tab/device removed it). The outcome the user wanted —
        // this account gone — is already true, so refresh and stop rather
        // than surfacing a scary error and leaving a ghost row the user can
        // never successfully "remove" again.
        if (/not found/i.test(err?.message || '')) {
          await load();
          return;
        }
        throw err;
      }
      await load();
    });
  };

  const balance = wallet?.balance_kobo ?? 0;
  const pending = wallet?.pending_kobo ?? 0;
  const onHold = wallet?.on_hold_kobo ?? 0;
  const totalEarned = wallet?.total_earned_kobo ?? 0;

  return (
    <div style={embedded
      ? { color: ventsColors.ink1, position: 'relative' }
      : { background: ventsColors.bg, height: '100%', display: 'flex', flexDirection: 'column', color: ventsColors.ink1, overflow: 'hidden', position: 'relative' }}>
      {/* Header (the unified wallet supplies its own when embedded) */}
      {!embedded && <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', paddingTop: 'calc(16px + env(safe-area-inset-top))', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <button onClick={onBack} style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.08)', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          <ArrowLeft size={16} color={ventsColors.ink2} />
        </button>
        <span style={{ fontSize: '18px', fontWeight: 700 }}>My Wallet</span>
      </div>}

      {loading ? (
        <div data-testid="earnings-loading" style={embedded ? { padding: '20px 0' } : { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <span style={{ color: ventsColors.ink2, fontSize: embedded ? 14 : undefined }}>Loading…</span>
        </div>
      ) : (
        <div style={embedded ? { padding: '12px 0 0' } : { flex: 1, minHeight: 0, overflowY: 'scroll', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', padding: '20px' }}>
          {emailVerified === false && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.3)', borderRadius: '16px', padding: '12px 16px', marginBottom: '20px' }}>
              <AlertCircle size={16} color={ventsColors.pending} style={{ flexShrink: 0 }} />
              <span style={{ color: ventsColors.pending, fontSize: '13px' }}>Verify your email to withdraw funds or add a payout bank account.</span>
            </div>
          )}
          {isEarner && (
            <>
              {/* Earnings -- withdrawable, organizer-only, never spendable
                  in-app. Mockup shows Withdraw as one inline button on the
                  right of this card, not a separate full-width action row
                  below it. */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '16px', background: ventsColors.surface, borderRadius: '26px', padding: '18px', marginBottom: '10px', border: '1px solid rgba(255,255,255,0.09)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '6px' }}>
                    <p style={{ margin: 0, fontFamily: "'JetBrains Mono', monospace", fontSize: '10px', fontWeight: 700, letterSpacing: '0.16em', textTransform: 'uppercase', color: ventsColors.ink3 }}>
                      Earnings · Withdrawable
                    </p>
                    <img src="/brand/vents-logo-small.png" alt="" style={{ height: '15px', width: 'auto', display: 'block', opacity: 0.95, flexShrink: 0 }} />
                  </div>
                  <p style={{ fontSize: `clamp(18px, ${Math.max(18, 24 - Math.max(0, fmt(balance).length - 10) * 2)}px, 24px)`, fontWeight: 800, margin: '0 0 4px', color: ventsColors.white, wordBreak: 'break-all', fontVariantNumeric: 'tabular-nums lining-nums', letterSpacing: '-0.02em' }}>{!wallet && walletError
                    ? <span data-testid="earnings-balance-unavailable" style={{ fontSize: '16px', color: ventsColors.error }}>Unavailable</span>
                    : <span data-testid="earnings-balance-amount"><PrivateAmount testId="earnings-balance-masked">{fmt(balance)}</PrivateAmount></span>}</p>
                  {!wallet && walletError && (
                    <button type="button" data-testid="earnings-balance-retry" onClick={() => void load()}
                      style={{ minHeight: '44px', padding: 0, background: 'none', border: 'none', color: ventsColors.accentSoft, fontWeight: 700, fontSize: '13px', cursor: 'pointer' }}>
                      Couldn't load your earnings. Retry
                    </button>
                  )}
                  <p style={{ margin: 0, fontSize: '13px', fontWeight: 600, color: ventsColors.ink2 }}>Withdraw to your bank · not spendable in-app</p>
                  {pending > 0 && (
                    <p style={{ margin: '4px 0 0', color: ventsColors.ink3, fontSize: '12px' }}>Pending withdrawal: <PrivateAmount>{fmt(pending)}</PrivateAmount></p>
                  )}
                  {onHold > 0 && (
                    <p style={{ margin: '4px 0 0', color: ventsColors.ink3, fontSize: '12px' }}>
                      On hold: <PrivateAmount>{fmt(onHold)}</PrivateAmount>
                      {settlement?.nextReleaseAt ? ` · next ${privateAmount(fmt(settlement.nextReleaseKobo), balanceHidden)} withdrawable ${new Date(settlement.nextReleaseAt).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}
                    </p>
                  )}
                  {onHold > 0 && (
                    <p data-testid="wallet-hold-rule" style={{ margin: '2px 0 0', color: ventsColors.ink3, fontSize: '11px' }}>
                      Ticket earnings become withdrawable 48 hours after the event ends; service earnings 48 hours after the booking is completed.
                    </p>
                  )}
                  {(settlement?.pausedKobo ?? 0) > 0 && (
                    <p style={{ margin: '4px 0 0', color: ventsColors.pending, fontSize: '12px' }}>
                      Paused: <PrivateAmount>{fmt(settlement!.pausedKobo)}</PrivateAmount> · {settlement!.pausedReason}
                    </p>
                  )}
                  {(settlement?.owedKobo ?? 0) > 0 && (
                    <p style={{ margin: '4px 0 0', color: ventsColors.pending, fontSize: '12px' }}>
                      Owed from a refund: <PrivateAmount>{fmt(settlement!.owedKobo)}</PrivateAmount> · taken from your next earnings
                    </p>
                  )}
                </div>
                <button
                  onClick={() => { withdrawIdempotencyKeyRef.current = null; setShowWithdraw(true); }}
                  style={{ flexShrink: 0, height: '42px', padding: '0 16px', borderRadius: '16px', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.14)', cursor: balance > 0 && emailVerified !== false ? 'pointer' : 'not-allowed', display: 'flex', alignItems: 'center', gap: '6px', opacity: balance > 0 && emailVerified !== false ? 1 : 0.5 }}
                  disabled={!wallet || balance === 0 || emailVerified === false}
                  title={emailVerified === false ? 'Verify your email to withdraw funds' : undefined}
                >
                  <ArrowDownCircle size={16} color={ventsColors.white} />
                  <span style={{ color: ventsColors.white, fontWeight: 700, fontSize: '14px' }}>Withdraw</span>
                </button>
              </div>

              {/* Total earned + Add Bank Account -- real functionality that
                  isn't part of the mockup's crop, kept reachable as a small
                  secondary link instead of a competing full-width button. */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '24px', padding: '0 2px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <TrendingUp size={14} color={ventsColors.ink3} />
                  <span style={{ color: ventsColors.ink3, fontSize: '12px' }}>Total earned: {wallet ? <PrivateAmount>{fmt(totalEarned)}</PrivateAmount> : '—'}</span>
                </div>
                <button
                  onClick={openAddBank}
                  disabled={emailVerified === false || bankAccounts.length >= 3}
                  style={{ background: 'none', border: 'none', display: 'flex', alignItems: 'center', gap: '4px', minHeight: '44px', padding: '0 4px', cursor: (emailVerified === false || bankAccounts.length >= 3) ? 'not-allowed' : 'pointer', opacity: (emailVerified === false || bankAccounts.length >= 3) ? 0.5 : 1 }}
                  title={emailVerified === false ? 'Verify your email to add a payout bank account' : bankAccounts.length >= 3 ? 'You can link at most 3 bank accounts — remove one to add another' : undefined}
                >
                  <Plus size={13} color={ventsColors.accentSoft} />
                  <span style={{ color: ventsColors.accentSoft, fontWeight: 600, fontSize: '12px' }}>Add Bank</span>
                </button>
              </div>
            </>
          )}

          {/* Withdrawal PIN (0211): create / change / reset */}
          {/* Anyone with a PIN can change or reset it here: Send Money (0215) creates one for non-earners too. */}
          {(isEarner || pinStatus?.has_pin) && pinSupported && pinStatus && (
            <div data-testid="withdrawal-pin-row" style={{ marginBottom: '24px', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.06)', borderRadius: '20px', padding: '14px 16px', display: 'flex', alignItems: 'center', gap: '12px' }}>
              <ShieldCheck size={18} color={pinStatus.has_pin && !pinStatus.locked ? ventsColors.success : ventsColors.pending} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <p style={{ margin: 0, fontSize: '13px', color: ventsColors.ink1, fontWeight: 600 }}>Withdrawal PIN</p>
                <p style={{ margin: '2px 0 0', fontSize: '11px', color: ventsColors.ink2, lineHeight: 1.4 }}>
                  {!pinStatus.has_pin ? 'Not set — you will create it before your first withdrawal'
                    : pinStatus.must_reset ? 'Locked — reset it with your password'
                    : pinStatus.locked ? 'Temporarily locked after wrong attempts'
                    : pinStatus.withdrawals_paused_until ? 'Changed recently — withdrawals paused for 24 hours'
                    : 'Set — required for every withdrawal and money transfer'}
                </p>
                {pinNotice && !showWithdraw && <p style={{ margin: '4px 0 0', fontSize: '11px', color: ventsColors.success }}>{pinNotice}</p>}
              </div>
              <button data-testid="change-withdrawal-pin-open" onClick={() => {
                setPinError(''); setPinStep('enter'); setNewPin(''); setNewPinConfirm('');
                if (pinStatus.has_pin) { setShowChangePin(true); } else { withdrawIdempotencyKeyRef.current = null; setShowWithdraw(true); }
              }} style={{ background: 'rgba(168,85,247,0.12)', border: '1px solid rgba(168,85,247,0.3)', borderRadius: '14px', padding: '8px 12px', color: ventsColors.accentSoft, fontSize: '12px', fontWeight: 600, cursor: 'pointer', flexShrink: 0 }}>
                {!pinStatus.has_pin ? 'Create' : pinStatus.must_reset || pinStatus.locked ? 'Reset' : 'Change'}
              </button>
            </div>
          )}

          {/* Payout bank accounts (multiple; one Default) */}
          {/* Linked accounts stay visible (and removable) even if the
              earnings that made this an earner were later reversed. */}
          {bankAccounts.length > 0 && (
            <div style={{ marginBottom: '24px' }}>
              <p style={embedded ? embeddedSectionHeading : sectionHeading}>Payout Accounts</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {bankAccounts.map(acct => (
                  <div key={acct.id} style={{ background: 'rgba(255,255,255,0.04)', border: acct.is_default ? '1px solid rgba(168,85,247,0.5)' : '1px solid rgba(255,255,255,0.06)', borderRadius: '20px', padding: '14px 16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <p style={{ margin: 0, fontSize: '13px', color: ventsColors.ink1, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{acct.bank_name}</p>
                          {acct.is_default && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', background: 'rgba(168,85,247,0.18)', color: ventsColors.accentSoft, fontSize: '10px', fontWeight: 700, padding: '2px 7px', borderRadius: '100px', flexShrink: 0 }}>
                              <Star size={9} fill={ventsColors.accentSoft} color={ventsColors.accentSoft} /> DEFAULT
                            </span>
                          )}
                          {acct.recipient_code && <Check size={13} color={ventsColors.success} style={{ flexShrink: 0 }} />}
                        </div>
                        <p style={{ margin: '3px 0 0', fontSize: '12px', color: ventsColors.ink2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{acct.account_number} · {acct.account_name}</p>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
                      {!acct.is_default && (
                        <button onClick={() => handleSetDefault(acct)} style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '5px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '14px', padding: '9px', color: ventsColors.ink2, fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>
                          <Star size={13} /> Set default
                        </button>
                      )}
                      <button onClick={() => handleRemoveBank(acct)} style={{ flex: acct.is_default ? 1 : 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '5px', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: '14px', padding: '9px 14px', color: ventsColors.error, fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>
                        <Trash2 size={13} /> Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Transaction history */}
          <p style={embedded ? embeddedSectionHeading : sectionHeading}>Transactions</p>
          {txnsError ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px', padding: '24px 0' }}>
              <AlertCircle size={18} color={ventsColors.error} />
              <p style={{ color: ventsColors.error, fontSize: '13px', textAlign: 'center', margin: 0 }}>{txnsError}</p>
              <button onClick={load} style={{ background: 'rgba(255,255,255,0.08)', border: 'none', borderRadius: '14px', padding: '8px 16px', color: ventsColors.ink2, fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>Retry</button>
            </div>
          ) : feed.length === 0 ? (
            <p style={{ color: ventsColors.ink2, fontSize: '13px', textAlign: 'center', padding: '24px 0' }}>No transactions yet</p>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {feed.map(item => {
                  if (item.kind === 'ledger') {
                    const t = item.row;
                    const isCredit = CREDIT_TYPES.has(t.type);
                    const bank = t.metadata;
                    return (
                      <button
                        key={`t-${t.id}`}
                        onClick={() => setSelectedItem(item)}
                        style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '12px', borderRadius: '16px', background: 'rgba(255,255,255,0.03)', border: 'none', width: '100%', textAlign: 'left', cursor: 'pointer' }}
                      >
                        <div style={{ width: '36px', height: '36px', borderRadius: '14px', background: isCredit ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                          <span style={{ fontSize: '16px' }}>{isCredit ? '↓' : '↑'}</span>
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <p style={{ margin: 0, fontSize: '13px', color: ventsColors.ink1, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.metadata?.event_title || t.description || TYPE_LABELS[t.type] || 'Transaction'}</p>
                          {t.type === 'payout' && bank?.bank_name && (
                            <p style={{ margin: '2px 0 0', fontSize: '11px', color: ventsColors.ink2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              Paid to {bank.bank_name}{bank.account_number ? ` · ${maskAccountNumber(bank.account_number)}` : ''}
                            </p>
                          )}
                          <p style={{ margin: '2px 0 0', fontSize: '11px', color: ventsColors.ink2 }}>{new Date(t.created_at).toLocaleDateString('en-NG', { dateStyle: 'medium' })}</p>
                        </div>
                        <span style={{ color: isCredit ? ventsColors.success : ventsColors.error, fontWeight: 700, fontSize: '14px', flexShrink: 0 }}>
                          {isCredit ? '+' : '-'}{fmt(t.amount_kobo)}
                        </span>
                      </button>
                    );
                  }
                  const wr = item.row;
                  const isReversed = wr.status === 'failed' || wr.status === 'rejected';
                  return (
                    <button
                      key={`wr-${wr.id}`}
                      onClick={() => setSelectedItem(item)}
                      style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '12px', borderRadius: '16px', background: 'rgba(255,255,255,0.03)', border: 'none', width: '100%', textAlign: 'left', cursor: 'pointer' }}
                    >
                      <div style={{ width: '36px', height: '36px', borderRadius: '14px', background: isReversed ? 'rgba(255,255,255,0.06)' : 'rgba(245,158,11,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                        <span style={{ fontSize: '16px' }}>{isReversed ? '↺' : '⋯'}</span>
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <p style={{ margin: 0, fontSize: '13px', color: isReversed ? ventsColors.ink2 : ventsColors.ink1, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{WITHDRAWAL_REQUEST_LABELS[wr.status]}</p>
                        <p style={{ margin: '2px 0 0', fontSize: '11px', color: ventsColors.ink2 }}>
                          {new Date(wr.created_at).toLocaleDateString('en-NG', { dateStyle: 'medium' })}
                          {wr.stage && (
                            <span data-testid={`withdrawal-stage-${wr.id}`} style={{ marginLeft: 6, color: STAGE_TONE_COLORS[stageInfo(wr.stage).tone].fg, fontWeight: 600 }}>
                              · {stageInfo(wr.stage).user}
                            </span>
                          )}
                        </p>
                      </div>
                      <span style={{ color: isReversed ? ventsColors.ink2 : ventsColors.pending, fontWeight: 700, fontSize: '14px', flexShrink: 0, textDecoration: isReversed ? 'line-through' : 'none' }}>
                        -{fmt(wr.amount_kobo)}
                      </span>
                    </button>
                  );
                })}
              </div>
              {txnsHasMore && (
                <button
                  onClick={loadMoreTxns}
                  disabled={loadingMore}
                  style={{ width: '100%', marginTop: '14px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '16px', padding: '12px', color: ventsColors.ink2, fontSize: '13px', fontWeight: 600, cursor: loadingMore ? 'not-allowed' : 'pointer', opacity: loadingMore ? 0.6 : 1 }}
                >
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {selectedItem && (
        <TransactionDetail item={selectedItem} onClose={() => setSelectedItem(null)} />
      )}

      {/* Withdraw modal */}
      {showWithdraw && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 9000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <DialogPanel label="Withdraw" onClose={() => { setShowWithdraw(false); setWithdrawError(''); setWithdrawPin(''); setPinNotice(''); }} style={{ background: ventsColors.surface, borderRadius: '20px 20px 0 0', padding: '24px', width: '100%', maxWidth: '390px', paddingBottom: 'calc(24px + env(safe-area-inset-bottom))' }}>
            {pinSupported && pinStatus && !pinStatus.has_pin ? (
              <PinEntrySheet
                testId="create-withdrawal-pin"
                title="Create your withdrawal PIN"
                subtitle={pinStep === 'enter'
                  ? 'Choose a 4-digit PIN. You will enter it for every withdrawal. It is not your password and VENTS will never ask you for it.'
                  : 'Enter the same PIN again to confirm it.'}
                value={pinStep === 'enter' ? newPin : newPinConfirm}
                onChange={pinStep === 'enter' ? setNewPin : setNewPinConfirm}
                error={pinError}
                busy={pinBusy}
                submitLabel={pinStep === 'enter' ? 'Continue' : 'Create PIN'}
                onSubmit={handleCreatePin}
                onCancel={() => { setShowWithdraw(false); setNewPin(''); setNewPinConfirm(''); setPinStep('enter'); setPinError(''); }}
              />
            ) : (<>
            <p style={{ fontSize: '18px', fontWeight: 700, margin: '0 0 4px' }}>Withdraw Funds</p>
            <p style={{ fontSize: '13px', color: ventsColors.ink2, margin: '0 0 20px', display: 'flex', alignItems: 'center', gap: '8px' }}>Available: <PrivateAmount>{fmt(balance)}</PrivateAmount> <BalanceVisibilityToggle size={14} color={ventsColors.ink2} /></p>
            {pinNotice && <p data-testid="pin-notice" style={{ fontSize: '12px', color: ventsColors.success, margin: '-12px 0 14px' }}>{pinNotice}</p>}
            <input
              type="number"
              placeholder="Amount in ₦ (e.g. 5000)"
              value={withdrawAmount}
              onChange={e => { withdrawIdempotencyKeyRef.current = null; setWithdrawAmount(e.target.value); }}
              style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '16px', padding: '14px', color: '#fff', fontSize: '16px', boxSizing: 'border-box', outline: 'none', marginBottom: '12px' }}
            />
            {bankAccounts.length > 0 && (
              <div style={{ marginBottom: '12px' }}>
                <p style={{ fontSize: '12px', color: ventsColors.ink2, margin: '0 0 8px' }}>Pay out to</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {bankAccounts.map(acct => {
                    const selected = (withdrawAccountId || bankAccounts.find(a => a.is_default)?.id) === acct.id;
                    return (
                      <button key={acct.id} onClick={() => setWithdrawAccountId(acct.id)} style={{ display: 'flex', alignItems: 'center', gap: '10px', textAlign: 'left', background: selected ? 'rgba(168,85,247,0.12)' : 'rgba(255,255,255,0.05)', border: `1px solid ${selected ? 'rgba(168,85,247,0.5)' : 'rgba(255,255,255,0.08)'}`, borderRadius: '16px', padding: '11px 13px', cursor: 'pointer' }}>
                        <div style={{ width: '16px', height: '16px', borderRadius: '50%', border: `2px solid ${selected ? ventsColors.accent : '#555'}`, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                          {selected && <div style={{ width: '7px', height: '7px', borderRadius: '50%', background: ventsColors.accent }} />}
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <p style={{ margin: 0, fontSize: '12px', color: ventsColors.ink1, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{acct.bank_name}{acct.is_default ? ' · Default' : ''}</p>
                          <p style={{ margin: '1px 0 0', fontSize: '11px', color: ventsColors.ink2 }}>{acct.account_number}</p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {pinSupported === true && !pinStatus && (
              <p data-testid="withdrawal-pin-unavailable" style={{ fontSize: '12px', color: ventsColors.error, margin: '0 0 12px', lineHeight: 1.5 }}>
                Could not load your withdrawal PIN. Check your connection, close this and try again.
              </p>
            )}
            {pinSupported !== false && pinStatus?.has_pin && (
              <div data-testid="withdrawal-pin-entry" style={{ marginBottom: '12px' }}>
                <p style={{ fontSize: '12px', color: ventsColors.ink2, margin: '0 0 8px' }}>Withdrawal PIN</p>
                {pinStatus.must_reset || pinStatus.locked ? (
                  <p data-testid="withdrawal-pin-locked" style={{ fontSize: '12px', color: ventsColors.error, margin: 0, lineHeight: 1.5 }}>
                    {pinStatus.must_reset
                      ? 'Your PIN is locked after too many wrong attempts. Reset it with your password to withdraw.'
                      : `Too many wrong PINs. Try again after ${pinStatus.locked_until ? new Date(pinStatus.locked_until).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' }) : 'a while'}, or reset your PIN.`}
                  </p>
                ) : (
                  <OtpCodeBoxes length={PIN_LENGTH} value={withdrawPin} onChange={setWithdrawPin} hasError={!!withdrawError && /PIN/i.test(withdrawError)} mask ariaLabel="Withdrawal PIN" />
                )}
                {pinStatus.withdrawals_paused_until && (
                  <p style={{ fontSize: '11px', color: ventsColors.pending, margin: '8px 0 0', lineHeight: 1.5 }}>
                    Your PIN was changed recently. Withdrawals resume {new Date(pinStatus.withdrawals_paused_until).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}.
                  </p>
                )}
                <button type="button" data-testid="forgot-withdrawal-pin" onClick={() => { setShowWithdraw(false); setPinError(''); setPinStep('enter'); setShowChangePin(true); }}
                  style={{ background: 'none', border: 'none', padding: '8px 0 0', color: ventsColors.accentSoft, fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>
                  {pinStatus.must_reset || pinStatus.locked ? 'Reset PIN with your password' : 'Forgot PIN?'}
                </button>
              </div>
            )}
            <p style={{ fontSize: '11px', color: ventsColors.ink2, margin: '0 0 12px', lineHeight: 1.5 }}>
              Two different VENTS admins review every withdrawal before it is sent to your bank.
            </p>
            {withdrawError && (
              <div data-testid="withdraw-error" style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '12px' }}>
                <AlertCircle size={14} color={ventsColors.error} />
                <span style={{ color: ventsColors.error, fontSize: '13px' }}>{withdrawError}</span>
              </div>
            )}
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => { setShowWithdraw(false); setWithdrawError(''); setWithdrawPin(''); setPinNotice(''); }} style={{ flex: 1, background: 'rgba(255,255,255,0.08)', border: 'none', borderRadius: '16px', padding: '14px', color: ventsColors.ink2, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
              <button data-testid="withdraw-submit" onClick={handleWithdraw} disabled={withdrawing || (pinSupported !== false && (!pinStatus?.has_pin || pinStatus.locked || pinStatus.must_reset))} style={{ flex: 1, background: '#7B2FBE', border: 'none', borderRadius: '16px', padding: '14px', color: '#fff', fontWeight: 700, cursor: withdrawing ? 'not-allowed' : 'pointer', opacity: withdrawing ? 0.6 : 1 }}>
                {withdrawing ? 'Processing…' : 'Withdraw'}
              </button>
            </div>
            </>)}
          </DialogPanel>
        </div>
      )}

      {/* Change / forgot withdrawal PIN (then the password gate) */}
      {showChangePin && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 9000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <DialogPanel label="Change withdrawal PIN" onClose={() => { setShowChangePin(false); setNewPin(''); setNewPinConfirm(''); setPinStep('enter'); setPinError(''); }} style={{ background: ventsColors.surface, borderRadius: '20px 20px 0 0', padding: '24px', width: '100%', maxWidth: '390px', paddingBottom: 'calc(24px + env(safe-area-inset-bottom))' }}>
            <PinEntrySheet
              testId="change-withdrawal-pin"
              title={pinStatus?.has_pin ? 'Change your withdrawal PIN' : 'Create your withdrawal PIN'}
              subtitle={pinStep === 'enter'
                ? 'Choose a new 4-digit PIN. Next you will confirm it and enter your account password. New withdrawals pause for 24 hours after a change.'
                : 'Enter the new PIN again to confirm it.'}
              value={pinStep === 'enter' ? newPin : newPinConfirm}
              onChange={pinStep === 'enter' ? setNewPin : setNewPinConfirm}
              error={pinError}
              busy={false}
              submitLabel={pinStep === 'enter' ? 'Continue' : 'Continue to password'}
              onSubmit={handleChangePin}
              onCancel={() => { setShowChangePin(false); setNewPin(''); setNewPinConfirm(''); setPinStep('enter'); setPinError(''); }}
            />
          </DialogPanel>
        </div>
      )}

      {/* Add/Update bank modal */}
      {showAddBank && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 9000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <DialogPanel label="Bank account" onClose={() => setShowAddBank(false)} style={{ background: ventsColors.surface, borderRadius: '20px 20px 0 0', padding: '24px', width: '100%', maxWidth: '390px', paddingBottom: 'calc(24px + env(safe-area-inset-bottom))' }}>
            <p style={{ fontSize: '18px', fontWeight: 700, margin: '0 0 6px' }}>Add Bank Account</p>
            <p style={{ fontSize: '12px', color: ventsColors.ink2, margin: '0 0 18px', display: 'flex', alignItems: 'center', gap: '5px' }}>
              <ShieldCheck size={13} color={ventsColors.accent} /> You'll confirm with your password before it's saved.
            </p>

            {/* Bank picker */}
            <button
              onClick={() => { if (banksError) loadBanks(); else setShowBankPicker(true); }}
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '16px', padding: '14px', color: selectedBank ? '#fff' : ventsColors.ink2, fontSize: '15px', marginBottom: '10px', cursor: 'pointer' }}
            >
              <span>{selectedBank ? selectedBank.name : banksLoading ? 'Loading banks…' : banksError ? 'Couldn\'t load banks — tap to retry' : 'Select bank'}</span>
              <ChevronDown size={16} color={ventsColors.ink2} />
            </button>
            {banksError && !selectedBank && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px', marginTop: '-4px' }}>
                <AlertCircle size={14} color={ventsColors.error} />
                <span style={{ color: ventsColors.error, fontSize: '12px' }}>{banksError}</span>
              </div>
            )}

            <input
              placeholder="10-digit account number"
              value={accountNumber}
              onChange={e => setAccountNumber(e.target.value.replace(/\D/g, '').slice(0, 10))}
              inputMode="numeric"
              style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '16px', padding: '14px', color: '#fff', fontSize: '15px', boxSizing: 'border-box', outline: 'none', marginBottom: '10px' }}
            />

            {resolving && <p style={{ color: ventsColors.ink2, fontSize: '13px', margin: '0 0 10px' }}>Verifying account…</p>}
            {resolveError && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px' }}>
                <AlertCircle size={14} color={ventsColors.error} />
                <span style={{ color: ventsColors.error, fontSize: '13px' }}>{resolveError}</span>
              </div>
            )}
            {resolvedName && !resolving && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.25)', borderRadius: '16px', padding: '12px 14px', marginBottom: '10px' }}>
                <Check size={16} color={ventsColors.success} />
                <span style={{ color: ventsColors.success, fontSize: '14px', fontWeight: 600 }}>{resolvedName}</span>
              </div>
            )}

            {bankSaveError && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px' }}>
                <AlertCircle size={14} color={ventsColors.error} />
                <span style={{ color: ventsColors.error, fontSize: '13px' }}>{bankSaveError}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px', marginTop: '4px' }}>
              <button onClick={() => setShowAddBank(false)} style={{ flex: 1, background: 'rgba(255,255,255,0.08)', border: 'none', borderRadius: '16px', padding: '14px', color: ventsColors.ink2, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
              <button
                onClick={handleSaveBank}
                disabled={savingBank || !resolvedName || resolving}
                style={{ flex: 1, background: '#7B2FBE', border: 'none', borderRadius: '16px', padding: '14px', color: '#fff', fontWeight: 700, cursor: (savingBank || !resolvedName) ? 'not-allowed' : 'pointer', opacity: (savingBank || !resolvedName) ? 0.6 : 1 }}
              >
                {savingBank ? 'Saving…' : 'Save'}
              </button>
            </div>
          </DialogPanel>
        </div>
      )}

      {/* Bank picker modal */}
      {showBankPicker && (
        <PickerSheet
          title="Select Bank"
          searchPlaceholder="Search banks…"
          value={selectedBank?.code || ''}
          options={banks.map(b => ({ value: b.code, label: b.name }))}
          onSelect={(code) => {
            const bank = banks.find(b => b.code === code);
            if (bank) setSelectedBank(bank);
            setShowBankPicker(false);
          }}
          onClose={() => setShowBankPicker(false)}
          zIndex={9600}
        />
      )}

      {/* Security gate: password confirmation for bank changes and PIN changes */}
      {confirm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', zIndex: 9800, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <DialogPanel label="Confirm your password" onClose={() => { if (!confirmBusy) { setConfirm(null); setConfirmPassword(''); setConfirmError(''); } }} style={{ background: ventsColors.surface, borderRadius: '20px 20px 0 0', padding: '24px', width: '100%', maxWidth: '390px', paddingBottom: 'calc(24px + env(safe-area-inset-bottom))' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
              <ShieldCheck size={20} color={ventsColors.accent} />
              <p style={{ fontSize: '17px', fontWeight: 700, margin: 0 }}>Confirm it's you</p>
            </div>
            <p style={{ fontSize: '13px', color: ventsColors.ink2, margin: '0 0 18px', lineHeight: 1.5 }}>{confirm.label}. For your security, re-enter your password to continue.</p>

            <div style={{ position: 'relative', marginBottom: '10px' }}>
              <input
                type={showConfirmPw ? 'text' : 'password'}
                placeholder="Your account password"
                value={confirmPassword}
                onChange={e => setConfirmPassword(e.target.value)}
                autoComplete="current-password"
                autoCapitalize="off"
                autoCorrect="off"
                onKeyDown={e => { if (e.key === 'Enter' && !confirmBusy) runConfirm(confirmPassword); }}
                style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '16px', padding: '14px 44px 14px 14px', color: '#fff', fontSize: '15px', boxSizing: 'border-box', outline: 'none' }}
              />
              <button type="button" onClick={() => setShowConfirmPw(v => !v)} tabIndex={-1} style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', padding: '6px', color: ventsColors.ink2, display: 'flex' }}>
                {showConfirmPw ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>

            {confirmError && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px' }}>
                <AlertCircle size={14} color={ventsColors.error} />
                <span style={{ color: ventsColors.error, fontSize: '13px' }}>{confirmError}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px', marginTop: '4px' }}>
              <button onClick={() => { setConfirm(null); setConfirmPassword(''); setConfirmError(''); }} disabled={confirmBusy} style={{ flex: 1, background: 'rgba(255,255,255,0.08)', border: 'none', borderRadius: '16px', padding: '14px', color: ventsColors.ink2, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
              <button onClick={() => runConfirm(confirmPassword)} disabled={confirmBusy || !confirmPassword} style={{ flex: 1, background: '#7B2FBE', border: 'none', borderRadius: '16px', padding: '14px', color: '#fff', fontWeight: 700, cursor: (confirmBusy || !confirmPassword) ? 'not-allowed' : 'pointer', opacity: (confirmBusy || !confirmPassword) ? 0.6 : 1 }}>
                {confirmBusy ? 'Confirming…' : 'Confirm'}
              </button>
            </div>
          </DialogPanel>
        </div>
      )}
    </div>
  );
}

// A single labeled row in the receipt (label left, value right).
function ReceiptRow({ label, value, valueColor, muted }: { label: string; value: string; valueColor?: string; muted?: boolean }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', padding: '10px 0', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
      <span style={{ color: ventsColors.ink2, fontSize: '13px', flexShrink: 0 }}>{label}</span>
      <span style={{ color: valueColor || (muted ? ventsColors.ink2 : ventsColors.ink1), fontSize: '13px', fontWeight: 600, textAlign: 'right', wordBreak: 'break-word' }}>{value}</span>
    </div>
  );
}

const STATUS_COLORS: Record<string, string> = {
  paid: ventsColors.success, confirmed: ventsColors.success, completed: ventsColors.success,
  pending: ventsColors.pending, processing: ventsColors.pending,
  failed: ventsColors.error, rejected: ventsColors.error,
  cancelled: ventsColors.ink2, 'cancelled — refunded': ventsColors.ink2,
};

function fmtDateTime(iso: string) {
  return new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
}

// Transaction detail / receipt screen. Branches by feed item kind:
// - Ledger 'credit' rows (ticket sale revenue): Gross -> VENTS fee (buyer-
//   paid, informational, NOT deducted) -> Net Received, plus event/ticket/
//   buyer/Paystack context from metadata where present.
// - Ledger 'payout' / 'cancelled_payout_refund' rows: Requested -> Fee
//   (VENTS charges none today) -> Amount Sent/Refunded, masked bank details.
// - withdrawal_request rows with no ledger counterpart (pending/processing/
//   failed/rejected): the same Requested/Fee framing plus the failure or
//   rejection reason straight from admin_note -- this table is the
//   authoritative record for a withdrawal that never completed.
function TransactionDetail({ item, onClose }: { item: FeedItem; onClose: () => void }) {
  const na = (v: string | null | undefined) => (v && v.trim() ? v : 'Not available');

  let icon = <Receipt size={22} color={ventsColors.accent} />;
  let title = 'Transaction';
  let isMoneyIn = true;
  let amountLabel = '';
  let statusLabel = '';
  let dateLabel = '';
  let rows: { label: string; value: string; valueColor?: string; muted?: boolean }[] = [];

  if (item.kind === 'ledger') {
    const t = item.row;
    const meta = t.metadata || {};
    isMoneyIn = CREDIT_TYPES.has(t.type);
    amountLabel = fmt(t.amount_kobo);

    if (t.type === 'credit') {
      icon = <Ticket size={22} color={ventsColors.success} />;
      title = 'Ticket Sale';
      statusLabel = 'Paid';
      dateLabel = fmtDateTime(t.created_at);
      const gross = meta.gross_kobo ?? t.amount_kobo;
      const buyerFee = meta.buyer_fee_kobo;
      // The deduction is the amount the database recorded on this sale
      // (metadata.organizer_deduction_kobo); older sales had none.
      const deduction = meta.organizer_deduction_kobo;
      rows = [
        { label: 'Gross amount', value: fmt(gross) },
        {
          label: 'VENTS service fee',
          value: buyerFee != null ? `${fmt(buyerFee)} (paid by buyer, not deducted)` : 'Not available for this transaction',
          muted: true,
        },
        ...(deduction != null && deduction > 0
          ? [{ label: 'Organizer platform deduction', value: `-${fmt(deduction)}` }]
          : []),
        { label: 'Net amount received', value: fmt(t.amount_kobo), valueColor: ventsColors.success },
        { label: 'Currency', value: 'NGN (₦)' },
        { label: 'Event', value: na(meta.event_title) },
        { label: 'Ticket type', value: na(meta.ticket_type) },
        { label: 'Quantity', value: meta.quantity != null ? String(meta.quantity) : 'Not available' },
        { label: 'Buyer name', value: na(meta.buyer_name) },
        { label: 'Buyer email', value: na(meta.buyer_email) },
        { label: 'Buyer phone', value: na(meta.buyer_phone) },
        { label: 'Payment method', value: 'Not available', muted: true },
        { label: 'Paystack reference', value: na(meta.paystack_reference) },
        { label: 'Status', value: 'Paid', valueColor: STATUS_COLORS.paid },
        { label: 'Date & time', value: fmtDateTime(t.created_at) },
      ];
    } else if (t.type === 'payout') {
      icon = <Landmark size={22} color={ventsColors.error} />;
      title = 'Withdrawal';
      statusLabel = 'Completed';
      dateLabel = fmtDateTime(t.created_at);
      rows = [
        { label: 'Requested amount', value: fmt(t.amount_kobo) },
        { label: 'Withdrawal fee', value: 'None', muted: true },
        { label: 'Amount sent', value: fmt(t.amount_kobo), valueColor: ventsColors.error },
        { label: 'Destination bank', value: na(meta.bank_name) },
        { label: 'Account number', value: maskAccountNumber(meta.account_number) },
        { label: 'Account name', value: na(meta.account_name) },
        { label: 'Status', value: 'Completed', valueColor: STATUS_COLORS.completed },
        { label: 'Completed', value: fmtDateTime(t.created_at) },
      ];
    } else if (t.type === 'cancelled_payout_refund') {
      icon = <Landmark size={22} color={ventsColors.success} />;
      title = 'Withdrawal Cancelled — Refunded';
      statusLabel = 'Refunded';
      dateLabel = fmtDateTime(t.created_at);
      rows = [
        { label: 'Refunded amount', value: fmt(t.amount_kobo), valueColor: ventsColors.success },
        { label: 'Reason', value: na(t.description) },
        { label: 'Destination bank', value: na(meta.bank_name) },
        { label: 'Account number', value: maskAccountNumber(meta.account_number) },
        { label: 'Status', value: 'Cancelled — Refunded', valueColor: STATUS_COLORS.cancelled },
        { label: 'Date & time', value: fmtDateTime(t.created_at) },
      ];
    } else {
      title = TYPE_LABELS[t.type] || 'Transaction';
      rows = [
        { label: 'Amount', value: fmt(t.amount_kobo) },
        { label: 'Description', value: na(t.description) },
        { label: 'Date & time', value: fmtDateTime(t.created_at) },
      ];
    }
  } else {
    const wr = item.row;
    const isReversed = wr.status === 'failed' || wr.status === 'rejected';
    icon = <Landmark size={22} color={isReversed ? ventsColors.ink2 : ventsColors.pending} />;
    title = WITHDRAWAL_REQUEST_LABELS[wr.status];
    isMoneyIn = isReversed; // reversed = funds back in the wallet
    amountLabel = fmt(wr.amount_kobo);
    statusLabel = wr.status;
    dateLabel = fmtDateTime(wr.updated_at || wr.created_at);
    rows = [
      { label: 'Requested amount', value: fmt(wr.amount_kobo) },
      { label: 'Withdrawal fee', value: 'None', muted: true },
      { label: isReversed ? 'Amount sent' : 'Amount to be sent', value: isReversed ? '₦0.00 (not sent — refunded to balance)' : fmt(wr.amount_kobo) },
      { label: 'Destination bank', value: na(wr.bank_name) },
      { label: 'Account number', value: maskAccountNumber(wr.account_number) },
      { label: 'Account name', value: na(wr.account_name) },
      { label: 'Withdrawal reference', value: na(wr.paystack_reference || wr.transfer_code) },
      { label: 'Status', value: wr.stage ? stageInfo(wr.stage).user : wr.status.charAt(0).toUpperCase() + wr.status.slice(1), valueColor: wr.stage ? STAGE_TONE_COLORS[stageInfo(wr.stage).tone].fg : STATUS_COLORS[wr.status] },
      // Never imply the money has arrived before the bank confirms it.
      ...(wr.status === 'pending' || wr.status === 'processing'
        ? [{ label: 'Paid?', value: wr.stage ? `Not yet — ${stageInfo(wr.stage).detail}` : (wr.status === 'pending' ? 'Not yet — waiting for VENTS to review and approve' : 'Not yet — sent to the bank, waiting for confirmation'), muted: true }]
        : []),
      { label: 'Requested', value: fmtDateTime(wr.created_at) },
      ...(wr.updated_at && wr.updated_at !== wr.created_at ? [{ label: isReversed ? 'Resolved' : 'Last updated', value: fmtDateTime(wr.updated_at) }] : []),
      ...(isReversed ? [{ label: 'Failure / rejection reason', value: na(wr.admin_note), valueColor: ventsColors.error }] : []),
    ];
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: ventsColors.bg, zIndex: 9200, display: 'flex', flexDirection: 'column', color: ventsColors.ink1 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', paddingTop: 'calc(16px + env(safe-area-inset-top))', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <button onClick={onClose} style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.08)', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          <ArrowLeft size={16} color={ventsColors.ink2} />
        </button>
        <span style={{ fontSize: '18px', fontWeight: 700 }}>Transaction Details</span>
      </div>

      {/* scrollbarWidth hides it in Firefox; WebKit (desktop Safari/Chrome --
          which is what this screen was reviewed in via the web Preview
          build, unlike native iOS WebView which already auto-hides overlay
          scrollbars) ignores that property entirely and needs its own
          ::-webkit-scrollbar rule, which can only be set via a class, not
          inline style -- .no-scrollbar (src/styles/index.css) already
          defines both. */}
      <div className="no-scrollbar" style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '20px' }}>
        {/* Receipt header card */}
        <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.08)', borderRadius: '26px', padding: '28px 24px', marginBottom: '20px', textAlign: 'center' }}>
          <div style={{ width: '48px', height: '48px', borderRadius: '20px', background: isMoneyIn ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 14px' }}>
            {icon}
          </div>
          <p style={{ margin: '0 0 6px', fontSize: '13px', color: ventsColors.ink2 }}>{title}</p>
          <p style={{ margin: '0 0 10px', fontSize: '32px', fontWeight: 800, letterSpacing: '-0.02em', fontVariantNumeric: 'tabular-nums lining-nums', color: isMoneyIn ? ventsColors.success : ventsColors.error, wordBreak: 'break-all' }}>
            {isMoneyIn ? '+' : '-'}{amountLabel}
          </p>
          {/* Handoff F3: mono uppercase status chip tinted by its own status
              color (e.g. COMPLETED = translucent green), not a flat
              neutral-gray pill regardless of outcome -- ventsStatusColors
              already carries the exact bg/fg pairs the design uses. */}
          {(() => {
            const key = statusLabel.toLowerCase();
            const chip = key.includes('cancel') ? ventsStatusColors.transferred
              : key === 'pending' || key === 'processing' ? ventsStatusColors.pending
              : key === 'failed' || key === 'rejected' ? ventsStatusColors.error
              : ventsStatusColors.paid;
            return (
              <span style={{ display: 'inline-block', fontFamily: "'JetBrains Mono', monospace", fontSize: '10px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.12em', padding: '5px 9px', borderRadius: '7px', color: chip.fg, background: chip.bg }}>
                {statusLabel}
              </span>
            );
          })()}
          <p style={{ margin: '10px 0 0', fontSize: '12px', color: ventsColors.ink2 }}>{dateLabel}</p>
        </div>

        {/* Detail rows */}
        <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.08)', borderRadius: '26px', padding: '4px 20px' }}>
          {rows.map((r, i) => (
            <ReceiptRow key={i} label={r.label} value={r.value} valueColor={r.valueColor} muted={r.muted} />
          ))}
        </div>

        <p style={{ margin: '16px 0 0', fontSize: '11px', color: ventsColors.ink3, textAlign: 'center', lineHeight: 1.6 }}>
          Card numbers, bank credentials, and other sensitive payment details are never shown here.
        </p>
      </div>
    </div>
  );
}

// One 4-digit PIN step (create, confirm or change). Digits are masked on
// screen; the value lives only in this screen's state until it is submitted.
export function PinEntrySheet({ testId, title, subtitle, value, onChange, error, busy, submitLabel, onSubmit, onCancel }: {
  testId: string;
  title: string;
  subtitle: string;
  value: string;
  onChange: (v: string) => void;
  error: string;
  busy: boolean;
  submitLabel: string;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const ready = value.length === PIN_LENGTH && !busy;
  return (
    <div data-testid={testId}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
        <ShieldCheck size={20} color={ventsColors.accent} />
        <p style={{ fontSize: '17px', fontWeight: 700, margin: 0 }}>{title}</p>
      </div>
      <p style={{ fontSize: '13px', color: ventsColors.ink2, margin: '0 0 18px', lineHeight: 1.5 }}>{subtitle}</p>
      <OtpCodeBoxes length={PIN_LENGTH} value={value} onChange={onChange} hasError={!!error} autoFocus mask ariaLabel={title} />
      {error && (
        <div data-testid={`${testId}-error`} style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '10px' }}>
          <AlertCircle size={14} color={ventsColors.error} />
          <span style={{ color: ventsColors.error, fontSize: '13px' }}>{error}</span>
        </div>
      )}
      <div style={{ display: 'flex', gap: '10px', marginTop: '18px' }}>
        <button onClick={onCancel} disabled={busy} style={{ flex: 1, background: 'rgba(255,255,255,0.08)', border: 'none', borderRadius: '16px', padding: '14px', color: ventsColors.ink2, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
        <button data-testid={`${testId}-submit`} onClick={onSubmit} disabled={!ready} style={{ flex: 1, background: '#7B2FBE', border: 'none', borderRadius: '16px', padding: '14px', color: '#fff', fontWeight: 700, cursor: ready ? 'pointer' : 'not-allowed', opacity: ready ? 1 : 0.6 }}>
          {busy ? 'Saving…' : submitLabel}
        </button>
      </div>
    </div>
  );
}
