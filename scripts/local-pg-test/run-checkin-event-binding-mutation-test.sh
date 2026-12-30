#!/usr/bin/env bash
# Deliberate breakage for 0273: each mutant removes one protection from a
# copy of the migration; the verification suite must FAIL against every one,
# and PASS against the real file. Local PostgreSQL only (see the suite).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SRC="$REPO_ROOT/supabase/migrations/0273_checkin_event_binding.sql"
SUITE="$SCRIPT_DIR/run-checkin-event-binding-verification.sh"
WORK=$(mktemp -d); chmod 755 "$WORK"; trap 'rm -rf "$WORK"' EXIT
mutate() {  # mutate <name> <python replace: old> <new>
  python3 -I - "$SRC" "$WORK/$1.sql" "$2" "$3" <<'PY'
import sys
src, dst, old, new = sys.argv[1:5]
s = open(src).read()
n = s.count(old)
if n < 1: sys.exit(f"anchor not found: {old!r}")
open(dst, 'w').write(s.replace(old, new))
PY
  chmod 644 "$WORK/$1.sql"
}
mutate no_event_check  "IF FOUND AND v_event IS DISTINCT FROM p_event_id THEN" "IF false THEN"
mutate no_door_auth    "IF p_event_id IS NULL OR NOT public.is_event_door_manager(p_event_id) THEN" "IF false THEN"
mutate logs_ticket_id  "PERFORM public.log_scan_attempt(p_event_id, NULL, v_actor, 'wrong_event'" "PERFORM public.log_scan_attempt(p_event_id, v_ticket_id, v_actor, 'wrong_event'"
mutate no_switch       "  IF (SELECT disable_scanning FROM public.app_config LIMIT 1) THEN
    RAISE EXCEPTION 'scanning_disabled';
  END IF;

  -- Routing" "  -- Routing"
mutate anon_grant      "REVOKE ALL ON FUNCTION public.verify_entry_pass_at_event(uuid, text, text, text) FROM PUBLIC, anon;" "GRANT EXECUTE ON FUNCTION public.verify_entry_pass_at_event(uuid, text, text, text) TO anon;"
mutate no_details      "WHEN p_result->>'reason' = 'already_scanned' AND p_ticket_id IS NOT NULL THEN" "WHEN false THEN"
fails=0
if bash "$SUITE" >"$WORK/real.log" 2>&1; then echo "PASS: the real 0273 passes the suite"; else echo "FAIL: the real 0273 fails the suite"; tail -5 "$WORK/real.log"; fails=1; fi
for m in no_event_check no_door_auth logs_ticket_id no_switch anon_grant no_details; do
  if MIGRATION_0273="$WORK/$m.sql" bash "$SUITE" >"$WORK/$m.log" 2>&1; then
    echo "FAIL: mutant $m SURVIVED"; fails=1
  else
    echo "PASS: mutant $m killed ($(grep -c '^FAIL' "$WORK/$m.log") check(s) failed)"
  fi
done
[ "$fails" -eq 0 ] && echo "ALL 0273 MUTANTS KILLED" || { echo "MUTATION TEST FAILED"; exit 1; }
