#!/usr/bin/env bash
# Real-execution verification for 0269 (sign-out removes only this device's
# push token). VENTS_LOCAL_PG_PORT=5433 for PG17; MIGRATION_0269=<file> for mutants.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_remove_my_push_token"
SOCKET_DIR="/var/run/postgresql"
die() { echo "REFUSING TO RUN: $1" >&2; exit 2; }
PORT="${VENTS_LOCAL_PG_PORT:-5432}"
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
PASSES=0; FAILS=0; MODE=""
pass() { echo "PASS: [$MODE] $1"; PASSES=$((PASSES+1)); }
fail() { echo "FAIL: [$MODE] $1" >&2; FAILS=$((FAILS+1)); }
as() { printf "SET test.uid='%s'; SET ROLE authenticated; %s" "$1" "$2"; }
val() { "${PSQL[@]}" -qtA -c "$1" 2>"$ERR" | tail -n1; }
check() { if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }
M0269="${MIGRATION_0269:-$MIG/0269_remove_my_push_token.sql}"
A="00000000-0000-0000-0000-0000000269a1"; B="00000000-0000-0000-0000-0000000269b1"
MODE="setup"
pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" -c "CREATE DATABASE $DB_NAME;" >/dev/null
"${PSQL[@]}" -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
END \$\$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS \$\$ SELECT nullif(current_setting('test.uid', true), '')::uuid \$\$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated; GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC;
CREATE TABLE public.device_push_tokens (id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid NOT NULL, token text NOT NULL UNIQUE, platform text NOT NULL DEFAULT 'android', created_at timestamptz NOT NULL DEFAULT now(), last_seen timestamptz NOT NULL DEFAULT now());
INSERT INTO public.device_push_tokens (user_id, token) VALUES ('$A','a-phone'),('$A','a-tablet'),('$B','b-phone');
SQL
MODE="0269"
if "${PSQL[@]}" -q -f "$M0269" >"$OUT" 2>"$ERR" && "${PSQL[@]}" -q -f "$M0269" >"$OUT" 2>"$ERR"; then pass "0269 applies and re-applies"; else fail "apply ($(grep -m1 ERROR "$ERR"))"; fi
as_call() { "${PSQL[@]}" -qtA -c "BEGIN; SELECT set_config('test.uid', '$1', true); SET LOCAL ROLE ${3:-authenticated}; SELECT public.remove_my_push_token('$2'); COMMIT;" >/dev/null 2>"$ERR" && echo ok || echo "ERR:$(grep -m1 -oE 'ERROR: +.*' "$ERR" | sed 's/ERROR: *//')"; }
check "A signs out on the phone" "$(as_call "$A" a-phone)" "ok"
check "... only the phone's token is gone; A's tablet keeps receiving" "$(val "SELECT string_agg(token, ',' ORDER BY token) FROM public.device_push_tokens WHERE user_id='$A'")" "a-tablet"
check "A cannot remove B's token (no error, no effect)" "$(as_call "$A" b-phone)/$(val "SELECT count(*) FROM public.device_push_tokens WHERE token='b-phone'")" "ok/1"
check "no session: refused" "$(as_call "" a-tablet | cut -c1-21)" "ERR:Not authenticated"
check "anon cannot execute" "$(as_call "" a-tablet anon | grep -c 'permission denied')" "1"
check "PUBLIC cannot execute" "$(val "SELECT has_function_privilege('public', 'public.remove_my_push_token(text)', 'EXECUTE')")" "f"
check "search_path pinned" "$(val "SELECT (proconfig = ARRAY['search_path=\"\"'])::text FROM pg_proc WHERE proname='remove_my_push_token'")" "true"
MODE="undo"
if "${PSQL[@]}" -q -f "$REPO_ROOT/supabase/rollback/undo_0269.sql" >"$OUT" 2>"$ERR"; then pass "undo runs"; else fail "undo"; fi
check "function gone" "$(val "SELECT to_regprocedure('public.remove_my_push_token(text)') IS NULL")" "t"
echo
SV=$(val "SHOW server_version"); echo "PostgreSQL $SV (port $PORT)"
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES REMOVE-MY-PUSH-TOKEN (0269) CHECKS PASSED"; exit 0; fi
echo "$FAILS FAILED, $PASSES PASSED" >&2; exit 1
