-- Undo 0267 (purchase request keys). Safe at any time: create_pending_purchase
-- was never modified; the app falls back to it when the wrapper is missing.
BEGIN;
DROP FUNCTION IF EXISTS public.create_pending_purchase_once(uuid,uuid,text,jsonb,text,text);
DROP TABLE IF EXISTS public.purchase_request_keys;
COMMIT;
