import { useState, useEffect, useRef, useCallback } from 'react';
import { createPendingPurchaseOnce, forgetRequestKey, type PurchaseIntent } from '../../lib/purchaseRequestKey';
import { ventsColors } from '../../lib/ventsDesignTokens';
import { ArrowLeft, Lock, Tag, AlertCircle, Users, CheckCircle2 } from 'lucide-react';
import { Event, TicketType, PurchasedTicket, TicketAttendee } from './types';
import { formatPrice } from './data';
import { openPaystackPopup } from '../../lib/paystack';
import { analytics } from '../../lib/analyticsEvents';
import { supabase } from '../../lib/supabase';
import { fetchMyWalletBalanceKobo, payTicketWithWallet } from '../../lib/userWallet';
import { openExternalUrl } from '../../lib/externalLink';
import { haptics } from '../../lib/haptics';
import { PhoneInput } from './PhoneInput';
import { COUNTRY_CODES, DEFAULT_COUNTRY, isPlausibleNationalNumber, buildE164 } from '../../lib/countries';
import { hasSufficientBalance, WALLET_DEPOSIT_MIN_KOBO } from '../../lib/walletMath';
import { useRefreshOnReturn } from '../../lib/refreshOnReturn';
import { DepositSheet } from './wallet/DepositSheet';
import { PENDING_DEPOSIT_RECHECK_MS } from '../../lib/walletDeposit';
import { formatKobo } from '../../lib/ticketFees';
import { useTicketQuote, serviceFeeLabel, amountMatchesQuote, QUOTE_UNAVAILABLE_MESSAGE, PRICE_CHANGED_MESSAGE } from '../../lib/ticketQuote';
import { friendlyOperationalError } from '../../lib/operationalStatus';
import { UserAutocomplete } from './shared/UserAutocomplete';
import { PrivateAmount, BalanceVisibilityToggle } from './BalancePrivacy';
import { privateAmount, useBalanceHidden } from '../../lib/balancePrivacy';

interface CheckoutScreenProps {
  event: Event;
  ticketType: TicketType;
  quantity: number;
  currentUser: { id: string; email: string; full_name: string | null; username?: string } | null;
  onBack: () => void;
  // onSuccess handles both Paystack and wallet completions -- a wallet-paid
  // ticket sets skipPaymentVerification: true so App.handleCheckoutSuccess
  // reads the already-confirmed ticket back directly instead of calling
  // api/webhook/paystack?action=verify (which would fail: a wallet payment
  // has no matching Paystack transaction to verify against).
  onSuccess: (ticket: PurchasedTicket) => void;
  // "Someone else is paying": called instead of onSuccess once
  // create_pending_purchase has resolved a real payer_id — the recipient
  // never sees Paystack in this case, only a "request sent" confirmation.
  // The actual payment happens later, on the payer's own device/session.
  onPaymentRequestSent?: (info: { paymentRef: string; payerIdentifier: string; event: Event; ticketType: TicketType }) => void;
}

const INPUT_STYLE: React.CSSProperties = {
  flex: 1,
  background: 'none',
  border: 'none',
  outline: 'none',
  color: ventsColors.white,
  fontSize: '14px',
  fontFamily: 'Manrope, sans-serif',
};

function isValidEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

function Field({
  label,
  placeholder,
  value,
  onChange,
  type = 'text',
  icon,
  error,
  onBlur,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  icon?: React.ReactNode;
  error?: string;
  onBlur?: () => void;
}) {
  return (
    <div style={{ width: '100%', minWidth: 0 }}>
      <p style={{ color: ventsColors.ink3, fontSize: '12px', marginBottom: '6px', fontWeight: 500, textTransform: 'uppercase' }}>{label}</p>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          background: ventsColors.surface,
          border: `1px solid ${error ? 'rgba(239,68,68,0.5)' : 'rgba(255,255,255,0.1)'}`,
          borderRadius: '16px',
          height: '52px',
          padding: '0 14px',
          gap: '10px',
          width: '100%',
          boxSizing: 'border-box',
        }}
      >
        {icon}
        <input
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          style={{ ...INPUT_STYLE, minWidth: 0 }}
        />
      </div>
      {error && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '4px' }}>
          <AlertCircle size={11} color={ventsColors.error} />
          <span style={{ color: ventsColors.error, fontSize: '11px' }}>{error}</span>
        </div>
      )}
    </div>
  );
}

export function CheckoutScreen({ event, ticketType, quantity, currentUser, onBack, onSuccess, onPaymentRequestSent }: CheckoutScreenProps) {
  const [name, setName] = useState(currentUser?.full_name || '');
  const [nameTouched, setNameTouched] = useState(false);
  const [email, setEmail] = useState(currentUser?.email || '');
  const [emailTouched, setEmailTouched] = useState(false);
  // Raw national-number digits only — the country dial code is tracked
  // separately, same pattern as Sign Up's PhoneInput usage in AuthScreen.tsx.
  const [phone, setPhone] = useState('');
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(DEFAULT_COUNTRY.code);
  const [promoCode, setPromoCode] = useState('');
  const [promoApplied, setPromoApplied] = useState(false);
  const [promoDiscountPct, setPromoDiscountPct] = useState(0);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promoChecking, setPromoChecking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [paymentLoading, setPaymentLoading] = useState(false);
  // Synchronous single-flight guard: refs update immediately (unlike state,
  // which batches), so this closes the window between a fast double-tap and
  // React re-rendering the disabled button. paymentLoading state still
  // drives the visual disabled state; this ref is the actual re-entrancy lock.
  const payingRef = useRef(false);
  // DEF-013: a Wallet payment whose outcome we could not confirm (timeout or
  // no answer). Until it is resolved, Pay re-checks THIS reference instead of
  // creating a new purchase: create_pending_purchase only reuses a reference
  // while the purchase is still 'pending', so after a debit that committed
  // but whose answer was lost it would mint a new one and the Wallet would be
  // charged twice. `intent` pins what the buyer was charged for.
  const unconfirmedWalletRef = useRef<{ reference: string; intent: string } | null>(null);
  // One stable reference for the lifetime of this checkout attempt --
  // generated once (not inside handleFreeTicket, which used to mint a new
  // VNT-FREE-${Date.now()} on every call). purchase_ticket_with_tokens's
  // own idempotency check (0004_functions.sql) short-circuits on a repeat
  // of the SAME payment_ref, returning the already-issued ticket instead
  // of issuing a second one -- but that only works if a retried/duplicate
  // free-ticket request actually reuses the same reference. A fresh
  // Date.now() value on every tap defeated that check entirely, so a fast
  // double-tap or a client retry after a dropped response could issue two
  // real tickets for one claim. Held in a ref (not state) so it survives
  // re-renders without itself triggering one.
  const freeTicketRefRef = useRef<string>(`VNT-FREE-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`);
  const [payError, setPayError] = useState<string | null>(null);
  // Handoff S2: a genuine payment-attempt failure (Paystack's own onError,
  // or the popup failing to open at all) gets the dedicated full-screen
  // treatment -- distinct from payError, which stays inline for pre-payment
  // validation (missing fields, insufficient wallet balance, etc.) that
  // never actually reached a payment attempt. Only the real amount and the
  // real message Paystack/openPaystackPopup returned are ever shown here --
  // no fabricated seat-hold countdown or masked card digits, since neither
  // exists anywhere in this codebase (Paystack's onError only ever supplies
  // a plain string; there's no reservation/hold-timer system for tickets).
  const [paymentFailed, setPaymentFailed] = useState<string | null>(null);
  // "Someone else is paying" -- 'self' preserves today's checkout exactly.
  const [payMode, setPayMode] = useState<'self' | 'someone-else'>('self');
  const [payerIdentifier, setPayerIdentifier] = useState('');
  const [payerNotFound, setPayerNotFound] = useState(false);

  // Wallet payment option -- self-pay only (see 0066_wallet_payments.sql's
  // header comment on why Someone Else Pays isn't wired to Wallet in this
  // pass). Defaults to Paystack; the balance is fetched once per screen
  // visit (not polled) purely to inform the choice/insufficient-balance
  // state below, never trusted as anything authoritative -- the actual
  // balance check happens server-side, under a row lock, at confirm time.
  const [paymentMethod, setPaymentMethod] = useState<'paystack' | 'wallet'>('paystack');
  // Handoff S1 ("Insufficient wallet balance -- shows the shortfall, not
  // just the failure"): previously just disabled the Pay button with a
  // static "Insufficient Wallet Balance" label and no way forward except
  // manually re-picking Card above. This sheet shows the real shortfall
  // and offers two recovery actions: switch to Paystack, or top up the
  // VENTS Wallet in place (the same deposit flow as the wallet screen,
  // server-verified) and then pay from it (W10).
  const [showInsufficientSheet, setShowInsufficientSheet] = useState(false);
  const [showTopUp, setShowTopUp] = useState(false);
  const [walletBalanceKobo, setWalletBalanceKobo] = useState<number | null>(null);
  // The balance could not be read: shown as unavailable, never as ₦0 (W9).
  const [walletBalanceError, setWalletBalanceError] = useState(false);
  const balanceHidden = useBalanceHidden();
  const [walletBalanceLoading, setWalletBalanceLoading] = useState(false);

  // ONE read of the customer wallet balance (W9: there used to be two racing
  // reads, the second of which turned a failure into ₦0). Informational only:
  // the server checks and debits the balance under a row lock at payment time.
  const balanceRequestRef = useRef(0);
  const refreshWalletBalance = useCallback(() => {
    const id = ++balanceRequestRef.current;
    setWalletBalanceLoading(true);
    fetchMyWalletBalanceKobo()
      .then((kobo) => { if (id === balanceRequestRef.current) { setWalletBalanceKobo(kobo); setWalletBalanceError(false); } })
      .catch(() => { if (id === balanceRequestRef.current) { setWalletBalanceKobo(null); setWalletBalanceError(true); } })
      .finally(() => { if (id === balanceRequestRef.current) setWalletBalanceLoading(false); });
  }, []);
  useEffect(() => { refreshWalletBalance(); return () => { balanceRequestRef.current++; }; }, [refreshWalletBalance]);
  // Back from a bank app, Paystack or another tab: the balance may have changed (W4).
  useRefreshOnReturn(refreshWalletBalance);
  const recheckTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => { recheckTimersRef.current.forEach(clearTimeout); }, []);

  // Group purchases (quantity > 1) need one distinct name+email per ticket
  // -- each row gets its own QR code, and the door scanner needs to know
  // whose ticket it's scanning. Attendee 1 is always the purchaser (the
  // existing name/email fields above); this holds attendees 2..quantity.
  const [additionalAttendees, setAdditionalAttendees] = useState<TicketAttendee[]>(
    () => Array.from({ length: Math.max(0, quantity - 1) }, () => ({ name: '', email: '', phone: '' }))
  );
  const [attendeesTouched, setAttendeesTouched] = useState(false);

  const updateAttendee = (index: number, field: keyof TicketAttendee, value: string) => {
    setAdditionalAttendees((prev) => prev.map((a, i) => (i === index ? { ...a, [field]: value } : a)));
  };

  // Every amount on this screen is the database's own quote (ticket_fee_quote,
  // 0208) -- the same functions that charge, settle and refund. No fee rate
  // lives in the app. Before payment, the server's amount for the purchase must
  // equal this quote or nothing is charged (amountMatchesQuote, below).
  const isFreeOrder = !(Number(ticketType.price) > 0);
  const quoteState = useTicketQuote(isFreeOrder ? null : ticketType.price, quantity, promoApplied ? promoDiscountPct : 0);
  const quote = quoteState.quote;
  const quoteReady = isFreeOrder || !!quote;
  const totalKobo = isFreeOrder ? 0 : (quote?.total_kobo ?? 0);
  const breakdown = {
    faceKobo: quote?.face_kobo ?? Math.round(Number(ticketType.price || 0) * 100) * quantity,
    serviceFeeKobo: quote?.service_fee_kobo ?? 0,
    discountKobo: quote?.discount_kobo ?? 0,
  };
  const subtotal = breakdown.faceKobo / 100;
  // Paid orders stay paid (> 0) while the quote loads, so the paid UI renders.
  const total = isFreeOrder ? 0 : quote ? quote.total_kobo / 100 : subtotal;
  const priceText = (kobo: number) => (quoteReady ? formatKobo(kobo) : '…');

  // Wallet balance, fetched once a paid checkout is shown -- purely
  // informational (which payment method to default/offer, insufficient-
  // balance messaging); the actual debit amount is always recomputed
  // server-side by confirm_ticket_payment_via_wallet from the real ticket
  // rows, never from this client-side `total`.
  const hasSufficientWalletBalance = walletBalanceKobo != null && hasSufficientBalance(walletBalanceKobo, totalKobo);

  const emailError = emailTouched && email.length > 0 && !isValidEmail(email)
    ? 'Enter a valid email (e.g. name@gmail.com)'
    : undefined;
  // Full name and email are required; phone is optional (validated only when given).
  const nameError = nameTouched && name.trim().length === 0 ? 'Full name is required' : undefined;

  // A phone number is required so organizers can actually reach the buyer
  // about their booking — previously only validated (and required) for
  // *additional* attendees on a group purchase, leaving the far more common
  // single-ticket purchase with no phone requirement at all.
  //
  // Country-aware validation, same as Sign Up (AuthScreen.tsx): a plausible
  // digit-count range for the selected country rather than a flat "7 digits"
  // check that doesn't actually mean anything once the buyer isn't Nigerian.
  const phoneDigits = phone.replace(/\D/g, '');
  const selectedPhoneCountry = COUNTRY_CODES.find((c) => c.code === phoneCountryCode) || DEFAULT_COUNTRY;
  const phoneError = phoneTouched && phoneDigits.length > 0 && !isPlausibleNationalNumber(phoneDigits, selectedPhoneCountry)
    ? `Enter a valid ${selectedPhoneCountry.name} phone number`
    : undefined;

  const additionalAttendeesValid = additionalAttendees.every(
    (a) => {
      const digits = (a.phone ?? '').replace(/\D/g, '');
      return a.name.trim().length > 0 && isValidEmail(a.email) && (digits.length === 0 || digits.length >= 7);
    }
  );

  // A code the user typed but never successfully applied (or applied, then
  // edited) must block checkout rather than silently getting ignored — that
  // would look like the discount applied when it didn't.
  const promoPending = promoCode.trim().length > 0 && !promoApplied;

  const buildAttendees = (purchaserName: string, purchaserEmail: string): TicketAttendee[] => [
    // buildE164 strips any leading trunk-prefix 0 before prepending the
    // dial code (e.g. Nigeria's "080..." -> "+23480...", not "+234080...")
    // — the same shared logic Sign Up uses, so an international buyer's
    // number is never accidentally mangled into a Nigerian-looking one.
    { name: purchaserName, email: purchaserEmail, phone: phoneDigits ? buildE164(phone, phoneCountryCode) : undefined },
    ...additionalAttendees.map((a) => ({ name: a.name.trim(), email: a.email.trim(), phone: (a.phone ?? '').trim() || undefined })),
  ];

  const handleApplyPromo = async () => {
    const code = promoCode.trim();
    if (!code) return;
    setPromoChecking(true);
    setPromoError(null);
    try {
      const { data, error } = await supabase.rpc('validate_promo_code' as any, { p_code: code });
      if (error) throw error;
      const result = data as any;
      if (result?.valid) {
        setPromoApplied(true);
        setPromoDiscountPct(Number(result.discount_percentage) || 0);
        setPromoError(null);
      } else {
        setPromoApplied(false);
        setPromoDiscountPct(0);
        setPromoError(result?.reason || 'Invalid promo code.');
      }
    } catch (err: any) {
      setPromoApplied(false);
      setPromoDiscountPct(0);
      setPromoError('Could not verify promo code. Please try again.');
    } finally {
      setPromoChecking(false);
    }
  };

  const handleFreeTicket = () => {
    const purchaserName = name.trim() || 'Guest';
    const purchaserEmail = email.trim() || currentUser?.email || '';
    const ticket: PurchasedTicket = {
      event,
      ticketType,
      quantity,
      ticketId: freeTicketRefRef.current,
      purchasedAt: new Date().toISOString(),
      totalAmount: 0,
      holderName: purchaserName,
      holderEmail: purchaserEmail,
      attendees: buildAttendees(purchaserName, purchaserEmail),
      promoCode: promoApplied ? promoCode.trim() : undefined,
    };
    // Completion is tracked once, downstream, when purchase_ticket succeeds
    // (App.handleTicketPurchase → analytics.ticketPurchased). Here we only
    // record the intent so the funnel has a start → complete pair.
    analytics.checkoutStarted({ eventId: event?.id, ticketType: ticketType?.name, quantity, amount: 0, free: true });
    onSuccess(ticket);
  };

  const purchaseIntent = (attendees: TicketAttendee[]): PurchaseIntent => ({
    userId: currentUser?.id ?? '',
    eventId: event.id,
    ticketType: ticketType?.name ?? '',
    attendees,
    promoCode: promoApplied ? promoCode.trim() : null,
  });

  const completeWalletPayment = async (
    reference: string,
    intent: string,
    purchaserName: string,
    payerEmail: string,
    attendees: TicketAttendee[],
  ) => {
    let result: Awaited<ReturnType<typeof payTicketWithWallet>>;
    try {
      result = await payTicketWithWallet(reference);
    } catch {
      result = { status: 'unconfirmed', error: "We couldn't confirm your Wallet payment yet. Tap Pay again to check it -- it will not charge you a second time." };
    }
    if (result.status === 'success') {
      unconfirmedWalletRef.current = null;
      forgetRequestKey(purchaseIntent(attendees));
      const ticket: PurchasedTicket = {
        event,
        ticketType,
        quantity,
        ticketId: reference,
        purchasedAt: new Date().toISOString(),
        totalAmount: total,
        holderName: purchaserName,
        holderEmail: payerEmail,
        attendees,
        promoCode: promoApplied ? promoCode.trim() : undefined,
        // Already verified + issued atomically by confirm_ticket_payment_
        // via_wallet (0066) -- never a real Paystack reference, so the
        // caller must not re-verify this via Paystack.
        skipPaymentVerification: true,
      };
      onSuccess(ticket);
      return;
    }
    payingRef.current = false;
    setPaymentLoading(false);
    if (result.status === 'unconfirmed') {
      unconfirmedWalletRef.current = { reference, intent };
      setPayError(result.error || "We couldn't confirm your Wallet payment yet. Tap Pay again to check it.");
      return;
    }
    // A definite answer from the server: nothing was charged by this reference.
    unconfirmedWalletRef.current = null;
    if (result.status === 'insufficient_balance') {
      setPayError('Insufficient Wallet balance. Choose Paystack or top up your Wallet first.');
    } else {
      setPayError(result.error || 'Wallet payment could not be completed.');
    }
  };

  const handlePay = async () => {
    // Single-flight guard: a fast double-tap (or click-flood on a laggy
    // connection) used to be able to invoke this twice before the Paystack
    // iframe finished opening, spawning two concurrent payment handlers with
    // distinct references. This must be checked before anything else runs.
    if (payingRef.current) return;

    haptics.medium();
    setPayError(null);
    setPayerNotFound(false);
    setAttendeesTouched(true);
    setPhoneTouched(true);
    setNameTouched(true);
    setEmailTouched(true);

    if (!name.trim()) {
      setPayError('Enter your full name.');
      return;
    }

    const payerIdentifierTrimmed = payerIdentifier.trim();
    if (payMode === 'someone-else' && !payerIdentifierTrimmed) {
      setPayError("Enter the payer's VENTS email or username.");
      return;
    }
    analytics.checkoutStarted({ eventId: event?.id, ticketType: ticketType?.name, quantity, amount: total, free: false });

    const payerEmail = email.trim() || currentUser?.email || '';
    if (!payerEmail || !isValidEmail(payerEmail)) {
      setPayError('A valid email address is required to pay.');
      return;
    }

    // Phone is optional; a number that is entered must still be valid.
    if (phoneDigits.length > 0 && !isPlausibleNationalNumber(phoneDigits, selectedPhoneCountry)) {
      setPayError('Enter a valid phone number, or leave it empty.');
      return;
    }

    if (promoPending) {
      setPayError('Apply your promo code or clear it before continuing.');
      return;
    }

    if (!event?.id) {
      setPayError('Event not found. Please go back and try again.');
      return;
    }

    if (!additionalAttendeesValid) {
      setPayError(`Enter a full name and email for all ${quantity} attendees (a phone number, if given, must be valid).`);
      return;
    }

    // Free tickets bypass Paystack — still needs the same single-flight lock
    // as the paid path (handleFreeTicket calls onSuccess synchronously and
    // this screen navigates away, so there's no matching unlock needed).
    if (total === 0) {
      payingRef.current = true;
      setPaymentLoading(true);
      handleFreeTicket();
      return;
    }

    const purchaserName = name.trim() || currentUser?.full_name || 'Guest';
    const attendees = buildAttendees(purchaserName, payerEmail);

    // DEF-013: resolve an unconfirmed Wallet payment before anything else.
    const intent = JSON.stringify([event.id, ticketType?.name, quantity, attendees, promoApplied ? promoCode.trim() : null, payMode]);
    const pending = unconfirmedWalletRef.current;
    if (pending) {
      if (pending.intent !== intent || paymentMethod !== 'wallet' || payMode !== 'self') {
        setPayError("Your last Wallet payment for this order could not be confirmed yet. Pay with VENTS Wallet for the same order to check it, or check your Wallet history before buying again.");
        return;
      }
      payingRef.current = true;
      setPaymentLoading(true);
      await completeWalletPayment(pending.reference, intent, purchaserName, payerEmail, attendees);
      return;
    }

    payingRef.current = true;
    setPaymentLoading(true);

    // Persist the purchase intent (event, ticket type, attendees, promo, and
    // the exact amount to charge) server-side BEFORE ever opening Paystack —
    // this is what lets the webhook finalize the purchase later even if this
    // client never survives to see the callback. The server also computes
    // the amount now (not the client), and returns the SAME reference on an
    // immediate retry of an identical purchase instead of minting a new one,
    // so a user who thinks their payment failed and taps Pay again can't be
    // charged twice for the same intent.
    let reference: string;
    let amountKobo: number;
    try {
      let data: any;
      if (payMode === 'self' && currentUser?.id) {
        // DEF-013 (0267): one order per request key, kept on the device.
        data = await createPendingPurchaseOnce(purchaseIntent(attendees), {
          p_event_id: event.id,
          p_ticket_type: ticketType.name,
          p_attendees: attendees,
          p_promo_code: promoApplied ? promoCode.trim() : null,
        });
        if (data?.already_paid && data?.payment_ref) {
          // Paid earlier (answer lost / app closed): show the ticket, never charge again.
          forgetRequestKey(purchaseIntent(attendees));
          unconfirmedWalletRef.current = null;
          onSuccess({
            event, ticketType, quantity, ticketId: data.payment_ref, purchasedAt: new Date().toISOString(),
            totalAmount: total, holderName: purchaserName, holderEmail: payerEmail, attendees,
            promoCode: promoApplied ? promoCode.trim() : undefined, skipPaymentVerification: true,
          });
          return;
        }
      } else {
        const res = await supabase.rpc('create_pending_purchase', {
          p_event_id: event.id,
          p_ticket_type: ticketType.name,
          p_attendees: attendees,
          p_promo_code: promoApplied ? promoCode.trim() : null,
          ...(payMode === 'someone-else' ? { p_payer_identifier: payerIdentifierTrimmed } : {}),
        });
        if (res.error) throw res.error;
        data = res.data;
      }
      if ((data as any)?.payer_not_found) {
        payingRef.current = false;
        setPaymentLoading(false);
        setPayerNotFound(true);
        return;
      }
      reference = (data as any)?.payment_ref;
      amountKobo = Number((data as any)?.amount_kobo);
      if (!reference || !amountKobo || amountKobo <= 0) throw new Error('Could not prepare this purchase.');
      // One price: never charge an amount the buyer was not shown.
      if (!amountMatchesQuote(amountKobo, quote)) throw new Error(PRICE_CHANGED_MESSAGE);
    } catch (err: any) {
      payingRef.current = false;
      setPaymentLoading(false);
      setPayError(friendlyOperationalError(err?.message) || err?.message || 'Could not start checkout. Please try again.');
      return;
    }

    // Someone else is paying: the request is now persisted server-side with
    // a resolved payer_id. This screen (the recipient's) never opens
    // Paystack -- the payer pays later, on their own device/session, via
    // the payment-request link. Nothing here creates a ticket or charges
    // anyone; it only confirms the request was created.
    if (payMode === 'someone-else') {
      payingRef.current = false;
      setPaymentLoading(false);
      onPaymentRequestSent?.({ paymentRef: reference, payerIdentifier: payerIdentifierTrimmed, event, ticketType });
      return;
    }

    // Wallet payment -- confirm_ticket_payment_via_wallet (0066) does the
    // Paystack-equivalent job (verify server-authoritative total, debit
    // the wallet, grant the ticket) as one atomic server call; no popup,
    // no separate verify round-trip.
    if (paymentMethod === 'wallet') {
      await completeWalletPayment(reference, intent, purchaserName, payerEmail, attendees);
      return;
    }

    // Mint a fresh, disposable Paystack reference for THIS attempt --
    // reference stays the stable VENTS order identity forever (used by
    // finalize/confirm/tickets), but Paystack must never see the same
    // reference twice (it initializes a real transaction the moment the
    // popup opens, so reusing one -- e.g. on a retry after a closed/failed
    // popup -- is rejected as a duplicate). Mirrors initiate_transfer_fee_
    // payment's exact pattern (0043_ticket_transfer_fee.sql): called fresh
    // on every attempt, returns a brand-new unrelated UUID each time. Also
    // returns the row's own amount_kobo again so the popup always charges
    // a server-fresh number, not whatever this component cached earlier.
    let paystackRef: string;
    let chargeAmountKobo: number;
    try {
      const { data: attemptData, error: attemptError } = await supabase.rpc('initiate_ticket_payment_attempt', {
        p_payment_ref: reference,
      });
      if (attemptError) throw attemptError;
      paystackRef = (attemptData as any)?.reference;
      chargeAmountKobo = Number((attemptData as any)?.amount_kobo);
      if (!paystackRef || !chargeAmountKobo || chargeAmountKobo <= 0) throw new Error('Could not start this payment attempt.');
      if (!amountMatchesQuote(chargeAmountKobo, quote)) throw new Error(PRICE_CHANGED_MESSAGE);
    } catch (err: any) {
      payingRef.current = false;
      setPaymentLoading(false);
      setPayError(err?.message || 'Could not start payment. Please try again.');
      return;
    }

    try {
      openPaystackPopup({
        email: payerEmail,
        amountKobo: chargeAmountKobo,
        ref: paystackRef,
        label: currentUser?.full_name || currentUser?.username || name.trim() || '',
        // No channels override here — omitting it lets openPaystackPopup
        // fall through to its own defaultChannels() (src/lib/paystack.ts),
        // which is the one place that decides native vs. web and includes
        // the wallet channels on web. A hardcoded array here previously
        // silently overrode that default on this exact screen — the real
        // ticket checkout, the one path that mattered — so Google Pay (and
        // Apple Pay) were never actually requested despite being wired up
        // correctly everywhere else. Native behavior is unchanged: that
        // default's native branch is still the exact same five channels
        // this array used to hardcode.
        // NOT setting callback_url here — confirmed against Paystack's own
        // documentation (PaystackHQ/documentation, using-popup.md) that
        // PaystackPop.setup() (the Inline/popup method used here) has no
        // callback_url parameter at all; that option belongs to a
        // completely separate, redirect-based ("Standard") integration this
        // app doesn't use. An earlier version of this code set it anyway,
        // on the unverified assumption that it would redirect
        // bank_transfer/ussd/mobile_money back into the app after they
        // leave the iframe -- Paystack's popup SDK simply ignores unknown
        // setup() fields, so that never did anything (harmless, but dead
        // code asserting a behavior that isn't real). The `callback` below
        // remains the ONLY completion signal this code relies on, exactly
        // as documented, for every channel -- unchanged from before that
        // assumption was ever introduced, so the existing web card-payment
        // flow is untouched.
        //
        // The real mechanism for a channel that leaves the iframe (a 3DS
        // bank challenge page, for example) is Paystack's own MERCHANT
        // DASHBOARD default callback URL (Settings → Preferences → Payment)
        // -- separate from anything this code can set, and not yet
        // confirmed configured for this account. If it's set to
        // https://getvents.com/, Paystack will redirect there on its own
        // for scenarios the popup can't call back from, and App.tsx's
        // ?reference=/?trxref= handling (with its vents:// native handoff)
        // already resolves that through api/webhook/paystack.ts (?action=verify). That
        // recovery path is left in place because it's harmless and
        // correctly does nothing when unreached, not because this code
        // triggers it directly.
        metadata: {
          event_id: event.id,
          event_title: event.title,
          ticket_type: ticketType.name,
          user_id: currentUser?.id || '',
          quantity,
          custom_fields: [
            { display_name: 'Event', variable_name: 'event_title', value: event.title },
            { display_name: 'Tickets', variable_name: 'ticket_quantity', value: String(quantity) },
          ],
        },
        onSuccess: (response) => {
          const ticket: PurchasedTicket = {
            event,
            ticketType,
            quantity,
            ticketId: response.reference,
            purchasedAt: new Date().toISOString(),
            totalAmount: total,
            holderName: purchaserName,
            holderEmail: payerEmail,
            attendees,
            promoCode: promoApplied ? promoCode.trim() : undefined,
          };
          // Paystack confirmed the charge: this order is done, so the next
          // identical order is a new purchase (DEF-013 request key).
          forgetRequestKey(purchaseIntent(attendees));
          // Purchase completion tracked downstream (App.handleTicketPurchase).
          // Deliberately leave payingRef/paymentLoading locked — this screen
          // is about to be navigated away from on success, not reused.
          onSuccess(ticket);
        },
        onClose: () => {
          payingRef.current = false;
          setPaymentLoading(false);
        },
        onError: (message) => {
          payingRef.current = false;
          setPaymentLoading(false);
          setPaymentFailed(message);
        },
      });
    } catch (err: any) {
      payingRef.current = false;
      setPaymentLoading(false);
      setPaymentFailed(err?.message || 'Could not start payment. Please try again.');
    }
  };

  if (paymentFailed) {
    return (
      <div style={{ background: ventsColors.bg, width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', padding: 'calc(86px + env(safe-area-inset-top)) 20px calc(26px + env(safe-area-inset-bottom))', boxSizing: 'border-box' }}>
        <span style={{ width: '84px', height: '84px', borderRadius: '50%', background: 'rgba(248,113,113,0.12)', border: '1px solid rgba(248,113,113,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '34px', fontWeight: 800, color: '#F87171', flexShrink: 0 }}>!</span>
        <h1 style={{ margin: '26px 0 0', fontSize: '27px', lineHeight: 1.15, letterSpacing: '-0.03em', fontWeight: 800, color: ventsColors.white, textAlign: 'center' }}>Payment didn't go through</h1>
        <p style={{ margin: '10px 0 0', fontSize: '15px', lineHeight: 1.55, color: 'rgba(237,234,245,0.66)', textAlign: 'center', maxWidth: '310px' }}>{paymentFailed}</p>
        <div style={{ width: '100%', marginTop: '30px', borderRadius: '20px', background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.09)', padding: '6px 18px' }}>
          <div style={{ padding: '14px 0', display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
            <span style={{ fontSize: '14px', color: 'rgba(237,234,245,0.66)' }}>Attempted</span>
            <span style={{ fontSize: '15px', fontWeight: 800, fontVariantNumeric: 'tabular-nums lining-nums', color: ventsColors.white }}>{priceText(totalKobo)}</span>
          </div>
          <div style={{ padding: '14px 0', display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ fontSize: '14px', color: 'rgba(237,234,245,0.66)' }}>Method</span>
            <span style={{ fontSize: '15px', fontWeight: 700, color: '#EDEAF5' }}>Card / Bank / USSD</span>
          </div>
        </div>
        <div style={{ width: '100%', marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <button
            onClick={() => { setPaymentFailed(null); handlePay(); }}
            style={{ height: '56px', borderRadius: '16px', background: ventsColors.accentStrong, border: 'none', fontSize: '17px', fontWeight: 700, color: ventsColors.white, cursor: 'pointer', boxShadow: '0 14px 40px -14px rgba(142,92,247,1)' }}
          >
            Try again
          </button>
          {paymentMethod === 'paystack' && walletBalanceKobo !== null && (
            <button
              onClick={() => {
                setPaymentFailed(null); setPaymentMethod('wallet');
                // Only straight to wallet payment when the balance covers it; otherwise show the shortfall and top-up (W10).
                if (!hasSufficientWalletBalance) setShowInsufficientSheet(true);
              }}
              style={{ height: '54px', borderRadius: '16px', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.14)', fontSize: '16px', fontWeight: 700, color: ventsColors.white, cursor: 'pointer' }}
            >
              Use a different method
            </button>
          )}
          <button
            onClick={() => openExternalUrl('mailto:support@getvents.com')}
            style={{ height: '46px', background: 'none', border: 'none', fontSize: '16px', fontWeight: 700, color: 'rgba(237,234,245,0.66)', cursor: 'pointer' }}
          >
            Contact support
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="checkout-content"
      style={{
        background: ventsColors.bg,
        width: '100%',
        height: '100%',
        overflowY: 'auto',
        scrollbarWidth: 'none',
      }}
    >
      <style>{`
        .checkout-content { display: flex; flex-direction: column; }
        input::placeholder { color: #8B8FA8; } @keyframes spin { to { transform: rotate(360deg); } }
        .checkout-summary-panel {
          position: absolute; bottom: 0; left: 0; right: 0;
          background: rgba(6,10,18,0.95); backdrop-filter: blur(20px);
          border-top: 1px solid rgba(255,255,255,0.08); padding: 14px 16px 28px;
        }
        @media (min-width: 900px) and (max-width: 1199px) {
          .checkout-content > * { max-width: 640px; margin-left: auto; margin-right: auto; width: 100%; box-sizing: border-box; }
        }
        /* Real desktop layout (handoff DT2/TB2): form column left, pinned
           order-summary + Pay CTA in a real sticky right column, instead of
           a screen-bottom-fixed bar over a centered single column. */
        @media (min-width: 1200px) {
          .checkout-content {
            display: grid;
            grid-template-columns: 1fr 380px;
            column-gap: 32px;
            max-width: 1100px;
            margin: 0 auto;
            width: 100%;
            align-items: start;
            padding: 0 16px;
          }
          .checkout-header { grid-column: 1 / -1; padding-left: 0; padding-right: 0; }
          .checkout-main { grid-column: 1; padding-left: 0; padding-right: 0; padding-bottom: 40px; }
          .checkout-summary-panel {
            grid-column: 2;
            grid-row: 2;
            position: sticky;
            top: 24px;
            bottom: auto;
            left: auto;
            right: auto;
            border: 1px solid rgba(255,255,255,0.08);
            border-radius: 20px;
          }
        }
      `}</style>

      {/* Header */}
      <div className="checkout-header" style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: 'calc(20px + env(safe-area-inset-top)) 16px 14px' }}>
        <button
          onClick={onBack}
          style={{
            background: ventsColors.surface,
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '50%',
            width: '36px',
            height: '36px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          <ArrowLeft size={16} color={ventsColors.ink2} />
        </button>
        <h1 style={{ color: ventsColors.white, fontSize: '18px', fontWeight: 700 }}>Checkout</h1>
      </div>

      <div className="checkout-main" style={{ flex: 1, padding: '4px 16px 140px' }}>
        {/* Order mini summary */}
        <div
          style={{
            background: ventsColors.surface,
            border: '1px solid rgba(255,255,255,0.05)',
            borderRadius: '24px',
            padding: '14px',
            marginBottom: '20px',
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <img src={event.image} alt="" style={{ width: '56px', height: '56px', borderRadius: '10px', objectFit: 'cover', flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <p style={{ color: ventsColors.white, fontSize: '16px', fontWeight: 700 }}>{event.title}</p>
            <p style={{ color: ventsColors.ink2, fontSize: '12px' }}>{ticketType.name} × {quantity}</p>
          </div>
          <p style={{ color: ventsColors.white, fontSize: '16px', fontWeight: 600 }}>{priceText(breakdown.faceKobo)}</p>
        </div>

        {/* Attendee info */}
        <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '16px', marginBottom: '16px' }}>
          <p style={{ color: ventsColors.white, fontSize: '15px', fontWeight: 700, marginBottom: '14px' }}>Attendee Details</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {/* Pre-filled from the account when logged in, but never
                locked — every logged-in user has an email (required at
                signup), so a ReadOnlyField here made these two fields
                permanently non-interactive for virtually everyone, reading
                as a frozen/broken screen. Editable also legitimately
                matters: buying a ticket for someone else with their name. */}
            <Field label="Full Name" placeholder="Your full name" value={name} onChange={setName} error={nameError} onBlur={() => setNameTouched(true)} />
            <Field
              label="Email Address"
              placeholder="name@gmail.com"
              value={email}
              onChange={setEmail}
              type="email"
              error={emailError}
              onBlur={() => setEmailTouched(true)}
            />

            {/* Phone with country code — same PhoneInput component, country
                list, formatting, and E.164 handling as Sign Up
                (AuthScreen.tsx), so an international visitor buying a
                Nigerian event ticket isn't forced into a +234 number. */}
            <div>
              <p style={{ color: ventsColors.ink3, fontSize: '12px', marginBottom: '6px', fontWeight: 500, textTransform: 'uppercase' }}>Phone Number (Optional)</p>
              <PhoneInput
                countryCode={phoneCountryCode}
                onCountryCodeChange={(code) => { setPhoneCountryCode(code); setPhone(''); }}
                value={phone}
                onChange={(digits) => { setPhone(digits); setPhoneTouched(true); }}
                height={52}
                background={ventsColors.surface}
                borderColor={phoneError ? 'rgba(239,68,68,0.5)' : 'rgba(255,255,255,0.1)'}
                radius="16px"
              />
              {phoneError && (
                <p style={{ color: ventsColors.error, fontSize: '12px', marginTop: '6px' }}>{phoneError}</p>
              )}
            </div>
          </div>
        </div>

        {/* Who's paying — only meaningful for a real payment; free tickets
            (total === 0) always self-checkout, no toggle shown. */}
        {total > 0 && (
          <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '16px', marginBottom: '16px' }}>
            <p style={{ color: ventsColors.white, fontSize: '15px', fontWeight: 700, marginBottom: '14px' }}>Who's Paying?</p>
            <div style={{ display: 'flex', gap: '8px', marginBottom: payMode === 'someone-else' ? '14px' : 0 }}>
              {(['self', 'someone-else'] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => { setPayMode(mode); setPayerNotFound(false); setPayError(null); if (mode === 'someone-else') setPaymentMethod('paystack'); }}
                  style={{
                    flex: 1,
                    height: '44px',
                    borderRadius: '12px',
                    border: `1px solid ${payMode === mode ? 'rgba(167,139,250,0.6)' : 'rgba(255,255,255,0.1)'}`,
                    background: payMode === mode ? 'rgba(124,58,237,0.18)' : 'transparent',
                    color: payMode === mode ? ventsColors.accentSoft : ventsColors.ink2,
                    fontSize: '13px',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {mode === 'self' ? "I'm paying" : 'Someone else is paying'}
                </button>
              ))}
            </div>
            {payMode === 'someone-else' && (
              <>
                <UserAutocomplete
                  label="Payer's VENTS email or username"
                  placeholder="name@gmail.com or @username"
                  value={payerIdentifier}
                  onChange={(v) => { setPayerIdentifier(v); setPayerNotFound(false); }}
                  onSelect={() => setPayerNotFound(false)}
                  helperText="You stay the ticket holder — you'll get the ticket and QR code once they pay. They'll get a payment link and a receipt, never the ticket itself."
                />
                {payerNotFound && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '10px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '10px', padding: '10px 12px' }}>
                    <AlertCircle size={14} color={ventsColors.error} />
                    <span style={{ color: ventsColors.error, fontSize: '13px' }}>
                      No VENTS account found for "{payerIdentifier.trim()}". They need to create a VENTS account before you can send them a payment request.
                    </span>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Payment method -- Wallet is only offered for self-pay (Someone
            Else Pays always uses Paystack, see 0066_wallet_payments.sql's
            header comment). Balance shown is informational only; the real
            sufficiency check happens server-side at confirm time. */}
        {total > 0 && payMode === 'self' && (
          <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '16px', marginBottom: '16px' }}>
            <p style={{ color: ventsColors.white, fontSize: '15px', fontWeight: 700, marginBottom: '14px' }}>Payment Method</p>
            <div style={{ display: 'flex', gap: '8px' }}>
              {(['paystack', 'wallet'] as const).map((method) => {
                const insufficientForWallet = method === 'wallet' && walletBalanceKobo !== null && walletBalanceKobo < totalKobo;
                return (
                  <button
                    key={method}
                    onClick={() => { setPaymentMethod(method); if (method === 'wallet' && walletBalanceError) refreshWalletBalance(); }}
                    disabled={method === 'wallet' && walletBalanceLoading}
                    data-testid={`pay-method-${method}`}
                    style={{
                      flex: 1,
                      minHeight: '52px',
                      borderRadius: '12px',
                      border: `1px solid ${paymentMethod === method ? 'rgba(167,139,250,0.6)' : 'rgba(255,255,255,0.1)'}`,
                      background: paymentMethod === method ? 'rgba(124,58,237,0.18)' : 'transparent',
                      color: paymentMethod === method ? ventsColors.accentSoft : ventsColors.ink2,
                      fontSize: '13px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: '8px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '2px',
                    }}
                  >
                    <span>{method === 'paystack' ? 'Card / Bank / USSD' : 'VENTS Wallet'}</span>
                    {method === 'wallet' && (
                      <span style={{ fontSize: '11px', color: insufficientForWallet ? ventsColors.error : ventsColors.ink2 }}>
                        {walletBalanceLoading
                          ? 'Loading balance…'
                          : walletBalanceKobo === null
                          ? (walletBalanceError ? 'Balance unavailable · tap to retry' : 'Balance unavailable')
                          : insufficientForWallet
                          ? `Insufficient (${privateAmount(formatKobo(walletBalanceKobo), balanceHidden)} available)`
                          : `${privateAmount(formatKobo(walletBalanceKobo), balanceHidden)} available`}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Additional attendees — one card per extra ticket in the group.
            Attendee 1 is the purchaser above; each of these gets its own
            distinct QR code, so the door scanner can check each person in
            individually with the right name. */}
        {quantity > 1 && (
          <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '16px', marginBottom: '16px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px' }}>
              <Users size={16} color={ventsColors.accentSoft} />
              <p style={{ color: ventsColors.white, fontSize: '15px', fontWeight: 700 }}>
                Attendee Details ({quantity} tickets)
              </p>
            </div>
            <p style={{ color: ventsColors.ink2, fontSize: '12px', marginBottom: '16px', lineHeight: 1.5 }}>
              You're buying {quantity} tickets. Each ticket needs its own name and email so everyone gets a valid entry pass.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {additionalAttendees.map((attendee, i) => {
                const attendeeNumber = i + 2;
                const nameMissing = attendeesTouched && attendee.name.trim().length === 0;
                const attendeeEmailError = attendeesTouched && attendee.email.length > 0 && !isValidEmail(attendee.email)
                  ? 'Enter a valid email'
                  : attendeesTouched && attendee.email.length === 0
                  ? 'Email is required'
                  : undefined;
                return (
                  <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: i === 0 ? 0 : '14px', borderTop: i === 0 ? 'none' : '1px dashed rgba(255,255,255,0.08)' }}>
                    <p style={{ color: ventsColors.accentSoft, fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Attendee {attendeeNumber} Details
                    </p>
                    <Field
                      label="Full Name"
                      placeholder={`Attendee ${attendeeNumber} full name`}
                      value={attendee.name}
                      onChange={(v) => updateAttendee(i, 'name', v)}
                      error={nameMissing ? 'Name is required' : undefined}
                    />
                    <Field
                      label="Email Address"
                      placeholder="name@gmail.com"
                      value={attendee.email}
                      onChange={(v) => updateAttendee(i, 'email', v)}
                      type="email"
                      error={attendeeEmailError}
                    />
                    <Field
                      label="Phone Number (Optional)"
                      placeholder="080 0000 0000"
                      value={attendee.phone ?? ''}
                      onChange={(v) => updateAttendee(i, 'phone', v)}
                      type="tel"
                      error={attendeesTouched && (() => { const d = (attendee.phone ?? '').replace(/\D/g, ''); return d.length > 0 && d.length < 7; })() ? 'Enter a valid phone number' : undefined}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Promo code */}
        <div style={{ marginBottom: '16px' }}>
          <div style={{ background: ventsColors.surface, border: `1px solid ${promoError ? 'rgba(239,68,68,0.4)' : 'rgba(255,255,255,0.06)'}`, borderRadius: '16px', padding: '14px', display: 'flex', gap: '10px', alignItems: 'center' }}>
            {promoApplied ? <CheckCircle2 size={16} color={ventsColors.success} /> : <Tag size={16} color={ventsColors.ink2} />}
            <input
              placeholder="Promo code"
              value={promoCode}
              onChange={(e) => {
                setPromoCode(e.target.value);
                if (promoApplied) setPromoApplied(false);
                setPromoDiscountPct(0);
                setPromoError(null);
              }}
              style={{ ...INPUT_STYLE, flex: 1 }}
            />
            <button
              onClick={handleApplyPromo}
              disabled={!promoCode.trim() || promoChecking}
              style={{
                background: promoApplied ? 'rgba(16,185,129,0.15)' : 'rgba(124,58,237,0.15)',
                border: 'none',
                borderRadius: '8px',
                padding: '7px 14px',
                color: promoApplied ? ventsColors.success : ventsColors.accentSoft,
                fontSize: '12px',
                fontWeight: 600,
                cursor: (!promoCode.trim() || promoChecking) ? 'not-allowed' : 'pointer',
                opacity: (!promoCode.trim() || promoChecking) ? 0.6 : 1,
              }}
            >
              {promoChecking ? 'Checking…' : promoApplied ? `✓ ${promoDiscountPct}% off` : 'Apply'}
            </button>
          </div>
          {promoError && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '6px', paddingLeft: '2px' }}>
              <AlertCircle size={11} color={ventsColors.error} />
              <span style={{ color: ventsColors.error, fontSize: '11px' }}>{promoError}</span>
            </div>
          )}
        </div>

        {/* Order breakdown */}
        <div style={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '14px' }}>
          <p style={{ color: ventsColors.ink2, fontSize: '11px', fontWeight: 600, letterSpacing: '0.06em', marginBottom: '10px' }}>ORDER BREAKDOWN</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: ventsColors.ink3, fontSize: '14px' }}>Selected ticket</span>
              <span data-testid="checkout-selected-ticket" style={{ color: ventsColors.ink1, fontSize: '14px', fontWeight: 600 }}>{ticketType.name}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: ventsColors.ink3, fontSize: '14px' }}>Quantity</span>
              <span data-testid="checkout-quantity" style={{ color: ventsColors.ink1, fontSize: '14px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{quantity}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: ventsColors.ink3, fontSize: '14px' }}>Ticket subtotal</span>
              <span data-testid="checkout-subtotal" style={{ color: ventsColors.ink3, fontSize: '14px', fontVariantNumeric: 'tabular-nums' }}>{priceText(breakdown.faceKobo)}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span data-testid="checkout-service-fee-label" style={{ color: ventsColors.ink3, fontSize: '14px' }}>{quote ? serviceFeeLabel(quote) : 'Attendee service fee'}</span>
              <span data-testid="checkout-service-fee" style={{ color: ventsColors.ink3, fontSize: '14px', fontVariantNumeric: 'tabular-nums' }}>{priceText(breakdown.serviceFeeKobo)}</span>
            </div>
            {promoApplied && (
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: ventsColors.success, fontSize: '14px' }}>Promo discount ({promoDiscountPct}% off)</span>
                <span data-testid="checkout-discount" style={{ color: ventsColors.success, fontSize: '14px', fontWeight: 600 }}>-{priceText(breakdown.discountKobo)}</span>
              </div>
            )}
            <div style={{ height: '1px', background: 'rgba(255,255,255,0.1)', margin: '4px 0' }} />
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: ventsColors.white, fontSize: '18px', fontWeight: 700 }}>Total payable</span>
              <span data-testid="checkout-total" style={{ color: ventsColors.white, fontSize: '18px', fontWeight: 700, fontVariantNumeric: 'tabular-nums lining-nums' }}>{priceText(totalKobo)}</span>
            </div>
          </div>
        </div>

        <p style={{ color: ventsColors.ink2, fontSize: '11px', textAlign: 'center', marginTop: '10px' }}>
          This total is the full amount charged. It is confirmed by VENTS before payment starts.
        </p>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginTop: '14px' }}>
          <Lock size={12} color={ventsColors.ink2} />
          <span style={{ color: ventsColors.ink2, fontSize: '11px' }}>Secured by 256-bit SSL encryption</span>
        </div>
      </div>

      {/* Pay CTA -- .checkout-summary-panel base styles (mobile: fixed bottom
          bar) and desktop override (sticky right-column panel) live in the
          <style> block above; keeping this element's own positioning out of
          inline style means the desktop media query can actually win. */}
      <div className="checkout-summary-panel">

        {!isFreeOrder && quoteState.status === 'unavailable' && (
          <div data-testid="checkout-quote-unavailable" style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '10px', padding: '10px 12px' }}>
            <AlertCircle size={14} color="#EF4444" />
            <span style={{ color: '#EF4444', fontSize: '13px' }}>{QUOTE_UNAVAILABLE_MESSAGE}</span>
          </div>
        )}
        {total > 0 && paymentMethod === 'wallet' && walletBalanceKobo != null && !hasSufficientWalletBalance && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '10px', padding: '10px 12px' }}>
            <AlertCircle size={14} color="#EF4444" />
            <span style={{ color: '#EF4444', fontSize: '13px' }}>Insufficient wallet balance. Deposit funds or pay with Paystack instead.</span>
          </div>
        )}

        {payError && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '10px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '10px', padding: '10px 12px' }}>
            <AlertCircle size={14} color={ventsColors.error} />
            <span style={{ color: ventsColors.error, fontSize: '13px' }}>{payError}</span>
          </div>
        )}

        {(() => {
          const walletInsufficient = payMode === 'self' && paymentMethod === 'wallet' && walletBalanceKobo != null && !hasSufficientWalletBalance;
          const disabled = paymentLoading || !quoteReady;
          return (
            <button
              onClick={() => { if (walletInsufficient) { setShowInsufficientSheet(true); return; } handlePay(); }}
              disabled={disabled}
              style={{
                width: '100%',
                height: '52px',
                background: '#7B2FBE',
                border: 'none',
                borderRadius: '100px',
                padding: '0 24px',
                color: ventsColors.white,
                fontSize: '16px',
                fontWeight: 700,
                fontFamily: 'Manrope, sans-serif',
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.6 : 1,
                boxShadow: '0 8px 24px rgba(123,47,190,0.35)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              {paymentLoading ? (
                <>
                  <div style={{ width: '16px', height: '16px', borderRadius: '50%', border: '2px solid rgba(255,255,255,0.3)', borderTopColor: ventsColors.white, animation: 'spin 0.7s linear infinite' }} />
                  Processing...
                </>
              ) : (
                <>
                  <Lock size={16} color={ventsColors.white} />
                  {total === 0
                    ? 'Get Free Ticket'
                    : payMode === 'someone-else'
                    ? `Send Payment Request (${priceText(totalKobo)})`
                    : walletInsufficient
                    ? 'Insufficient Balance — See Options'
                    : `Pay ${priceText(totalKobo)}`}
                </>
              )}
            </button>
          );
        })()}
        <p style={{ fontSize: '11px', color: ventsColors.ink3, textAlign: 'center', marginTop: '8px', marginBottom: '0' }}>
          By purchasing you agree to our{' '}
          <span onClick={() => openExternalUrl('https://getvents.com/refunds')} style={{ color: ventsColors.accentSoft, cursor: 'pointer' }}>Refund Policy</span>
          {' '}and{' '}
          <span onClick={() => openExternalUrl('https://getvents.com/terms')} style={{ color: ventsColors.accentSoft, cursor: 'pointer' }}>Terms of Service</span>
        </p>
      </div>

      {showTopUp && (
        <DepositSheet
          currentUser={currentUser}
          // The shortfall, rounded up to whole naira (at least the minimum deposit).
          initialAmountNaira={Math.ceil(Math.max(WALLET_DEPOSIT_MIN_KOBO, totalKobo - (walletBalanceKobo || 0)) / 100)}
          onClose={() => setShowTopUp(false)}
          onDeposited={() => { setShowTopUp(false); setPaymentMethod('wallet'); refreshWalletBalance(); }}
          onMaybePending={() => {
            recheckTimersRef.current.forEach(clearTimeout);
            recheckTimersRef.current = PENDING_DEPOSIT_RECHECK_MS.map((ms) => setTimeout(refreshWalletBalance, ms));
          }}
        />
      )}
      {showInsufficientSheet && (
        <div
          onClick={() => setShowInsufficientSheet(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'flex-end', zIndex: 400 }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ width: '100%', background: ventsColors.bg, borderRadius: '22px 22px 0 0', border: '1px solid rgba(255,255,255,0.08)', padding: '20px 20px calc(20px + env(safe-area-inset-bottom))' }}
          >
            <div style={{ width: '38px', height: '4px', borderRadius: '99px', background: 'rgba(255,255,255,0.22)', margin: '0 auto 20px' }} />
            <h2 style={{ color: ventsColors.white, fontSize: '20px', fontWeight: 800, letterSpacing: '-0.02em', margin: '0 0 8px' }}>
              {/* The shortfall stays visible: it is the amount the buyer must act on. */}
              You're {formatKobo(Math.max(0, totalKobo - (walletBalanceKobo || 0)))} short
            </h2>
            <p style={{ color: ventsColors.ink2, fontSize: '14px', lineHeight: 1.55, margin: '0 0 20px' }}>
              Your wallet has <PrivateAmount>{formatKobo(walletBalanceKobo || 0)}</PrivateAmount> <BalanceVisibilityToggle size={13} color={ventsColors.ink2} style={{ verticalAlign: 'middle' }} /> and this order is {priceText(totalKobo)}. Pay the whole thing by card instead, or add funds to your wallet first from the Wallet tab.
            </p>
            <div style={{ padding: '16px', borderRadius: '16px', background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.09)', display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px' }}>
                <span style={{ color: ventsColors.ink2 }}>Order total</span>
                <span style={{ color: ventsColors.ink1, fontWeight: 700, fontVariantNumeric: 'tabular-nums lining-nums' }}>{priceText(totalKobo)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px' }}>
                <span style={{ color: ventsColors.ink2 }}>Wallet balance</span>
                <span style={{ color: ventsColors.ink1, fontWeight: 700, fontVariantNumeric: 'tabular-nums lining-nums' }}><PrivateAmount>{formatKobo(walletBalanceKobo || 0)}</PrivateAmount></span>
              </div>
              <div style={{ height: '1px', background: 'rgba(255,255,255,0.09)' }} />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <span style={{ color: ventsColors.pending, fontSize: '15px', fontWeight: 700 }}>Top up needed</span>
                <span style={{ color: ventsColors.pending, fontSize: '18px', fontWeight: 800, fontVariantNumeric: 'tabular-nums lining-nums' }}>{formatKobo(Math.max(0, totalKobo - (walletBalanceKobo || 0)))}</span>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button
                data-testid="checkout-topup"
                onClick={() => { setShowInsufficientSheet(false); setShowTopUp(true); }}
                style={{ width: '100%', height: '54px', borderRadius: '16px', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.14)', color: ventsColors.white, fontSize: '16px', fontWeight: 700, cursor: 'pointer' }}
              >
                Top up wallet
              </button>
              <button
                onClick={() => { setPaymentMethod('paystack'); setShowInsufficientSheet(false); }}
                style={{ width: '100%', height: '54px', borderRadius: '16px', background: '#7B2FBE', border: 'none', color: ventsColors.white, fontSize: '16px', fontWeight: 700, fontFamily: 'Manrope, sans-serif', cursor: 'pointer' }}
              >
                Pay {priceText(totalKobo)} by card instead
              </button>
              <button
                onClick={() => setShowInsufficientSheet(false)}
                style={{ width: '100%', height: '46px', background: 'transparent', border: 'none', color: ventsColors.ink2, fontSize: '15px', fontWeight: 700, cursor: 'pointer' }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
