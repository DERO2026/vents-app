-- 0267: one purchase per checkout request (DEF-013, server side).
--
-- Problem: create_pending_purchase reuses a payment reference only while the
-- order is still 'pending' and recent. If a Wallet debit commits but the
-- answer never reaches the app (timeout, dropped connection, app closed),
-- the order is no longer 'pending'. Opening checkout again and paying mints a
-- NEW reference, and confirm_ticket_payment_via_wallet debits the Wallet a
-- second time. The client-side fix (87ad809) only covers a retry while
-- checkout stays open.
--
-- Fix: the app generates one request key per order intent and keeps it on
-- the device until the order is known to be paid. create_pending_purchase_once
-- maps (user, request key) to exactly one payment reference:
--   * key seen and that order is paid      -> {payment_ref, already_paid:true}
--                                              (the app shows the ticket; no debit)
--   * key seen and the order is payable     -> the SAME payment_ref
--                                              (the wallet confirm is idempotent per ref)
--   * key seen but the order expired unpaid -> a fresh order (nothing was charged)
--   * key reused for a different order      -> refused
--   * key not seen                          -> create_pending_purchase, then remember it
-- Concurrent calls with one key are serialized by a transaction advisory lock,
-- with the primary key as a backstop.
--
-- create_pending_purchase itself is NOT modified (its live body carries the
-- 0203/0208/0229/0230 patches); this is a wrapper. Older app versions keep
-- calling create_pending_purchase directly and are unaffected.
--
-- Not applied to production. Undo: supabase/rollback/undo_0267.sql.

BEGIN;

DO $pre$
BEGIN
  IF to_regprocedure('public.create_pending_purchase(uuid,text,jsonb,text,text)') IS NULL THEN
    RAISE EXCEPTION '0267: public.create_pending_purchase(uuid,text,jsonb,text,text) is missing';
  END IF;
  IF to_regclass('public.pending_purchases') IS NULL OR to_regclass('public.tickets') IS NULL THEN
    RAISE EXCEPTION '0267: pending_purchases / tickets are missing';
  END IF;
END
$pre$;

CREATE TABLE IF NOT EXISTS public.purchase_request_keys (
  user_id     uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  request_key uuid        NOT NULL,
  intent_hash text        NOT NULL,
  payment_ref text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_key)
);
CREATE INDEX IF NOT EXISTS purchase_request_keys_payment_ref_idx ON public.purchase_request_keys (payment_ref);

-- Server-only table: no client access at all (the function is the only door).
ALTER TABLE public.purchase_request_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purchase_request_keys FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.create_pending_purchase_once(
  p_request_key uuid,
  p_event_id uuid,
  p_ticket_type text,
  p_attendees jsonb,
  p_promo_code text DEFAULT NULL,
  p_payer_identifier text DEFAULT NULL
) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $function$
DECLARE
  v_uid     uuid := auth.uid();
  v_intent  text;
  v_map     public.purchase_request_keys;
  v_amount  bigint;
  v_res     jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_request_key IS NULL THEN
    RAISE EXCEPTION 'purchase_request_key_required';
  END IF;

  v_intent := md5(concat_ws('|',
    p_event_id::text, p_ticket_type, COALESCE(p_attendees, '[]'::jsonb)::text,
    COALESCE(NULLIF(upper(trim(p_promo_code)), ''), '-'),
    COALESCE(NULLIF(lower(trim(p_payer_identifier)), ''), '-')));

  -- One request key is handled by one transaction at a time.
  PERFORM pg_advisory_xact_lock(hashtextextended('vents.purchase_request_key:' || v_uid::text || ':' || p_request_key::text, 0));

  SELECT * INTO v_map FROM public.purchase_request_keys
   WHERE user_id = v_uid AND request_key = p_request_key;

  IF FOUND THEN
    IF v_map.intent_hash <> v_intent THEN
      RAISE EXCEPTION 'purchase_request_key_reused';
    END IF;

    -- Already paid (wallet or card): never charge again.
    IF EXISTS (SELECT 1 FROM public.tickets
                WHERE payment_ref = v_map.payment_ref AND user_id = v_uid AND payment_status = 'paid') THEN
      RETURN jsonb_build_object('payment_ref', v_map.payment_ref, 'already_paid', true, 'reused', true);
    END IF;

    -- Still payable: the order became tickets (awaiting payment), or it is
    -- pending and not expired.
    IF EXISTS (SELECT 1 FROM public.tickets WHERE payment_ref = v_map.payment_ref AND user_id = v_uid)
       OR EXISTS (SELECT 1 FROM public.pending_purchases
                   WHERE payment_ref = v_map.payment_ref AND user_id = v_uid AND status = 'pending'
                     AND (expires_at IS NULL OR expires_at > now())) THEN
      SELECT amount_kobo INTO v_amount FROM public.pending_purchases
       WHERE payment_ref = v_map.payment_ref AND user_id = v_uid;
      RETURN jsonb_build_object('payment_ref', v_map.payment_ref, 'amount_kobo', v_amount, 'reused', true);
    END IF;

    -- Expired without payment: nothing was charged, start a fresh order.
    DELETE FROM public.purchase_request_keys WHERE user_id = v_uid AND request_key = p_request_key;
  END IF;

  v_res := public.create_pending_purchase(p_event_id, p_ticket_type, p_attendees, p_promo_code, p_payer_identifier);

  IF v_res ? 'payment_ref' THEN
    INSERT INTO public.purchase_request_keys (user_id, request_key, intent_hash, payment_ref)
    VALUES (v_uid, p_request_key, v_intent, v_res->>'payment_ref');
  END IF;

  RETURN v_res || jsonb_build_object('reused', false);
END
$function$;

REVOKE ALL ON FUNCTION public.create_pending_purchase_once(uuid,uuid,text,jsonb,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_pending_purchase_once(uuid,uuid,text,jsonb,text,text) TO authenticated;

COMMIT;
