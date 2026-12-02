#!/usr/bin/env bash
# Tests scripts/ops/batch2-state-check.sql (Batch 2A, read-only production
# state check) on local databases:
#   1. the committed SQL is exactly what the generator produces;
#   2. an empty database: runs without error, everything ABSENT/MISSING;
#   3. a built stack with seeded sign-up audit rows and staff accounts:
#      reports the pause author/time, the log entries, root, staff ids;
#   4. after applying 0235-0237: their markers PRESENT and fingerprints
#      MATCH the repository; a hand-edited function reads NO REPO MATCH;
#   5. read-only: catalog and data fingerprints identical before/after, and
#      a write slipped into the script is refused by PostgreSQL.
#
# SAFETY: local PostgreSQL over its Unix socket only, in databases this
# script creates and always drops. Refuses hosted databases. No network.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
CHECK="$REPO_ROOT/scripts/ops/batch2-state-check.sql"
GEN="$REPO_ROOT/scripts/ops/gen-batch2-state-check.py"
DB_NAME="vents_local_pg_batch2_state_check"
DB_EMPTY="vents_local_pg_batch2_state_check_empty"
SOCKET_DIR="/var/run/postgresql"

die() { echo "REFUSING TO RUN: $1" >&2; exit 2; }
for var in DATABASE_URL PROJECT_ADMIN_DATABASE_URL SUPABASE_DB_URL POSTGRES_URL POSTGRES_PRISMA_URL BACKUP_DB_URL \
           PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGPASSWORD PGPASSFILE PGSSLMODE; do
  if [ -n "${!var:-}" ]; then die "\$$var is set. Unset it; this test only connects to the local Unix socket."; fi
done
if env | grep -qiE 'supabase\.(co|com)|pooler\.|rds\.amazonaws\.com|neon\.tech|render\.com'; then
  die "an environment variable references a hosted database host."
fi
[[ "$DB_NAME" =~ ^vents_local_pg_[a-z_0-9]+$ ]] || die "database name '$DB_NAME' is not a local test name."
[ -S "$SOCKET_DIR/.s.PGSQL.5432" ] || die "no local PostgreSQL socket at $SOCKET_DIR (start it: pg_ctlcluster 16 main start)."
pg() { sudo -u postgres env -i PATH="/usr/bin:/bin" psql -h "$SOCKET_DIR" -p 5432 -v ON_ERROR_STOP=1 "$@"; }
server_check="$(pg -d postgres -tA -c "SELECT (inet_server_addr() IS NULL)::text || '/' || (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin'))::text;" | tail -n1)"
[ "$server_check" = "true/true" ] || die "connection is not a local, non-Supabase PostgreSQL server ($server_check)."

TMP=$(mktemp -d); OUT="$TMP/out"; ERR="$TMP/err"
chmod 777 "$TMP"
cp "$CHECK" "$TMP/check.sql"; chmod 644 "$TMP/check.sql"
cleanup() { rm -rf "$TMP"; pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME;" -c "DROP DATABASE IF EXISTS $DB_EMPTY;" >/dev/null 2>&1 || true; }
trap cleanup EXIT

PASSES=0; FAILS=0
pass() { echo "PASS: $1"; PASSES=$((PASSES+1)); }
fail() { echo "FAIL: $1" >&2; FAILS=$((FAILS+1)); }
expect_value() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; cat "$ERR" >&2 2>/dev/null || true; fi; }
expect_contains() { if printf '%s' "$2" | grep -qF -- "$3"; then pass "$1"; else fail "$1 (missing '$3' in: $2)"; fi; }
expect_ok() { if "${PSQL[@]}" -c "$2" >"$OUT" 2>"$ERR"; then pass "$1"; else fail "$1"; cat "$ERR" >&2; fi; }
run_check() { # $1 = database
  if pg -d "$1" -q -tA -F'|' -f "$TMP/check.sql" >"$TMP/report" 2>"$ERR"; then return 0; else cat "$ERR" >&2; return 1; fi
}
rows() { awk -F'|' -v s="$1" -v i="$2" '$1==s && $2==i {print $3 "|" $4}' "$TMP/report"; }
status_of() { awk -F'|' -v s="$1" -v i="$2" '$1==s && $2==i {print $3}' "$TMP/report" | sort -u | tr '\n' ' ' | sed 's/ $//'; }
FP="SELECT md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || COALESCE(array_to_string(p.proacl, ','), ''), '|' ORDER BY 1)) || (SELECT md5(string_agg(polname || pg_get_expr(polqual, polrelid), '|' ORDER BY polname)) FROM pg_policy) || (SELECT count(*) FROM pg_class)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace;"
DATA_FP="SELECT md5(COALESCE((SELECT string_agg(x::text, '|' ORDER BY x::text) FROM public.app_config x), '') || COALESCE((SELECT string_agg(x::text, '|' ORDER BY x::text) FROM public.admin_logs x), '') || COALESCE((SELECT string_agg(x::text, '|' ORDER BY x::text) FROM public.users x), ''));"

echo "== 1. generated file is current =="
if python3 "$GEN" | cmp -s - "$CHECK"; then pass "committed batch2-state-check.sql equals the generator output"; else fail "batch2-state-check.sql is stale: regenerate it"; fi

echo "== 2. empty database =="
pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_EMPTY;" -c "CREATE DATABASE $DB_EMPTY;"
if run_check "$DB_EMPTY"; then pass "runs on a database with none of the tables"; else fail "errors on an empty database"; fi
expect_value "every marker ABSENT" "$(status_of marker '' ; awk -F'|' '$1=="marker"{print $3}' "$TMP/report" | sort -u | tr '\n' ' ' | sed 's/ $//')" "ABSENT"
expect_value "every fingerprint MISSING" "$(awk -F'|' '$1=="fingerprint"{print $3}' "$TMP/report" | sort -u | tr '\n' ' ' | sed 's/ $//')" "MISSING"
expect_value "no history rows without the history table" "$(awk -F'|' '$1=="history"' "$TMP/report" | wc -l | tr -d ' ')" "0"
expect_contains "sign-up: says when no log exists" "$(rows signup admin_logs)" "no admin_logs entry for disable_signups"
expect_contains "staff: says when none" "$(rows staff is_organizer)" "no staff account has organizer access"
expect_value "pg_cron reported" "$(awk -F'|' '$1=="pg_cron"' "$TMP/report" | wc -l | tr -d ' ')" "1"

echo "== 3. built stack with seeded evidence =="
PSQL=(pg -d "$DB_NAME")
pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME;" -c "CREATE DATABASE $DB_NAME;"
# shellcheck source=lib-money-stack.sh
. "$SCRIPT_DIR/lib-money-stack.sh"
build_ticket_stack >/dev/null
ROOT_ID=c9eb5eb6-d4d3-4ecb-9cda-b6e8b9bf2832
"${PSQL[@]}" -q <<SQL
-- Production's is_root names the root account literally (0004).
CREATE OR REPLACE FUNCTION public.is_root() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS
\$function\$
  SELECT auth.uid() = '$ROOT_ID'::uuid;
\$function\$;
ALTER TABLE public.app_config ADD COLUMN IF NOT EXISTS disable_signups boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz, ADD COLUMN IF NOT EXISTS updated_by uuid;
INSERT INTO public.app_config (id) VALUES (1) ON CONFLICT DO NOTHING;
INSERT INTO public.users (id, role, is_organizer) VALUES
  ('$ROOT_ID', 'admin', true),
  ('11111111-1111-1111-1111-111111111111', 'sub-admin', true),
  ('22222222-2222-2222-2222-222222222222', 'admin', false),
  ('33333333-3333-3333-3333-333333333333', 'user', true)
ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, is_organizer = EXCLUDED.is_organizer;
UPDATE public.app_config SET disable_signups = true, updated_at = '2026-10-20 09:15:00+00', updated_by = '$ROOT_ID';
INSERT INTO public.admin_logs (admin_id, action, details, created_at, actor_role) VALUES
  ('$ROOT_ID', 'app_config_update', '{"field":"disable_signups","old_value":"false","new_value":"true","reason":"pause until launch <tests> & \"QA\""}', '2026-10-20 09:15:00+00', 'root'),
  ('$ROOT_ID', 'app_config_update', '{"field":"disable_purchases","old_value":"false","new_value":"true"}', '2026-10-21 09:00:00+00', 'root'),
  ('22222222-2222-2222-2222-222222222222', 'user_banned', '{"reason":"spam"}', '2026-10-22 09:00:00+00', 'admin');
SQL
BEFORE=$(pg -d "$DB_NAME" -tA -c "$FP"); BEFORE_DATA=$(pg -d "$DB_NAME" -tA -c "$DATA_FP")
if run_check "$DB_NAME"; then pass "runs on the built stack"; else fail "errors on the built stack"; fi
expect_value "catalog unchanged by the check" "$(pg -d "$DB_NAME" -tA -c "$FP")" "$BEFORE"
expect_value "data unchanged by the check" "$(pg -d "$DB_NAME" -tA -c "$DATA_FP")" "$BEFORE_DATA"
expect_contains "sign-up: current value and last change by root" "$(rows signup app_config)" "disable_signups=true ; app_config last changed 2026-10-20 09:15:00 UTC by $ROOT_ID (root) role=admin"
SL="$(rows signup admin_logs)"
expect_contains "sign-up: the disable_signups log entry with reason" "$SL" "2026-10-20 09:15:00 UTC ; app_config_update ; admin $ROOT_ID (root) ; actor_role root ; false -> true ; reason: pause until launch <tests> & \"QA\""
expect_value "sign-up: other app_config fields and other logs excluded" "$(printf '%s\n' "$SL" | wc -l | tr -d ' ')" "1"
ST="$(rows staff is_organizer)"
expect_contains "staff: root with organizer access listed" "$ST" "$ROOT_ID ; role admin (root)"
expect_contains "staff: sub-admin with organizer access listed" "$ST" "11111111-1111-1111-1111-111111111111 ; role sub-admin"
if printf '%s' "$ST" | grep -qE '22222222|33333333'; then fail "staff: lists a non-organizer admin or an ordinary user"; else pass "staff: excludes admins without organizer access and ordinary users"; fi
expect_value "0235-0237 ABSENT before" "$(awk -F'|' '$1=="marker" && ($2=="0235"||$2=="0236"||$2=="0237"){print $3}' "$TMP/report" | sort -u)" "ABSENT"
expect_contains "production's captured live reject body is reported as matching no repository file" "$(rows fingerprint 'admin_reject_organizer_payout(uuid,text)')" "NO REPO MATCH"

echo "== 4. after 0235-0237; then a drifted function =="
"${PSQL[@]}" -q <<SQL
GRANT SELECT ON public.events TO anon;
ALTER FUNCTION public.is_admin() SECURITY DEFINER SET search_path TO '';
CREATE TABLE IF NOT EXISTS organizer_reviews (id uuid NOT NULL DEFAULT gen_random_uuid(), organizer_id uuid NOT NULL, reviewer_id uuid NOT NULL, rating smallint NOT NULL, body text NOT NULL, created_at timestamptz DEFAULT now());
ALTER TABLE organizer_reviews ENABLE ROW LEVEL SECURITY;
$(grep -E '^CREATE POLICY organizer_reviews_' "$MIG/0008_rls_and_policies.sql")
CREATE TABLE IF NOT EXISTS public.vc_event_boosts (event_id uuid, user_id uuid, expires_at timestamptz, boosted_at timestamptz DEFAULT now(), PRIMARY KEY (event_id, user_id));
CREATE OR REPLACE FUNCTION public._vc_deduct(p_user uuid, p_amount integer, p_reason text) RETURNS void LANGUAGE sql AS \$\$ SELECT NULL \$\$;
SQL
"${PSQL[@]}" -q -c "SET search_path TO public; $(awk '/^-- Function: boost_event_vc$/{f=1;next} f&&/^-- Function:/{exit} f' "$MIG/0004_functions.sql")"
"${PSQL[@]}" -q -c "$(grep -E 'boost_event_vc' "$MIG/0011_grants.sql")"
run_check "$DB_NAME" || true
expect_value "0235 ABSENT while boost_event_vc is granted" "$(status_of marker 0235)" "ABSENT"
for m in 0235_revoke_boost_event_vc 0236_event_read_privacy 0237_organizer_review_attendance; do
  expect_ok "${m%%_*} applies" "$(cat "$MIG/$m.sql")"
done
if run_check "$DB_NAME"; then pass "runs after 0235-0237"; else fail "errors after 0235-0237"; fi
for m in 0235 0236 0237; do expect_value "$m PRESENT" "$(status_of marker $m)" "PRESENT"; done
expect_contains "user_holds_ticket_for_event matches 0236" "$(awk -F'|' '$1=="fingerprint" && $2 ~ /^user_holds_ticket_for_event\(/ {print $3 "|" $4}' "$TMP/report")" "MATCHES|live"
expect_contains "user_holds_ticket_for_event attributed to 0236" "$(awk -F'|' '$1=="fingerprint" && $2 ~ /^user_holds_ticket_for_event\(/ {print $4}' "$TMP/report")" "= 0236"
expect_contains "user_attended_organizer_event attributed to 0237" "$(awk -F'|' '$1=="fingerprint" && $2 ~ /^user_attended_organizer_event\(/ {print $4}' "$TMP/report")" "= 0237"
cat >"$TMP/drift.sql" <<'DRIFT'
DO $d$
DECLARE v text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'user_attended_organizer_event' LIMIT 1;
  EXECUTE regexp_replace(v, '\$function\$\s*$', E'-- hand edit\n$function$');
END
$d$;
DRIFT
chmod 644 "$TMP/drift.sql"; pg -d "$DB_NAME" -q -f "$TMP/drift.sql"
run_check "$DB_NAME" || true
expect_value "a hand-edited function reads NO REPO MATCH" "$(awk -F'|' '$1=="fingerprint" && $2 ~ /^user_attended_organizer_event\(/ {print $3}' "$TMP/report")" "NO REPO MATCH"

echo "== 5. read-only proof =="
sed 's/^ROLLBACK;$/UPDATE public.app_config SET disable_signups = false;\nROLLBACK;/' "$TMP/check.sql" >"$TMP/check_write.sql"; chmod 644 "$TMP/check_write.sql"
if pg -d "$DB_NAME" -q -tA -f "$TMP/check_write.sql" >"$OUT" 2>"$ERR"; then fail "a write inside the check was not refused"; else
  if grep -q "read-only transaction" "$ERR"; then pass "a write inside the check is refused (read-only transaction)"; else fail "write failed for another reason: $(head -1 "$ERR")"; fi
fi
expect_value "sign-up pause still on after the refused write" "$(pg -d "$DB_NAME" -tA -c "SELECT disable_signups FROM public.app_config;")" "t"
if grep -qiE '^\s*(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|GRANT|REVOKE|TRUNCATE|COPY)\b' "$CHECK"; then fail "the check contains a write or DDL statement"; else pass "the check contains no write or DDL statement"; fi
if grep -qiE '\.(email|original_email|phone_number|full_name|username|bank_[a-z_]+|account_number)\b|\b(SELECT|,)\s*(email|phone_number|full_name)\b' <(grep -v '^--' "$CHECK"); then fail "the check reads personal columns"; else pass "the check reads no email, phone, name or password column"; fi

echo
echo "== $PASSES passed, $FAILS failed =="
[ "$FAILS" -eq 0 ] && echo "ALL $PASSES BATCH 2 STATE CHECK VERIFICATIONS PASSED"
[ "$FAILS" -eq 0 ]
