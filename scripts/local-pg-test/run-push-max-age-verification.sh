#!/usr/bin/env bash
# Real-execution verification for 0270 (no push for notifications older than
# 6 hours; stale rows no longer starve the sweep).
# VENTS_LOCAL_PG_PORT=5433 for PG17; MIGRATION_0270=<file> for mutants.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_push_max_age"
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
M0270="${MIGRATION_0270:-$MIG/0270_push_max_age.sql}"; RB="$REPO_ROOT/supabase/rollback"
U="00000000-0000-0000-0000-0000000270a1"; V="00000000-0000-0000-0000-0000000270b1"
build() {
pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" -c "CREATE DATABASE $DB_NAME;" >/dev/null
"${PSQL[@]}" -q <<SQL
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='project_admin') THEN CREATE ROLE project_admin; END IF; END \$\$;
CREATE TABLE public.notifications (id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid NOT NULL, type text NOT NULL, title text NOT NULL, body text NOT NULL, read boolean NOT NULL DEFAULT false, icon text NOT NULL DEFAULT 'b', created_at timestamptz NOT NULL DEFAULT now(), push_sent boolean NOT NULL DEFAULT false, push_data jsonb, push_claim_expires_at timestamptz);
CREATE TABLE public.device_push_tokens (user_id uuid, token text, platform text);
INSERT INTO public.device_push_tokens VALUES ('$U','tu','android'),('$V','tv','ios');
SQL
sed -e '/^BEGIN;/d' -e '/^COMMIT;/d' "$RB/undo_0270.sql" | "${PSQL[@]}" -q >/dev/null
"${PSQL[@]}" -q -c "REVOKE ALL ON FUNCTION public.get_pending_push_notifications(integer) FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.get_pending_push_notifications(integer) TO project_admin; REVOKE ALL ON FUNCTION public.get_pending_push_notifications_for_user(uuid, integer) FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.get_pending_push_notifications_for_user(uuid, integer) TO project_admin;"
}
seed() {
"${PSQL[@]}" -q <<SQL
TRUNCATE public.notifications;
INSERT INTO public.notifications (user_id, type, title, body, created_at) VALUES
 ('$U','reminder','stale-1','x', now() - interval '2 days'),
 ('$U','reminder','stale-2','x', now() - interval '20 hours'),
 ('$U','reminder','stale-3','x', now() - interval '7 hours'),
 ('$U','sale','fresh-u','x', now() - interval '5 hours 59 minutes'),
 ('$V','reminder','stale-v','x', now() - interval '6 hours 30 minutes'),
 ('$V','sale','fresh-v','x', now() - interval '1 minute');
SQL
}
claimed() { val "SELECT coalesce(string_agg(c.title, ',' ORDER BY c.title), '') FROM ($1) c"; }

MODE="pre"; build; seed
check "defect: the sweep pushes a 2-day-old reminder" "$(claimed "SELECT * FROM public.get_pending_push_notifications(10)" | grep -c stale-1)" "1"
seed
check "defect: three stale rows starve a fresh one (limit 3)" "$(claimed "SELECT * FROM public.get_pending_push_notifications(3)")" "stale-1,stale-2,stale-3"

MODE="0270"; build
if "${PSQL[@]}" -q -f "$M0270" >"$OUT" 2>"$ERR" && "${PSQL[@]}" -q -f "$M0270" >"$OUT" 2>"$ERR"; then pass "0270 applies and re-applies"; else fail "apply ($(grep -m1 ERROR "$ERR"))"; fi
seed
check "sweep (limit 3) claims only fresh rows" "$(claimed "SELECT * FROM public.get_pending_push_notifications(3)")" "fresh-u,fresh-v"
check "stale rows are closed (push_sent), not deleted, still unread in-app" "$(val "SELECT count(*) FILTER (WHERE push_sent AND NOT read) FROM public.notifications WHERE title LIKE 'stale-%'")" "4"
check "fresh rows stay unsent until the sender marks them" "$(val "SELECT count(*) FROM public.notifications WHERE title LIKE 'fresh-%' AND NOT push_sent")" "2"
seed
check "per-user claim: only that user's fresh row" "$(claimed "SELECT * FROM public.get_pending_push_notifications_for_user('$U', 20)")" "fresh-u"
check "per-user claim closes only that user's stale rows" "$(val "SELECT count(*) FROM public.notifications WHERE user_id='$U' AND title LIKE 'stale-%' AND push_sent")/$(val "SELECT count(*) FROM public.notifications WHERE user_id='$V' AND push_sent")" "3/0"
check "claimed rows are leased (no double claim within 2 minutes)" "$(claimed "SELECT * FROM public.get_pending_push_notifications_for_user('$U', 20)")" ""
check "signatures and grants unchanged" "$(val "SELECT string_agg(has_function_privilege(r, f, 'EXECUTE')::text, ',') FROM (VALUES ('project_admin','public.get_pending_push_notifications(integer)'),('public','public.get_pending_push_notifications(integer)'),('project_admin','public.get_pending_push_notifications_for_user(uuid,integer)'),('public','public.get_pending_push_notifications_for_user(uuid,integer)')) x(r,f)")" "true,false,true,false"
MODE="undo"
if "${PSQL[@]}" -q -f "$RB/undo_0270.sql" >"$OUT" 2>"$ERR"; then pass "undo runs"; else fail "undo"; fi
seed
check "after undo stale rows are claimed again (old behaviour)" "$(claimed "SELECT * FROM public.get_pending_push_notifications(10)" | grep -c stale-1)" "1"
echo
SV=$(val "SHOW server_version"); echo "PostgreSQL $SV (port $PORT)"
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES PUSH MAX AGE (0270) CHECKS PASSED"; exit 0; fi
echo "$FAILS FAILED, $PASSES PASSED" >&2; exit 1
