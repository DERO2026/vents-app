#!/usr/bin/env bash
# Real-execution verification for 0268 (direct messages delivered exactly
# once). Builds the 0063 send_direct_message on a local PostgreSQL, shows a
# client retry duplicating a message and its notification, applies 0268 and
# proves: same client id -> one row and one notification; old 6-argument
# named calls still work; concurrency; blocks; grants; undo.
#   VENTS_LOCAL_PG_PORT=5433 for PG17; MIGRATION_0268=<file> for mutants.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_dm_client_message_id"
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
M0268="${MIGRATION_0268:-$MIG/0268_dm_client_message_id.sql}"
RB="$REPO_ROOT/supabase/rollback"
A="00000000-0000-0000-0000-0000000268a1"; B="00000000-0000-0000-0000-0000000268b1"; C="00000000-0000-0000-0000-0000000268c1"
K1="11111111-0000-0000-0000-000000000001"; K2="11111111-0000-0000-0000-000000000002"; K3="11111111-0000-0000-0000-000000000003"

build() {
pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" -c "CREATE DATABASE $DB_NAME;" >/dev/null
"${PSQL[@]}" -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='project_admin') THEN CREATE ROLE project_admin; END IF;
END \$\$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS \$\$ SELECT nullif(current_setting('test.uid', true), '')::uuid \$\$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, project_admin;
GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC;
CREATE TABLE public.users (id uuid PRIMARY KEY, full_name text, username text);
INSERT INTO public.users VALUES ('$A','Ada',NULL),('$B','Bola',NULL),('$C','Chi',NULL);
CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
CREATE TABLE public.conversation_requests (id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, requester_id uuid NOT NULL, recipient_id uuid NOT NULL, status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now(), responded_at timestamptz);
CREATE TABLE public.direct_messages (id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, sender_id uuid NOT NULL, recipient_id uuid NOT NULL, event_id uuid, body text NOT NULL, read_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), image_url text, media_type text, deleted_by_sender boolean DEFAULT false, duration_seconds integer, reply_to_id uuid);
CREATE TABLE public.notifications (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid, type text, title text, body text, icon text, push_data jsonb, read boolean DEFAULT false, created_at timestamptz DEFAULT now());
GRANT SELECT ON public.direct_messages, public.notifications TO authenticated;
REVOKE UPDATE ON public.direct_messages FROM authenticated, anon;
GRANT UPDATE (read_at, deleted_by_sender) ON public.direct_messages TO authenticated;
SQL
# 0063's function + 0011 grants (the undo file carries exactly these).
sed -e '/^BEGIN;/d' -e '/^COMMIT;/d' -e '/^SET LOCAL/d' -e '/^NOTIFY/d' -e '/^DROP FUNCTION/d' "$RB/undo_0268.sql" | "${PSQL[@]}" -q >/dev/null
}
# send <uid> <named args> -> message id | ERR:<text>
send() {
  if "${PSQL[@]}" -qtA >"$OUT" 2>"$ERR" <<SQL
BEGIN; SELECT set_config('test.uid', '$1', true); SET LOCAL ROLE authenticated;
SELECT (public.send_direct_message($2)).id; COMMIT;
SQL
  then grep -E '^[0-9a-f-]{36}$' "$OUT" | tail -n1; else echo "ERR:$(grep -m1 -oE 'ERROR: +.*' "$ERR" | sed 's/ERROR: *//')"; fi
}
msgs() { val "SELECT count(*) FROM public.direct_messages WHERE sender_id='$1' AND recipient_id='$2'"; }
notes() { val "SELECT count(*) FROM public.notifications WHERE user_id='$1'"; }

MODE="pre"
build
"${PSQL[@]}" -q -c "INSERT INTO public.conversation_requests (requester_id, recipient_id, status) VALUES ('$A','$B','accepted')"
send "$A" "p_recipient_id => '$B', p_body => 'hi'" >/dev/null; send "$A" "p_recipient_id => '$B', p_body => 'hi'" >/dev/null
check "defect: a client retry after a lost reply stores the message twice" "$(msgs $A $B)" "2"
check "defect: ... and notifies the recipient twice" "$(notes $B)" "2"

MODE="0268"
build
if "${PSQL[@]}" -q -f "$M0268" >"$OUT" 2>"$ERR"; then pass "0268 applies"; else fail "0268 apply ($(grep -m1 ERROR "$ERR"))"; fi
if "${PSQL[@]}" -q -f "$M0268" >"$OUT" 2>"$ERR"; then pass "0268 re-applies"; else fail "0268 re-apply ($(grep -m1 ERROR "$ERR"))"; fi
"${PSQL[@]}" -q -c "INSERT INTO public.conversation_requests (requester_id, recipient_id, status) VALUES ('$A','$B','accepted')"
id1=$(send "$A" "p_recipient_id => '$B', p_body => 'hi', p_client_message_id => '$K1'")
id2=$(send "$A" "p_recipient_id => '$B', p_body => 'hi', p_client_message_id => '$K1'")
check "same client id twice: one message" "$(msgs $A $B)" "1"
check "same client id twice: one notification" "$(notes $B)" "1"
check "the retry returns the stored message" "$id2" "$id1"
check "client id stored" "$(val "SELECT client_message_id FROM public.direct_messages WHERE id='$id1'")" "$K1"
send "$A" "p_recipient_id => '$B', p_body => 'second', p_client_message_id => '$K2'" >/dev/null
check "a new client id is a new message" "$(msgs $A $B)" "2"
send "$A" "p_recipient_id => '$B', p_body => 'old client'" >/dev/null
send "$A" "p_recipient_id => '$B', p_body => 'old client'" >/dev/null
check "old 6-argument named calls still work (no id: no de-duplication)" "$(msgs $A $B)" "4"
check "positional 6-argument call still resolves" "$(send "$A" "'$B'::uuid, 'pos'::text, NULL::uuid, NULL::text, NULL::text, NULL::uuid" | grep -cE '^[0-9a-f-]{36}$')" "1"
r=$(send "$A" "p_recipient_id => '$C', p_body => 'x', p_client_message_id => '$K1'")
check "an id reused for another conversation is refused" "${r:0:4}" "ERR:"
check "... and stores nothing for that conversation" "$(msgs $A $C)" "0"
"${PSQL[@]}" -q -c "INSERT INTO public.conversation_requests (requester_id, recipient_id, status) VALUES ('$C','$B','accepted')"
send "$C" "p_recipient_id => '$B', p_body => 'x', p_client_message_id => '$K1'" >/dev/null
check "the same id from a different sender is independent" "$(msgs $C $B)" "1"
"${PSQL[@]}" -q -c "INSERT INTO public.blocked_users VALUES ('$B','$A')"
check "after a block, a retry of a delivered message returns it (not an error)" "$(send "$A" "p_recipient_id => '$B', p_body => 'hi', p_client_message_id => '$K1'")" "$id1"
check "after a block, a new message is refused" "$(send "$A" "p_recipient_id => '$B', p_body => 'new', p_client_message_id => '$K3'")" "ERR:blocked"
"${PSQL[@]}" -q -c "DELETE FROM public.blocked_users"
echo "-- request flow unchanged"
check "first message to a stranger creates a pending request + request notification" "$(send "$C" "p_recipient_id => '$A', p_body => 'yo', p_client_message_id => '$K2'" | grep -cE '^[0-9a-f-]{36}$')/$(val "SELECT status FROM public.conversation_requests WHERE requester_id='$C' AND recipient_id='$A'")/$(val "SELECT count(*) FROM public.notifications WHERE user_id='$A' AND push_data->>'screen'='message-requests'")" "1/pending/1"
send "$C" "p_recipient_id => '$A', p_body => 'yo', p_client_message_id => '$K2'" >/dev/null
check "retrying that first message does not add a second request notification" "$(val "SELECT count(*) FROM public.notifications WHERE user_id='$A'")" "1"

echo "-- concurrency: two sessions send the same client id at once"
"${PSQL[@]}" -q -c "INSERT INTO public.conversation_requests (requester_id, recipient_id, status) VALUES ('$B','$C','accepted')"
K4="11111111-0000-0000-0000-000000000004"
for i in 1 2; do
  "${PSQL[@]}" -qtA >/dev/null 2>&1 <<SQL &
BEGIN; SELECT set_config('test.uid', '$B', true); SET LOCAL ROLE authenticated;
SELECT public.send_direct_message(p_recipient_id => '$C', p_body => 'race', p_client_message_id => '$K4'); SELECT pg_sleep(0.5); COMMIT;
SQL
done
wait
check "concurrent duplicates: one message" "$(msgs $B $C)" "1"
check "concurrent duplicates: one notification" "$(val "SELECT count(*) FROM public.notifications WHERE user_id='$C' AND type='message'")" "1"

echo "-- privileges"
check "PUBLIC cannot execute" "$(val "SELECT has_function_privilege('public', 'public.send_direct_message(uuid,text,uuid,text,text,uuid,uuid)', 'EXECUTE')")" "f"
check "authenticated / anon / project_admin keep 0011's grants" "$(val "SELECT string_agg(r || '=' || has_function_privilege(r, 'public.send_direct_message(uuid,text,uuid,text,text,uuid,uuid)', 'EXECUTE')::text, ',' ORDER BY r) FROM unnest(ARRAY['anon','authenticated','project_admin']) r")" "anon=true,authenticated=true,project_admin=true"
check "anon (no login) is still refused by the function" "$(r=$( "${PSQL[@]}" -qtA -c "SET ROLE anon; SELECT public.send_direct_message(p_recipient_id => '$B', p_body => 'x')" 2>&1 || true); echo "$r" | grep -c 'Not authenticated')" "1"
check "the 6-argument overload is gone (no ambiguity)" "$(val "SELECT count(*) FROM pg_proc WHERE proname='send_direct_message'")" "1"
check "search_path is pinned to empty" "$(val "SELECT (proconfig = ARRAY['search_path=\"\"'])::text FROM pg_proc WHERE proname='send_direct_message'")" "true"
check "clients cannot UPDATE client_message_id" "$(val "SELECT has_column_privilege('authenticated', 'public.direct_messages', 'client_message_id', 'UPDATE')")" "f"

MODE="undo"
if "${PSQL[@]}" -q -f "$RB/undo_0268.sql" >"$OUT" 2>"$ERR"; then pass "undo_0268 runs"; else fail "undo ($(grep -m1 ERROR "$ERR"))"; fi
check "undo restores the 6-argument function only" "$(val "SELECT string_agg(pg_get_function_identity_arguments(oid), ';') FROM pg_proc WHERE proname='send_direct_message'" | grep -c p_client_message_id)" "0"
check "after undo old calls work" "$(send "$A" "p_recipient_id => '$B', p_body => 'after undo'" | grep -cE '^[0-9a-f-]{36}$')" "1"
check "after undo a client-id call is refused (the app then falls back)" "$(send "$A" "p_recipient_id => '$B', p_body => 'x', p_client_message_id => '$K3'" | cut -c1-4)" "ERR:"

echo
SV=$(val "SHOW server_version"); echo "PostgreSQL $SV (port $PORT)"
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES DM CLIENT MESSAGE ID (0268) CHECKS PASSED"; exit 0; fi
echo "$FAILS FAILED, $PASSES PASSED" >&2; exit 1
