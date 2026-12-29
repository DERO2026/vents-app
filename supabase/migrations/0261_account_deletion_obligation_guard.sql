-- 0261: account deletion is blocked while obligations are unresolved
-- (DEF-014; owner decision 2026-12). NOT APPLIED TO PRODUCTION.
--
-- delete_own_account (0134) anonymises the account immediately, whatever is
-- still open: wallet money, payouts in flight, upcoming events with sold
-- tickets, refunds, bookings, disputes, reward claims. 0261 adds one check
-- in front of the unchanged 0134 body and refuses with
--   ACCOUNT_DELETION_BLOCKED: <code>[,<code>...]
-- Codes (stable; the app maps them to messages):
--   customer_wallet_balance        user_wallets.balance_kobo > 0
--   organizer_wallet_balance       organizer_wallets balance_kobo or pending_kobo > 0
--   pending_withdrawal             organizer/VC withdrawal pending or processing
--   upcoming_event_with_tickets    own live event not cancelled/deleted, not yet
--                                  ended, with active tickets
--   refund_in_progress             a cancellation refund owed to the user, or for
--                                  one of the user's events, not yet refunded
--   service_booking_in_progress    confirmed booking as customer or provider
--   open_dispute                   open booking dispute as customer or provider
--   representative_reward_pending  reward claim not yet credited/rejected/reversed,
--                                  as representative or organizer
--   payment_under_review           open payment exception for the user
--   payout_exception_open          unresolved payout exception for the organizer
-- VENTS Cents are not money and do not block (customer, organizer and VC
-- balances stay separate). The admin soft-delete path is unchanged (owner
-- decision pending: should a Super Admin be able to delete with
-- obligations open, e.g. for fraud?).
--
-- Preflight (read-only, owner approval needed): live
-- pg_get_functiondef('public.delete_own_account()') must equal 0134's body;
-- public.vc_withdrawal_requests(user_id, status) must exist.

DO $pre$
BEGIN
  IF to_regprocedure('public.delete_own_account()') IS NULL
     OR to_regclass('public.user_wallets') IS NULL OR to_regclass('public.organizer_wallets') IS NULL
     OR to_regclass('public.organizer_withdrawal_requests') IS NULL OR to_regclass('public.vc_withdrawal_requests') IS NULL
     OR to_regclass('public.event_cancellation_refunds') IS NULL OR to_regclass('public.service_bookings') IS NULL
     OR to_regclass('public.service_providers') IS NULL OR to_regclass('public.service_booking_disputes') IS NULL
     OR to_regclass('public.representative_reward_claims') IS NULL OR to_regclass('public.payment_exceptions') IS NULL
     OR to_regclass('public.payout_exceptions') IS NULL THEN
    RAISE EXCEPTION '0261 precheck: a required function or table is missing';
  END IF;
END
$pre$;

-- Internal: the open obligations of one user, as stable codes.
CREATE OR REPLACE FUNCTION public.account_deletion_blockers(p_uid uuid)
 RETURNS text[]
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT coalesce(array_agg(code ORDER BY ord), '{}'::text[]) FROM (
    SELECT 1 AS ord, 'customer_wallet_balance' AS code
     WHERE EXISTS (SELECT 1 FROM public.user_wallets w WHERE w.user_id = p_uid AND w.balance_kobo > 0)
    UNION ALL SELECT 2, 'organizer_wallet_balance'
     WHERE EXISTS (SELECT 1 FROM public.organizer_wallets w WHERE w.organizer_id = p_uid AND (w.balance_kobo > 0 OR w.pending_kobo > 0))
    UNION ALL SELECT 3, 'pending_withdrawal'
     WHERE EXISTS (SELECT 1 FROM public.organizer_withdrawal_requests r WHERE r.organizer_id = p_uid AND r.status IN ('pending', 'processing'))
        OR EXISTS (SELECT 1 FROM public.vc_withdrawal_requests r WHERE r.user_id = p_uid AND r.status IN ('pending', 'processing'))
    UNION ALL SELECT 4, 'upcoming_event_with_tickets'
     WHERE EXISTS (SELECT 1 FROM public.events e
                    WHERE e.organizer_id = p_uid AND e.deleted_at IS NULL AND e.cancelled_at IS NULL
                      AND coalesce(e.end_date, e.event_date) > now()
                      AND EXISTS (SELECT 1 FROM public.tickets t WHERE t.event_id = e.id AND t.status = 'active'))
    UNION ALL SELECT 5, 'refund_in_progress'
     WHERE EXISTS (SELECT 1 FROM public.event_cancellation_refunds r
                    WHERE r.status <> 'refunded'
                      AND (r.user_id = p_uid
                           OR EXISTS (SELECT 1 FROM public.tickets t JOIN public.events e ON e.id = t.event_id
                                       WHERE t.id = r.ticket_id AND e.organizer_id = p_uid)))
    UNION ALL SELECT 6, 'service_booking_in_progress'
     WHERE EXISTS (SELECT 1 FROM public.service_bookings b
                    WHERE b.status = 'confirmed'
                      AND (b.customer_id = p_uid
                           OR EXISTS (SELECT 1 FROM public.service_providers sp WHERE sp.id = b.provider_id AND sp.user_id = p_uid)))
    UNION ALL SELECT 7, 'open_dispute'
     WHERE EXISTS (SELECT 1 FROM public.service_booking_disputes d JOIN public.service_bookings b ON b.id = d.booking_id
                    WHERE d.status = 'open'
                      AND (d.customer_id = p_uid
                           OR EXISTS (SELECT 1 FROM public.service_providers sp WHERE sp.id = b.provider_id AND sp.user_id = p_uid)))
    UNION ALL SELECT 8, 'representative_reward_pending'
     WHERE EXISTS (SELECT 1 FROM public.representative_reward_claims c
                    WHERE (c.representative_id = p_uid OR c.organizer_id = p_uid)
                      AND c.status IN ('pending_organizer', 'pending_review', 'approved', 'funded'))
    UNION ALL SELECT 9, 'payment_under_review'
     WHERE EXISTS (SELECT 1 FROM public.payment_exceptions x WHERE x.user_id = p_uid AND x.status = 'open')
    UNION ALL SELECT 10, 'payout_exception_open'
     WHERE EXISTS (SELECT 1 FROM public.payout_exceptions x WHERE x.organizer_id = p_uid AND x.resolved_at IS NULL)
  ) s;
$function$;

REVOKE ALL ON FUNCTION public.account_deletion_blockers(uuid) FROM PUBLIC, anon, authenticated;

-- For the app: the caller's own open obligations (codes only, no amounts).
CREATE OR REPLACE FUNCTION public.get_my_account_deletion_blockers()
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  RETURN public.account_deletion_blockers(auth.uid());
END;
$function$;

REVOKE ALL ON FUNCTION public.get_my_account_deletion_blockers() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_account_deletion_blockers() TO authenticated;

-- delete_own_account: 0134 body unchanged except the row lock and the check.
CREATE OR REPLACE FUNCTION public.delete_own_account()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid  uuid := auth.uid();
  v_user RECORD;
  v_wallet_note jsonb := '{}'::jsonb;
  v_blockers text[];
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  SELECT * INTO v_user FROM public.users WHERE id = v_uid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'User not found'; END IF;
  IF v_user.status = 'deleted' THEN RAISE EXCEPTION 'Account already deleted'; END IF;

  -- 0261: refuse while money or a commitment is still open. The wallet rows
  -- are locked first so a withdrawal or payment cannot slip in between this
  -- check and the anonymisation below (withdrawal/payment RPCs lock the same
  -- rows).
  PERFORM 1 FROM public.organizer_wallets WHERE organizer_id = v_uid FOR UPDATE;
  PERFORM 1 FROM public.user_wallets WHERE user_id = v_uid FOR UPDATE;
  v_blockers := public.account_deletion_blockers(v_uid);
  IF cardinality(v_blockers) > 0 THEN
    RAISE EXCEPTION 'ACCOUNT_DELETION_BLOCKED: %', array_to_string(v_blockers, ',')
      USING HINT = 'Resolve the listed items (or contact support) before deleting the account.';
  END IF;

  IF v_user.email IS NOT NULL AND v_user.email <> '' THEN
    INSERT INTO public.deleted_emails (email) VALUES (lower(trim(v_user.email))) ON CONFLICT DO NOTHING;
  END IF;
  IF v_user.phone_number IS NOT NULL AND trim(v_user.phone_number) <> '' THEN
    INSERT INTO public.deleted_phones (phone) VALUES (trim(v_user.phone_number)) ON CONFLICT DO NOTHING;
  END IF;

  UPDATE public.tickets SET status = 'cancelled'
  WHERE user_id = v_uid AND status NOT IN ('active', 'used', 'cancelled');

  DELETE FROM public.blocked_users WHERE blocker_id = v_uid OR blocked_id = v_uid;

  DELETE FROM public.direct_messages WHERE sender_id = v_uid OR recipient_id = v_uid;
  DELETE FROM public.conversation_clears WHERE user_id = v_uid OR other_user_id = v_uid;

  DELETE FROM public.device_push_tokens WHERE user_id = v_uid;

  DELETE FROM public.highlights WHERE user_id = v_uid;

  DELETE FROM public.organizer_reviews WHERE reviewer_id = v_uid OR organizer_id = v_uid;

  DELETE FROM public.reports WHERE reporter_id = v_uid;

  DELETE FROM public.vc_transactions WHERE user_id = v_uid;

  DELETE FROM public.notifications WHERE user_id = v_uid;

  DELETE FROM public.saved_events WHERE user_id = v_uid;

  SELECT jsonb_build_object('balance_kobo', balance_kobo, 'pending_kobo', pending_kobo)
    INTO v_wallet_note
  FROM public.organizer_wallets WHERE organizer_id = v_uid;

  DELETE FROM public.referred_emails WHERE referrer_id = v_uid;

  PERFORM set_config('vents.self_delete_in_progress', 'true', true);

  UPDATE public.users SET
    status             = 'deleted',
    deleted_at         = now(),
    original_email     = email,
    email              = 'deleted_' || v_uid || '@deleted.vents',
    username           = 'deleted_' || left(v_uid::text, 8),
    full_name          = NULL,
    avatar_url         = NULL,
    cover_url          = NULL,
    bio                = NULL,
    phone_number       = NULL,
    is_organizer       = false,
    is_service_provider = false
  WHERE id = v_uid;

  INSERT INTO public.admin_logs (admin_id, action, target_user_id, details)
  VALUES (v_uid, 'account_deleted', v_uid, jsonb_build_object('deleted_at', now(), 'wallet_at_deletion', v_wallet_note));

  UPDATE auth.users
  SET email = 'deleted_' || v_uid || '@deleted.vents', updated_at = now()
  WHERE id = v_uid;
END; $function$;

-- (CREATE OR REPLACE keeps the existing grants on delete_own_account.)
