#!/usr/bin/env bash
# Migration 0260 (AUTH-08 server-side login backoff) against a real local
# PostgreSQL (16 by default; VENTS_LOCAL_PG_PORT=5433 for 17). Throwaway
# database; nothing here can reach a hosted database. check_rate_limit and
# client_ip are extracted from their latest migration definitions and
# granted as 0011/0026 grant them; users/rate_limits use 0002 DDL.
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_login_backoff"
PORT="${VENTS_LOCAL_PG_PORT:-5432}"
SOCKET_DIR="/var/run/postgresql"
die() { echo "REFUSING TO RUN: $1" >&2; exit 2; }
[[ "$PORT" =~ ^543[0-9]$ ]] || die "VENTS_LOCAL_PG_PORT must be a local 543x port."
for var in DATABASE_URL PROJECT_ADMIN_DATABASE_URL SUPABASE_DB_URL POSTGRES_URL POSTGRES_PRISMA_URL \
           PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGPASSWORD PGPASSFILE PGSSLMODE; do
  if [ -n "${!var:-}" ]; then die "\$$var is set. Unset it; this test only connects to the local Unix socket."; fi
done
if env | grep -qiE 'supabase\.(co|com)|pooler\.|rds\.amazonaws\.com|neon\.tech|render\.com'; then
  die "an environment variable references a hosted database host."
fi
[[ "$DB_NAME" =~ ^vents_local_pg_[a-z_]+$ ]] || die "database name '$DB_NAME' is not a local test name."
[ -S "$SOCKET_DIR/.s.PGSQL.$PORT" ] || die "no local PostgreSQL socket at $SOCKET_DIR (start it: pg_ctlcluster 16 main start)."
pg() { sudo -u postgres env -i PATH="/usr/bin:/bin" psql -h "$SOCKET_DIR" -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
server_check="$(pg -d postgres -tA -c "SELECT (inet_server_addr() IS NULL)::text || '/' || (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin'))::text;" | tail -n1)"
[ "$server_check" = "true/true" ] || die "connection is not a local, non-Supabase PostgreSQL server ($server_check)."

PSQL=(pg -d "$DB_NAME")
ERR=$(mktemp); OUT=$(mktemp)
cleanup() { rm -f "$ERR" "$OUT"; pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" >/dev/null 2>&1 || true; }
trap cleanup EXIT
FAILS=0; PASSES=0
pass() { echo "PASS: $1"; PASSES=$((PASSES+1)); }
fail() { echo "FAIL: $1" >&2; FAILS=$((FAILS+1)); }
val() { "${PSQL[@]}" -tA -c "$1" 2>&1 | tail -n1; }
expect_value() { local a; a=$(val "$2"); if [ "$a" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$a')"; fi; }
expect_error() { if "${PSQL[@]}" -c "$3" >"$OUT" 2>"$ERR"; then fail "$1 (expected an error, call succeeded)"; return; fi
  if grep -q -- "$2" "$ERR"; then pass "$1"; else fail "$1 (wrong error: $(grep -m1 ERROR "$ERR"))"; fi; }
# as <role> <uid|''> <ip>: a client request as PostgREST would make it.
as() { echo "SET ROLE $1; SELECT set_config('test.uid', '$2', false), set_config('request.headers', '{\"x-forwarded-for\": \"$3\"}', false) \\gset x_"; }
# run SQL as a client and print only the last value
q() { local role="$1" uid="$2" ip="$3"; shift 3; "${PSQL[@]}" -tA -c "SET ROLE $role" -c "SELECT set_config('test.uid', '$uid', false)" -c "SELECT set_config('request.headers', '{\"x-forwarded-for\": \"$ip\"}', false)" -c "$1" 2>&1 | tail -n1; }
expect_q() { local a; a=$(q "$2" "$3" "$4" "$5"); if [ "$a" = "$6" ]; then pass "$1"; else fail "$1 (expected '$6', got '$a')"; fi; }
qall() { local role="$1" uid="$2" ip="$3"; shift 3; "${PSQL[@]}" -tA -c "SET ROLE $role" -c "SELECT set_config('test.uid', '$uid', false)" -c "SELECT set_config('request.headers', '{\"x-forwarded-for\": \"$ip\"}', false)" -c "$1" 2>&1; }
expect_q_err() { local a; a=$(qall "$2" "$3" "$4" "$5"); if echo "$a" | grep -q -- "$6"; then pass "$1"; else fail "$1 (expected error '$6', got '$a')"; fi; }

ALICE=00000000-0000-0000-0000-0000000000a1
BOB=00000000-0000-0000-0000-0000000000b2
MIG0260="${MIG0260:-$MIG/0260_login_backoff_server.sql}"

build() {
  pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" -c "CREATE DATABASE $DB_NAME;" >/dev/null
  local fns; fns=$(PYTHONDONTWRITEBYTECODE=1 python3 - "$REPO_ROOT" check_rate_limit client_ip <<'PY'
import glob, importlib.util, os, sys
root = sys.argv[1]
spec = importlib.util.spec_from_file_location('cvf', os.path.join(root, 'scripts', 'local-pg-test', 'check-verbatim-functions.py'))
cvf = importlib.util.module_from_spec(spec); spec.loader.exec_module(cvf)
files = [f for f in sorted(glob.glob(os.path.join(root, 'supabase', 'migrations', '*.sql'))) if os.path.basename(f)[:4] < '0260']
for name in sys.argv[2:]:
    d = None
    for f in files:
        x = cvf.last_definition(open(f, encoding='utf-8').read(), name)
        if x: d = x
    if not d: sys.exit('missing ' + name)
    print(d + ';\n')
PY
) || die "could not extract function definitions"
  local grants; grants=$(grep -hE "^(REVOKE|GRANT) [^;]*ON FUNCTION public\.(client_ip|check_rate_limit)\(" "$MIG/0011_grants.sql" "$MIG/0026_lock_down_unrestricted_tables.sql")
  local ddl_users ddl_rl; ddl_users=$(grep -h "^CREATE TABLE IF NOT EXISTS users " "$MIG/0002_tables.sql"); ddl_rl=$(grep -h "^CREATE TABLE IF NOT EXISTS rate_limits " "$MIG/0002_tables.sql")
  "${PSQL[@]}" -q >/dev/null <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='project_admin') THEN CREATE ROLE project_admin NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN; END IF;
END \$\$;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS \$\$ SELECT nullif(current_setting('test.uid', true), '')::uuid \$\$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, project_admin;
GRANT USAGE ON SCHEMA public TO anon, authenticated, project_admin;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, project_admin;
REVOKE ALL ON SCHEMA public FROM supabase_auth_admin;
SET search_path TO public;
$ddl_users
$ddl_rl
ALTER TABLE rate_limits ADD CONSTRAINT rate_limits_pkey PRIMARY KEY (key, window_start);
ALTER TABLE users ADD CONSTRAINT users_pkey PRIMARY KEY (id);
RESET search_path;
$fns
$grants
INSERT INTO auth.users (id, email) VALUES ('$ALICE', 'alice@login.example'), ('$BOB', 'bob@login.example');
INSERT INTO public.users (id, email, username, status, created_at) VALUES
  ('$ALICE', 'alice@login.example', 'Alice', 'active', now()), ('$BOB', 'bob@login.example', 'bob', 'active', now());
SQL
  [ $? -eq 0 ] || die "base schema failed"
}
apply() { "${PSQL[@]}" -q -f "$MIG0260" >"$OUT" 2>"$ERR"; }

build
echo "== PostgreSQL $(val 'SHOW server_version') on port $PORT =="
echo "-- without 0260: no server-side backoff state exists (only the fixed 5-per-5-min window)"
expect_value "baseline has no login_backoff_check" "SELECT to_regprocedure('public.login_backoff_check(text)') IS NULL" "t"
if apply; then pass "0260 applies"; else fail "0260 applies ($(grep -m1 ERROR "$ERR"))"; cat "$ERR"; exit 1; fi

echo "-- schedule (owner-approved: 3 free, 30/60/120/240 s, cap 300 s)"
expect_value "lock seconds for 0..10 failures" "SELECT string_agg(public.login_backoff_lock_seconds(g)::text, ',' ORDER BY g) FROM generate_series(0,10) g" "0,0,0,0,30,60,120,240,300,300,300"

echo "-- Layer A, as the app (anon) would call it"
A='alice@login.example'
for i in 1 2 3; do expect_q "failure $i is free" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 0; done
expect_q "after 3 failures the user may still try" anon '' 10.0.0.1 "SELECT public.login_backoff_check('$A')" 0
expect_q "4th failure locks for 30 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 30
expect_q "check reports the wait (30 s)" anon '' 10.0.0.1 "SELECT public.login_backoff_check('$A') BETWEEN 29 AND 30" t
echo "-- storage cleared / new device / new connection: the lock is still there"
expect_q "a fresh session from another address sees the same lock" anon '' 10.9.9.9 "SELECT public.login_backoff_check('$A') BETWEEN 29 AND 30" t
expect_q "case and spaces do not create a new identity" anon '' 10.9.9.9 "SELECT public.login_backoff_check('  ALICE@Login.Example ') BETWEEN 29 AND 30" t
expect_q "5th failure: 60 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 60
expect_q "6th failure: 120 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 120
expect_q "7th failure: 240 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 240
expect_q "8th failure: capped at 300 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 300
expect_q "9th failure: still 300 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 300

echo "-- decay: one failure forgiven per 10 quiet minutes"
"${PSQL[@]}" -q -c "UPDATE public.login_backoff SET last_failure_at = now() - interval '61 minutes', locked_until = now() - interval '1 second' WHERE key = public.login_backoff_key('$A')" >/dev/null
expect_q "lock expired: may try" anon '' 10.0.0.1 "SELECT public.login_backoff_check('$A')" 0
expect_q "9 failures - 6 forgiven + 1 = 4: 30 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 30
"${PSQL[@]}" -q -c "UPDATE public.login_backoff SET last_failure_at = now() - interval '9 minutes', locked_until = now() - interval '1 second' WHERE key = public.login_backoff_key('$A')" >/dev/null
expect_q "under 10 minutes nothing is forgiven: 5th = 60 s" anon '' 10.0.0.1 "SELECT public.login_backoff_record_failure('$A')" 60

echo "-- success resets, but only for the account's own identifier"
expect_q_err "anon cannot clear a lock" anon '' 10.0.0.1 "SELECT public.login_backoff_record_success('$A')" "permission denied"
expect_q "another user cannot clear alice's lock" authenticated "$BOB" 10.0.0.2 "SELECT public.login_backoff_record_success('$A')" f
expect_q "alice is still locked" anon '' 10.0.0.1 "SELECT public.login_backoff_check('$A') > 0" t
expect_q "alice signed in clears her own lock" authenticated "$ALICE" 10.0.0.1 "SELECT public.login_backoff_record_success(' Alice@login.example')" t
expect_q "cleared" anon '' 10.0.0.1 "SELECT public.login_backoff_check('$A')" 0
for i in 1 2 3 4; do q anon '' 10.0.0.3 "SELECT public.login_backoff_record_failure('alice')" >/dev/null; done
expect_q "username identifier locked separately" anon '' 10.0.0.3 "SELECT public.login_backoff_check('alice') > 0" t
expect_q "alice clears it via her username" authenticated "$ALICE" 10.0.0.3 "SELECT public.login_backoff_record_success('ALICE')" t

echo "-- no account enumeration; empty input"
for i in 1 2 3; do q anon '' 10.0.0.4 "SELECT public.login_backoff_record_failure('nobody@nowhere.example')" >/dev/null; done
expect_q "unknown identifier: same schedule (4th = 30 s)" anon '' 10.0.0.4 "SELECT public.login_backoff_record_failure('nobody@nowhere.example')" 30
expect_q "empty identifier records nothing" anon '' 10.0.0.4 "SELECT public.login_backoff_record_failure('   ')" 0

echo "-- clients cannot touch the state directly"
expect_q_err "anon cannot read the table" anon '' 10.0.0.1 "SELECT count(*) FROM public.login_backoff" "permission denied"
expect_q_err "authenticated cannot delete rows" authenticated "$ALICE" 10.0.0.1 "DELETE FROM public.login_backoff" "permission denied"
expect_q_err "anon cannot call the internal fail()" anon '' 10.0.0.1 "SELECT public.login_backoff_fail('id:x')" "permission denied"
expect_q_err "anon cannot call the auth hook" anon '' 10.0.0.1 "SELECT public.hook_password_verification_attempt('{}')" "permission denied"
expect_q_err "authenticated cannot call the auth hook" authenticated "$ALICE" 10.0.0.1 "SELECT public.hook_password_verification_attempt('{}')" "permission denied"

echo "-- abuse bound: one address cannot lock out many accounts"
"${PSQL[@]}" -q -c "DELETE FROM public.rate_limits" >/dev/null
for i in $(seq 1 30); do q anon '' 10.6.6.6 "SELECT public.login_backoff_record_failure('victim$i@x.example')" >/dev/null; done
expect_q_err "31st failure from the same address is refused" anon '' 10.6.6.6 "SELECT public.login_backoff_record_failure('victim31@x.example')" "rate_limited"
expect_q "another address is unaffected" anon '' 10.7.7.7 "SELECT public.login_backoff_record_failure('victim31@x.example')" 0

echo "-- concurrency: two failures at the same instant are both counted"
B='race@x.example'
q anon '' 10.1.1.3 "SELECT public.login_backoff_record_failure('$B')" >/dev/null   # row already exists: the hard case
( "${PSQL[@]}" -tA -c "BEGIN" -c "SET ROLE anon" -c "SELECT set_config('request.headers','{\"x-forwarded-for\":\"10.1.1.1\"}',true)" -c "SELECT public.login_backoff_record_failure('$B')" -c "SELECT pg_sleep(3) /* race_holder */" -c "COMMIT" >/dev/null 2>&1 ) &
# wait until session 1 has recorded its failure and is holding the row
for _ in $(seq 1 50); do [ "$(val "SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%race_holder%' AND state = 'active' AND pid <> pg_backend_pid()")" = "1" ] && break; sleep 0.1; done
t0=$(date +%s%N); q anon '' 10.1.1.2 "SELECT public.login_backoff_record_failure('$B')" >/dev/null; t1=$(date +%s%N)
wait
[ $(( (t1 - t0) / 1000000 )) -ge 1000 ] && pass "the sessions really overlapped (the second waited $(( (t1 - t0) / 1000000 )) ms for the first)" || fail "race not exercised (second session took $(( (t1 - t0) / 1000000 )) ms)"
expect_value "both racing failures recorded (1 + 2 = 3), none lost" "SELECT failures FROM public.login_backoff WHERE key = public.login_backoff_key('$B')" "3"

echo "-- Layer B: Supabase Auth hook (enforced for every client)"
U="00000000-0000-0000-0000-0000000000c3"
hook() { "${PSQL[@]}" -tA -c "SET ROLE supabase_auth_admin" -c "SELECT public.hook_password_verification_attempt('{\"user_id\":\"$U\",\"valid\":$1}')" 2>&1 | tail -n1; }
for i in 1 2 3; do r=$(hook false); done
[ "$r" = '{"decision": "continue"}' ] && pass "3 wrong passwords: Auth continues normally" || fail "3 wrong passwords (got $r)"
r=$(hook false); [ "$r" = '{"decision": "continue"}' ] && pass "4th wrong password is reported and now locks" || fail "4th (got $r)"
r=$(hook true); echo "$r" | grep -q '"http_code": 429' && pass "during the lock even the CORRECT password is refused (429)" || fail "correct password during lock (got $r)"
echo "$r" | grep -q 'wait 30 seconds' && pass "message gives the wait" || fail "message (got $r)"
"${PSQL[@]}" -q -c "UPDATE public.login_backoff SET locked_until = now() - interval '1 second' WHERE key = 'uid:$U'" >/dev/null
r=$(hook true); [ "$r" = '{"decision": "continue"}' ] && pass "after the lock a correct password signs in" || fail "after lock (got $r)"
expect_value "and the success reset the state" "SELECT count(*) FROM public.login_backoff WHERE key = 'uid:$U'" "0"
r=$("${PSQL[@]}" -tA -c "SET ROLE supabase_auth_admin" -c "SELECT public.hook_password_verification_attempt('{\"valid\":false}')" 2>&1 | tail -n1)
[ "$r" = '{"decision": "continue"}' ] && pass "event without user_id: continue" || fail "no user_id (got $r)"

echo "-- undo and re-apply"
if "${PSQL[@]}" -q -f "$REPO_ROOT/supabase/rollback/undo_0260.sql" >"$OUT" 2>"$ERR"; then pass "undo applies"; else fail "undo ($(grep -m1 ERROR "$ERR"))"; fi
expect_value "undo removed every object" "SELECT count(*) FROM pg_proc WHERE proname LIKE 'login_backoff%' OR proname = 'hook_password_verification_attempt'" "0"
expect_value "undo removed the table" "SELECT to_regclass('public.login_backoff') IS NULL" "t"
expect_value "check_rate_limit untouched" "SELECT to_regprocedure('public.check_rate_limit(text,integer,integer)') IS NOT NULL" "t"
if apply; then pass "re-apply after undo"; else fail "re-apply ($(grep -m1 ERROR "$ERR"))"; fi
if apply; then pass "applying twice is idempotent"; else fail "second apply ($(grep -m1 ERROR "$ERR"))"; fi

echo
echo "PASSED: $PASSES  FAILED: $FAILS"
[ "$FAILS" -eq 0 ]
