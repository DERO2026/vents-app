-- undo_0269: the app falls back to remove_push_tokens_for_user automatically.
BEGIN;
DROP FUNCTION IF EXISTS public.remove_my_push_token(text);
NOTIFY pgrst, 'reload schema';
COMMIT;
