#!/usr/bin/env bash
# Real-execution verification for migration 0261 (DEF-014: account deletion
# is blocked while obligations are unresolved).
#
# Builds the tables delete_own_account (0134) touches, reproduces the gap
# with the 0134 function (a user with money still open deletes anyway),
# applies 0261 (twice) and proves, as the real `authenticated` role, that
# each of the ten obligations blocks with its code and leaves the account
# untouched, that resolved / zero / past / other people's items do not
# block, and that undo_0261 restores 0134. Never touches a hosted database.
#   VENTS_LOCAL_PG_PORT=5433 for a second local server; MIGRATION_0261=<file>
#   to run against a mutated copy.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_account_deletion_guard"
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
val() { "${PSQL[@]}" -tA -c "$1" 2>"$ERR" | tail -n1; }
check() { if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }
M0261="${MIGRATION_0261:-$MIG/0261_account_deletion_obligation_guard.sql}"
UNDO="$REPO_ROOT/supabase/rollback/undo_0261.sql"
MODE="pre"

U() { printf "00000000-0000-0000-0000-000000261%03d" "$1"; }
OTHER=$(U 999)

pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" -c "CREATE DATABASE $DB_NAME;" >/dev/null
"${PSQL[@]}" -q <<'SQL'
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
END $$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, updated_at timestamptz);
CREATE TABLE public.users (id uuid PRIMARY KEY, email text, phone_number text, username text, full_name text, avatar_url text, cover_url text, bio text,
  status text NOT NULL DEFAULT 'active', deleted_at timestamptz, original_email text, is_organizer boolean DEFAULT false, is_service_provider boolean DEFAULT false);
CREATE TABLE public.deleted_emails (email text PRIMARY KEY);
CREATE TABLE public.deleted_phones (phone text PRIMARY KEY);
CREATE TABLE public.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organizer_id uuid NOT NULL, event_date timestamptz NOT NULL, end_date timestamptz, deleted_at timestamptz, cancelled_at timestamptz);
CREATE TABLE public.tickets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_id uuid, user_id uuid, status text NOT NULL DEFAULT 'active');
CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
CREATE TABLE public.direct_messages (sender_id uuid, recipient_id uuid, body text);
CREATE TABLE public.conversation_clears (user_id uuid, other_user_id uuid);
CREATE TABLE public.device_push_tokens (user_id uuid);
CREATE TABLE public.highlights (user_id uuid);
CREATE TABLE public.organizer_reviews (reviewer_id uuid, organizer_id uuid);
CREATE TABLE public.reports (reporter_id uuid);
CREATE TABLE public.vc_transactions (user_id uuid);
CREATE TABLE public.notifications (user_id uuid);
CREATE TABLE public.saved_events (user_id uuid);
CREATE TABLE public.referred_emails (referrer_id uuid);
CREATE TABLE public.admin_logs (admin_id uuid, action text, target_user_id uuid, details jsonb);
CREATE TABLE public.organizer_wallets (organizer_id uuid PRIMARY KEY, balance_kobo bigint NOT NULL DEFAULT 0, pending_kobo bigint NOT NULL DEFAULT 0);
CREATE TABLE public.user_wallets (user_id uuid PRIMARY KEY, balance_kobo bigint NOT NULL DEFAULT 0);
CREATE TABLE public.organizer_withdrawal_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organizer_id uuid, status text);
CREATE TABLE public.vc_withdrawal_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, status text);
CREATE TABLE public.event_cancellation_refunds (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid, user_id uuid, status text);
CREATE TABLE public.service_providers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
CREATE TABLE public.service_bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid, provider_id uuid, status text);
CREATE TABLE public.service_booking_disputes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, customer_id uuid, status text);
CREATE TABLE public.representative_reward_claims (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), representative_id uuid, organizer_id uuid, status text);
CREATE TABLE public.payment_exceptions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, status text);
CREATE TABLE public.payout_exceptions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organizer_id uuid, resolved_at timestamptz);
SQL
# Pre-0261: the 0134 function (undo_0261 carries it verbatim); drop its helper lines' targets are absent, fine.
"${PSQL[@]}" -q -f "$UNDO" 2>/dev/null >/dev/null
"${PSQL[@]}" -q -c "GRANT EXECUTE ON FUNCTION public.delete_own_account() TO anon, authenticated;"

mkuser() {  # mkuser <n>
  local u; u=$(U "$1")
  "${PSQL[@]}" -q -c "INSERT INTO auth.users (id, email) VALUES ('$u', 'u$1@x.test'); INSERT INTO public.users (id, email, username) VALUES ('$u', 'u$1@x.test', 'user$1'); INSERT INTO public.direct_messages VALUES ('$u', '$OTHER', 'hi');"
}
delete_as() {  # delete_as <uid> -> "ok" or the error text
  if "${PSQL[@]}" -c "SET test.uid='$1'; SET ROLE authenticated; SELECT public.delete_own_account();" >"$OUT" 2>"$ERR"; then echo ok; elif grep -q ACCOUNT_DELETION_BLOCKED "$ERR"; then grep -m1 -oE "ACCOUNT_DELETION_BLOCKED: [a-z_,]+" "$ERR"; else grep -m1 -oE "ERROR: .*" "$ERR"; fi
}
status_of() { val "SELECT status || '/' || (SELECT count(*) FROM public.direct_messages WHERE sender_id = '$1') FROM public.users WHERE id = '$1'"; }
FUT="now() + interval '10 days'"; PAST="now() - interval '10 days'"

# One user per obligation: n -> SQL that creates it, and SQL that resolves it.
declare -A MAKE FIX CODE
CODE[1]=customer_wallet_balance;       MAKE[1]="INSERT INTO public.user_wallets VALUES ('%u', 500)";                         FIX[1]="UPDATE public.user_wallets SET balance_kobo = 0 WHERE user_id = '%u'"
CODE[2]=organizer_wallet_balance;      MAKE[2]="INSERT INTO public.organizer_wallets VALUES ('%u', 0, 700)";                 FIX[2]="UPDATE public.organizer_wallets SET pending_kobo = 0 WHERE organizer_id = '%u'"
CODE[3]=pending_withdrawal;            MAKE[3]="INSERT INTO public.vc_withdrawal_requests (user_id, status) VALUES ('%u', 'processing')"; FIX[3]="UPDATE public.vc_withdrawal_requests SET status = 'completed' WHERE user_id = '%u'"
CODE[4]=upcoming_event_with_tickets;   MAKE[4]="WITH e AS (INSERT INTO public.events (organizer_id, event_date) VALUES ('%u', $FUT) RETURNING id) INSERT INTO public.tickets (event_id, user_id) SELECT id, '$OTHER' FROM e"; FIX[4]="UPDATE public.events SET cancelled_at = now() WHERE organizer_id = '%u'"
CODE[5]=refund_in_progress;            MAKE[5]="INSERT INTO public.event_cancellation_refunds (user_id, status) VALUES ('%u', 'failed')"; FIX[5]="UPDATE public.event_cancellation_refunds SET status = 'refunded' WHERE user_id = '%u'"
CODE[6]=service_booking_in_progress;   MAKE[6]="INSERT INTO public.service_bookings (customer_id, status) VALUES ('%u', 'confirmed')"; FIX[6]="UPDATE public.service_bookings SET status = 'completed' WHERE customer_id = '%u'"
CODE[7]=open_dispute;                  MAKE[7]="WITH b AS (INSERT INTO public.service_bookings (customer_id, status) VALUES ('$OTHER', 'completed') RETURNING id) INSERT INTO public.service_booking_disputes (booking_id, customer_id, status) SELECT id, '%u', 'open' FROM b"; FIX[7]="UPDATE public.service_booking_disputes SET status = 'resolved_for_customer' WHERE customer_id = '%u'"
CODE[8]=representative_reward_pending; MAKE[8]="INSERT INTO public.representative_reward_claims (representative_id, organizer_id, status) VALUES ('%u', '$OTHER', 'funded')"; FIX[8]="UPDATE public.representative_reward_claims SET status = 'credited' WHERE representative_id = '%u'"
CODE[9]=payment_under_review;          MAKE[9]="INSERT INTO public.payment_exceptions (user_id, status) VALUES ('%u', 'open')";  FIX[9]="UPDATE public.payment_exceptions SET status = 'resolved' WHERE user_id = '%u'"
CODE[10]=payout_exception_open;        MAKE[10]="INSERT INTO public.payout_exceptions (organizer_id) VALUES ('%u')";            FIX[10]="UPDATE public.payout_exceptions SET resolved_at = now() WHERE organizer_id = '%u'"
mk() { local u; u=$(U "$1"); "${PSQL[@]}" -q -c "${2//%u/$u}"; }

echo "-- gap reproduced with the 0134 function"
mkuser 100; mk 100 "${MAKE[2]}"
check "pre: organizer with 700 kobo pending deletes anyway (the defect)" "$(delete_as "$(U 100)")" "ok"
check "pre: account anonymised" "$(status_of "$(U 100)")" "deleted/0"

MODE="0261"
if "${PSQL[@]}" -q -f "$M0261" >"$OUT" 2>"$ERR" && "${PSQL[@]}" -q -f "$M0261" >"$OUT" 2>"$ERR"; then pass "0261 applies and re-applies"; else fail "apply ($(grep -m1 ERROR "$ERR"))"; fi

echo "-- each obligation blocks, and the account is left untouched"
for n in 1 2 3 4 5 6 7 8 9 10; do
  mkuser "$n"; mk "$n" "${MAKE[$n]}"
  check "${CODE[$n]} blocks" "$(delete_as "$(U "$n")")" "ACCOUNT_DELETION_BLOCKED: ${CODE[$n]}"
  check "${CODE[$n]}: account unchanged (still active, messages kept)" "$(status_of "$(U "$n")")" "active/1"
done
echo "-- the user can see their own blockers (codes only)"
check "get_my_account_deletion_blockers" "$(val "SET test.uid='$(U 4)'; SET ROLE authenticated; SELECT array_to_string(public.get_my_account_deletion_blockers(), ',')")" "upcoming_event_with_tickets"
check "anon cannot call get_my_account_deletion_blockers" "$(val "SELECT has_function_privilege('anon', 'public.get_my_account_deletion_blockers()', 'EXECUTE')")" "f"
check "authenticated cannot query another user's blockers" "$(val "SELECT has_function_privilege('authenticated', 'public.account_deletion_blockers(uuid)', 'EXECUTE')")" "f"

echo "-- resolving each obligation unblocks"
for n in 1 2 3 4 5 6 7 8 9 10; do
  mk "$n" "${FIX[$n]}"
  check "${CODE[$n]} resolved -> deletion succeeds" "$(delete_as "$(U "$n")")" "ok"
  check "${CODE[$n]} resolved -> anonymised" "$(status_of "$(U "$n")")" "deleted/0"
done

echo "-- things that must NOT block"
mkuser 20; mk 20 "INSERT INTO public.user_wallets VALUES ('%u', 0); INSERT INTO public.organizer_wallets VALUES ('%u', 0, 0)"
check "zero-balance wallet rows do not block" "$(delete_as "$(U 20)")" "ok"
mkuser 21; mk 21 "WITH e AS (INSERT INTO public.events (organizer_id, event_date) VALUES ('%u', $PAST) RETURNING id) INSERT INTO public.tickets (event_id, user_id) SELECT id, '$OTHER' FROM e"
check "a past event with active tickets does not block" "$(delete_as "$(U 21)")" "ok"
mkuser 22; mk 22 "INSERT INTO public.events (organizer_id, event_date) VALUES ('%u', $FUT)"
check "an upcoming event with no sold tickets does not block" "$(delete_as "$(U 22)")" "ok"
mkuser 23; mk 23 "WITH e AS (INSERT INTO public.events (organizer_id, event_date, end_date) VALUES ('%u', $PAST, $FUT) RETURNING id) INSERT INTO public.tickets (event_id, user_id) SELECT id, '$OTHER' FROM e"
check "a multi-day event still running DOES block (end_date in future)" "$(delete_as "$(U 23)")" "ACCOUNT_DELETION_BLOCKED: upcoming_event_with_tickets"
mkuser 24; "${PSQL[@]}" -q -c "INSERT INTO public.user_wallets VALUES ('$OTHER', 999); INSERT INTO public.organizer_withdrawal_requests (organizer_id, status) VALUES ('$OTHER', 'pending')"
check "other people's obligations do not block" "$(delete_as "$(U 24)")" "ok"
mkuser 25; mk 25 "INSERT INTO public.service_providers (id, user_id) VALUES ('00000000-0000-0000-0000-0000002610ab', '%u'); INSERT INTO public.service_bookings (customer_id, provider_id, status) VALUES ('$OTHER', '00000000-0000-0000-0000-0000002610ab', 'confirmed')"
check "a provider with a confirmed booking is blocked" "$(delete_as "$(U 25)")" "ACCOUNT_DELETION_BLOCKED: service_booking_in_progress"
mkuser 26; mk 26 "INSERT INTO public.user_wallets VALUES ('%u', 1); INSERT INTO public.organizer_withdrawal_requests (organizer_id, status) VALUES ('%u', 'pending'); INSERT INTO public.payout_exceptions (organizer_id) VALUES ('%u')"
check "several obligations are all listed, in a stable order" "$(delete_as "$(U 26)")" "ACCOUNT_DELETION_BLOCKED: customer_wallet_balance,pending_withdrawal,payout_exception_open"
mkuser 27; mk 27 "WITH e AS (INSERT INTO public.events (organizer_id, event_date) VALUES ('$OTHER', $PAST) RETURNING id), t AS (INSERT INTO public.tickets (event_id, user_id) SELECT id, '$OTHER' FROM e RETURNING id) INSERT INTO public.event_cancellation_refunds (ticket_id, user_id, status) SELECT id, '$OTHER', 'queued' FROM t; UPDATE public.events SET organizer_id = '%u' WHERE organizer_id = '$OTHER'"
check "an organizer whose event still owes a refund is blocked" "$(delete_as "$(U 27)")" "ACCOUNT_DELETION_BLOCKED: refund_in_progress"
check "unauthenticated call still refused" "$(delete_as "")" "ERROR:  Not authenticated"

MODE="undo"
if "${PSQL[@]}" -q -f "$UNDO" >"$OUT" 2>"$ERR"; then pass "undo_0261 runs"; else fail "undo ($(grep -m1 ERROR "$ERR"))"; fi
check "after undo the blocked organizer could delete again (0134 behaviour)" "$(delete_as "$(U 26)")" "ok"
check "after undo the helpers are gone" "$(val "SELECT (to_regprocedure('public.account_deletion_blockers(uuid)') IS NULL)::text")" "true"
if "${PSQL[@]}" -q -f "$M0261" >"$OUT" 2>"$ERR"; then pass "0261 re-applies after undo"; else fail "re-apply ($(grep -m1 ERROR "$ERR"))"; fi

echo
SV=$(val "SHOW server_version"); echo "PostgreSQL $SV (port $PORT)"
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES ACCOUNT DELETION GUARD (0261) CHECKS PASSED"; exit 0; fi
echo "$FAILS FAILED, $PASSES PASSED" >&2; exit 1
