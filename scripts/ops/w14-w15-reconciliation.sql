-- W14 / W15 wallet reconciliation. READ ONLY. Not yet approved to run on
-- production: run only with the owner's explicit approval, once.
--
-- One result table (o, section, item, status, detail):
--   marker        which reconciliation / adjustment objects exist (0202, 0203,
--                 0206, 0215 ledger types)
--   w14_summary   organizer earnings: wallets checked, how many reconcile,
--                 total gap
--   w14_wallet    every organizer wallet whose balances disagree with its
--                 ledger, open withdrawal requests or open holds, every wallet
--                 with a ticket sale credited twice (which still balances), and
--                 any wallet named in the psql variable watch_ids, always
--                 (comma-separated 8-character id prefixes, supplied at run
--                 time and never committed: this repository is public)
--   w14_row       supporting ledger rows for flagged wallets: credits with no
--                 ticket sale and no source in metadata, payout rows with no
--                 withdrawal request, ticket sales credited more than once,
--                 adjustment rows
--   w15_summary   customer wallet: wallets checked, how many reconcile,
--                 total gap
--   w15_wallet    every customer wallet whose balance differs from its ledger
--   w15_row       ledger rows with no wallet row; deposits with no
--                 initiating attempt
--
-- Organizer arithmetic is exactly admin_earnings_reconciliation()'s (0203,
-- with 0206's adjustment types), restated here because that function returns
-- no rows without an admin JWT (it ends in WHERE is_admin()).
-- Customer arithmetic: deposit + refund + vc_conversion + transfer_in
-- - spend - transfer_out = balance_kobo (0065, 0146, 0215; amounts are
-- always positive, direction comes from type).
--
-- Masking: user ids and row ids are printed as their first 8 characters
-- only. No names, emails, phone numbers, bank details, descriptions or
-- payment references are read into the output. Amounts are in kobo.
-- Never writes: READ ONLY transaction, rolled back, with timeouts.
-- Tested locally: scripts/local-pg-test/run-w14-w15-reconciliation-verification.sh
--
-- Run (psql): psql "<conn>" -X -v ON_ERROR_STOP=1 -v watch_ids=<prefix1>,<prefix2> -f scripts/ops/w14-w15-reconciliation.sql
-- watch_ids is optional; without it only wallets with a discrepancy are listed.
\if :{?watch_ids}
\else
\set watch_ids ''
\endif
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '2s';
WITH
org_led AS (
  SELECT t.organizer_id,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type IN ('credit', 'representative_reward', 'payout_reversal', 'cancelled_payout_refund', 'adjustment_credit')), 0)
       - COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type IN ('payout', 'refund', 'debit', 'representative_reward_reversal', 'recovery_deduction', 'adjustment_debit')), 0) AS net,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type IN ('credit', 'representative_reward')), 0) AS earn_credits,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type = 'payout'), 0)
       - COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type = 'payout_reversal'), 0) AS net_payouts,
         COUNT(*) FILTER (WHERE t.type IN ('adjustment_credit', 'adjustment_debit')) AS adjustments,
         COUNT(*) AS rows_
    FROM public.organizer_transactions t GROUP BY t.organizer_id
),
org_req AS (
  SELECT r.organizer_id, COALESCE(SUM(r.amount_kobo) FILTER (WHERE r.status IN ('pending', 'processing')), 0) AS open_kobo
    FROM public.organizer_withdrawal_requests r GROUP BY r.organizer_id
),
org_hold AS (
  SELECT h.owner_id, COALESCE(SUM(h.amount_kobo) FILTER (WHERE h.released_at IS NULL), 0) AS open_kobo
    FROM public.earnings_holds h GROUP BY h.owner_id
),
org AS (
  SELECT w.organizer_id, left(w.organizer_id::text, 8) AS mid,
         w.balance_kobo AS bal, w.pending_kobo AS pend, w.on_hold_kobo AS hold,
         w.total_earned_kobo AS earned, w.total_withdrawn_kobo AS withdrawn,
         COALESCE(l.net, 0) AS net, COALESCE(l.earn_credits, 0) AS earn_credits,
         COALESCE(l.net_payouts, 0) AS net_payouts, COALESCE(l.adjustments, 0) AS adjustments,
         COALESCE(l.rows_, 0) AS ledger_rows,
         COALESCE(q.open_kobo, 0) AS open_req, COALESCE(h.open_kobo, 0) AS open_hold
    FROM public.organizer_wallets w
    LEFT JOIN org_led l ON l.organizer_id = w.organizer_id
    LEFT JOIN org_req q ON q.organizer_id = w.organizer_id
    LEFT JOIN org_hold h ON h.owner_id = w.organizer_id
),
org_chk AS (
  SELECT o.*,
         o.net - (o.bal + o.pend + o.hold) AS ledger_gap,
         o.pend - o.open_req AS pending_gap,
         o.hold - o.open_hold AS hold_gap,
         array_remove(ARRAY[
           CASE WHEN o.net <> o.bal + o.pend + o.hold THEN 'ledger_does_not_match_balance' END,
           CASE WHEN o.pend <> o.open_req THEN 'pending_does_not_match_open_requests' END,
           CASE WHEN o.hold <> o.open_hold THEN 'on_hold_does_not_match_holds' END
         ], NULL) AS issues
    FROM org o
),
org_dup AS (
  -- A sale credited twice to both the wallet and the ledger still balances,
  -- so the balance check alone cannot see it.
  SELECT organizer_id, ticket_sale_id, COUNT(*) AS n, SUM(amount_kobo) AS total
    FROM public.organizer_transactions
   WHERE type = 'credit' AND ticket_sale_id IS NOT NULL
   GROUP BY organizer_id, ticket_sale_id HAVING COUNT(*) > 1
),
org_flag AS (
  SELECT organizer_id FROM org_chk
   WHERE cardinality(issues) > 0 OR mid = ANY (string_to_array(NULLIF(:'watch_ids', ''), ','))
  UNION
  SELECT organizer_id FROM org_dup
),
cust_led AS (
  SELECT t.user_id,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type IN ('deposit', 'refund', 'vc_conversion', 'transfer_in')), 0)
       - COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type IN ('spend', 'transfer_out')), 0) AS net,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type = 'deposit'), 0) AS dep,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type = 'refund'), 0) AS ref,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type = 'vc_conversion'), 0) AS vc,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type = 'spend'), 0) AS spend,
         COALESCE(SUM(t.amount_kobo) FILTER (WHERE t.type IN ('transfer_in', 'transfer_out')), 0) AS xfer,
         COUNT(*) FILTER (WHERE t.type NOT IN ('deposit', 'refund', 'vc_conversion', 'transfer_in', 'spend', 'transfer_out')) AS unknown_type,
         COUNT(*) AS rows_
    FROM public.user_wallet_transactions t GROUP BY t.user_id
),
cust AS (
  SELECT left(w.user_id::text, 8) AS mid, w.balance_kobo AS bal,
         COALESCE(l.net, 0) AS net, COALESCE(l.net, 0) - w.balance_kobo AS gap,
         COALESCE(l.dep, 0) AS dep, COALESCE(l.ref, 0) AS ref, COALESCE(l.vc, 0) AS vc,
         COALESCE(l.spend, 0) AS spend, COALESCE(l.xfer, 0) AS xfer,
         COALESCE(l.unknown_type, 0) AS unknown_type, COALESCE(l.rows_, 0) AS rows_
    FROM public.user_wallets w LEFT JOIN cust_led l ON l.user_id = w.user_id
),
org_types AS (
  SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
   WHERE c.conrelid = 'public.organizer_transactions'::regclass AND c.conname = 'organizer_transactions_type_check'
),
cust_types AS (
  SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
   WHERE c.conrelid = 'public.user_wallet_transactions'::regclass AND c.conname = 'user_wallet_transactions_type_check'
),
r(o, section, item, status, detail) AS (
  -- 1. markers
  SELECT 1, 'marker', m.item, CASE WHEN m.present THEN 'PRESENT' ELSE 'ABSENT' END, m.what
    FROM (VALUES
      ('admin_earnings_reconciliation', to_regprocedure('public.admin_earnings_reconciliation()') IS NOT NULL, '0202/0203 reconciliation report (admin JWT only)'),
      ('earnings_holds', to_regclass('public.earnings_holds') IS NOT NULL, '0203 settlement holds'),
      ('payout_exceptions', to_regclass('public.payout_exceptions') IS NOT NULL, '0202 paid-after-cancel exceptions'),
      ('admin_list_payout_exceptions', to_regprocedure('public.admin_list_payout_exceptions()') IS NOT NULL, '0202 report-only exceptions list'),
      ('earnings_adjustments', to_regclass('public.earnings_adjustments') IS NOT NULL, '0206 audited two-admin adjustment record'),
      ('execute_earnings_adjustment', EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'execute_earnings_adjustment'), '0206 executor (not client-callable)'),
      ('admin_request_earnings_adjustment', EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'admin_request_earnings_adjustment'), '0206 request entry point (maker)'),
      ('approve_admin_action', EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'approve_admin_action'), 'maker-checker approver'),
      ('approve_admin_action wires earnings_adjustment', EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'approve_admin_action' AND position('earnings_adjustment' IN p.prosrc) > 0), '0206 wiring in the approver'),
      ('organizer ledger adjustment types', (SELECT bool_or(position('adjustment_credit' IN def) > 0) FROM org_types), '0206 adjustment_credit / adjustment_debit allowed'),
      ('customer ledger transfer types', (SELECT bool_or(position('transfer_out' IN def) > 0) FROM cust_types), '0215 transfer_in / transfer_out allowed'),
      ('customer wallet adjustment mechanism', false, 'no audited customer-wallet adjustment exists in any migration')
    ) AS m(item, present, what)
  UNION ALL
  -- 2. W14 summary
  SELECT 2, 'w14_summary', 'organizer wallets',
         CASE WHEN COUNT(*) FILTER (WHERE cardinality(issues) > 0) = 0 THEN 'RECONCILED' ELSE 'DISCREPANCIES' END,
         format('wallets=%s reconcile=%s mismatched=%s sum_ledger_gap_kobo=%s sum_pending_gap_kobo=%s sum_hold_gap_kobo=%s adjustment_rows=%s',
                COUNT(*), COUNT(*) FILTER (WHERE cardinality(issues) = 0), COUNT(*) FILTER (WHERE cardinality(issues) > 0),
                COALESCE(SUM(ledger_gap), 0), COALESCE(SUM(pending_gap), 0), COALESCE(SUM(hold_gap), 0), COALESCE(SUM(adjustments), 0))
    FROM org_chk
  UNION ALL
  -- 3. W14 per wallet (flagged, plus any in watch_ids)
  SELECT 3, 'w14_wallet', c.mid,
         CASE WHEN cardinality(c.issues) = 0 THEN 'RECONCILED' ELSE array_to_string(c.issues, ',') END,
         format('balance=%s pending=%s on_hold=%s ledger_net=%s ledger_gap=%s (positive: ledger explains more than the wallet holds; negative: wallet holds more than the ledger explains) | open_requests=%s pending_gap=%s open_holds=%s hold_gap=%s | earned_counter=%s ledger_earning_credits=%s earned_minus_credits=%s | withdrawn_counter=%s ledger_net_payouts=%s | adjustment_rows=%s ledger_rows=%s',
                c.bal, c.pend, c.hold, c.net, c.ledger_gap, c.open_req, c.pending_gap, c.open_hold, c.hold_gap,
                c.earned, c.earn_credits, c.earned - c.earn_credits, c.withdrawn, c.net_payouts, c.adjustments, c.ledger_rows)
    FROM org_chk c WHERE c.organizer_id IN (SELECT organizer_id FROM org_flag)
  UNION ALL
  -- 4. W14 supporting rows for flagged wallets
  SELECT 4, 'w14_row', left(t.organizer_id::text, 8) || ' ' || left(t.id::text, 8),
         'CREDIT_NO_SOURCE',
         format('type=%s amount=%s at=%s (no ticket_sale_id; metadata has no booking/hold/order/reward key)', t.type, t.amount_kobo, to_char(t.created_at, 'YYYY-MM-DD HH24:MI'))
    FROM public.organizer_transactions t
   WHERE t.organizer_id IN (SELECT organizer_id FROM org_flag)
     AND t.type IN ('credit', 'adjustment_credit') AND t.ticket_sale_id IS NULL
     AND NOT (COALESCE(t.metadata, '{}'::jsonb) ?| ARRAY['booking_id', 'service_booking_id', 'hold_id', 'earnings_hold_id', 'order_id', 'pending_purchase_id', 'reward_id', 'admin_request_id'])
  UNION ALL
  SELECT 4, 'w14_row', left(t.organizer_id::text, 8) || ' ' || left(t.id::text, 8),
         'PAYOUT_NO_REQUEST',
         format('type=%s amount=%s at=%s', t.type, t.amount_kobo, to_char(t.created_at, 'YYYY-MM-DD HH24:MI'))
    FROM public.organizer_transactions t
   WHERE t.organizer_id IN (SELECT organizer_id FROM org_flag)
     AND t.type IN ('payout', 'payout_reversal') AND t.withdrawal_request_id IS NULL
  UNION ALL
  SELECT 4, 'w14_row', left(d.organizer_id::text, 8) || ' sale ' || left(d.ticket_sale_id::text, 8),
         'SALE_CREDITED_TWICE',
         format('credit_rows=%s total=%s', d.n, d.total)
    FROM org_dup d
  UNION ALL
  SELECT 4, 'w14_row', left(t.organizer_id::text, 8) || ' ' || left(t.id::text, 8),
         'ADJUSTMENT',
         format('type=%s amount=%s at=%s', t.type, t.amount_kobo, to_char(t.created_at, 'YYYY-MM-DD HH24:MI'))
    FROM public.organizer_transactions t
   WHERE t.type IN ('adjustment_credit', 'adjustment_debit')
  UNION ALL
  -- 5. W15 summary
  SELECT 5, 'w15_summary', 'customer wallets',
         CASE WHEN COUNT(*) FILTER (WHERE gap <> 0 OR unknown_type > 0) = 0 THEN 'RECONCILED' ELSE 'DISCREPANCIES' END,
         format('wallets=%s reconcile=%s mismatched=%s sum_gap_kobo=%s sum_balance_kobo=%s sum_ledger_net_kobo=%s',
                COUNT(*), COUNT(*) FILTER (WHERE gap = 0 AND unknown_type = 0), COUNT(*) FILTER (WHERE gap <> 0 OR unknown_type > 0),
                COALESCE(SUM(gap), 0), COALESCE(SUM(bal), 0), COALESCE(SUM(net), 0))
    FROM cust
  UNION ALL
  -- 6. W15 per wallet
  SELECT 6, 'w15_wallet', c.mid,
         CASE WHEN c.unknown_type > 0 THEN 'UNKNOWN_LEDGER_TYPE' WHEN c.gap > 0 THEN 'LEDGER_MORE_THAN_BALANCE' ELSE 'BALANCE_MORE_THAN_LEDGER' END,
         format('balance=%s ledger_net=%s gap=%s | deposits=%s refunds=%s vc_conversions=%s spends=%s transfers=%s | ledger_rows=%s unknown_type_rows=%s',
                c.bal, c.net, c.gap, c.dep, c.ref, c.vc, c.spend, c.xfer, c.rows_, c.unknown_type)
    FROM cust c WHERE c.gap <> 0 OR c.unknown_type > 0
  UNION ALL
  -- 7. W15 supporting rows
  SELECT 7, 'w15_row', left(t.user_id::text, 8),
         'LEDGER_WITHOUT_WALLET',
         format('rows=%s net=%s', COUNT(*), SUM(CASE WHEN t.type IN ('spend', 'transfer_out') THEN -t.amount_kobo ELSE t.amount_kobo END))
    FROM public.user_wallet_transactions t
   WHERE NOT EXISTS (SELECT 1 FROM public.user_wallets w WHERE w.user_id = t.user_id)
   GROUP BY t.user_id
  UNION ALL
  SELECT 7, 'w15_row', left(t.user_id::text, 8) || ' ' || left(t.id::text, 8),
         'DEPOSIT_WITHOUT_ATTEMPT',
         format('amount=%s at=%s (no wallet_deposit_attempts row for its reference)', t.amount_kobo, to_char(t.created_at, 'YYYY-MM-DD HH24:MI'))
    FROM public.user_wallet_transactions t
   WHERE t.type = 'deposit'
     AND NOT EXISTS (SELECT 1 FROM public.wallet_deposit_attempts a WHERE a.reference = t.reference_id)
)
SELECT section, item, status, detail FROM r ORDER BY o, item, detail;
ROLLBACK;
