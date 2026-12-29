-- 0270: never push a notification that is hours old (N-02).
-- NOT APPLIED TO PRODUCTION. Separate review and owner approval.
--
-- Push goes out immediately on insert (0047/0162 relay). If that attempt
-- fails, the only retry is the once-a-day cron sweep (Hobby plan), so an
-- "event starts in 1 hour" reminder or a door/scan notice could reach the
-- phone up to ~24 hours late. Separately, rows that keep failing stay
-- push_sent = false forever and, being the oldest, are claimed first by the
-- sweep's ORDER BY created_at LIMIT 200 -- enough of them starve newer rows.
--
-- Change: both claim functions first close out unsent rows older than
-- PUSH_MAX_AGE (6 hours -- OWNER DECISION, change the interval below) by
-- setting push_sent = true ("push handling finished"; the notification stays
-- in the in-app list, unchanged), then claim only rows inside the window.
-- Bodies are otherwise 0047 (bulk) and 0162 (per user) verbatim; signatures,
-- return types and grants are unchanged (CREATE OR REPLACE keeps grants).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.get_pending_push_notifications(p_limit integer DEFAULT 200)
 RETURNS TABLE(notification_id uuid, user_id uuid, title text, body text, push_data jsonb, token text, platform text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  -- 0270: too old to be worth a push.
  UPDATE public.notifications
     SET push_sent = true
   WHERE push_sent = false
     AND created_at < now() - interval '6 hours';

  RETURN QUERY
  WITH claimed AS (
    UPDATE public.notifications n
       SET push_claim_expires_at = now() + interval '2 minutes'
      FROM (
        SELECT id FROM public.notifications
         WHERE push_sent = false
           AND created_at >= now() - interval '6 hours'
           AND (push_claim_expires_at IS NULL OR push_claim_expires_at < now())
         ORDER BY created_at
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
      ) pick
     WHERE n.id = pick.id
    RETURNING n.id, n.user_id, n.title, n.body, n.push_data
  )
  SELECT c.id, c.user_id, c.title, c.body, c.push_data, d.token, d.platform
    FROM claimed c
    LEFT JOIN public.device_push_tokens d ON d.user_id = c.user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_pending_push_notifications_for_user(p_user_id uuid, p_limit integer DEFAULT 20)
 RETURNS TABLE(notification_id uuid, user_id uuid, title text, body text, push_data jsonb, token text, platform text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  -- 0270: too old to be worth a push.
  UPDATE public.notifications xn
     SET push_sent = true
   WHERE xn.user_id = p_user_id
     AND xn.push_sent = false
     AND xn.created_at < now() - interval '6 hours';

  RETURN QUERY
  WITH claimed AS (
    UPDATE public.notifications n
       SET push_claim_expires_at = now() + interval '2 minutes'
      FROM (
        SELECT pn.id FROM public.notifications pn
         WHERE pn.user_id = p_user_id
           AND pn.push_sent = false
           AND pn.created_at >= now() - interval '6 hours'
           AND (pn.push_claim_expires_at IS NULL OR pn.push_claim_expires_at < now())
         ORDER BY pn.created_at
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
      ) pick
     WHERE n.id = pick.id
    RETURNING n.id, n.user_id, n.title, n.body, n.push_data
  )
  SELECT c.id, c.user_id, c.title, c.body, c.push_data, d.token, d.platform
    FROM claimed c
    LEFT JOIN public.device_push_tokens d ON d.user_id = c.user_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
COMMIT;
