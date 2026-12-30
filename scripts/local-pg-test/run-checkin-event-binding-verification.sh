#!/usr/bin/env bash
# Check-in bound to the door's event (QR-09, migration 0273). Runs on the same
# local stack as run-ticket-integrity-verification.sh (whose setup it reuses
# verbatim: 0201 -> 0219, the repository's ticket purchase / QR / check-in
# functions, then 0220), and adds 0273. It first REPRODUCES the gap with the
# existing functions, then proves that verify_entry_pass_at_event /
# manual_check_in_at_event refuse another event's ticket before anything is
# checked in (and log it without the other ticket's id), still admit this
# event's tickets with device and gate recorded, keep every existing rule
# (signature, payment, status, duplicates, concurrency, scanning switch),
# are limited to the event's organizer or an admin, and undo cleanly.
#
# MIGRATION_0273=<file> runs the checks against another copy (mutation
# tests: run-checkin-event-binding-mutation-test.sh).
#
# SAFETY: local PostgreSQL over its Unix socket only, in a database this
# script creates and always drops. Refuses to start if the environment points
# at any hosted database. Never reads .env files. No network.
set -euo pipefail
WITHOUT_0220="${WITHOUT_0220:-0}"
[[ "$WITHOUT_0220" =~ ^[01]$ ]] || { echo "WITHOUT_0220 must be 0 or 1" >&2; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
DB_NAME="vents_local_pg_checkin_event_binding"
SOCKET_DIR="/var/run/postgresql"
PG_PORT="${VENTS_LOCAL_PG_PORT:-5432}"

die() { echo "REFUSING TO RUN: $1" >&2; exit 2; }
[[ "$PG_PORT" =~ ^54[0-9][0-9]$ ]] || die "VENTS_LOCAL_PG_PORT must be a local 54xx port."
for var in DATABASE_URL PROJECT_ADMIN_DATABASE_URL SUPABASE_DB_URL POSTGRES_URL POSTGRES_PRISMA_URL \
           PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGPASSWORD PGPASSFILE PGSSLMODE; do
  if [ -n "${!var:-}" ]; then die "\$$var is set. Unset it; this test only connects to the local Unix socket."; fi
done
if env | grep -qiE 'supabase\.(co|com)|pooler\.|rds\.amazonaws\.com|neon\.tech|render\.com'; then
  die "an environment variable references a hosted database host."
fi
[[ "$DB_NAME" =~ ^vents_local_pg_[a-z_]+$ ]] || die "database name '$DB_NAME' is not a local test name."
[ -S "$SOCKET_DIR/.s.PGSQL.$PG_PORT" ] || die "no local PostgreSQL socket at $SOCKET_DIR (start it: pg_ctlcluster 16 main start)."
pg() { sudo -u postgres env -i PATH="/usr/bin:/bin" psql -h "$SOCKET_DIR" -p "$PG_PORT" -v ON_ERROR_STOP=1 "$@"; }
PSQL=(pg -d "$DB_NAME")
server_check="$(pg -d postgres -tA -c "SELECT (inet_server_addr() IS NULL)::text || '/' || (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin'))::text;" | tail -n1)"
[ "$server_check" = "true/true" ] || die "connection is not a local, non-Supabase PostgreSQL server ($server_check)."

TMP=$(mktemp -d); OUT="$TMP/out"; ERR="$TMP/err"; PAYSTACK_LOG="$TMP/paystack_refund_calls"; : >"$PAYSTACK_LOG"
cleanup() { rm -rf "$TMP"; pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME;" >/dev/null 2>&1 || true; }
trap cleanup EXIT

ORG="00000000-0000-0000-0000-0000000c0a01"; ORG2="00000000-0000-0000-0000-0000000c0a02"
ADMIN_A="00000000-0000-0000-0000-0000000c0a11"; ADMIN_B="00000000-0000-0000-0000-0000000c0a12"; SUB="00000000-0000-0000-0000-0000000c0a13"
B1="00000000-0000-0000-0000-0000000c0b01"; B2="00000000-0000-0000-0000-0000000c0b02"; B3="00000000-0000-0000-0000-0000000c0b03"; B4="00000000-0000-0000-0000-0000000c0b04"
OTHER="00000000-0000-0000-0000-0000000c0b09"
EV="00000000-0000-0000-0000-0000000c0e01"; EV_EMPTY="00000000-0000-0000-0000-0000000c0e02"
EV_REJ="00000000-0000-0000-0000-0000000c0e03"; EV_OTHER="00000000-0000-0000-0000-0000000c0e04"; EV_RACE="00000000-0000-0000-0000-0000000c0e05"

PASSES=0; FAILS=0
pass() { echo "PASS: $1"; PASSES=$((PASSES+1)); }
fail() { echo "FAIL: $1" >&2; FAILS=$((FAILS+1)); }
as() { printf "SET test.uid='%s'; SET ROLE authenticated; %s" "$1" "$2"; }
val() { "${PSQL[@]}" -tA -c "$1" 2>"$ERR" | tail -n1 || { echo "VALERR: $(cat "$ERR")" >&2; return 1; }; }
expect_value() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; cat "$ERR" >&2; fi; }
expect_ok() { if "${PSQL[@]}" -c "$2" >"$OUT" 2>"$ERR"; then pass "$1"; else fail "$1"; cat "$ERR" >&2; fi; }
expect_error() {
  if "${PSQL[@]}" -c "$3" >"$OUT" 2>"$ERR"; then fail "$1 (expected an exception, call succeeded)"; return; fi
  if grep -q -- "$2" "$ERR"; then pass "$1"; else fail "$1 (wrong error)"; cat "$ERR" >&2; fi
}
# Paystack checkout as production runs it: create_pending_purchase as the
# buyer, then the webhook/verify server connection runs finalize_pending_purchase
# and confirm_ticket_payment with the amount Paystack charged. A failure in
# either server call is reported (never swallowed): the ref comes back prefixed.
buy() {  # buy <buyer> <event> <attendees> [payer email] -> payment_ref
  local att; att=$(python3 -c "import json,sys; print(json.dumps([{'name': 'A%d' % i} for i in range(int(sys.argv[1]))]))" "$3")
  local payer="NULL"; [ -n "${4:-}" ] && payer="'$4'"
  local ref; ref=$(val "$(as "$1" "SELECT public.create_pending_purchase('$2', 'Regular', '$att'::jsonb, NULL, $payer)->>'payment_ref';")")
  local amount; amount=$(val "SELECT amount_kobo FROM public.pending_purchases WHERE payment_ref = '$ref';")
  if ! "${PSQL[@]}" -q -c "SELECT public.finalize_pending_purchase('$ref');" >/dev/null 2>>"$TMP/server.err"; then echo "finalize-failed:$ref"; return; fi
  if ! "${PSQL[@]}" -q -c "SELECT public.confirm_ticket_payment('$ref', $amount);" >/dev/null 2>>"$TMP/server.err"; then echo "confirm-failed:$ref"; return; fi
  echo "$ref"
}
# VENTS Wallet checkout as the app runs it (CheckoutScreen -> userWallet.ts):
# create_pending_purchase, then ONE call to confirm_ticket_payment_via_wallet
# as the buyer. No server-side pre-finalize: the wallet function's own first
# call creates the tickets.
wallet_start() {  # wallet_start <buyer> <event> <attendees> -> payment_ref
  local att; att=$(python3 -c "import json,sys; print(json.dumps([{'name': 'W%d' % i} for i in range(int(sys.argv[1]))]))" "$3")
  val "$(as "$1" "SELECT public.create_pending_purchase('$2', 'Regular', '$att'::jsonb, NULL, NULL)->>'payment_ref';")"
}
wallet_pay() {  # wallet_pay <buyer> <ref> -> the function's result, or error:<message>
  if "${PSQL[@]}" -tA -c "$(as "$1" "SELECT 'R=' || public.confirm_ticket_payment_via_wallet('$2');")" >"$OUT" 2>"$ERR"; then
    grep -m1 '^R=' "$OUT" | cut -c3-
  else
    echo "error:$(grep -m1 'ERROR' "$ERR" | sed 's/^ERROR: *//')"
  fi
}
buy_wallet() { local r; r=$(wallet_start "$1" "$2" 1); wallet_pay "$1" "$r" >/dev/null; echo "$r"; }  # buy_wallet <buyer> <event>
tickets_of() { val "SELECT string_agg(id::text, ' ' ORDER BY id) FROM public.tickets WHERE payment_ref = '$1';"; }
pstatus() { val "SELECT payment_status FROM public.tickets WHERE id = '$1';"; }
item() { val "SELECT status || '/' || attempts FROM public.event_cancellation_refunds WHERE ticket_id = '$1';"; }
req_status() { val "SELECT status FROM public.event_cancellation_requests WHERE id = '$1';"; }
wallet() { val "SELECT COALESCE((SELECT balance_kobo FROM public.user_wallets WHERE user_id = '$1'), 0);"; }

# The refund API (api/wallet/refund-ticket.ts) for one ticket, with Paystack
# mocked: ok | reject | timeout. Same calls, same order, same JWT (the admin).
api_refund() {  # api_refund <admin> <ticket> <reason> <paystack: ok|reject|timeout>
  local json; json=$(val "$(as "$1" "SELECT public.refund_ticket('$2', \$r\$$3\$r\$)::text;")" || true)
  if [ -z "$json" ]; then echo "error:$(tail -1 "$ERR")"; return; fi
  local st amt; st=$(echo "$json" | jq -r '.status'); amt=$(echo "$json" | jq -r '.amount_kobo // empty')
  if [ "$st" = "refunded" ] || [ "$st" = "already_refunded" ]; then echo "$st"; return; fi
  if [ "$st" != "refund_pending" ] || [ -z "$amt" ]; then echo "unexpected:$st"; return; fi
  echo "$2 $amt $4" >>"$PAYSTACK_LOG"           # POST https://api.paystack.co/refund (mocked)
  case "$4" in
    ok)      "${PSQL[@]}" -q -c "$(as "$1" "SELECT public.attach_ticket_refund_id('$2', 'RF_${2: -6}');")" >/dev/null; echo "refund_pending" ;;
    reject)  "${PSQL[@]}" -q -c "$(as "$1" "SELECT public.admin_revert_stuck_refund('$2', 'Paystack refund creation failed: insufficient balance');")" >/dev/null; echo "rejected" ;;
    timeout) echo "timeout" ;;                    # no refund id recorded; never retried automatically
  esac
}
webhook_processed() { val "SELECT status FROM public.finalize_ticket_refund('RF_${1: -6}');"; }
webhook_failed() { val "SELECT status FROM public.fail_ticket_refund('RF_${1: -6}', 'Bank rejected the refund');"; }
# One admin "Process refunds" run, as the admin screen drives it.
process() {  # process <admin> <request> <paystack mode> [limit]
  local claim; claim=$(val "$(as "$1" "SELECT public.admin_claim_event_cancellation_refunds('$2', ${4:-10})::text;")")
  local reason; reason=$(echo "$claim" | jq -r '.reason')
  for t in $(echo "$claim" | jq -r '.tickets[].ticket_id'); do
    local r; r=$(api_refund "$1" "$t" "$reason" "$3")
    case "$r" in
      rejected|error:*|unexpected:*) "${PSQL[@]}" -q -c "$(as "$1" "SELECT public.admin_record_event_cancellation_refund_error('$2', '$t', \$e\$$r\$e\$);")" >/dev/null ;;
    esac
  done
  echo "$claim" | jq -r '.tickets | length'
}

echo "== Building throwaway database $DB_NAME (0201 -> 0217 + production refund functions) =="
pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME;" -c "CREATE DATABASE $DB_NAME;"
"${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-vents-earn.sql" >/dev/null
for m in 0193_vents_earn_foundation 0196_recruiter_invite_target_uses_organizer_capability 0197_vents_earn_notifications_use_valid_type; do
  "${PSQL[@]}" -q -f "$MIG/$m.sql" >/dev/null
done
"${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-representative-rewards.sql" >/dev/null
"${PSQL[@]}" -q -f "$MIG/0201_vents_earn_representative_rewards.sql" >/dev/null
"${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-live-payout-extras.sql" >/dev/null
"${PSQL[@]}" -q -c "SET vents.migration_local_test = 'on';" -f "$MIG/0202_payout_engine_safety.sql" >/dev/null
"${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-earnings-policies.sql" >/dev/null
"${PSQL[@]}" -q -f "$SCRIPT_DIR/live-money-functions.sql" >/dev/null
for m in 0203_earnings_policies 0205_payout_cancelled_transfer_safety 0206_earnings_adjustment 0207_withdrawal_bank_reassignment 0208_ticket_fee_1_5_3_5 \
         0209_representative_referral_links 0210_referral_connections 0216_representative_rewards_free_events_never_qualify 0217_representative_reward_fixed_50000; do
  "${PSQL[@]}" -q -f "$MIG/$m.sql" >/dev/null 2>&1
done
"${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-event-cancellation.sql" >/dev/null
"${PSQL[@]}" -q <<SQL
GRANT EXECUTE ON FUNCTION public.create_pending_purchase(uuid,text,jsonb,text,text), public.confirm_ticket_payment_via_wallet(text),
  public.refund_ticket(uuid,text), public.soft_delete_event(uuid,text), public.attach_ticket_refund_id(uuid,text),
  public.admin_revert_stuck_refund(uuid,text) TO authenticated;
-- Production shape of events access (0002 columns; 0012 grants; 0008 RLS
-- policies, verbatim): authenticated may UPDATE any column of an event it
-- organizes -- which is why the deletion guard is a trigger.
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS deleted_by uuid;
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS reason text;
GRANT DELETE, INSERT, SELECT, UPDATE ON public.events TO authenticated;
ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS select_events ON public.events;
DROP POLICY IF EXISTS update_events ON public.events;
CREATE POLICY select_events ON public.events FOR SELECT TO public USING (((deleted_at IS NULL) OR (organizer_id = ( SELECT auth.uid() AS uid)) OR public.is_admin()));
CREATE POLICY update_events ON public.events FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = organizer_id) OR public.is_admin())) WITH CHECK (((( SELECT auth.uid() AS uid) = organizer_id) OR public.is_admin()));
GRANT SELECT ON public.tickets TO authenticated;
ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tickets_local_read ON public.tickets;
-- Ticket holders, the event's organizer and admins read tickets (as production's select policies allow).
CREATE POLICY tickets_local_read ON public.tickets FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.is_admin()
  OR EXISTS (SELECT 1 FROM public.events e WHERE e.id = event_id AND e.organizer_id = auth.uid()));
INSERT INTO public.users (id, role, is_organizer, full_name, email) VALUES
  ('$ORG', 'user', true, 'Org One', 'org@example.test'), ('$ORG2', 'user', true, 'Org Two', 'org2@example.test'),
  ('$ADMIN_A', 'admin', false, 'Admin A', 'aa@example.test'), ('$ADMIN_B', 'admin', false, 'Admin B', 'ab@example.test'),
  ('$SUB', 'sub-admin', false, 'Sub', 's@example.test'),
  ('$B1', 'user', false, 'Buyer One', 'b1@example.test'), ('$B2', 'user', false, 'Buyer Two', 'b2@example.test'),
  ('$B3', 'user', false, 'Buyer Three', 'b3@example.test'), ('$B4', 'user', false, 'Buyer Four', 'b4@example.test'),
  ('$OTHER', 'user', false, 'Other', 'o@example.test');
INSERT INTO public.events (id, organizer_id, title, event_date, status, ticket_types) VALUES
  ('$EV',       '$ORG',  'Lagos Jazz Night', now() + interval '20 days', 'live', '[{"name": "Regular", "price": 10000}]'),
  ('$EV_EMPTY', '$ORG',  'Empty draft',      now() + interval '20 days', 'live', '[{"name": "Regular", "price": 10000}]'),
  ('$EV_REJ',   '$ORG',  'Comedy Evening',   now() + interval '20 days', 'live', '[{"name": "Regular", "price": 5000}]'),
  ('$EV_OTHER', '$ORG2', 'Other organizer',  now() + interval '20 days', 'live', '[{"name": "Regular", "price": 5000}]'),
  ('$EV_RACE',  '$ORG',  'Race night',       now() + interval '20 days', 'live', '[{"name": "Regular", "price": 5000}]');
INSERT INTO public.user_wallets (user_id, balance_kobo) VALUES ('$B2', 5000000);
SQL



echo "== Migrations 0218 + 0219, and the ticket purchase / QR / check-in / transfer functions (verbatim repo copies) =="
expect_ok "0218 applies" "$(cat "$MIG/0218_event_cancellation_workflow.sql")"
expect_ok "0219 applies" "$(cat "$MIG/0219_event_cancellation_safety_fixes.sql")"
"${PSQL[@]}" -q -f "$SCRIPT_DIR/schema-ticket-integrity.sql" >/dev/null
"${PSQL[@]}" -q <<SQL
DO \$r\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'project_admin') THEN CREATE ROLE project_admin; END IF; END \$r\$;
GRANT USAGE ON SCHEMA public TO project_admin;
-- The repository's grants on these functions, exactly: 0011_grants.sql, then
-- 0104 (no anon check-in) and 0133 (no anon QR signing).
REVOKE ALL ON FUNCTION public.purchase_ticket(uuid,text,jsonb,text,text), public.purchase_ticket_with_tokens(uuid,text,jsonb,text,text),
  public.generate_ticket_token(uuid), public.verify_entry_pass(text,uuid,text,text), public.manual_check_in(uuid,uuid,text,text)
  FROM PUBLIC, anon, authenticated, project_admin;
GRANT EXECUTE ON FUNCTION public.purchase_ticket(uuid,text,jsonb,text,text), public.purchase_ticket_with_tokens(uuid,text,jsonb,text,text)
  TO anon, authenticated, project_admin;
GRANT EXECUTE ON FUNCTION public.generate_ticket_token(uuid), public.verify_entry_pass(text,uuid,text,text), public.manual_check_in(uuid,uuid,text,text)
  TO authenticated, project_admin;
-- Transfer grants, exactly as 0040 / 0043.
REVOKE ALL ON FUNCTION public.initiate_ticket_transfer(uuid,text), public.accept_ticket_transfer(uuid), public.initiate_transfer_fee_payment(uuid),
  public.confirm_transfer_fee_payment(text,bigint) FROM PUBLIC, anon, authenticated, project_admin;
GRANT EXECUTE ON FUNCTION public.initiate_ticket_transfer(uuid,text), public.accept_ticket_transfer(uuid), public.initiate_transfer_fee_payment(uuid)
  TO authenticated, project_admin;
GRANT EXECUTE ON FUNCTION public.confirm_transfer_fee_payment(text,bigint) TO project_admin;
REVOKE ALL ON FUNCTION public.compute_transfer_fee_kobo(numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_transfer_fee_kobo(numeric) TO authenticated, project_admin;
GRANT EXECUTE ON FUNCTION public.request_event_cancellation(uuid,text), public.admin_decide_event_cancellation(uuid,boolean,text) TO authenticated;
GRANT SELECT ON public.scan_log TO authenticated;
-- Test data: an event with a free tier and two paid tiers; a small free event
-- for the inventory race; a one-seat paid event for the wallet rollback.
INSERT INTO public.events (id, organizer_id, title, event_date, status, ticket_types, ticket_goal) VALUES
  ('00000000-0000-0000-0000-0000000c1e01', '$ORG', 'Integrity night', now() + interval '20 days', 'live',
   '[{"name": "Free", "price": 0}, {"name": "VIP", "price": 25000}, {"name": "Regular", "price": 10000}]', 200),
  ('00000000-0000-0000-0000-0000000c1e02', '$ORG', 'Last seat', now() + interval '20 days', 'live',
   '[{"name": "Free", "price": 0}]', 3),
  ('00000000-0000-0000-0000-0000000c1e03', '$ORG', 'One seat', now() + interval '20 days', 'live',
   '[{"name": "Regular", "price": 10000}]', 1);
INSERT INTO public.promo_codes (code, discount_percentage) VALUES ('ALLFREE', 100), ('HALF', 50);
SQL
EVI="00000000-0000-0000-0000-0000000c1e01"; EVS="00000000-0000-0000-0000-0000000c1e02"; EV1="00000000-0000-0000-0000-0000000c1e03"
tok() { val "$(as "$1" "SELECT public.generate_ticket_token('$2');")"; }                       # tok <owner> <ticket>
tok_or_none() { val "$(as "$1" "SELECT COALESCE(public.generate_ticket_token('$2'), 'none');")"; }
scan_by() { val "$(as "$1" "SELECT (r->>'ok') || '/' || COALESCE(r->>'reason', '') FROM (SELECT public.verify_entry_pass('$2', '$1') AS r) q;")"; }
manual_by() { val "$(as "$1" "SELECT (r->>'ok') || '/' || COALESCE(r->>'reason', '') FROM (SELECT public.manual_check_in('$2', '$1') AS r) q;")"; }
scan() { scan_by "$ORG" "$1"; }
manual() { manual_by "$ORG" "$1"; }
state() { val "SELECT status || '/' || payment_status FROM public.tickets WHERE id = '$1';"; }
direct_buy() {  # direct_buy <user> <event> <tier> <ref> [promo] -> ticket ids, or the error
  local out; out=$(val "$(as "$1" "SELECT array_to_string(public.purchase_ticket('$2', '$3', '[{\"name\": \"Direct\"}]'::jsonb, '$4', ${5:-NULL}), ' ');")")
  # On an error psql still prints the SET lines, so only a uuid list counts as success.
  if [[ "$out" =~ ^[0-9a-f-]{36}( [0-9a-f-]{36})*$ ]]; then echo "$out"; else echo "error:$(grep -m1 'ERROR' "$ERR")"; fi
}
# A server-side signature over a payload of our choosing (the local test
# secret): used only to build an EXPIRED pass and a wrong-secret pass.
forge() {  # forge <ticket> <expiresAt> [secret]
  val "SELECT seg || '.' || encode(extensions.hmac(seg, COALESCE(${3:-NULL}, (SELECT value FROM private.app_secrets WHERE key = 'ticket_hmac_v2')), 'sha256'), 'hex')
         FROM (SELECT rtrim(translate(replace(encode(convert_to(jsonb_build_object('ticketId', id::text, 'eventId', event_id::text,
                'purchaserId', user_id::text, 'issuedAt', '2020-01-01T00:00:00Z', 'expiresAt', '$2', 'nonce', 'aa', 'version', '2')::text,
                'UTF8'), 'base64'), chr(10), ''), '+/', '-_'), '=') AS seg FROM public.tickets WHERE id = '$1') s;"
}
FUNCS="'public.purchase_ticket(uuid,text,jsonb,text,text)'::regprocedure, 'public.purchase_ticket_with_tokens(uuid,text,jsonb,text,text)'::regprocedure,
       'public.generate_ticket_token(uuid)'::regprocedure, 'public.verify_entry_pass(text,uuid,text,text)'::regprocedure,
       'public.manual_check_in(uuid,uuid,text,text)'::regprocedure"
PATCHED="('purchase_ticket', 'generate_ticket_token', 'verify_entry_pass', 'manual_check_in')"
body_hash() { val "SELECT md5(string_agg(proname || ':' || prosrc, '|' ORDER BY proname)) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN $PATCHED;"; }
marked() { val "SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN $PATCHED AND prosrc LIKE '%[0220]%';"; }
# Owner, SECURITY DEFINER, proconfig (search_path), volatility and the full
# ACL (grantee:privilege, PUBLIC spelled out) of the five functions, from pg_proc.
attrs() {
  val "SELECT string_agg(sig || ' owner=' || owner || ' secdef=' || secdef || ' config=' || cfg || ' acl=' || acl, ' ; ' ORDER BY sig) FROM (
         SELECT p.oid::regprocedure::text AS sig, pg_get_userbyid(p.proowner) AS owner, p.prosecdef::text AS secdef,
                COALESCE(array_to_string(p.proconfig, ','), '') || ' vol=' || p.provolatile::text AS cfg,
                COALESCE((SELECT string_agg(g, ',' ORDER BY g) FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
                          || ':' || a.privilege_type AS g FROM aclexplode(p.proacl) a) x), 'DEFAULT') AS acl
           FROM pg_proc p WHERE p.oid IN ($FUNCS)) s;"
}
can_exec() { val "SELECT string_agg(r || '=' || has_function_privilege(r, '$1', 'EXECUTE')::text, ' ' ORDER BY r) FROM unnest(ARRAY['anon', 'authenticated', 'project_admin']) r;"; }
public_exec() { val "SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = '$1'::regprocedure AND a.grantee = 0)::text;"; }
section_mechanics() { [ "$WITHOUT_0220" = 0 ]; }

echo "== Fidelity: every function the harness runs is the repository's latest definition =="
# The two transfer-fee payment functions are this harness's pre-0233 copies:
# 0233 (transfer-fee payment attempts) replaced them later and has its own
# suite (run-transfer-fee-attempts-verification.sh), so they are compared,
# byte for byte, with their latest definition before 0233.
if python3 -I "$SCRIPT_DIR/check-verbatim-functions.py" --before 0233 "$REPO_ROOT" "$SCRIPT_DIR/schema-ticket-integrity.sql" \
     initiate_transfer_fee_payment confirm_transfer_fee_payment >"$OUT" 2>&1; then
  pass "schema-ticket-integrity.sql: the two transfer-fee payment functions are byte-identical to their latest pre-0233 definition"
else
  fail "schema-ticket-integrity.sql: a transfer-fee payment function differs from its pre-0233 migration"; cat "$OUT" >&2
fi
for pair in "schema-ticket-integrity.sql:log_scan_attempt door_stats scan_reason_to_result is_event_door_manager generate_ticket_token purchase_ticket purchase_ticket_with_tokens verify_entry_pass manual_check_in protect_ticket_ownership_column compute_transfer_fee_kobo initiate_ticket_transfer accept_ticket_transfer" \
            "live-money-functions.sql:create_pending_purchase finalize_pending_purchase confirm_ticket_payment confirm_ticket_payment_via_wallet refund_ticket finalize_ticket_refund" \
            "schema-event-cancellation.sql:admin_revert_stuck_refund fail_ticket_refund attach_ticket_refund_id"; do
  file="${pair%%:*}"; names="${pair#*:}"
  # shellcheck disable=SC2086
  if python3 -I "$SCRIPT_DIR/check-verbatim-functions.py" "$REPO_ROOT" "$SCRIPT_DIR/$file" $names >"$OUT" 2>&1; then
    pass "$file: $(wc -l <"$OUT" | tr -d ' ') functions are byte-identical to their latest migration"
  else
    fail "$file: a function differs from its migration"; cat "$OUT" >&2
  fi
done


echo "== 0220 (prerequisite), then 0273 =="
M0273="${MIGRATION_0273:-$MIG/0273_checkin_event_binding.sql}"
expect_error "0273 refuses to run before 0220" "0220 is not applied" "$(cat "$M0273")"
# Before 0220 a paid tier could be bought directly without paying (OEL-01):
# such a ticket exists in production history, so keep one for the checks below.
UNPAID=$(direct_buy "$B4" "$EVI" VIP UNPAID-0273)
expect_ok "0220 applies" "$(cat "$MIG/0220_ticket_payment_integrity.sql")"
H_0220=$(body_hash); ATTRS_0220=$(attrs)
expect_ok "0273 applies" "$(cat "$M0273")"
expect_ok "0273 is idempotent (second run)" "$(cat "$M0273")"
expect_value "0273 changes no existing check-in function body" "$(body_hash)" "$H_0220"
expect_value "... nor their owner, SECURITY DEFINER, search_path or grants" "$(attrs)" "$ATTRS_0220"
for f in 'public.verify_entry_pass_at_event(uuid,text,text,text)' 'public.manual_check_in_at_event(uuid,uuid,text,text)'; do
  expect_value "$f: authenticated may call it; anon and PUBLIC may not" "$(can_exec "$f" | sed 's/ project_admin=[a-z]*//')/$(public_exec "$f")" "anon=false authenticated=true/false"
  expect_value "$f: SECURITY DEFINER, search_path ''" "$(val "SELECT (prosecdef AND proconfig = ARRAY['search_path=\"\"'])::text FROM pg_proc WHERE oid = '$f'::regprocedure;")" "true"
done
expect_value "the details helper is not callable by clients" "$(can_exec 'public.checkin_add_ticket_details(jsonb,uuid)' | sed 's/ project_admin=[a-z]*//')" "anon=false authenticated=false"

# Tickets: TA for Integrity night (EVI) and TB for Lagos Jazz Night (EV), both
# organizer ORG; TC for ORG2's event. All paid through the real Paystack path.
TA=$(tickets_of "$(buy "$B1" "$EVI" 1)"); TB=$(tickets_of "$(buy "$B2" "$EV" 1)"); TC=$(tickets_of "$(buy "$B3" "$EV_OTHER" 1)")
TB2=$(tickets_of "$(buy "$B1" "$EV" 1)"); TR=$(tickets_of "$(buy "$B4" "$EVI" 1)")
TA_TOK=$(tok "$B1" "$TA"); TB_TOK=$(tok "$B2" "$TB"); TR_TOK=$(tok "$B4" "$TR")
expect_value "test tickets are paid and active" "$(state "$TA") $(state "$TB") $(state "$TC")" "active/paid active/paid active/paid"
at() { val "$(as "$1" "SELECT (r->>'ok') || '/' || COALESCE(r->>'reason', '') FROM (SELECT public.verify_entry_pass_at_event('$2', '$3', 'dev-T', 'Gate 1') AS r) q;")"; }
mat() { val "$(as "$1" "SELECT (r->>'ok') || '/' || COALESCE(r->>'reason', '') FROM (SELECT public.manual_check_in_at_event('$2', '$3', 'dev-T', 'Gate 1') AS r) q;")"; }
checked() { val "SELECT checked_in::text FROM public.tickets WHERE id = '$1';"; }
reset_ci() { "${PSQL[@]}" -q -c "UPDATE public.tickets SET checked_in = false, checked_in_at = NULL, scanner_id = NULL WHERE id = '$1'; DELETE FROM public.checkins WHERE ticket_id = '$1';"; }

echo "== Reproduction: the existing functions cannot be told the door's event =="
expect_value "at Integrity night's door, the existing QR call checks in a Lagos Jazz Night ticket" "$(scan "$TB_TOK")" "true/"
expect_value "... and that ticket is now used up" "$(checked "$TB")" "true"
reset_ci "$TB"   # test setup: undo the reproduction check-in

echo "== 1. Another event's ticket is refused before anything is checked in =="
expect_value "QR: Lagos Jazz Night pass at Integrity night's door is refused (other_event)" "$(at "$ORG" "$EVI" "$TB_TOK")" "false/other_event"
expect_value "... the ticket is not checked in" "$(checked "$TB")" "false"
expect_value "... no check-in row" "$(val "SELECT count(*) FROM public.checkins WHERE ticket_id = '$TB';")" "0"
expect_value "... the refusal is in Integrity night's scan log, without the other ticket's id, with device and gate" \
  "$(val "SELECT result || '/' || reason || '/' || COALESCE(ticket_id::text, 'no-ticket') || '/' || device_id || '/' || gate_name || '/' || is_manual_override::text FROM public.scan_log WHERE event_id = '$EVI' AND reason = 'other_event' ORDER BY created_at DESC LIMIT 1;")" \
  "wrong_event/other_event/no-ticket/dev-T/Gate 1/false"
expect_value "... nothing about it is written to Lagos Jazz Night's log" "$(val "SELECT count(*) FROM public.scan_log WHERE event_id = '$EV' AND reason = 'other_event';")" "0"
expect_value "manual: the same ticket typed at Integrity night's door is refused" "$(mat "$ORG" "$EVI" "$TB")" "false/other_event"
expect_value "... not checked in; logged as manual" "$(checked "$TB")/$(val "SELECT is_manual_override::text FROM public.scan_log WHERE event_id = '$EVI' AND reason = 'other_event' ORDER BY created_at DESC LIMIT 1;")" "false/true"
expect_value "the door_stats duplicate/invalid counter of Integrity night counts the refusal" "$(val "$(as "$ORG" "SELECT (public.door_stats('$EVI')->>'invalid_attempts')::int >= 2;")")" "t"
expect_value "an admin at Integrity night's door is bound the same way" "$(at "$ADMIN_A" "$EVI" "$TB_TOK")" "false/other_event"
expect_value "another organizer's ticket at ORG's door: refused as another event" "$(mat "$ORG" "$EVI" "$TC")" "false/other_event"

echo "== 2. This event's tickets are admitted as before, with attribution =="
expect_value "QR: Integrity night pass at its own door checks in" "$(at "$ORG" "$EVI" "$TA_TOK")" "true/"
expect_value "... check-in row: scanner, device, gate, not manual" \
  "$(val "SELECT (scanned_by = '$ORG')::text || '/' || device_id || '/' || gate_name || '/' || is_manual_override::text FROM public.checkins WHERE ticket_id = '$TA';")" "true/dev-T/Gate 1/false"
expect_value "... ticket stamped with the scanner and a server time" "$(val "SELECT (scanner_id = '$ORG' AND checked_in_at > now() - interval '1 minute')::text FROM public.tickets WHERE id = '$TA';")" "true"
expect_value "manual: Lagos Jazz Night ticket at its own door checks in" "$(mat "$ORG" "$EV" "$TB")" "true/"

echo "== 3. Duplicates: refused, and now with the ticket's type and holder =="
expect_value "a second scan of the same pass is refused" "$(at "$ORG" "$EVI" "$TA_TOK")" "false/already_scanned"
expect_value "... the answer names the ticket type, holder, first scan time and scanner" \
  "$(val "$(as "$ORG" "SELECT (r->>'ticket_type') || '/' || (r->>'holder_name') || '/' || (r ? 'checked_in_at')::text || '/' || (r->>'scanner_id') FROM (SELECT public.verify_entry_pass_at_event('$EVI', '$TA_TOK') AS r) q;")")" \
  "Regular/Buyer One/true/$ORG"
expect_value "... still exactly one check-in row" "$(val "SELECT count(*) FROM public.checkins WHERE ticket_id = '$TA';")" "1"
expect_value "manual duplicate also refused" "$(mat "$ORG" "$EV" "$TB")" "false/already_scanned"
# Two doors scanning the same pass at the same moment.
for i in 1 2 3 4; do ( "${PSQL[@]}" -tA -c "$(as "$ORG" "SELECT public.verify_entry_pass_at_event('$EVI', '$TR_TOK')->>'ok';")" 2>/dev/null | tail -n1 >"$TMP/race.$i" ) & done; wait
expect_value "four simultaneous scans of one pass: exactly one admits" "$(cat "$TMP"/race.* | grep -c '^true$')" "1"
expect_value "... and one check-in row" "$(val "SELECT count(*) FROM public.checkins WHERE ticket_id = '$TR';")" "1"

echo "== 4. Every existing rule still applies =="
BAD=$(forge "$TB2" "2099-01-01T00:00:00Z" "'not-the-secret'")
expect_value "a pass with a bad signature at its event's door is refused by the signature check" "$(at "$ORG" "$EV" "$BAD")" "false/invalid_signature"
expect_value "... not checked in" "$(checked "$TB2")" "false"
expect_value "a bad-signature pass naming another event's ticket is refused, never admitted" "$(at "$ORG" "$EVI" "$BAD")" "false/other_event"
EXP=$(forge "$TB2" "2020-01-02T00:00:00Z")
expect_value "an expired pass is refused" "$(at "$ORG" "$EV" "$EXP")" "false/expired"
expect_value "an unreadable code is refused" "$(at "$ORG" "$EVI" "not-a-pass")" "false/unsigned_ticket"
expect_value "an unpaid paid-tier ticket is refused at its own door (0220)" "$(mat "$ORG" "$EVI" "$UNPAID")" "false/not_paid"
"${PSQL[@]}" -q -c "UPDATE public.tickets SET status = 'cancelled' WHERE id = '$TB2';"   # test data: a cancelled ticket
expect_value "a cancelled ticket is refused" "$(mat "$ORG" "$EV" "$TB2")" "false/not_active"
expect_value "an unknown ticket id is refused (not found)" "$(mat "$ORG" "$EVI" "00000000-0000-0000-0000-00000000dead")" "false/not_found"

echo "== 5. Who may open a door for an event =="
expect_error "another organizer cannot check in at ORG's event" "Not authorized to check in tickets for this event" "$(as "$ORG2" "SELECT public.verify_entry_pass_at_event('$EVI', '$TA_TOK');")"
expect_error "... nor by typed code" "Not authorized to check in tickets for this event" "$(as "$ORG2" "SELECT public.manual_check_in_at_event('$EVI', '$TA');")"
expect_error "an attendee cannot" "Not authorized to check in tickets for this event" "$(as "$B1" "SELECT public.manual_check_in_at_event('$EV', '$TB2');")"
expect_error "a missing event is refused" "Not authorized to check in tickets for this event" "$(as "$ORG" "SELECT public.manual_check_in_at_event(NULL, '$TB2');")"
expect_error "anon cannot call it" "permission denied for function verify_entry_pass_at_event" "SET ROLE anon; SELECT public.verify_entry_pass_at_event('$EVI', '$TA_TOK');"
"${PSQL[@]}" -q -c "UPDATE public.app_config SET disable_scanning = true;"   # test data: the platform switch
expect_error "with scanning switched off, even another event's ticket is not processed" "scanning_disabled" "$(as "$ORG" "SELECT public.verify_entry_pass_at_event('$EVI', '$TB_TOK');")"
expect_error "... nor a typed code" "scanning_disabled" "$(as "$ORG" "SELECT public.manual_check_in_at_event('$EVI', '$TA');")"
"${PSQL[@]}" -q -c "UPDATE public.app_config SET disable_scanning = false;"

echo "== 6. Undo =="
expect_error "undo_0273 refuses without confirmation" "undo_0273 refused" "$(cat "$REPO_ROOT/supabase/rollback/undo_0273.sql")"
expect_ok "undo_0273 applies" "SET vents.rollback_confirm = 'undo-0273'; $(cat "$REPO_ROOT/supabase/rollback/undo_0273.sql")"
expect_value "... the three functions are gone" "$(val "SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('verify_entry_pass_at_event', 'manual_check_in_at_event', 'checkin_add_ticket_details');")" "0"
expect_value "... the existing functions are untouched" "$(body_hash)/$(attrs)" "$H_0220/$ATTRS_0220"
expect_value "... and no check-in or scan row changed" "$(val "SELECT count(*) FROM public.checkins WHERE ticket_id IN ('$TA', '$TB', '$TR');")" "3"
expect_ok "0273 re-applies after undo" "$(cat "$M0273")"

echo
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES CHECK-IN EVENT BINDING (0273) CHECKS PASSED"; else echo "$FAILS CHECK(S) FAILED ($PASSES passed)"; exit 1; fi
