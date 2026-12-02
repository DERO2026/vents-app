// Deposit to the VENTS Wallet (customer wallet, spendable, never withdrawable).
// Used by the wallet screen and by checkout's "Top up wallet". The one client
// deposit flow (src/lib/walletDeposit.ts): server-minted reference, Paystack,
// then server verification; the balance is credited only with Paystack's
// verified amount, and "Deposit received" is shown only after that.
//
// If the Paystack window is closed before it reports back (common for bank
// transfer and USSD), the sheet asks the server once: a completed payment is
// credited and confirmed, an in-progress one is reported as processing, and
// the caller keeps refreshing (onMaybePending) so it appears when it lands.
import { useState } from 'react';
import { openPaystackPopup } from '../../../lib/paystack';
import { Sentry } from '../../../lib/sentry';
import { validateWalletDepositAmountKobo } from '../../../lib/walletMath';
import { friendlyOperationalError } from '../../../lib/operationalStatus';
import { ventsColors } from '../../../lib/ventsDesignTokens';
import { initiateWalletDeposit, verifyWalletDeposit, depositOutcomeMessage } from '../../../lib/walletDeposit';
import { Sheet, PrimaryButton, Notice, inputStyle } from './walletUi';

const DEPOSIT_PRESETS_NAIRA = [1000, 2500, 5000, 10000, 25000];

export function DepositSheet({ currentUser, onClose, onDeposited, onMaybePending, initialAmountNaira }: {
  currentUser: { id: string; email: string; full_name: string | null } | null;
  onClose: () => void;
  /** Server verification confirmed the deposit; refresh balances. */
  onDeposited: () => void;
  /** The payment may still complete later: keep refreshing for a while. */
  onMaybePending?: () => void;
  initialAmountNaira?: number;
}) {
  const [amount, setAmount] = useState(initialAmountNaira ? String(initialAmountNaira) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const settleOutcome = async (reference: string, closedEarly: boolean) => {
    const v = await verifyWalletDeposit(reference);
    setBusy(false);
    if (v.kind === 'verified') { onDeposited(); return; }
    if (v.kind === 'pending' || (closedEarly && v.kind === 'not_completed')) {
      setNote(depositOutcomeMessage(v, closedEarly));
      onMaybePending?.();
      return;
    }
    setError(depositOutcomeMessage(v, closedEarly));
  };

  const start = async () => {
    const amountKobo = Math.round(Number(amount) * 100);
    const problem = validateWalletDepositAmountKobo(amountKobo);
    if (problem) { setError(problem); return; }
    setError(''); setNote(''); setBusy(true);
    try {
      const { reference, amountKobo: confirmed } = await initiateWalletDeposit(amountKobo);
      let reported = false;
      openPaystackPopup({
        email: currentUser?.email || '',
        amountKobo: confirmed,
        ref: reference,
        label: currentUser?.full_name || 'VENTS Wallet Top-up',
        metadata: { purpose: 'wallet_deposit', user_id: currentUser?.id || '' },
        // Never proof of payment: the server verifies with Paystack first.
        onSuccess: () => { reported = true; void settleOutcome(reference, false); },
        onClose: () => { if (!reported) { reported = true; void settleOutcome(reference, true); } },
        onError: (message) => { reported = true; setError(message); setBusy(false); },
      });
    } catch (e: any) {
      Sentry.captureException(e);
      setError(friendlyOperationalError(e?.message) || e?.message || 'Could not start this deposit. Please try again.');
      setBusy(false);
    }
  };

  return (
    <Sheet title="Deposit to VENTS Wallet" onClose={onClose} testId="deposit-sheet" busy={busy}>
      <p style={{ margin: '0 0 12px', fontSize: 12.5, color: ventsColors.ink2, lineHeight: 1.45 }}>Paid by card or bank through Paystack. Deposits are spendable on VENTS and can't be withdrawn.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        {DEPOSIT_PRESETS_NAIRA.map((n) => (
          <button key={n} type="button" onClick={() => setAmount(String(n))}
            style={{ minHeight: 40, padding: '0 14px', borderRadius: 999, fontSize: 12.5, fontWeight: 700, cursor: 'pointer',
              border: amount === String(n) ? '1px solid rgba(183,155,255,0.6)' : `1px solid ${ventsColors.border}`,
              background: amount === String(n) ? 'rgba(142,92,247,0.18)' : 'transparent', color: amount === String(n) ? ventsColors.accentSoft : ventsColors.ink2 }}>
            ₦{n.toLocaleString('en-NG')}
          </button>
        ))}
      </div>
      <input data-testid="deposit-amount" type="number" inputMode="numeric" placeholder="Enter amount (₦)" value={amount} onChange={(e) => setAmount(e.target.value)} style={inputStyle} />
      {error && <div style={{ marginTop: 10 }}><Notice tone="error" testId="deposit-error">{error}</Notice></div>}
      {note && <div style={{ marginTop: 10 }}><Notice tone="warn" testId="deposit-pending">{note}</Notice></div>}
      <div style={{ marginTop: 14 }}><PrimaryButton testId="deposit-continue" disabled={busy} onClick={start}>{busy ? 'Processing…' : 'Continue to Paystack'}</PrimaryButton></div>
    </Sheet>
  );
}
