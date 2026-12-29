#!/usr/bin/env bash
# Migration 0267 (purchase request key, DEF-013 server side) against a real local
# PostgreSQL. Throwaway databases; nothing here can reach a hosted database.
#
# Base: the same production-copy stack as the 0229 suite -- verbatim LIVE
# copies of create_pending_purchase, finalize_pending_purchase,
# confirm_ticket_payment, confirm_ticket_payment_via_wallet, refund_ticket
# and get_event_analytics (live-money-functions.sql), the real 0203 and
# 0205-0208 applied on top, purchase_ticket and the 0221 availability
# function extracted verbatim, initiate_ticket_payment_attempt and its table
# extracted verbatim from 0060, then the real 0229.
#
# Every scenario runs twice: WITHOUT 0230 (reproduces each defect) and WITH
# 0230. MUTATE=<name> applies a deliberately weakened 0230 (used by
# run-checkout-price-snapshot-mutation-test.sh to prove the checks bite).
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_purchase_request_key"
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
expect_value() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
expect_ok() { if "${PSQL[@]}" -c "$2" >"$OUT" 2>"$ERR"; then pass "$1"; else fail "$1 ($(grep -m1 ERROR "$ERR"))"; fi; }
expect_error() { if "${PSQL[@]}" -c "$3" >"$OUT" 2>"$ERR"; then fail "$1 (expected an error, call succeeded)"; return; fi
  if grep -q -- "$2" "$ERR"; then pass "$1"; else fail "$1 (wrong error: $(grep -m1 ERROR "$ERR"))"; fi; }

ORG="00000000-0000-0000-0000-0000000230a1"
B=(); for i in 1 2 3 4 5 6 7 8 9; do B[$i]="00000000-0000-0000-0000-0000000230b$i"; done
PAYER="00000000-0000-0000-0000-0000000230c1"
ev() { printf "00000000-0000-0000-0000-00000230e%03d" "$1"; }

create() {  # create <user> <event> <tier> [promo] [payer] -> "ref amount"
  local promo="NULL" payer="NULL"
  [ -n "${4:-}" ] && promo="'$4'"; [ -n "${5:-}" ] && payer="'$5'"
  val "$(as "$1" "SELECT (r->>'payment_ref') || ' ' || (r->>'amount_kobo') FROM public.create_pending_purchase('$2', '$3', '[{\"name\": \"A\"}]'::jsonb, $promo, $payer) r;")"
}
initiate() { "${PSQL[@]}" -tA -c "$(as "$1" "SELECT public.initiate_ticket_payment_attempt('$2')->>'amount_kobo';")" >"$OUT" 2>"$ERR"; }
finalize() { "${PSQL[@]}" -q -c "SELECT public.finalize_pending_purchase('$1');" >"$OUT" 2>"$ERR"; }
confirm() { val "SELECT public.confirm_ticket_payment('$1', $2);"; }
wallet_pay() { "${PSQL[@]}" -tA -c "$(as "$1" "SELECT public.confirm_ticket_payment_via_wallet('$2');")" >"$OUT" 2>"$ERR"; }
balance() { val "SELECT balance_kobo FROM public.user_wallets WHERE user_id = '$1'"; }
fund() { "${PSQL[@]}" -q -c "INSERT INTO public.user_wallets (user_id, balance_kobo) VALUES ('$1', $2) ON CONFLICT (user_id) DO UPDATE SET balance_kobo = $2;" >/dev/null; }
price() {  # price <event> <tier key/name> <new price>   (current-app save: tiers carry their key)
  "${PSQL[@]}" -q -c "UPDATE public.events SET ticket_types = (SELECT jsonb_agg(CASE WHEN t->>'name' = '$2' THEN t || jsonb_build_object('price', $3) ELSE t END) FROM jsonb_array_elements(ticket_types) t) WHERE id = '$1';" >"$OUT" 2>"$ERR"
}
ticket_amounts() { val "SELECT string_agg(amount::text || '/' || discount_percentage::text || '/' || payment_status, ',' ORDER BY id) FROM public.tickets WHERE payment_ref = '$1'"; }
credited() { val "SELECT COALESCE(sum(amount_kobo), 0) FROM public.organizer_transactions WHERE metadata->>'paystack_reference' = '$1' OR metadata->>'wallet_reference' = '$1'"; }
new_event() {  # new_event <n> [price] [quantity]
  "${PSQL[@]}" -q -c "INSERT INTO public.events (id, organizer_id, title, event_date, status, ticket_types) VALUES ('$(ev "$1")', '$ORG', 'Event $1', now() + interval '30 days', 'live', '[{\"name\": \"Regular\", \"price\": ${2:-10000}, \"quantity\": ${3:-100}}]');" >/dev/null
}

build() {
  pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" -c "CREATE DATABASE $DB_NAME;" >/dev/null
  "${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-vents-earn.sql" >/dev/null
  for m in 0193_vents_earn_foundation 0196_recruiter_invite_target_uses_organizer_capability 0197_vents_earn_notifications_use_valid_type; do
    "${PSQL[@]}" -q -f "$MIG/$m.sql" >/dev/null
  done
  "${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-representative-rewards.sql" >/dev/null
  "${PSQL[@]}" -q -f "$MIG/0201_vents_earn_representative_rewards.sql" >/dev/null
  "${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-live-payout-extras.sql" >/dev/null
  "${PSQL[@]}" -q -c "SET vents.migration_local_test = 'on';" -f "$MIG/0202_payout_engine_safety.sql" >/dev/null 2>&1
  "${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-earnings-policies.sql" >/dev/null 2>&1
  "${PSQL[@]}" -q -f "$SCRIPT_DIR/live-money-functions.sql" >/dev/null
  for m in 0203_earnings_policies 0205_payout_cancelled_transfer_safety 0206_earnings_adjustment 0207_withdrawal_bank_reassignment 0208_ticket_fee_1_5_3_5; do
    "${PSQL[@]}" -q -f "$MIG/$m.sql" >/dev/null 2>"$ERR" || die "$m failed to apply on the base: $(grep -m1 ERROR "$ERR")"
  done
  PYTHONDONTWRITEBYTECODE=1 python3 - "$REPO_ROOT" <<'PY' | "${PSQL[@]}" -q >/dev/null 2>"$ERR" || die "could not load verbatim functions: $(grep -m1 ERROR "$ERR")"
import glob, importlib.util, os, re, sys
root = sys.argv[1]
spec = importlib.util.spec_from_file_location('cvf', os.path.join(root, 'scripts', 'local-pg-test', 'check-verbatim-functions.py'))
cvf = importlib.util.module_from_spec(spec); spec.loader.exec_module(cvf)
files = [f for f in sorted(glob.glob(os.path.join(root, 'supabase', 'migrations', '*.sql'))) if os.path.basename(f)[:4] < '0229']
def latest(name):
    d = None
    for f in files:
        x = cvf.last_definition(open(f, encoding='utf-8').read(), name)
        if x: d = x
    return d
print("SET check_function_bodies = off;")
print("ALTER TABLE public.events ADD COLUMN IF NOT EXISTS show_attendance_count boolean NOT NULL DEFAULT true;")
print(latest('purchase_ticket') + ';')
m = open(os.path.join(root, 'supabase', 'migrations', '0221_event_attendance_visibility.sql'), encoding='utf-8').read()
i = m.index('CREATE FUNCTION public.get_event_ticket_type_availability(p_event_id uuid)')
print(m[i:m.index('$function$;', i) + len('$function$;')])
m = open(os.path.join(root, 'supabase', 'migrations', '0060_ticket_payment_attempt_ref.sql'), encoding='utf-8').read()
i = m.index('CREATE TABLE IF NOT EXISTS public.ticket_payment_attempts')
print(m[i:m.index(');', i) + 2])
print(latest('initiate_ticket_payment_attempt') + ';')
PY
  "${PSQL[@]}" -q >/dev/null <<SQL
GRANT EXECUTE ON FUNCTION public.create_pending_purchase(uuid,text,jsonb,text,text), public.confirm_ticket_payment_via_wallet(text),
  public.initiate_ticket_payment_attempt(text), public.refund_ticket(uuid,text), public.get_event_analytics(uuid),
  public.get_event_ticket_type_availability(uuid) TO authenticated;
INSERT INTO public.users (id, role, is_organizer, full_name, email, username) VALUES
  ('$ORG', 'user', true, 'Org', 'org@example.test', 'org230'), ('$PAYER', 'user', false, 'Payer', 'payer@example.test', 'payer230'),
  ('${B[1]}', 'user', false, 'B1', 'b1@example.test', 'b1'), ('${B[2]}', 'user', false, 'B2', 'b2@example.test', 'b2'),
  ('${B[3]}', 'user', false, 'B3', 'b3@example.test', 'b3'), ('${B[4]}', 'user', false, 'B4', 'b4@example.test', 'b4'),
  ('${B[5]}', 'user', false, 'B5', 'b5@example.test', 'b5'), ('${B[6]}', 'user', false, 'B6', 'b6@example.test', 'b6'),
  ('${B[7]}', 'user', false, 'B7', 'b7@example.test', 'b7'), ('${B[8]}', 'user', false, 'B8', 'b8@example.test', 'b8'),
  ('${B[9]}', 'user', false, 'B9', 'b9@example.test', 'b9');
INSERT INTO public.promo_codes (code, discount_percentage) VALUES ('TEN', 10), ('GONE', 10);
SQL
  "${PSQL[@]}" -q -c "DO \$r\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'project_admin') THEN CREATE ROLE project_admin; END IF; END \$r\$;" >/dev/null
  "${PSQL[@]}" -q -f "$MIG/0229_ticket_tier_rename.sql" >/dev/null 2>"$ERR" || die "0229 failed on the base: $(grep -m1 ERROR "$ERR")"
  for n in 1 2 3 4 5 6 7 8 9; do new_event "$n"; done
  new_event 10 10000 2     # capacity 2
}


K1="11111111-1111-4111-8111-111111111111"
K2="22222222-2222-4222-8222-222222222222"
ATT='[{"name": "A"}]'
once() {  # once <user> <key> <event> [attendees] -> json
  "${PSQL[@]}" -tA -c "$(as "$1" "SELECT public.create_pending_purchase_once('$2', '$3', 'Regular', '${4:-$ATT}'::jsonb, NULL, NULL);")" 2>"$ERR" | tail -n1
}
j() { python3 -c "import json,sys; d=json.loads(sys.argv[1] or '{}'); print(d.get(sys.argv[2], ''))" "$1" "$2"; }
paid_count() { val "SELECT count(*) FROM public.tickets WHERE user_id = '$1' AND payment_status = 'paid'"; }

apply_0230_0267() {
  "${PSQL[@]}" -q -f "$MIG/0230_checkout_price_snapshot.sql" >"$OUT" 2>"$ERR" || die "0230 failed on the base: $(grep -m1 ERROR "$ERR")"
  if [ "${1:-1}" = 1 ]; then
    if "${PSQL[@]}" -q -f "$MIG/0267_purchase_request_key.sql" >"$OUT" 2>"$ERR"; then pass "0267 applies on the 0230 stack"; else fail "0267 applies ($(grep -m1 ERROR "$ERR"))"; return 1; fi
  fi
}

echo "== reproduce DEF-013 WITHOUT 0267 (production today)"
MODE="without 0267"; build; apply_0230_0267 0
fund "${B[1]}" 10000000
read -r r1 a1 <<<"$(create "${B[1]}" "$(ev 1)" Regular)"
wallet_pay "${B[1]}" "$r1"; expect_value "first wallet payment confirms" "$(cat "$OUT" | tail -n1)" "confirmed"
# The answer is lost; the buyer opens checkout again and pays the same order.
read -r r2 a2 <<<"$(create "${B[1]}" "$(ev 1)" Regular)"
if [ "$r1" != "$r2" ]; then pass "DEFECT REPRODUCED: the same order gets a new reference after payment ($r1 -> $r2)"; else fail "expected a new reference without 0267"; fi
wallet_pay "${B[1]}" "$r2"
expect_value "DEFECT REPRODUCED: the Wallet is debited twice" "$(balance "${B[1]}")" "$((10000000 - 2 * a1))"

echo "== WITH 0267"
MODE="with 0267"; build; apply_0230_0267 1 || exit 1
fund "${B[1]}" 10000000
o1=$(once "${B[1]}" "$K1" "$(ev 1)"); ref=$(j "$o1" payment_ref); amt=$(j "$o1" amount_kobo)
expect_value "first call creates an order (reused=false)" "$(j "$o1" reused)" "False"
o2=$(once "${B[1]}" "$K1" "$(ev 1)")
expect_value "a retry before paying returns the same reference" "$(j "$o2" payment_ref)/$(j "$o2" reused)" "$ref/True"
expect_value "...and the same amount" "$(j "$o2" amount_kobo)" "$amt"
expect_value "...and no second order row" "$(val "SELECT count(*) FROM public.pending_purchases WHERE user_id = '${B[1]}'")" "1"
wallet_pay "${B[1]}" "$ref"; expect_value "the wallet payment confirms" "$(tail -n1 "$OUT")" "confirmed"
# Answer lost; app closed; reopened later with the same stored key.
o3=$(once "${B[1]}" "$K1" "$(ev 1)")
expect_value "after payment the same key returns the paid reference, flagged already_paid" "$(j "$o3" payment_ref)/$(j "$o3" already_paid)" "$ref/True"
wallet_pay "${B[1]}" "$ref"; expect_value "paying that reference again is a no-op (already_paid)" "$(tail -n1 "$OUT")" "already_paid"
expect_value "the Wallet was debited exactly once" "$(balance "${B[1]}")" "$((10000000 - amt))"
expect_value "exactly one set of paid tickets" "$(paid_count "${B[1]}")" "1"

echo "-- key misuse and isolation"
once "${B[1]}" "$K1" "$(ev 1)" '[{"name": "Someone else"}]' >/dev/null
grep -q "purchase_request_key_reused" "$ERR" && pass "a key cannot be reused for a different order" || fail "key reuse for a different order ($(grep -m1 ERROR "$ERR"))"
o4=$(once "${B[2]}" "$K1" "$(ev 1)")
if [ -n "$(j "$o4" payment_ref)" ] && [ "$(j "$o4" payment_ref)" != "$ref" ] && [ "$(j "$o4" reused)" = "False" ]; then pass "another user with the same key gets their own order (no cross-user leak)"; else fail "cross-user key isolation ($o4)"; fi
"${PSQL[@]}" -tA -c "$(as "${B[1]}" "SELECT public.create_pending_purchase_once(NULL, '$(ev 1)', 'Regular', '$ATT'::jsonb);")" >"$OUT" 2>"$ERR"
grep -q "purchase_request_key_required" "$ERR" && pass "a missing key is refused" || fail "missing key ($(grep -m1 ERROR "$ERR"))"

echo "-- expiry"
fund "${B[3]}" 10000000
o5=$(once "${B[3]}" "$K2" "$(ev 2)"); r5=$(j "$o5" payment_ref)
"${PSQL[@]}" -q -c "UPDATE public.pending_purchases SET expires_at = now() - interval '30 minutes', created_at = now() - interval '61 minutes' WHERE payment_ref = '$r5';" >/dev/null
o6=$(once "${B[3]}" "$K2" "$(ev 2)"); r6=$(j "$o6" payment_ref)
if [ -n "$r6" ] && [ "$r6" != "$r5" ] && [ "$(j "$o6" reused)" = "False" ]; then pass "an order that expired unpaid gets a fresh order (nothing was charged)"; else fail "expired-unpaid handling ($o6)"; fi
expect_value "the key now points at the fresh order" "$(val "SELECT payment_ref FROM public.purchase_request_keys WHERE user_id = '${B[3]}' AND request_key = '$K2'")" "$r6"
expect_value "Wallet untouched by the expired order" "$(balance "${B[3]}")" "10000000"

echo "-- access"
"${PSQL[@]}" -tA -c "SET ROLE anon; SELECT public.create_pending_purchase_once('$K1', '$(ev 1)', 'Regular', '$ATT'::jsonb);" >"$OUT" 2>"$ERR" \
  && fail "anon must not execute create_pending_purchase_once" || { grep -q "permission denied" "$ERR" && pass "anon cannot execute it" || fail "anon refusal wording ($(grep -m1 ERROR "$ERR"))"; }
"${PSQL[@]}" -tA -c "$(as "${B[1]}" "SELECT count(*) FROM public.purchase_request_keys;")" >"$OUT" 2>"$ERR" \
  && fail "authenticated must not read purchase_request_keys" || { grep -q "permission denied" "$ERR" && pass "clients cannot read the key table" || fail "table refusal wording ($(grep -m1 ERROR "$ERR"))"; }

echo "-- concurrency (two sessions, same key, overlapping transactions)"
K3="33333333-3333-4333-8333-333333333333"
fund "${B[4]}" 10000000
CA=$(mktemp); CB=$(mktemp)
"${PSQL[@]}" -tA -c "$(as "${B[4]}" "BEGIN; SELECT public.create_pending_purchase_once('$K3', '$(ev 3)', 'Regular', '$ATT'::jsonb)->>'payment_ref'; SELECT pg_sleep(1.5); COMMIT;")" >"$CA" 2>&1 &
PA=$!; sleep 0.4
"${PSQL[@]}" -tA -c "$(as "${B[4]}" "SELECT public.create_pending_purchase_once('$K3', '$(ev 3)', 'Regular', '$ATT'::jsonb)->>'payment_ref';")" >"$CB" 2>&1 &
PB=$!; wait $PA; wait $PB
ra=$(grep -m1 '^vnt\|^VNT\|^[A-Za-z0-9_-]\{8,\}$' "$CA"); rb=$(grep -m1 '^vnt\|^VNT\|^[A-Za-z0-9_-]\{8,\}$' "$CB")
if [ -n "$ra" ] && [ "$ra" = "$rb" ]; then pass "concurrent calls with one key return one reference"; else fail "concurrent same-key calls ($ra vs $rb; $(head -c 200 "$CB"))"; fi
expect_value "...one key row and one order row" "$(val "SELECT (SELECT count(*) FROM public.purchase_request_keys WHERE user_id = '${B[4]}')::text || '/' || (SELECT count(*) FROM public.pending_purchases WHERE user_id = '${B[4]}')::text")" "1/1"
# Two wallet confirms racing on that reference: one debit.
"${PSQL[@]}" -tA -c "$(as "${B[4]}" "SELECT public.confirm_ticket_payment_via_wallet('$ra');")" >"$CA" 2>&1 &
PA=$!
"${PSQL[@]}" -tA -c "$(as "${B[4]}" "SELECT public.confirm_ticket_payment_via_wallet('$ra');")" >"$CB" 2>&1 &
PB=$!; wait $PA; wait $PB
expect_value "racing wallet confirms on one reference: one confirmed, one already_paid" "$(cat "$CA" "$CB" | grep -E '^(confirmed|already_paid)$' | sort | tr '\n' ' ')" "already_paid confirmed "
amt4=$(val "SELECT amount_kobo FROM public.pending_purchases WHERE payment_ref = '$ra'")
expect_value "...and one debit" "$(balance "${B[4]}")" "$((10000000 - amt4))"
rm -f "$CA" "$CB"

echo "-- undo"
expect_ok "undo_0267 runs" "$(cat "$REPO_ROOT/supabase/rollback/undo_0267.sql")"
expect_value "undo removes the function and the table" "$(val "SELECT (to_regprocedure('public.create_pending_purchase_once(uuid,uuid,text,jsonb,text,text)') IS NULL)::text || '/' || (to_regclass('public.purchase_request_keys') IS NULL)::text")" "true/true"
read -r r7 a7 <<<"$(create "${B[5]}" "$(ev 5)" Regular)"
[ -n "$r7" ] && pass "create_pending_purchase still works after undo (older apps unaffected)" || fail "create_pending_purchase after undo"
if "${PSQL[@]}" -q -f "$MIG/0267_purchase_request_key.sql" >"$OUT" 2>"$ERR"; then pass "0267 re-applies after undo"; else fail "re-apply ($(grep -m1 ERROR "$ERR"))"; fi

echo
SV=$(val "SHOW server_version"); echo "PostgreSQL $SV (port $PORT)"
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES PURCHASE REQUEST KEY (0267) CHECKS PASSED"; exit 0; fi
echo "$FAILS FAILED, $PASSES PASSED" >&2; exit 1
