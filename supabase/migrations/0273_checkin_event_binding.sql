-- 0273: check-in bound to the event at the door (QR-09).
--
-- NOT APPLIED TO PRODUCTION. Needs its own review and explicit owner
-- approval. Adds two functions; changes no existing function, table, row or
-- grant. Depends on 0220 being applied (the functions it delegates to).
--
-- Problem: verify_entry_pass and manual_check_in check that the scanner is
-- the ticket's organizer (or an admin) but are never told which event the
-- door is for. At an organizer's event A, a valid ticket for their event B
-- is checked in, and used up, as if it were for A. App builds from 1.4.0
-- refuse such a ticket before calling the server (QR-01), but that refusal
-- is not recorded anywhere, and older builds and any other caller are not
-- covered.
--
-- Fix: verify_entry_pass_at_event / manual_check_in_at_event take the door's
-- event. A ticket for any other event is refused BEFORE anything is checked
-- in, and the refusal is written to this event's scan log ('wrong_event',
-- reason 'other_event', no ticket id, so nothing about another event's
-- ticket appears in this event's log). Otherwise they call the existing
-- function unchanged, so signatures, expiry, payment (0220), status,
-- duplicates, locking and VENTS Cents behave exactly as today. An "already
-- scanned" answer also carries the ticket's type and holder name, which the
-- existing functions omit.
--
-- Only this event's organizer or an admin may call them for the event
-- (is_event_door_manager). The pass's ticket id is read without checking its
-- signature ONLY to find which event the ticket belongs to; a forged pass
-- can at most be refused here, never admitted (the delegated function
-- verifies the signature).
--
-- Rollback: supabase/rollback/undo_0273.sql (drops the two functions; the
-- app falls back to the old calls with its client-side guard).

DO $pre$
BEGIN
  IF to_regprocedure('public.verify_entry_pass(text,uuid,text,text)') IS NULL
     OR to_regprocedure('public.manual_check_in(uuid,uuid,text,text)') IS NULL
     OR to_regprocedure('public.is_event_door_manager(uuid)') IS NULL
     OR to_regprocedure('public.log_scan_attempt(uuid,uuid,uuid,text,text,text,text,text,boolean)') IS NULL
     OR to_regprocedure('public.check_rate_limit(text,integer,integer)') IS NULL THEN
    RAISE EXCEPTION '0273: a required function is missing; refusing';
  END IF;
  IF position('[0220]' IN pg_get_functiondef('public.verify_entry_pass(text,uuid,text,text)'::regprocedure)) = 0
     OR position('[0220]' IN pg_get_functiondef('public.manual_check_in(uuid,uuid,text,text)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION '0273: 0220 is not applied; apply and verify 0220 first';
  END IF;
END
$pre$;

CREATE OR REPLACE FUNCTION public.checkin_add_ticket_details(p_result jsonb, p_ticket_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  -- [0273] an "already scanned" answer also names the ticket type and holder.
  SELECT CASE
    WHEN p_result->>'reason' = 'already_scanned' AND p_ticket_id IS NOT NULL THEN
      p_result || COALESCE((
        SELECT jsonb_strip_nulls(jsonb_build_object('ticket_type', t.ticket_type,
                 'holder_name', (SELECT u.full_name FROM public.users u WHERE u.id = t.user_id)))
          FROM public.tickets t WHERE t.id = p_ticket_id), '{}'::jsonb)
    ELSE p_result
  END;
$function$;

CREATE OR REPLACE FUNCTION public.verify_entry_pass_at_event(p_event_id uuid, p_ticket_id text, p_device_id text DEFAULT NULL, p_gate_name text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor     uuid := auth.uid();
  v_seg1      text;
  v_ticket_id uuid;
  v_event     uuid;
  v_message   text := 'This ticket is for a different event. It has not been checked in.';
BEGIN
  -- [0273]
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Not authorized to scan';
  END IF;
  IF p_event_id IS NULL OR NOT public.is_event_door_manager(p_event_id) THEN
    RAISE EXCEPTION 'Not authorized to check in tickets for this event';
  END IF;
  IF (SELECT disable_scanning FROM public.app_config LIMIT 1) THEN
    RAISE EXCEPTION 'scanning_disabled';
  END IF;

  -- Routing only (see header): which event is this pass's ticket for?
  IF p_ticket_id IS NOT NULL AND strpos(p_ticket_id, '.') > 0 THEN
    BEGIN
      v_seg1 := split_part(p_ticket_id, '.', 1);
      v_ticket_id := (convert_from(
        decode(translate(v_seg1, '-_', '+/') || repeat('=', (4 - length(v_seg1) % 4) % 4), 'base64'),
        'UTF8')::jsonb ->> 'ticketId')::uuid;
    EXCEPTION WHEN OTHERS THEN
      v_ticket_id := NULL;
    END;
  END IF;

  IF v_ticket_id IS NOT NULL THEN
    SELECT t.event_id INTO v_event FROM public.tickets t WHERE t.id = v_ticket_id;
    IF FOUND AND v_event IS DISTINCT FROM p_event_id THEN
      PERFORM public.check_rate_limit('qr_scan:' || v_actor::text, 30, 10);
      PERFORM public.log_scan_attempt(p_event_id, NULL, v_actor, 'wrong_event', 'other_event', v_message, p_device_id, p_gate_name, false);
      RETURN jsonb_build_object('ok', false, 'reason', 'other_event', 'message', v_message);
    END IF;
  END IF;

  RETURN public.checkin_add_ticket_details(
    public.verify_entry_pass(p_ticket_id, v_actor, p_device_id, p_gate_name), v_ticket_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.manual_check_in_at_event(p_event_id uuid, p_ticket_id uuid, p_device_id text DEFAULT NULL, p_gate_name text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor   uuid := auth.uid();
  v_event   uuid;
  v_message text := 'This ticket is for a different event. It has not been checked in.';
BEGIN
  -- [0273]
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Not authorized to check in';
  END IF;
  IF p_event_id IS NULL OR NOT public.is_event_door_manager(p_event_id) THEN
    RAISE EXCEPTION 'Not authorized to check in tickets for this event';
  END IF;
  IF (SELECT disable_scanning FROM public.app_config LIMIT 1) THEN
    RAISE EXCEPTION 'scanning_disabled';
  END IF;

  SELECT t.event_id INTO v_event FROM public.tickets t WHERE t.id = p_ticket_id;
  IF FOUND AND v_event IS DISTINCT FROM p_event_id THEN
    PERFORM public.check_rate_limit('qr_scan:' || v_actor::text, 30, 10);
    PERFORM public.log_scan_attempt(p_event_id, NULL, v_actor, 'wrong_event', 'other_event', v_message, p_device_id, p_gate_name, true);
    RETURN jsonb_build_object('ok', false, 'reason', 'other_event', 'message', v_message);
  END IF;

  RETURN public.checkin_add_ticket_details(
    public.manual_check_in(p_ticket_id, v_actor, p_device_id, p_gate_name), p_ticket_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.checkin_add_ticket_details(jsonb, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.verify_entry_pass_at_event(uuid, text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.manual_check_in_at_event(uuid, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_entry_pass_at_event(uuid, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.manual_check_in_at_event(uuid, uuid, text, text) TO authenticated;
