#!/usr/bin/env python3
"""Generate scripts/ops/batch2-state-check.sql (Batch 2A, read-only).

Every expected function fingerprint is computed here from the repository's
own migration files (md5 of the function body exactly as PostgreSQL stores
it in pg_proc.prosrc), so the production check compares live bodies with
the repository, never with values typed by hand.

Usage: python3 scripts/ops/gen-batch2-state-check.py > scripts/ops/batch2-state-check.sql
The local test (scripts/local-pg-test/run-batch2-state-check-verification.sh)
regenerates it and fails if the committed file differs.
"""
import hashlib
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MIG = os.path.join(ROOT, "supabase", "migrations")

# Migrations whose production state Batch 2 needs (AZ-01 remainder, AZ-02,
# AZ-04/07, AZ-11, AZ-12, AZ-13, AZ-35 and the 2C/2D candidates).
SCOPE = [n for n in range(180, 200) if n != 192] + [214, 215, 216, 217, 221, 222, 223, 224, 225,
                                                    227, 228, 229, 230, 231, 232, 235, 236, 237]

FUNC_RE = re.compile(
    r"CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?\"?([a-z_0-9]+)\"?\s*\(", re.I)
AS_RE = re.compile(r"\bAS\s+\$([A-Za-z_0-9]*)\$", re.I)


def files():
    out = []
    for f in sorted(os.listdir(MIG)):
        m = re.match(r"^(\d{4})_.*\.sql$", f)
        if m:
            out.append((int(m.group(1)), f))
    return out


def bodies(text):
    """Yield (function name, body) for every CREATE FUNCTION in text."""
    for m in FUNC_RE.finditer(text):
        name = m.group(1).lower()
        if name == "pg_temp":
            continue
        a = AS_RE.search(text, m.end())
        if not a:
            continue
        # The AS must belong to this CREATE (no other CREATE in between).
        nxt = FUNC_RE.search(text, m.end())
        if nxt and nxt.start() < a.start():
            continue
        tag = "$" + a.group(1) + "$"
        start = a.end()
        end = text.find(tag, start)
        if end < 0:
            continue
        yield name, text[start:end]


def main():
    all_files = files()
    in_scope = {n for n in SCOPE}
    targets = set()
    for n, f in all_files:
        if n in in_scope:
            for name, _ in bodies(open(os.path.join(MIG, f), encoding="utf-8").read()):
                targets.add(name)
    # Functions in-scope migrations patch in place (markers) or read.
    targets |= {"approve_admin_action", "request_admin_action", "set_signup_role", "handle_new_user",
                "resolve_username_to_email", "get_account_status", "boost_event_vc",
                "purchase_ticket", "create_pending_purchase", "finalize_pending_purchase",
                "confirm_ticket_payment", "confirm_ticket_payment_via_wallet",
                "get_event_ticket_type_availability", "admin_reject_organizer_payout",
                "admin_cancel_processing_payout", "is_root"}
    rows = []
    for n, f in all_files:
        text = open(os.path.join(MIG, f), encoding="utf-8").read()
        for name, body in bodies(text):
            if name in targets:
                md5 = hashlib.md5(body.replace("\r", "").encode("utf-8")).hexdigest()
                rows.append((name, md5, "%04d" % n))
    rows = sorted(set(rows))
    w = sys.stdout.write
    w(HEADER)
    w("WITH repo(fn, md5, mig) AS (VALUES\n")
    w(",\n".join("  ('%s', '%s', '%s')" % r for r in rows))
    w("\n),\n")
    w("targets(fn) AS (VALUES\n")
    w(",\n".join("  ('%s')" % t for t in sorted(targets)))
    w("\n),\n")
    w(BODY)


HEADER = """-- Batch 2A production state check. READ ONLY. GENERATED -- do not edit by
-- hand: python3 scripts/ops/gen-batch2-state-check.py > scripts/ops/batch2-state-check.sql
--
-- Reports, in one table (section, item, status, detail):
--   history      migration-history rows for the in-scope migrations
--   marker       one structural marker per in-scope migration: PRESENT / ABSENT
--   tag          which functions carry each in-place patch tag [0NNN]
--   fingerprint  every overload of each relevant function: md5 of its live
--                body and the repository migration(s) whose body is
--                byte-identical (or "no repository match")
--   signup       the sign-up pause: current value, app_config.updated_at /
--                updated_by (the LAST change of any app_config column), and
--                every admin_logs entry for the disable_signups field
--                (time, admin id, role, old -> new, reason). AZ-50.
--   staff        ids of staff accounts (root, admin, sub-admin) that have
--                organizer access (is_organizer). AZ-44.
--   pg_cron      availability and installed version.
-- Reads catalog metadata, app_config, the sign-up rows of admin_logs, and
-- the id/role of staff users. No names, emails, phone numbers or payment
-- data. Never writes: READ ONLY transaction, rolled back, with timeouts.
-- Tested locally: scripts/local-pg-test/run-batch2-state-check-verification.sh
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';
"""

BODY = r"""fn AS (
  SELECT p.proname::text AS fn, p.oid::regprocedure::text AS sig, md5(replace(p.prosrc, E'\r', '')) AS md5, p.prosrc
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
),
approve AS (SELECT COALESCE((SELECT prosrc FROM fn WHERE sig = 'approve_admin_action(uuid)'), '') AS src),
pol AS (SELECT schemaname, tablename, policyname, COALESCE(qual, '') || ' ' || COALESCE(with_check, '') AS expr FROM pg_policies),
col AS (SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'),
trg AS (SELECT tgname FROM pg_trigger WHERE NOT tgisinternal),
marker(mig, ok, what) AS (VALUES
  ('0181', EXISTS (SELECT 1 FROM pol WHERE tablename = 'event_promotions' AND policyname = 'select_event_promotions')
           AND to_regprocedure('public.get_public_event_promotion_badges()') IS NOT NULL
           OR EXISTS (SELECT 1 FROM fn WHERE fn = 'get_public_event_promotion_badges'),
           'policy select_event_promotions + get_public_event_promotion_badges'),
  ('0182', EXISTS (SELECT 1 FROM col WHERE table_name = 'events' AND column_name = 'admin_trending')
           AND EXISTS (SELECT 1 FROM trg WHERE tgname = 'trg_protect_event_promotion_columns'),
           'events.admin_trending + trg_protect_event_promotion_columns'),
  ('0183', position('set_service_provider_capability' IN (SELECT src FROM approve)) > 0, 'approve_admin_action has capability executors'),
  ('0184', to_regclass('public.vc_pool_ledger_vc_transaction_id_uniq') IS NOT NULL, 'index vc_pool_ledger_vc_transaction_id_uniq'),
  ('0185', position($m$r.payload->>'trending' NOT IN ('true', 'false')$m$ IN (SELECT src FROM approve)) > 0, 'approve_admin_action validates payload.trending'),
  ('0186', position($m$r.payload->>'featured' NOT IN ('true', 'false')$m$ IN (SELECT src FROM approve)) > 0, 'approve_admin_action validates payload.featured (0186 must never be applied as written)'),
  ('0189', to_regclass('public.announcement_groups') IS NOT NULL, 'table announcement_groups'),
  ('0190', EXISTS (SELECT 1 FROM trg WHERE tgname = 'trg_sync_announcement_group_membership'), 'trigger trg_sync_announcement_group_membership'),
  ('0191', EXISTS (SELECT 1 FROM fn WHERE fn = 'admin_send_announcement'), 'function admin_send_announcement'),
  ('0193', to_regclass('public.recruiters') IS NOT NULL, 'table recruiters'),
  ('0194', to_regclass('public.direct_messages') IS NOT NULL
           AND NOT has_table_privilege('authenticated', 'public.direct_messages', 'UPDATE')
           AND EXISTS (SELECT 1 FROM information_schema.column_privileges WHERE table_schema = 'public'
                        AND table_name = 'direct_messages' AND column_name = 'read_at'
                        AND grantee = 'authenticated' AND privilege_type = 'UPDATE'),
           'authenticated: no table UPDATE on direct_messages, column UPDATE on read_at'),
  ('0195', EXISTS (SELECT 1 FROM pol WHERE schemaname = 'storage' AND policyname = 'storage_objects_dm_select'), 'storage policy storage_objects_dm_select'),
  ('0196', EXISTS (SELECT 1 FROM fn WHERE fn = 'get_recruiter_invite_target'), 'function get_recruiter_invite_target'),
  ('0198', EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notifications_type_check'
                    AND position('announcement' IN pg_get_constraintdef(oid)) > 0), 'notifications_type_check allows announcement'),
  ('0199', EXISTS (SELECT 1 FROM pol WHERE schemaname = 'realtime' AND policyname = 'vents_private_topics_receive'), 'realtime policy vents_private_topics_receive'),
  ('0214', to_regclass('public.idx_org_withdraw_created_id') IS NOT NULL, 'index idx_org_withdraw_created_id'),
  ('0215', to_regclass('public.wallet_transfers') IS NOT NULL, 'table wallet_transfers'),
  ('0216', EXISTS (SELECT 1 FROM fn WHERE position('[0216]' IN prosrc) > 0), 'a function carries [0216]'),
  ('0217', EXISTS (SELECT 1 FROM fn WHERE fn = 'representative_monthly_rates_frozen'), 'function representative_monthly_rates_frozen'),
  ('0221', EXISTS (SELECT 1 FROM col WHERE table_name = 'events' AND column_name = 'show_attendance_count'), 'events.show_attendance_count'),
  ('0222', to_regclass('public.announcements') IS NOT NULL, 'table announcements'),
  ('0223', to_regclass('public.announcement_test_recipients') IS NOT NULL, 'table announcement_test_recipients'),
  ('0224', EXISTS (SELECT 1 FROM col WHERE table_name = 'events' AND column_name = 'sales_open_at'), 'events.sales_open_at'),
  ('0225', EXISTS (SELECT 1 FROM fn WHERE fn = 'event_promotion_block_reason'), 'function event_promotion_block_reason'),
  ('0227', EXISTS (SELECT 1 FROM fn WHERE fn = 'resolve_login_email'), 'function resolve_login_email'),
  ('0228', EXISTS (SELECT 1 FROM fn WHERE fn = 'resolve_login_email')
           AND to_regprocedure('public.resolve_username_to_email(text)') IS NOT NULL
           AND NOT has_function_privilege('anon', 'public.resolve_username_to_email(text)', 'EXECUTE'),
           'anon can no longer execute resolve_username_to_email'),
  ('0229', EXISTS (SELECT 1 FROM fn WHERE fn = 'ticket_tier_find')
           AND EXISTS (SELECT 1 FROM trg WHERE tgname = 'trg_events_ticket_tier_identity'), 'ticket_tier_find + trg_events_ticket_tier_identity'),
  ('0230', EXISTS (SELECT 1 FROM col WHERE table_name = 'pending_purchases' AND column_name = 'quoted_at')
           AND EXISTS (SELECT 1 FROM trg WHERE tgname = 'trg_pending_purchases_quote_immutable'), 'pending_purchases.quoted_at + trg_pending_purchases_quote_immutable'),
  ('0231', EXISTS (SELECT 1 FROM fn WHERE fn = 'events_ticket_tier_identity' AND position('[0231]' IN prosrc) > 0), 'events_ticket_tier_identity carries [0231]'),
  ('0232', EXISTS (SELECT 1 FROM fn WHERE fn = 'set_signup_role' AND position('[0232]' IN prosrc) > 0), 'set_signup_role carries [0232]'),
  ('0235', to_regprocedure('public.boost_event_vc(uuid)') IS NOT NULL
           AND NOT has_function_privilege('anon', 'public.boost_event_vc(uuid)', 'EXECUTE')
           AND NOT has_function_privilege('authenticated', 'public.boost_event_vc(uuid)', 'EXECUTE'),
           'boost_event_vc not executable by anon/authenticated'),
  ('0236', EXISTS (SELECT 1 FROM fn WHERE fn = 'user_holds_ticket_for_event')
           AND EXISTS (SELECT 1 FROM pol WHERE tablename = 'events' AND policyname = 'select_events'
                        AND position('user_holds_ticket_for_event' IN expr) > 0), 'select_events uses user_holds_ticket_for_event'),
  ('0237', EXISTS (SELECT 1 FROM fn WHERE fn = 'user_attended_organizer_event'), 'function user_attended_organizer_event')
),
tags AS (
  SELECT t.tag, string_agg(DISTINCT f.fn, ', ' ORDER BY f.fn) AS fns
    FROM (SELECT '[' || lpad(n::text, 4, '0') || ']' AS tag
            FROM unnest(ARRAY[214,216,217,221,224,225,227,229,230,231,232]) n) t
    LEFT JOIN fn f ON position(t.tag IN f.prosrc) > 0
   GROUP BY t.tag
),
fp AS (
  SELECT t.fn, f.sig, f.md5,
         (SELECT string_agg(r.mig, ',' ORDER BY r.mig) FROM repo r WHERE r.fn = t.fn AND r.md5 = f.md5) AS matches,
         (SELECT string_agg(DISTINCT m[1], ',') FROM regexp_matches(COALESCE(f.prosrc, ''), '\[(0\d{3})\]', 'g') m) AS tags
    FROM targets t LEFT JOIN fn f ON f.fn = t.fn
),
root AS (
  SELECT (regexp_match(COALESCE((SELECT prosrc FROM fn WHERE sig = 'is_root()'), ''),
          '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'))[1] AS id
),
hist AS (
  SELECT replace(replace(replace(replace(replace((xpath('/row/x/text()', x))[1]::text,
         '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&apos;', ''''), '&amp;', '&') AS v
    FROM unnest(xpath('/table/row', query_to_xml(
      CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL
           THEN 'SELECT NULL::text AS x WHERE false'
           ELSE $q$SELECT version || ' ' || COALESCE(name, '') AS x FROM supabase_migrations.schema_migrations
                    WHERE name ~ '^0(18[0-9]|19[0-9]|21[4-7]|22[1-5]|22[7-9]|23[0-2]|23[5-7])_' ORDER BY version$q$ END,
      false, false, ''))) x
),
signup AS (
  SELECT replace(replace(replace(replace(replace((xpath('/row/x/text()', x))[1]::text,
         '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&apos;', ''''), '&amp;', '&') AS v
    FROM unnest(xpath('/table/row', query_to_xml(
      CASE WHEN to_regclass('public.app_config') IS NULL THEN 'SELECT NULL::text AS x WHERE false'
           ELSE format($q$SELECT 'disable_signups=' || COALESCE(c.disable_signups::text, 'null')
                     || ' ; app_config last changed ' || COALESCE(to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS "UTC"'), 'unknown')
                     || ' by ' || COALESCE(c.updated_by::text, 'unknown')
                     || CASE WHEN c.updated_by IS NOT NULL AND c.updated_by::text = %L THEN ' (root)' ELSE '' END
                     || COALESCE(' role=' || (SELECT u.role FROM public.users u WHERE u.id = c.updated_by), '') AS x
                  FROM public.app_config c$q$, (SELECT id FROM root)) END,
      false, false, ''))) x
),
signup_log AS (
  SELECT replace(replace(replace(replace(replace((xpath('/row/x/text()', x))[1]::text,
         '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&apos;', ''''), '&amp;', '&') AS v
    FROM unnest(xpath('/table/row', query_to_xml(
      CASE WHEN to_regclass('public.admin_logs') IS NULL THEN 'SELECT NULL::text AS x WHERE false'
           ELSE format($q$SELECT to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS "UTC"')
                     || ' ; ' || l.action || ' ; admin ' || COALESCE(l.admin_id::text, 'none')
                     || CASE WHEN l.admin_id::text = %L THEN ' (root)' ELSE '' END
                     || ' ; actor_role ' || COALESCE(l.actor_role, '-')
                     || ' ; ' || COALESCE(l.details->>'old_value', '?') || ' -> ' || COALESCE(l.details->>'new_value', '?')
                     || COALESCE(' ; reason: ' || left(l.details->>'reason', 200), '') AS x
                  FROM public.admin_logs l
                 WHERE (l.details->>'field') = 'disable_signups'
                    OR (l.action <> 'app_config_update' AND l.details::text ILIKE '%%disable_signups%%')
                 ORDER BY l.created_at$q$, (SELECT id FROM root)) END,
      false, false, ''))) x
),
staff AS (
  SELECT replace(replace(replace(replace(replace((xpath('/row/x/text()', x))[1]::text,
         '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&apos;', ''''), '&amp;', '&') AS v
    FROM unnest(xpath('/table/row', query_to_xml(
      CASE WHEN to_regclass('public.users') IS NULL
                OR NOT EXISTS (SELECT 1 FROM col WHERE table_name = 'users' AND column_name = 'is_organizer')
           THEN 'SELECT NULL::text AS x WHERE false'
           ELSE format($q$SELECT u.id::text || ' ; role ' || COALESCE(u.role, '-')
                     || CASE WHEN u.id::text = %L THEN ' (root)' ELSE '' END AS x
                  FROM public.users u
                 WHERE u.is_organizer AND (u.role IN ('admin', 'sub-admin') OR u.id::text = %L)
                 ORDER BY u.id$q$, (SELECT id FROM root), (SELECT id FROM root)) END,
      false, false, ''))) x
)
SELECT section, item, status, detail FROM (
  SELECT 1 AS o, 'history' AS section, split_part(v, ' ', 2) AS item, 'RECORDED' AS status, split_part(v, ' ', 1) AS detail FROM hist
  UNION ALL
  SELECT 2, 'marker', mig, CASE WHEN ok THEN 'PRESENT' ELSE 'ABSENT' END, what FROM marker
  UNION ALL
  SELECT 3, 'tag', tag, CASE WHEN fns IS NULL THEN 'ABSENT' ELSE 'PRESENT' END, COALESCE(fns, '') FROM tags
  UNION ALL
  SELECT 4, 'fingerprint', COALESCE(sig, fn), CASE WHEN sig IS NULL THEN 'MISSING' WHEN matches IS NULL THEN 'NO REPO MATCH' ELSE 'MATCHES' END,
         COALESCE('live ' || md5, '') || COALESCE(' = ' || matches, '') || COALESCE(' tags ' || tags, '') FROM fp
  UNION ALL
  SELECT 5, 'signup', 'app_config', 'INFO', v FROM signup
  UNION ALL
  SELECT 6, 'signup', 'admin_logs', 'INFO', v FROM signup_log
  UNION ALL
  SELECT 7, 'signup', 'admin_logs', 'INFO', 'no admin_logs entry for disable_signups'
   WHERE NOT EXISTS (SELECT 1 FROM signup_log)
  UNION ALL
  SELECT 8, 'staff', 'is_organizer', 'INFO', v FROM staff
  UNION ALL
  SELECT 9, 'staff', 'is_organizer', 'INFO', 'no staff account has organizer access' WHERE NOT EXISTS (SELECT 1 FROM staff)
  UNION ALL
  SELECT 10, 'pg_cron', 'extension', CASE WHEN e.installed_version IS NOT NULL THEN 'INSTALLED'
                                          WHEN e.name IS NOT NULL THEN 'AVAILABLE' ELSE 'UNAVAILABLE' END,
         'default ' || COALESCE(e.default_version, '-') || ', installed ' || COALESCE(e.installed_version, '-')
         || ', cron schema ' || CASE WHEN to_regnamespace('cron') IS NULL THEN 'absent' ELSE 'present' END
    FROM (SELECT 1) one LEFT JOIN pg_available_extensions e ON e.name = 'pg_cron'
) r
ORDER BY o, item, detail;
ROLLBACK;
"""

if __name__ == "__main__":
    main()
