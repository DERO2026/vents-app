-- Undo 0260 (AUTH-08 server-side login backoff). Disable the Password
-- Verification Attempt hook in the dashboard FIRST if it was enabled:
-- Supabase Auth fails password sign-ins while a configured hook is missing.
BEGIN;
DROP FUNCTION IF EXISTS public.hook_password_verification_attempt(jsonb);
DROP FUNCTION IF EXISTS public.login_backoff_record_success(text);
DROP FUNCTION IF EXISTS public.login_backoff_record_failure(text);
DROP FUNCTION IF EXISTS public.login_backoff_check(text);
DROP FUNCTION IF EXISTS public.login_backoff_remaining(text);
DROP FUNCTION IF EXISTS public.login_backoff_fail(text);
DROP FUNCTION IF EXISTS public.login_backoff_decayed(integer, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.login_backoff_key(text);
DROP FUNCTION IF EXISTS public.login_backoff_lock_seconds(integer);
DROP TABLE IF EXISTS public.login_backoff;
COMMIT;
