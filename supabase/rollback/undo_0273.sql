-- Undo 0273 only (supabase/migrations/0273_checkin_event_binding.sql).
-- NOT a migration; never applied by tooling. In one transaction:
--   SET vents.rollback_confirm = 'undo-0273';
--   \i supabase/rollback/undo_0273.sql
-- Drops the three functions 0273 added. verify_entry_pass / manual_check_in
-- are untouched by 0273, so nothing else changes; the app falls back to them
-- (with its client-side event check). Changes no ticket, scan or check-in row.
DO $undo$
BEGIN
  IF current_setting('vents.rollback_confirm', true) IS DISTINCT FROM 'undo-0273' THEN
    RAISE EXCEPTION 'undo_0273 refused: set vents.rollback_confirm = ''undo-0273'' to confirm';
  END IF;
END
$undo$;
DROP FUNCTION IF EXISTS public.verify_entry_pass_at_event(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.manual_check_in_at_event(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.checkin_add_ticket_details(jsonb, uuid);
