-- 0269: signing out removes THIS device's push token, not every device's (N-04).
-- NOT APPLIED TO PRODUCTION. Separate review and owner approval.
--
-- unregisterPushNotifications (src/lib/pushNotifications.ts) called
-- remove_push_tokens_for_user, which deletes every token the user has: signing
-- out on one phone silently stopped push on their other phones/tablets until
-- each re-registered. remove_my_push_token deletes one token, and only if it
-- belongs to the caller. The app falls back to the old call until this is
-- applied, so ordering is free.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.remove_my_push_token(p_token text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  DELETE FROM public.device_push_tokens
   WHERE token = p_token AND user_id = auth.uid();
END;
$function$;

REVOKE ALL ON FUNCTION public.remove_my_push_token(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_my_push_token(text) TO authenticated;

DO $post$
BEGIN
  IF has_function_privilege('anon', 'public.remove_my_push_token(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '0269 post-check: anon can execute remove_my_push_token';
  END IF;
END
$post$;

NOTIFY pgrst, 'reload schema';
COMMIT;
