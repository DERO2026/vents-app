-- 0260 AUTH-08: server-side login backoff. LOCAL ONLY until the owner
-- approves it separately; not applied to production.
--
-- Owner-approved schedule (identical to src/lib/loginBackoff.ts):
--   3 free failures; then 30 s, 60 s, 120 s, 240 s; capped at 300 s.
--   One failure is forgiven per 10 minutes without a new failure.
--   Only a genuine credential rejection counts. A success resets.
--
-- Two layers, one table:
--
-- Layer A -- login_backoff_check / login_backoff_record_failure /
--   login_backoff_record_success. Works on every Supabase plan. The state
--   lives on the server, keyed by a hash of the identifier, so clearing the
--   app's storage, reinstalling or switching devices does not reset it.
--   Only the account owner (signed in) can clear it. LIMIT: these are
--   called by the app; a client that never calls them is not slowed by
--   this layer (check_auth_rate_limit and Supabase Auth's own limits still
--   apply to it).
--
-- Layer B -- hook_password_verification_attempt. Enforced by Supabase Auth
--   itself on every password sign-in, whichever client sends it; it cannot
--   be skipped. Inert until it is enabled as the "Password Verification
--   Attempt" hook (Dashboard > Authentication > Hooks), which is a
--   production configuration change needing separate owner approval and a
--   plan that offers that hook.
--
-- Undo: supabase/rollback/undo_0260.sql.
BEGIN;

DO $pre$ BEGIN
  IF to_regprocedure('public.check_rate_limit(text,integer,integer)') IS NULL
     OR to_regprocedure('public.client_ip()') IS NULL THEN
    RAISE EXCEPTION '0260 precheck: check_rate_limit/client_ip missing';
  END IF;
END $pre$;

CREATE TABLE IF NOT EXISTS public.login_backoff (
  key             text PRIMARY KEY,           -- 'id:'||md5(identifier) or 'uid:'||user id
  failures        integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_failure_at timestamptz,
  locked_until    timestamptz
);
ALTER TABLE public.login_backoff ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.login_backoff FROM PUBLIC, anon, authenticated;

-- The schedule, in one place.
CREATE OR REPLACE FUNCTION public.login_backoff_lock_seconds(p_failures integer)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN p_failures <= 3 THEN 0
    WHEN p_failures - 4 < 4 THEN (ARRAY[30, 60, 120, 240])[p_failures - 3]
    ELSE 300 END
$$;

CREATE OR REPLACE FUNCTION public.login_backoff_key(p_identifier text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT 'id:' || md5('vents.login:' || lower(btrim(p_identifier)))
$$;

-- Decayed failure count for a row at time p_now (pure).
CREATE OR REPLACE FUNCTION public.login_backoff_decayed(p_failures integer, p_last timestamptz, p_now timestamptz)
RETURNS TABLE (failures integer, last_failure_at timestamptz)
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  WITH f AS (
    SELECT CASE WHEN p_last IS NULL OR p_now <= p_last THEN 0
                ELSE floor(extract(epoch FROM (p_now - p_last)) / 600)::integer END AS forgiven
  )
  SELECT greatest(0, p_failures - f.forgiven), p_last + make_interval(secs => f.forgiven * 600)
  FROM f
$$;

-- Shared core: record one failure under p_key, return the new lock seconds.
CREATE OR REPLACE FUNCTION public.login_backoff_fail(p_key text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.login_backoff%ROWTYPE; d record; v_fail integer; v_lock integer;
BEGIN
  INSERT INTO public.login_backoff (key) VALUES (p_key) ON CONFLICT (key) DO NOTHING;
  SELECT * INTO r FROM public.login_backoff WHERE key = p_key FOR UPDATE;
  SELECT * INTO d FROM public.login_backoff_decayed(r.failures, r.last_failure_at, now());
  v_fail := d.failures + 1;
  v_lock := public.login_backoff_lock_seconds(v_fail);
  UPDATE public.login_backoff
     SET failures = v_fail, last_failure_at = now(),
         -- never shortens a lock already running
         locked_until = greatest(coalesce(r.locked_until, now()), now() + make_interval(secs => v_lock))
   WHERE key = p_key;
  IF random() < 0.02 THEN
    DELETE FROM public.login_backoff
     WHERE last_failure_at < now() - interval '1 day' AND coalesce(locked_until, now()) <= now();
  END IF;
  RETURN v_lock;
END $$;

CREATE OR REPLACE FUNCTION public.login_backoff_remaining(p_key text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(greatest(0, ceil(extract(epoch FROM (locked_until - now()))))::integer, 0)
  FROM (SELECT (SELECT locked_until FROM public.login_backoff WHERE key = p_key) AS locked_until) s
$$;

-- ── Layer A: called by the app ──────────────────────────────────────────
-- Seconds the identifier must still wait (0 = may try). Reveals nothing
-- about whether the account exists: unknown identifiers behave the same.
CREATE OR REPLACE FUNCTION public.login_backoff_check(p_identifier text)
RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_identifier IS NULL OR btrim(p_identifier) = '' THEN RETURN 0; END IF;
  RETURN public.login_backoff_remaining(public.login_backoff_key(p_identifier));
END $$;

-- After a genuine credential rejection. Returns the new lock seconds.
-- Abuse bound: one network address can record at most 30 failures per
-- 10 minutes, so it cannot push many accounts into lockout cheaply.
CREATE OR REPLACE FUNCTION public.login_backoff_record_failure(p_identifier text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_identifier IS NULL OR btrim(p_identifier) = '' THEN RETURN 0; END IF;
  PERFORM public.check_rate_limit('auth:login_fail:ip:' || coalesce(public.client_ip(), 'none'), 30, 600);
  RETURN public.login_backoff_fail(public.login_backoff_key(p_identifier));
END $$;

-- After a successful sign-in. Clears the identifier only if it is the
-- caller's OWN login email or username: nobody can clear someone else's.
CREATE OR REPLACE FUNCTION public.login_backoff_record_success(p_identifier text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_uid uuid := auth.uid(); v_id text := lower(btrim(coalesce(p_identifier, '')));
BEGIN
  IF v_uid IS NULL OR v_id = '' THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users au WHERE au.id = v_uid AND lower(au.email) = v_id)
     AND NOT EXISTS (SELECT 1 FROM public.users pu WHERE pu.id = v_uid AND lower(btrim(pu.username)) = v_id) THEN
    RETURN false;
  END IF;
  DELETE FROM public.login_backoff WHERE key = public.login_backoff_key(v_id);
  RETURN true;
END $$;

-- ── Layer B: Supabase Auth hook (inert until enabled) ───────────────────
-- During a lock every attempt is refused, a correct password included;
-- otherwise brute force would simply continue through the lock.
CREATE OR REPLACE FUNCTION public.hook_password_verification_attempt(event jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_key text; v_wait integer;
BEGIN
  IF event->>'user_id' IS NULL THEN RETURN jsonb_build_object('decision', 'continue'); END IF;
  v_key := 'uid:' || (event->>'user_id');
  v_wait := public.login_backoff_remaining(v_key);
  IF v_wait > 0 THEN
    RETURN jsonb_build_object('error', jsonb_build_object('http_code', 429,
      'message', format('Too many attempts. For your security, please wait %s before trying again, or reset your password.',
        CASE WHEN v_wait >= 60 THEN ceil(v_wait / 60.0)::int || ' minute' || CASE WHEN ceil(v_wait / 60.0) = 1 THEN '' ELSE 's' END
             ELSE v_wait || ' second' || CASE WHEN v_wait = 1 THEN '' ELSE 's' END END)));
  END IF;
  IF (event->>'valid')::boolean THEN
    DELETE FROM public.login_backoff WHERE key = v_key;
  ELSE
    PERFORM public.login_backoff_fail(v_key);
  END IF;
  RETURN jsonb_build_object('decision', 'continue');
END $$;

-- Grants: the internals are not callable by clients.
REVOKE ALL ON FUNCTION public.login_backoff_fail(text), public.login_backoff_remaining(text),
  public.login_backoff_decayed(integer, timestamptz, timestamptz),
  public.hook_password_verification_attempt(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.login_backoff_check(text), public.login_backoff_record_failure(text),
  public.login_backoff_record_success(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.login_backoff_check(text), public.login_backoff_record_failure(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.login_backoff_record_success(text) TO authenticated;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
    GRANT EXECUTE ON FUNCTION public.hook_password_verification_attempt(jsonb) TO supabase_auth_admin;
  END IF;
END $g$;

COMMIT;
