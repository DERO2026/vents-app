-- 0268: direct messages are delivered exactly once (N-05).
-- NOT APPLIED TO PRODUCTION. Separate review, preflight and owner approval.
--
-- A client retry after a lost response (the server committed, the reply
-- never arrived) used to insert the message again, with a second
-- notification and push. send_direct_message gains an optional
-- p_client_message_id; a repeated id returns the stored row.
-- Clients that do not send it behave exactly as before.
--
-- Body: 0063's send_direct_message verbatim except (1) the new parameter,
-- (2) the advisory lock moved above the block check and the duplicate
-- check added after it, (3) client_message_id stored, (4) SET search_path
-- TO '' and a schema-qualified return type (the 0063 version had no
-- search_path on a SECURITY DEFINER function; every object it names is
-- already public.-qualified or in pg_catalog).
--
-- The signature changes, so the old function is dropped and recreated in
-- this transaction; grants are restored exactly as 0011 set them.
-- Index build takes a SHARE lock on direct_messages (writes wait) for its
-- duration; see the review for the size preflight.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $pre$
BEGIN
  IF to_regprocedure('public.send_direct_message(uuid,text,uuid,text,text,uuid)') IS NULL
     AND to_regprocedure('public.send_direct_message(uuid,text,uuid,text,text,uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION '0268 refused: send_direct_message not found';
  END IF;
END
$pre$;

ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS client_message_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS direct_messages_sender_client_message_key
  ON public.direct_messages (sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

DROP FUNCTION IF EXISTS public.send_direct_message(uuid, text, uuid, text, text, uuid);
DROP FUNCTION IF EXISTS public.send_direct_message(uuid, text, uuid, text, text, uuid, uuid);

CREATE FUNCTION public.send_direct_message(p_recipient_id uuid, p_body text DEFAULT ''::text, p_event_id uuid DEFAULT NULL::uuid, p_image_url text DEFAULT NULL::text, p_media_type text DEFAULT NULL::text, p_reply_to_id uuid DEFAULT NULL::uuid, p_client_message_id uuid DEFAULT NULL::uuid)
 RETURNS public.direct_messages
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_sender uuid := auth.uid();
  v_req public.conversation_requests;
  v_msg public.direct_messages;
  v_has_history boolean;
  v_sender_name text;
  v_preview text;
BEGIN
  IF v_sender IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_recipient_id = v_sender THEN
    RAISE EXCEPTION 'Cannot message yourself';
  END IF;
  IF coalesce(trim(p_body), '') = '' AND p_image_url IS NULL THEN
    RAISE EXCEPTION 'Message cannot be empty';
  END IF;
  -- 0268: serialize per conversation BEFORE the duplicate check, so two
  -- concurrent sends of the same client_message_id cannot both insert.
  PERFORM pg_advisory_xact_lock(hashtextextended(least(v_sender, p_recipient_id)::text || greatest(v_sender, p_recipient_id)::text, 0));

  -- 0268: a repeated client_message_id (a client retry after a lost
  -- response) returns the message already stored -- no second row, no
  -- second notification. Checked before the block check: a message that
  -- was delivered before a block stays delivered.
  IF p_client_message_id IS NOT NULL THEN
    SELECT * INTO v_msg FROM public.direct_messages
     WHERE sender_id = v_sender AND client_message_id = p_client_message_id;
    IF FOUND THEN
      IF v_msg.recipient_id IS DISTINCT FROM p_recipient_id THEN
        RAISE EXCEPTION 'client_message_id already used for another conversation';
      END IF;
      RETURN v_msg;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.blocked_users
    WHERE (blocker_id = p_recipient_id AND blocked_id = v_sender)
       OR (blocker_id = v_sender AND blocked_id = p_recipient_id)
  ) THEN
    RAISE EXCEPTION 'blocked';
  END IF;


  SELECT * INTO v_req FROM public.conversation_requests
  WHERE (requester_id = v_sender AND recipient_id = p_recipient_id)
     OR (requester_id = p_recipient_id AND recipient_id = v_sender)
  LIMIT 1;

  IF v_req IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.direct_messages
      WHERE (sender_id = v_sender AND recipient_id = p_recipient_id)
         OR (sender_id = p_recipient_id AND recipient_id = v_sender)
    ) INTO v_has_history;

    INSERT INTO public.conversation_requests (requester_id, recipient_id, status, responded_at)
    VALUES (v_sender, p_recipient_id, CASE WHEN v_has_history THEN 'accepted' ELSE 'pending' END, CASE WHEN v_has_history THEN now() ELSE NULL END)
    RETURNING * INTO v_req;

    -- Only when this is a genuinely new, still-pending request (not the
    -- v_has_history auto-accept case above, which needs no request
    -- notification since it behaves like an ordinary message from here).
    IF v_req.status = 'pending' THEN
      SELECT coalesce(full_name, username, 'Someone') INTO v_sender_name
        FROM public.users WHERE id = v_sender;
      INSERT INTO public.notifications (user_id, type, title, body, icon, push_data)
      VALUES (
        p_recipient_id,
        'social',
        v_sender_name || ' wants to message you',
        'Tap to view the request.',
        '✉️',
        jsonb_build_object('requestId', v_req.id, 'userId', v_sender, 'screen', 'message-requests')
      );
    END IF;
  ELSIF v_req.status = 'declined' THEN
    RAISE EXCEPTION 'This user is not accepting messages from you right now';
  ELSIF v_req.status = 'pending' AND v_req.requester_id = p_recipient_id THEN
    UPDATE public.conversation_requests
    SET status = 'accepted', responded_at = now()
    WHERE id = v_req.id;

    -- Each party's counterpart is the OTHER side of this exact request row
    -- (not v_sender/p_recipient_id directly -- that mapping flips depending
    -- on who originally sent the first message), so push_data.userId always
    -- names the real person the recipient can now message, never guessed.
    INSERT INTO public.notifications (user_id, type, title, body, icon, push_data)
    VALUES
      (v_req.requester_id, 'social', 'Message request accepted', 'You can now message each other.', '💬',
       jsonb_build_object('userId', v_req.recipient_id, 'screen', 'chat')),
      (v_req.recipient_id, 'social', 'Messaging enabled', 'You can now message each other.', '💬',
       jsonb_build_object('userId', v_req.requester_id, 'screen', 'chat'));
  END IF;

  INSERT INTO public.direct_messages (sender_id, recipient_id, event_id, body, image_url, media_type, reply_to_id, client_message_id)
  VALUES (v_sender, p_recipient_id, p_event_id, coalesce(p_body, ''), p_image_url, p_media_type, p_reply_to_id, p_client_message_id)
  RETURNING * INTO v_msg;

  -- Push-eligible notification for the recipient. Only when the request is
  -- already 'accepted' (a still-'pending' first message instead fires the
  -- "wants to message you" request notification above).
  IF v_req.status = 'accepted' THEN
    SELECT coalesce(full_name, username, 'Someone') INTO v_sender_name
      FROM public.users WHERE id = v_sender;
    v_preview := CASE
      WHEN p_image_url IS NOT NULL AND coalesce(trim(p_body), '') = '' THEN '📷 Photo'
      WHEN length(coalesce(p_body, '')) > 80 THEN left(p_body, 77) || '...'
      ELSE coalesce(p_body, '')
    END;
    INSERT INTO public.notifications (user_id, type, title, body, icon, push_data)
    VALUES (
      p_recipient_id,
      'message',
      v_sender_name,
      v_preview,
      '💬',
      jsonb_build_object('userId', v_sender, 'screen', 'chat')
    );
  END IF;

  RETURN v_msg;
END;
$function$
;

REVOKE ALL ON FUNCTION public.send_direct_message(uuid, text, uuid, text, text, uuid, uuid) FROM PUBLIC, anon, authenticated, project_admin;
GRANT EXECUTE ON FUNCTION public.send_direct_message(uuid, text, uuid, text, text, uuid, uuid) TO anon, authenticated, project_admin;

-- Clients may not write the new column directly (0194 column grants).
REVOKE UPDATE (client_message_id) ON public.direct_messages FROM anon, authenticated;

DO $post$
BEGIN
  IF has_function_privilege('public', 'public.send_direct_message(uuid,text,uuid,text,text,uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION '0268 post-check: PUBLIC can execute send_direct_message';
  END IF;
  IF to_regprocedure('public.send_direct_message(uuid,text,uuid,text,text,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION '0268 post-check: old 6-argument overload still present';
  END IF;
END
$post$;

NOTIFY pgrst, 'reload schema';
COMMIT;
