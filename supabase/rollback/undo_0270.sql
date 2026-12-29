-- undo_0270: restore the 0047 / 0162 claim functions (no age limit).
BEGIN;
CREATE OR REPLACE FUNCTION public.get_pending_push_notifications(p_limit integer DEFAULT 200)
 RETURNS TABLE(notification_id uuid, user_id uuid, title text, body text, push_data jsonb, token text, platform text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH claimed AS (
    UPDATE public.notifications n
       SET push_claim_expires_at = now() + interval '2 minutes'
      FROM (
        SELECT id FROM public.notifications
         WHERE push_sent = false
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
$function$
;
CREATE OR REPLACE FUNCTION public.get_pending_push_notifications_for_user(p_user_id uuid, p_limit integer DEFAULT 20)
 RETURNS TABLE(notification_id uuid, user_id uuid, title text, body text, push_data jsonb, token text, platform text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH claimed AS (
    UPDATE public.notifications n
       SET push_claim_expires_at = now() + interval '2 minutes'
      FROM (
        SELECT pn.id FROM public.notifications pn
         WHERE pn.user_id = p_user_id
           AND pn.push_sent = false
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
$function$
;
COMMIT;
