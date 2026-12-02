# Batch 2A: production state (read-only, 2026-12-02)

One owner-approved, read-only query was run once against VENTS production:
`scripts/ops/batch2-state-check.sql`, SHA-256
`6e541cfdebc5d652a06e815a57c23abd7a96a234826a2c3246065ff4f35ef34c`. It runs in a
`READ ONLY` transaction that is rolled back. It is generated from the migration
files (`scripts/ops/gen-batch2-state-check.py`) and tested locally by
`scripts/local-pg-test/run-batch2-state-check-verification.sh` (38/38). Nothing
was written, applied or changed.

This record contains no user ids, emails, names or payment data. Accounts are
described by role only.

## 1. Facts (read directly from production)

### Migration markers

| Status | Migrations |
|---|---|
| Present | 0180, 0181, 0182, 0183, 0184, 0185, 0187 (reject function), 0188, 0189, 0190, 0191, 0193, 0194, 0195, 0196, 0197, 0198, 0199, 0221, 0222 |
| Absent | 0214, 0215, 0216, 0217, 0223, 0224, 0225, 0227, 0228, 0229, 0230, 0231, 0232, 0235, 0236, 0237 |

Already established before 2A: 0201–0213 and 0218–0220 applied; 0226, 0239, 0234 and 0240 applied and verified on 2026-12-01.

- The payload validation 0186 introduced in `approve_admin_action` is present. That function also carries every later in-place patch (0201–0213, 0234), so its body matches no single repository file. **The 0186 file must still never be applied**: it is a full replacement and would erase those later executors.
- Migration history is incomplete. Of the in-scope migrations that are present, only 0180, 0181, 0183 and 0199 have a `supabase_migrations` row.

### Function fingerprints (md5 of the live body vs. repository files)

| Function | Live body equals |
|---|---|
| `admin_reject_organizer_payout` | 0187 (byte for byte) |
| `admin_cancel_processing_payout` | 0202 |
| `handle_new_user`, `set_signup_role` | 0121 (no 0232 staff guard, no server-side sign-up pause) |
| `get_event_ticket_type_availability`, `get_event_ticket_stats`, `get_event_trending_scores` | 0221 |
| `activate_event_promotion` | 0180 |
| `admin_set_event_trending`, `protect_event_promotion_columns` | 0182 |
| `admin_set_event_featured` | no repository file. It is the production version that 0225 already lists in its own pins, so 0225's precheck accepts it |
| `admin_send_announcement` | no repository file (production carries a version the repository does not have) |
| `finalize_pending_purchase` | 0124 |
| `purchase_ticket` | carries `[0220]` |
| `confirm_ticket_payment`, `confirm_ticket_payment_via_wallet`, `create_pending_purchase` | carry `[0203]` and `[0208]` (in-place patches) |

### Sign-up pause (AZ-50)

- `app_config.disable_signups` is **true**.
- `admin_logs` contains **no entry at all** for the `disable_signups` field. The app's switch (`admin_update_app_config`) has written one for every change since 0083 (26 Sep).
- `app_config` was last changed on **2026-11-09 09:47:44 UTC by the root account**. That timestamp covers every column of the row, not only the sign-up switch.

### Staff with organizer access (AZ-44)

No staff account (root, admin or sub-admin) has `is_organizer = true`.

### pg_cron

Available (version 1.6.4); not installed; no `cron` schema.

## 2. Inferences (not proved)

- **Who paused sign-ups, and when: unknown.** The pause was already on by 2026-10-30 (commit `877d2af` recorded it), so the 9 Nov change was a different setting, or a re-toggle that left no log. With no log row, the pause was set either before 0083 (26 Sep) or by a direct update outside the logged switch (the SQL editor, or root's direct table permission). Root or the project owner are the only parties who could. Which one, and the date, cannot be determined from the database.
- **0187 was applied outside the migration process**, with no history row, between its merge on 2026-10-24 (#38) and the 2026-10-30 read-only capture, which already showed the atomic reject. 0202 later replaced the cancel function.

## 3. Migration 0187 reconciliation

Two statements looked contradictory:
1. Batch 1 (AZ-09): "production's reject is already atomic; never apply 0187".
2. Batch 2A: "production's reject function matches 0187".

Both are true and describe the same thing:

- **Production runs 0187's reject function, byte for byte** (md5 `642776d9b3de20e49e039e46137b092c`). That is the atomic claim (`UPDATE … WHERE status = 'pending' RETURNING`), so AZ-09 is closed **because** 0187's reject is live.
- **The Batch 1 test copy looked different only in formatting.** `scripts/local-pg-test/schema-live-payout-extras.sql` holds a hand-condensed transcription of the 2026-10-30 capture: comments removed, short lines joined. Its md5 differs (`514037ac…`), but its statements are identical to 0187's reject. "Captured read-only" in that file meant "taken from production", not "byte-identical".
- **"Never apply 0187" still holds, for its other function.** 0187 also redefines `admin_cancel_processing_payout`. Production's cancel is 0202's newer version (md5 `6428a9bc…`). Running 0187 again would replace it with 0187's older cancel and lose 0202's payout-safety changes. The reject half would change nothing.
- **Why it looked unapplied:** 0187's header still says "NOT YET APPLIED" (written 23–24 Oct), and there is no history row. Both are stale records, not evidence.

No production migration was applied, reversed or modified for this reconciliation.

## 4. Consequences for Batch 2

| Finding | Status after 2A |
|---|---|
| AZ-01 production migration state | Answered for every in-scope migration (above) |
| AZ-02 username login (0227) | Open: 0227 absent |
| AZ-04 / AZ-07 tier identity and checkout snapshot (0229 → 0231 → 0230) | Open: all absent; 0221 present, which 0229 needs |
| AZ-09 payout reject race | Closed: 0187's reject is live |
| AZ-11 fixed ₦50,000 reward (0216, 0217) | Confirmed not applied; production keeps 0201's rule |
| AZ-12 Coming Soon (0224, 0225) | Open: both absent; pg_cron available |
| AZ-13 wallet transfers (0215) | Confirmed not applied |
| AZ-16 / AZ-32 / AZ-33 (0236 / 0235 / 0237) | Open: all absent |
| AZ-35 trending and announcements | Mostly fixed: 0182 and 0222 live; only 0223 (internal-test audience) absent |
| AZ-44 staff organizer access | Closed: none found |
| AZ-45 server-side sign-up pause | Confirmed open: `handle_new_user` is 0121's |
| AZ-49 optional phone | Database side confirmed: `handle_new_user` stores a blank phone as NULL |
| AZ-50 who paused sign-ups | Not determinable from the database (section 2) |
| N2 staff self-escalation (0232) | Open: `set_signup_role` is 0121's |
| AZ-26 rebuild from repository | Worse than assumed: migration history is mostly missing |
