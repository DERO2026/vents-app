-- Batch 2A production state check. READ ONLY. GENERATED -- do not edit by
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
WITH repo(fn, md5, mig) AS (VALUES
  ('activate_event_promotion', '243f1238a8d1b37fd7e8ad9941aa35a6', '0004'),
  ('activate_event_promotion', '7ee61d01a07db87d29682f783d8a6012', '0225'),
  ('activate_event_promotion', '8f8932cb3c011315d227d4dc3295df84', '0180'),
  ('activate_event_promotion', 'a7a421fb62279b5720e70b8b4248c2a6', '0137'),
  ('admin_add_announcement_test_recipient', '2cfe3aeb4b27ab2452973a369af99903', '0223'),
  ('admin_cancel_processing_payout', '1afb5779d16306abf9a7b59f5bd0bb11', '0004'),
  ('admin_cancel_processing_payout', '34a17ab8426e0ac5217c8c78a4732c65', '0023'),
  ('admin_cancel_processing_payout', '6428a9bc9912b18ffebeca5f214251f8', '0202'),
  ('admin_cancel_processing_payout', 'b4d6795a501b7aed97a0c35904186024', '0124'),
  ('admin_cancel_processing_payout', 'cea18083231d281ba2fee58e7610a774', '0187'),
  ('admin_cancel_processing_payout', 'e997f5f008b55e137a561f69decbb291', '0076'),
  ('admin_delete_announcement_draft', 'de2975d4483510024f18f934595b3dd8', '0222'),
  ('admin_list_announcement_test_recipients', '16f2b9d39c780ac62640a0c60c8c2221', '0223'),
  ('admin_list_withdrawals', '1f7936a662d93b405a6be30eb903bf79', '0213'),
  ('admin_list_withdrawals', '8ff684cbdd18c9efe74055b9bbd87307', '0214'),
  ('admin_list_withdrawals', 'f1b35957395e0abaca4de812ee7098c2', '0211'),
  ('admin_publish_announcement', '542ff8522f817ed0a6b1cf93275e3b60', '0222'),
  ('admin_publish_announcement', '8405105251ca8b1539534873ab4e27c3', '0223'),
  ('admin_reject_organizer_payout', '642776d9b3de20e49e039e46137b092c', '0187'),
  ('admin_reject_organizer_payout', 'b641d2a04402e7b349631581be423a6b', '0004'),
  ('admin_reject_organizer_payout', 'bdbe7aeaf60a36d79317a264ccfef0ba', '0124'),
  ('admin_remove_announcement_test_recipient', '24017e1990b85cd572c1538a1c6b9923', '0223'),
  ('admin_save_announcement_draft', '6d4db374cd31ef81741acf481b0dbdb0', '0223'),
  ('admin_save_announcement_draft', 'a96037d357e6ca8f1c3e192cdaf7e4bb', '0222'),
  ('admin_send_announcement', '6cff7cd9b6d3d2f4bdd1b162ec09d49d', '0191'),
  ('admin_send_broadcast', '7f9d4cff28c1f33c8dd22556b5d1fbba', '0004'),
  ('admin_send_broadcast', 'ae443369b844cbb477c4649cdb1d1e5e', '0188'),
  ('admin_set_event_featured', '55cff6528edc63f686e6b0c0cffd128a', '0225'),
  ('admin_set_event_featured', '94e111885f2cce0e678c20c9f21275f8', '0004'),
  ('admin_set_event_featured', 'cb47d23e3c486406259f41fe9cc01ceb', '0090'),
  ('admin_set_event_trending', '77b628b0cc71e848cf0a1024238da46f', '0182'),
  ('admin_set_event_trending', 'acb841f48c07381ccb96777161465e5e', '0225'),
  ('admin_set_recruiter_status', '0c162c854d772be86610148ec3c4d279', '0193'),
  ('admin_set_wallet_transfers_enabled', '19a7a05d56d4d4fc40ae602406ea2feb', '0215'),
  ('approve_admin_action', '2e552f4c35b86c529cd2f4432b12f9f6', '0095'),
  ('approve_admin_action', '6a79639d8051a449a389d0f19d82767a', '0186'),
  ('approve_admin_action', '73c6b65c722daa493cebb63b8314b436', '0183'),
  ('approve_admin_action', '81957821da54a45fc3447f7609bc0bcf', '0092'),
  ('approve_admin_action', '9c916ba39092c093caa95e1e9c028e57', '0093'),
  ('approve_admin_action', 'a1f53383bccc33c5fda516e1985807ce', '0004'),
  ('approve_admin_action', 'b8ac916928c9cd5747d56f19d6e83520', '0185'),
  ('approve_admin_action', 'e17101f43780c38de7ba542dc0b6ba20', '0170'),
  ('boost_event_vc', '161de1cdd10a3d6a5146ad3b59f0373e', '0004'),
  ('can_access_dm_realtime_topic', 'b14c94a57cd3c4fcb7c89f8d7f6db91e', '0199'),
  ('confirm_ticket_payment', '3250058baeb7977f384326d3e2dc0ef8', '0062'),
  ('confirm_ticket_payment', '56d671416e12041eefe0856cec303b75', '0126'),
  ('confirm_ticket_payment', '63d8dbeaba399e0e452767f8d7206c87', '0070'),
  ('confirm_ticket_payment', 'a948648db03bde42995c08b9af33620e', '0039'),
  ('confirm_ticket_payment', 'b5bb4c94699254a124ab356481530a92', '0066'),
  ('confirm_ticket_payment', 'e89869f47c1653312ec56abf3359a144', '0004'),
  ('confirm_ticket_payment_via_wallet', '36d1c55c17aa5b928cb0cbd6209b8103', '0066'),
  ('confirm_ticket_payment_via_wallet', '424d74425a16a121f5a9cb5f24b9c306', '0124'),
  ('confirm_ticket_payment_via_wallet', '99e7184e21cd3acee3739ebd7d260464', '0126'),
  ('confirm_ticket_payment_via_wallet', 'ef3adc05b7ffabab9106d94c33d2ea5c', '0075'),
  ('create_pending_purchase', '0038ced60017a4235cfc439d6fb7c6e8', '0058'),
  ('create_pending_purchase', 'dbe95b362c7ef7ebad22d063c8077f29', '0004'),
  ('create_pending_purchase', 'e011768b42fc734a2382ea046b028a8e', '0059'),
  ('create_pending_purchase', 'e10d13bed6fe2e53743c1fb5bca6cd57', '0124'),
  ('event_has_sales_history', '004f8d9a07f4fe28422c74543524e7e3', '0224'),
  ('event_open_sales_core', '7baea5839d4c384c4d58e13dbf9721c5', '0224'),
  ('event_promotion_block_reason', '6689cc4a9b363f673c1a561e02e34d3c', '0225'),
  ('events_sales_schedule_guard', 'fce723b7416ff6b9a18763dbb4d1f851', '0224'),
  ('events_ticket_tier_identity', '27c59861bc2903fe8a9697474073d3df', '0229'),
  ('events_ticket_tier_identity', '3724569b7e5585f2471ecc5e6c2d40d3', '0231'),
  ('finalize_pending_purchase', '358db91ca6b798d156e3900943056ddb', '0058'),
  ('finalize_pending_purchase', '780f8c0e2082dcb1f46184cdfb9676f9', '0124'),
  ('finalize_pending_purchase', '846c657aff53849b327cad1ed05e4bff', '0004'),
  ('finalize_pending_purchase', 'f92ddbc59fbec25d446410bc2723de96', '0051'),
  ('find_wallet_transfer_recipient', 'e624215b7d43a60bbe01dca23cad4db9', '0215'),
  ('get_account_status', 'c9bbaa182685b11bece981155328a75f', '0004'),
  ('get_event_promotion_eligibility', '7a8a2ec2786ce941e06fe1c1ff2ab177', '0225'),
  ('get_event_ticket_stats', '997972a89f55e0d0acc8ef8680e2d07b', '0221'),
  ('get_event_ticket_stats', 'b2548724d5d18d2c99770cf97c27f4a4', '0004'),
  ('get_event_ticket_type_availability', '864e737ffd0e8019d70c74bf82c9ba20', '0004'),
  ('get_event_ticket_type_availability', '89ad685c7c1cf45c0174d2e7ba9d6dd3', '0221'),
  ('get_event_trending_scores', '5c725e34120ab0119e5c4a6534a90c3e', '0221'),
  ('get_event_trending_scores', 'bc02a20185367e9f15074dda1ce2bdf7', '0004'),
  ('get_login_account_status', 'eeccf28ff8620b30e898e4031a6d6c83', '0227'),
  ('get_my_event_sale_alert_counts', '7624e9165dcc1a2f8e5e9ef3fa307330', '0224'),
  ('get_my_wallet_transfer', '581467bfa8f063139e4f8148a47f2aab', '0215'),
  ('get_my_wallet_transfer_status', '78625a0eafd443bc019add6ca11267bd', '0215'),
  ('get_public_event_promotion_badges', '987d608d657203bab67fc071294ce9a6', '0181'),
  ('get_recruiter_invite_target', '7b4d76375aaada72dd2c10a4d39f10ac', '0196'),
  ('handle_new_user', '46ceaa47ea37eccfb6faf8f86be4c49d', '0025'),
  ('handle_new_user', '693b107778ca47960dc583c433b1ef17', '0032'),
  ('handle_new_user', '6a8f434176c4ccf124c062aa353490c1', '0050'),
  ('handle_new_user', '919edd52999ab3058ee924633743c085', '0004'),
  ('handle_new_user', 'a94371ae5eaf043b9c4e4beeaeae3bdf', '0121'),
  ('handle_new_user', 'd057a0a0efa60345d37f9d57f04e1712', '0088'),
  ('invite_recruiter_partnership', '2fe771a622a75917c3872bbe04189c6f', '0196'),
  ('invite_recruiter_partnership', '32fbfa3f13d6f5ef6320c007b0f87896', '0197'),
  ('invite_recruiter_partnership', '5c06bb4e62d01744522a1b4e1c8d1d53', '0201'),
  ('invite_recruiter_partnership', 'c26e01a387b6b4ae52b422fac3cfaae8', '0193'),
  ('is_root', 'd2bea4d4c08f79a6e63c74335e91fc9e', '0004'),
  ('login_password_matches', '858264c21fb6e15eadce7b90a989d76f', '0227'),
  ('notify_new_direct_message', '2e710f42709e30ea5e5c54cd7c015c51', '0004'),
  ('notify_new_direct_message', 'be5ba97c4758729965cbef6fd6105fea', '0199'),
  ('notify_new_notification', '88bb683b32d611dbcfa6a34922f611c3', '0004'),
  ('notify_new_notification', 'd13b4873859d1550bbb72bbd63281322', '0199'),
  ('notify_vc_update', '1b8b6ab86bb7260048a9b7ca0bc7d78f', '0004'),
  ('notify_vc_update', 'e67a241fcbb56cc15d853cd121045c89', '0199'),
  ('open_due_event_sales', 'b8afe015b897ce15f1edd8335a948401', '0224'),
  ('open_event_sales', '0614b57345898263f07f2434e465bfbf', '0224'),
  ('pending_purchases_quote_immutable', '772fc1a4bdcafc2060fe547d968bb93f', '0230'),
  ('protect_event_promotion_columns', 'c734f646cca351f7ba3b3146cec2ec0e', '0004'),
  ('protect_event_promotion_columns', 'e54b698cdb3471bb9136a97013431ef8', '0182'),
  ('protect_user_email_columns', 'ecd597c4de0600ec6de3d6c8bb25d222', '0227'),
  ('purchase_ticket', '3efce8e485eb6e536e4adb223ed1572c', '0004'),
  ('purchase_ticket', '93c9f02e7d1596f5e5ad287d1535e26d', '0051'),
  ('purchase_ticket', 'fcf4dc4f4cb2a3db114e63999568522f', '0124'),
  ('recruiter_target_is_organizer', '77d3e7969e082eac0af817ead02efae1', '0196'),
  ('register_as_recruiter', '1503f25bc3d7f5bf14b4884702d10232', '0193'),
  ('representative_monthly_rates_frozen', '66f6d135604c52a29651bd5d4b66005c', '0217'),
  ('request_admin_action', '77ba99e67286610054e8d3ccd53916ad', '0004'),
  ('request_admin_action', 'dcf6efefe6c5ae5d9fc1994ea63c15ed', '0092'),
  ('resolve_login_email', '6d664fd9f4c5f0d9baef3fdd88abf52f', '0227'),
  ('resolve_username_to_email', '5f56d5465140da284a537ee72dc2f319', '0004'),
  ('resolve_username_to_email', 'ef82fbc5d079f8b34e6a2d9e0f18eb19', '0049'),
  ('respond_to_recruiter_invitation', '348f1b513a788de6bedec5a8203013eb', '0193'),
  ('respond_to_recruiter_invitation', 'f34fccea0b0b30d29d974c95c20d0ab9', '0197'),
  ('revoke_recruiter_partnership', '6b9495260b6d52fd6e3bdc8dd8972c44', '0193'),
  ('set_signup_role', '1e206cd1030cc89b0869c2bea3435b63', '0004'),
  ('set_signup_role', '582ac34d20a1b8c649c48fed7895b6d4', '0088'),
  ('set_signup_role', '926cee7c714ae491ca9b56e826676de8', '0121'),
  ('subscribe_event_sale_alert', '599d8756adf6f6ca07d826fed3084a70', '0224'),
  ('sync_announcement_group_membership', '5e13a5d2c659f973635cf8e22de6116f', '0190'),
  ('ticket_order_quote_problem', '37c077b8037f94bdc07b86bd18821fe6', '0230'),
  ('ticket_tier_current_name', '101f1bf235af3e0965b6f65f0c4f348a', '0229'),
  ('ticket_tier_find', 'ec16a42d9327eaabedfa670a52cd6e3a', '0229'),
  ('ticket_tier_names', '05053bcd7d57ed509baca2c35431795a', '0229'),
  ('transfer_wallet_funds', '66cd7f8ea4213631b5c7ba96a97c13bf', '0215'),
  ('unsubscribe_event_sale_alert', 'b4409e90dcb21d620d1e133fb56cd751', '0224'),
  ('user_attended_organizer_event', '1c29d5322730e429331a4b2b3cd04555', '0237'),
  ('user_holds_ticket_for_event', 'fd5d12cf84f78cca1cd08c00ff3c913d', '0236'),
  ('wallet_display_name', '23a77745dd808c0ccdaaeda7ca4cd001', '0215'),
  ('wallet_transfer_account_ok', '322522af7c5aa1b88e3fdd2fd9d787ad', '0215'),
  ('wallet_transfer_policy', '304e34f0ead87d1d5bf96d17c3d6f680', '0215'),
  ('wallet_transfers_disabled', '7d6537e3a0a42e962f545323a9d2bbcc', '0215'),
  ('wallet_transfers_immutable', '80fba7d38979d0373a8463ebe8aabd69', '0215'),
  ('withdraw_recruiter_invitation', '8fa8d566a34a09551087e438dfef4577', '0193')
),
targets(fn) AS (VALUES
  ('activate_event_promotion'),
  ('admin_add_announcement_test_recipient'),
  ('admin_cancel_processing_payout'),
  ('admin_delete_announcement_draft'),
  ('admin_list_announcement_test_recipients'),
  ('admin_list_withdrawals'),
  ('admin_publish_announcement'),
  ('admin_reject_organizer_payout'),
  ('admin_remove_announcement_test_recipient'),
  ('admin_save_announcement_draft'),
  ('admin_send_announcement'),
  ('admin_send_broadcast'),
  ('admin_set_event_featured'),
  ('admin_set_event_trending'),
  ('admin_set_recruiter_status'),
  ('admin_set_wallet_transfers_enabled'),
  ('approve_admin_action'),
  ('boost_event_vc'),
  ('can_access_dm_realtime_topic'),
  ('confirm_ticket_payment'),
  ('confirm_ticket_payment_via_wallet'),
  ('create_pending_purchase'),
  ('event_has_sales_history'),
  ('event_open_sales_core'),
  ('event_promotion_block_reason'),
  ('events_sales_schedule_guard'),
  ('events_ticket_tier_identity'),
  ('finalize_pending_purchase'),
  ('find_wallet_transfer_recipient'),
  ('get_account_status'),
  ('get_event_promotion_eligibility'),
  ('get_event_ticket_stats'),
  ('get_event_ticket_type_availability'),
  ('get_event_trending_scores'),
  ('get_login_account_status'),
  ('get_my_event_sale_alert_counts'),
  ('get_my_wallet_transfer'),
  ('get_my_wallet_transfer_status'),
  ('get_public_event_promotion_badges'),
  ('get_recruiter_invite_target'),
  ('handle_new_user'),
  ('invite_recruiter_partnership'),
  ('is_root'),
  ('login_password_matches'),
  ('notify_new_direct_message'),
  ('notify_new_notification'),
  ('notify_vc_update'),
  ('open_due_event_sales'),
  ('open_event_sales'),
  ('pending_purchases_quote_immutable'),
  ('protect_event_promotion_columns'),
  ('protect_user_email_columns'),
  ('purchase_ticket'),
  ('recruiter_target_is_organizer'),
  ('register_as_recruiter'),
  ('representative_monthly_rates_frozen'),
  ('request_admin_action'),
  ('resolve_login_email'),
  ('resolve_username_to_email'),
  ('respond_to_recruiter_invitation'),
  ('revoke_recruiter_partnership'),
  ('set_signup_role'),
  ('subscribe_event_sale_alert'),
  ('sync_announcement_group_membership'),
  ('ticket_order_quote_problem'),
  ('ticket_tier_current_name'),
  ('ticket_tier_find'),
  ('ticket_tier_names'),
  ('transfer_wallet_funds'),
  ('unsubscribe_event_sale_alert'),
  ('user_attended_organizer_event'),
  ('user_holds_ticket_for_event'),
  ('wallet_display_name'),
  ('wallet_transfer_account_ok'),
  ('wallet_transfer_policy'),
  ('wallet_transfers_disabled'),
  ('wallet_transfers_immutable'),
  ('withdraw_recruiter_invitation')
),
fn AS (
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
