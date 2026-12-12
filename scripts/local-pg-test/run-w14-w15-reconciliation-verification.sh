#!/usr/bin/env bash
# Tests scripts/ops/w14-w15-reconciliation.sql (W14/W15, read-only wallet
# reconciliation) on a LOCAL throwaway database built with the money stack
# (0201, 0202, 0203, 0205-0212):
#   1. a reconciled organizer and customer wallet read RECONCILED;
#   2. two organizer gap shapes are reported with exact amounts (synthetic
#      ids and amounts; no production values): wallet holds more than its
#      ledger (-1,580,000 kobo) and ledger explains more than the wallet
#      (+70,000), with their unsourced credit / unlinked payout rows;
#   2b. watch_ids lists a named wallet even when it reconciles, and is
#      optional;
#   3. pending and on-hold mismatches, a sale credited twice;
#   4. customer wallet gap, ledger rows with no wallet, a deposit with no
#      initiating attempt;
#   5. 0206 markers PRESENT; 0215 transfer types ABSENT (not applied here);
#   6. output is masked (no full ids, no descriptions);
#   7. read-only: data fingerprint identical before/after, and a write
#      slipped into the script is refused by PostgreSQL.
#
# SAFETY: local PostgreSQL over its Unix socket only, in a database this
# script creates and always drops. Refuses hosted databases. No network.
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MIG="$REPO_ROOT/supabase/migrations"
CHECK="$REPO_ROOT/scripts/ops/w14-w15-reconciliation.sql"
DB_NAME="vents_local_pg_w14_w15_reconciliation"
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
PSQL=(pg -d "$DB_NAME")
server_check="$(pg -d postgres -tA -c "SELECT (inet_server_addr() IS NULL)::text || '/' || (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin'))::text;" | tail -n1)"
[ "$server_check" = "true/true" ] || die "connection is not a local, non-Supabase PostgreSQL server ($server_check)."
cleanup() { pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME;" >/dev/null 2>&1 || true; }
trap cleanup EXIT

PASSES=0; FAILS=0
pass() { echo "PASS: $1"; PASSES=$((PASSES+1)); }
fail() { echo "FAIL: $1" >&2; FAILS=$((FAILS+1)); }
run() { "${PSQL[@]}" -c "$1" 2>&1; }
expect_ok() { local out; out=$(run "$2"); if [[ "$out" != *ERROR* ]]; then pass "$1"; else fail "$1 ($(echo "$out" | grep ERROR | head -1))"; fi; }
has() { if grep -qF -- "$2" <<<"$OUT"; then pass "$1"; else fail "$1 (missing: $2)"; fi; }
hasnt() { if grep -qF -- "$2" <<<"$OUT"; then fail "$1 (found: $2)"; else pass "$1"; fi; }
line() { grep -F -- "$1" <<<"$OUT" | head -1; }

pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB_NAME;" -c "CREATE DATABASE $DB_NAME;"
# shellcheck source=lib-money-stack.sh
source "$SCRIPT_DIR/lib-money-stack.sh"
build_money_stack

# Fixture ids: all synthetic.
BIG="feed0001-0000-4000-8000-000000000001"   # wallet holds more than the ledger
ONE="feed0002-0000-4000-8000-000000000002"   # ledger explains more than the wallet
OK1="aaaa0001-0000-4000-8000-000000000003"   # reconciles
PND="aaaa0002-0000-4000-8000-000000000004"   # pending with no open request
HLD="aaaa0003-0000-4000-8000-000000000005"   # on-hold with no open hold
DUP="aaaa0004-0000-4000-8000-000000000006"   # one sale credited twice
C_OK="cccc0001-0000-4000-8000-000000000007"
C_GAP="cccc0002-0000-4000-8000-000000000008"
C_ORPH="cccc0003-0000-4000-8000-000000000009"
SALE="5a1e0001-0000-4000-8000-00000000000a"

expect_ok "fixture data loads" "
CREATE TABLE IF NOT EXISTS public.wallet_deposit_attempts (reference text PRIMARY KEY, user_id uuid NOT NULL, amount_kobo bigint NOT NULL CHECK (amount_kobo > 0), created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO public.organizer_wallets (organizer_id, balance_kobo, pending_kobo, on_hold_kobo, total_earned_kobo, total_withdrawn_kobo) VALUES
  ('$BIG', 19500000, 0, 0, 20000000, 60000),
  ('$ONE',  2440000, 0, 0,  2500000, 60000),
  ('$OK1',   500000, 0, 0,   500000, 0),
  ('$PND',        0, 7000, 0,  7000, 0),
  ('$HLD',        0, 0, 9000,  9000, 0),
  ('$DUP',    20000, 0, 0,    20000, 0);
INSERT INTO public.organizer_transactions (organizer_id, type, amount_kobo, description, ticket_sale_id, metadata) VALUES
  ('$BIG', 'credit', 17000000, 'PRIVATE-DESCRIPTION-MUST-NOT-PRINT', NULL, '{\"booking_id\":\"x\"}'),
  ('$BIG', 'credit', 1000000, 'Admin test credit', NULL, NULL),
  ('$BIG', 'payout', 40000, 'p1', NULL, NULL),
  ('$BIG', 'payout', 40000, 'p2', NULL, NULL),
  ('$ONE', 'credit', 2500000, 'sales', NULL, '{\"order_id\":\"y\"}'),
  ('$ONE', 'credit', 70000, 'phantom', NULL, NULL),
  ('$ONE', 'payout', 60000, 'p', NULL, NULL),
  ('$OK1', 'credit', 500000, 'sale', NULL, '{\"order_id\":\"z\"}'),
  ('$PND', 'credit', 7000, 'sale', NULL, '{\"order_id\":\"z\"}'),
  ('$HLD', 'credit', 9000, 'sale', NULL, '{\"order_id\":\"z\"}'),
  ('$DUP', 'credit', 10000, 'sale', '$SALE', NULL),
  ('$DUP', 'credit', 10000, 'sale', '$SALE', NULL);
INSERT INTO public.user_wallets (user_id, balance_kobo) VALUES ('$C_OK', 2500), ('$C_GAP', 5000);
INSERT INTO public.wallet_deposit_attempts (reference, user_id, amount_kobo) VALUES ('wdep_ok', '$C_OK', 3000);
INSERT INTO public.user_wallet_transactions (user_id, type, amount_kobo, reference_id) VALUES
  ('$C_OK', 'deposit', 3000, 'wdep_ok'), ('$C_OK', 'spend', 1000, 'tkt_1'), ('$C_OK', 'refund', 500, 'tkt_1'),
  ('$C_GAP', 'deposit', 3000, 'wdep_missing_attempt'),
  ('$C_ORPH', 'refund', 700, 'tkt_2');
"

fingerprint() {
  "${PSQL[@]}" -tA -c "SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
     SELECT 'w'||row(w.*)::text x FROM public.organizer_wallets w UNION ALL
     SELECT 't'||row(t.*)::text FROM public.organizer_transactions t UNION ALL
     SELECT 'u'||row(u.*)::text FROM public.user_wallets u UNION ALL
     SELECT 'l'||row(l.*)::text FROM public.user_wallet_transactions l) s;" | tail -n1
}
BEFORE=$(fingerprint)
OUT=$("${PSQL[@]}" -tA -F ' | ' -f "$CHECK" 2>&1)
AFTER=$(fingerprint)
if grep -q ERROR <<<"$OUT"; then fail "script runs without error ($(grep ERROR <<<"$OUT" | head -1))"; else pass "script runs without error"; fi

# 1. reconciled wallets
has  "W14 summary counts 6 wallets, 1 reconciled" "w14_summary | organizer wallets | DISCREPANCIES | wallets=6 reconcile=2 mismatched=4 sum_ledger_gap_kobo=-1510000 sum_pending_gap_kobo=7000 sum_hold_gap_kobo=9000"
hasnt "a reconciled organizer wallet is not listed" "w14_wallet | aaaa0001"
has  "W15 summary counts 2 wallets, 1 reconciled, gap -2000" "w15_summary | customer wallets | DISCREPANCIES | wallets=2 reconcile=1 mismatched=1 sum_gap_kobo=-2000"
hasnt "a reconciled customer wallet is not listed" "w15_wallet | cccc0001"

# 2. the two gap shapes, exact
has  "wallet holds 1,580,000 kobo more than its ledger" "w14_wallet | feed0001 | ledger_does_not_match_balance | balance=19500000 pending=0 on_hold=0 ledger_net=17920000 ledger_gap=-1580000"
has  "... earned counter above ledger credits is reported" "earned_counter=20000000 ledger_earning_credits=18000000 earned_minus_credits=2000000"
has  "... the unsourced credit is listed by masked id" "CREDIT_NO_SOURCE | type=credit amount=1000000"
has  "... payout rows with no request are listed" "PAYOUT_NO_REQUEST | type=payout amount=40000"
has  "ledger explains 70,000 kobo more than the wallet" "w14_wallet | feed0002 | ledger_does_not_match_balance | balance=2440000 pending=0 on_hold=0 ledger_net=2510000 ledger_gap=70000"
has  "... its unsourced credit is listed" "CREDIT_NO_SOURCE | type=credit amount=70000"
hasnt "a credit with a source in metadata is not flagged" "CREDIT_NO_SOURCE | type=credit amount=17000000"

# 2b. watch_ids: a named wallet is listed even when it reconciles
WOUT=$("${PSQL[@]}" -tA -F ' | ' -v watch_ids=aaaa0001,feed0002 -f "$CHECK" 2>&1)
if grep -q ERROR <<<"$WOUT"; then fail "script runs with watch_ids ($(grep ERROR <<<"$WOUT" | head -1))"; else pass "script runs with watch_ids"; fi
if grep -qF "w14_wallet | aaaa0001 | RECONCILED" <<<"$WOUT"; then pass "watch_ids lists a reconciled wallet"; else fail "watch_ids did not list the reconciled wallet"; fi
if ! grep -qE "IN \('[0-9a-f]{8}'" "$CHECK"; then pass "no hardcoded wallet-id prefix list in the script"; else fail "the script hardcodes wallet-id prefixes"; fi

# 3. other organizer checks
has  "pending without an open request" "w14_wallet | aaaa0002 | pending_does_not_match_open_requests"
has  "on-hold without an open hold" "w14_wallet | aaaa0003 | on_hold_does_not_match_holds"
has  "a sale credited twice" "SALE_CREDITED_TWICE | credit_rows=2 total=20000"
has  "... a duplicate applied to wallet AND ledger still reconciles, so the wallet is listed by the duplicate check" "w14_wallet | aaaa0004 | RECONCILED"

# 4. customer checks
has  "customer wallet holds more than its ledger" "w15_wallet | cccc0002 | BALANCE_MORE_THAN_LEDGER | balance=5000 ledger_net=3000 gap=-2000"
has  "ledger rows with no wallet row" "w15_row | cccc0003 | LEDGER_WITHOUT_WALLET | rows=1 net=700"
has  "deposit with no initiating attempt" "DEPOSIT_WITHOUT_ATTEMPT | amount=3000"
hasnt "a deposit with its attempt is not flagged" "w15_row | cccc0001"

# 5. markers
has  "0206 adjustment record PRESENT" "marker | earnings_adjustments | PRESENT"
has  "0206 executor PRESENT" "marker | execute_earnings_adjustment | PRESENT"
has  "0206 wired into the approver" "marker | approve_admin_action wires earnings_adjustment | PRESENT"
has  "0206 ledger types PRESENT" "marker | organizer ledger adjustment types | PRESENT"
has  "0215 transfer types ABSENT here" "marker | customer ledger transfer types | ABSENT"
has  "no customer adjustment mechanism" "marker | customer wallet adjustment mechanism | ABSENT"

# 6. masking
hasnt "no full organizer id in the output" "$BIG"
hasnt "no full customer id in the output" "$C_GAP"
hasnt "no ledger description in the output" "PRIVATE-DESCRIPTION-MUST-NOT-PRINT"
hasnt "no payment reference in the output" "wdep_missing_attempt"

# 7. read-only
if [ "$BEFORE" = "$AFTER" ]; then pass "data fingerprint unchanged by the script"; else fail "data changed ($BEFORE -> $AFTER)"; fi
grep -q '^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;$' "$CHECK" && grep -q '^ROLLBACK;$' "$CHECK" \
  && pass "script opens a READ ONLY transaction and rolls back" || fail "script is not wrapped READ ONLY ... ROLLBACK"
TAMPERED=$(sed "s|^ROLLBACK;|UPDATE public.user_wallets SET balance_kobo = 0;\nROLLBACK;|" "$CHECK")
TOUT=$("${PSQL[@]}" -f - <<<"$TAMPERED" 2>&1)
if grep -q "cannot execute UPDATE in a read-only transaction" <<<"$TOUT"; then pass "a write slipped into the script is refused"; else fail "tampered write was not refused"; fi
[ "$(fingerprint)" = "$BEFORE" ] && pass "data unchanged after the tampered run" || fail "data changed after the tampered run"

echo
if [ "$FAILS" -eq 0 ]; then echo "ALL $PASSES W14/W15 RECONCILIATION CHECKS PASSED"; else echo "$FAILS FAILED, $PASSES passed"; exit 1; fi
