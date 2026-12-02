# Making the repository private: checklist (prepared 2026-12-02, NOT approved)

**Status: preparation only. Do not change repository visibility until the owner explicitly approves it.**

Why: the repository is public. It publishes backup workflow logs, operations runbooks, the financial-control design and, until Batch 2E, personal data in documentation. Making it private stops new exposure. It does not undo what was already public or cached; see §8.

Facts gathered on 2026-12-02 (read-only):
- The repository is owned by a **personal GitHub account** (not an organization), with 0 forks and 0 stars.
- Vercel project `vents` belongs to the Vercel team `dero-s-projects` and serves `getvents.com`.
- Production deploys come from merge commits on `main` authored by the owner's GitHub account. Branch commits are authored by Claude.
- Workflows: `pr-checks`, `db-backup` (daily 02:17 UTC), `prod-smoke`, `prod-visual-check`, `o4-backup-rehearsal`, `android-release`, `ios-build`, `ios-release`.
- Actions usage, November: pr-checks about 33 runs × 3 min; db-backup about 53 runs × under 1 min; ios-build about 7 runs × 3 min on macOS.
- Backup artifacts: about 2.4 MB each, kept 30 days (about 72 MB in total at steady state).
- Not readable from this session (owner checks in GitHub settings): collaborators, environment protection rules, secret names, webhooks, installed GitHub Apps.

## 1. Before switching

- [ ] A fresh database backup run is green and its restore drill passed (Actions → Database backup).
- [ ] Note the current state so it can be compared afterwards: latest production deployment id on Vercel, the last green `PR checks` run, the last green backup run.
- [ ] Download nothing new. Old public backup artifacts are encrypted; leave them to expire.
- [ ] Owner present, with access to GitHub settings, Vercel and the Supabase dashboard.

## 2. GitHub Actions and backup workflows

- [ ] **Minutes.** Private repositories on a personal Free plan get 2,000 Actions minutes a month, and macOS minutes count 10×. Estimated use: Linux about 150 minutes a month; macOS `ios-build` about 210 billed minutes a month (7 runs × 3 min × 10). Comfortably under 2,000, but check Settings → Billing → Actions after the first week.
- [ ] **Artifact storage.** The private Free quota is 500 MB. Backups use about 72 MB at 30-day retention, plus release builds kept 3–14 days. Under quota; watch it if store builds become frequent.
- [ ] **Workflows still run.** Scheduled and `workflow_dispatch` workflows keep working in private repositories. Confirm the next 02:17 UTC backup succeeds.
- [ ] **BLOCKING: environments on the current GitHub plan.** The backup workflow reads `BACKUP_ENCRYPTION_PASSPHRASE` and `DATABASE_URL` from the **`o4-backup` environment**; the signed release workflows use the `android-release` and `ios-release` environments. GitHub's plan documentation (as I understand it; **not verified in this session**, because docs.github.com was unreachable) makes environments, and with them environment secrets, available in **private** repositories only on GitHub Pro, Team or Enterprise. If that is right, then on the Free plan, switching to private would make every backup run fail, along with the signed builds. Before switching, do one of the following:
  - confirm the account is on GitHub Pro (Settings → Billing and plans), or upgrade to it (about USD 4 a month); or
  - move those secrets from the environments to repository-level secrets and remove `environment:` from the workflows. That is a reviewed workflow change, and it loses the per-environment branch restriction.

  Then run the backup once and confirm it is green **before** relying on the private repository.
- [ ] **Environment protection.** Required reviewers and deployment-branch rules on environments carry the same plan restriction. Check Settings → Environments for what's configured today.
- [ ] **Branch protection.** Protected branches and rulesets on private repositories also need a paid plan, as I understand it. Branch protection is already off today (AZ-27), so nothing is lost, but it can't be added later on the Free plan.

## 3. Vercel Git integration and deployments

- [ ] **Access.** In GitHub → Settings → Applications → Vercel, confirm the Vercel app has access to this repository (all repositories, or this one selected). A private repository the app can't see stops deploying.
- [ ] **Commit authors (risk).** On Vercel's Hobby plan, deployments of a **private** repository are blocked when the commit author is not the account owner. (The InsForge-era CLI deploys failed with `BLOCKED` for exactly this reason; see `supabase/CUTOVER_PLAN.md`.)
  - Production is expected to keep working, because `main` merge commits are authored by the owner's GitHub account. Verify with the first merge after switching.
  - Branch previews from Claude-authored commits may become `BLOCKED`. That loses preview links only, not production. If previews matter, merge PRs from the owner's account (already the case) or upgrade Vercel.
- [ ] **Domains and environment variables** are unaffected by repository visibility. No change needed.
- [ ] **Deploy hooks** (if any): unaffected.

## 4. Collaborators and permissions

- [ ] Settings → Collaborators: remove anyone who no longer needs access. A private repository is visible only to collaborators.
- [ ] Settings → GitHub Apps / Integrations: keep only Vercel, the Claude app and anything else in active use. Remove the rest.
- [ ] Deploy keys: remove unused ones.
- [ ] Forks: there are none today. A private repository's forks stay private, and are deleted if access is removed.

## 5. Secrets and environment access

- [ ] Secrets are not exposed by visibility changes, but this is the moment to review them:
  - **Repository and environment secrets** (`BACKUP_ENCRYPTION_PASSPHRASE`, `DATABASE_URL`, Android/iOS signing, Supabase/Paystack public keys): confirm each still exists.
  - **Rotate anything that was ever committed or shown publicly.** This includes the test-account passwords found in tracked scripts (`scratch/`, root `screenshot-*.cjs`, `scripts/stress-test-purchase.mjs`; see the Batch 2E report). Rotate those account passwords before or regardless of the switch.
- [ ] Vercel environment variables: unchanged; no action.
- [ ] Supabase: no action. Repository visibility does not affect the database or keys.

## 6. Backup access and recovery

- [ ] Backup artifacts remain downloadable by the owner and collaborators only. That is intended.
- [ ] The decryption passphrase stays in the owner's password manager, never in the repository.
- [ ] After switching, run Actions → Database backup manually once and confirm `restore_tables=N/N`, `restore_rows=N/N`, `key_source=passphrase-secret` and the expected key fingerprint.
- [ ] Recovery runbook (`docs/db-backup.md`) still works: the owner can download artifacts from a private repository while signed in.

## 7. CI and deployment verification after the switch

- [ ] Open a trivial documentation PR. `PR checks / docs-security` and `PR checks / typecheck-and-test` run and pass.
- [ ] Merge it from the owner's account. Vercel builds `main` and promotes it; `getvents.com` serves the new deployment (READY, not BLOCKED).
- [ ] `prod-smoke` (manual run) passes.
- [ ] Next scheduled backup (02:17 UTC) succeeds.
- [ ] Billing → Actions minutes and storage are within quota after one week.

**Rollback:** switching back to public is instant (Settings → General → Danger Zone → Change visibility). Branch protection and environment reviewers return only if re-enabled.

## 8. What visibility cannot fix

- Anything already public may have been copied: git history, cached GitHub pages, archive sites and scrapers.
- The removed payment references and personal emails remain in old commits, viewable by commit hash. Rewriting history is not planned (owner decision, Batch 2E): it would break every clone and open branch, and old commits stay reachable through pull-request refs until GitHub Support purges them.
- Credentials that were committed must be rotated. Hiding the repository does not make them safe.
