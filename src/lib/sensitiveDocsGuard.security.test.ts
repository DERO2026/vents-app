// Batch 2E: documentation security guard (scripts/ci/check-sensitive-docs.mjs).
// Every "sensitive" value below is invented for the test: none belongs to a
// real person, payment or account.
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore -- plain ESM script without type declarations
import { scanText, isDocumentationPath, listDocumentationFiles, mask } from '../../scripts/ci/check-sensitive-docs.mjs';

const ROOT = join(__dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'ci', 'check-sensitive-docs.mjs');
const rules = (t: string) => scanText(t, 'doc').map((f: { rule: string }) => f.rule);

describe('blocks actual sensitive values', () => {
  it.each([
    ['Paystack transfer reference', 'Check `txf_7c2e9a41b05d4f3e8a61c9d2b7f04e15` in Paystack.', 'payment-reference'],
    ['transfer reference, 20 hex', 'ref txf_9f8a7c6b5d4e3f2a1b0c here', 'payment-reference'],
    ['payout reference', 'payout_4b1d9e7a2c6f40e8b3a5d71c9e2f6a08', 'payment-reference'],
    ['wallet deposit reference', 'wdep_5e0c3b9a7d2f41c6a8e4b1d7f9c2a603', 'payment-reference'],
    ['checkout reference', 'vents_1796144063773_k3j9x2q', 'payment-reference'],
    ['Paystack transfer code', 'TRF_1a2bc9xk4m', 'payment-reference'],
    ['Paystack recipient code', 'RCP_t0q8w3n5zd', 'payment-reference'],
    ['email address', 'Contact fixture.person@guard-fixture.ng for access.', 'email'],
    ['email on a company domain', 'ops.lead@vendorcorp.ng', 'email'],
    ['Nigerian mobile, international form', 'Call +2348052719364 tomorrow', 'phone'],
    ['Nigerian mobile, spaced', 'Call +234 805 271 9364 tomorrow', 'phone'],
    ['Nigerian mobile, local form', 'Phone: 08052719364', 'phone'],
    ['Nigerian mobile, dashed local form', 'Phone: 0905-271-9364', 'phone'],
    ['UK mobile', 'WhatsApp +44 7911 368402', 'phone'],
    ['US number', 'Office +1 (415) 692-8830', 'phone'],
    ['Paystack secret key', 'sk_live_3f9a7c1e5b2d8046afc1', 'secret'],
    ['database URL with a password', 'postgresql://postgres.abcd:Sup3rS3cret!@db.host:5432/postgres', 'secret'],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVlLWhlcmU', 'secret'],
    ['GitHub token', 'ghp_4Fq8ZtW2mN7cX1vB9kR3sY6uP0aL5eJ2hD8g', 'secret'],
    ['private key header', '-----BEGIN PRIVATE KEY-----', 'secret'],
    ['bank account number with label', 'Account number: 2087654310', 'financial-id'],
    ['BVN with label', 'BVN 22184736590', 'financial-id'],
    ['card number (Luhn-valid)', 'Card 4539 1488 0343 6467 was used', 'financial-id'],
  ])('%s', (_name, text, rule) => {
    expect(rules(text)).toContain(rule);
  });
});

describe('allows harmless examples (no false positives)', () => {
  it.each([
    ['documented phone placeholder', 'Phone number must be in +234XXXXXXXXXX format, e.g., +2348012345678'],
    ['local phone placeholder', 'for example 08012345678'],
    ['fictional US number', 'call +1 555 0100'],
    ['example emails', 'user@example.com, admin@test.example, a@b.invalid, someone@localhost'],
    ['VENTS role address', 'Write to support@getvents.com'],
    ['commit attribution', 'Co-Authored-By: Claude <noreply@anthropic.com>'],
    ['npm and image names', 'react@18.3.1, @types/node, icon@2x.png'],
    ['reference placeholders', 'txf_<reference>, txf_0000000000000000000000000000, txf_xxxxxxxxxxxxxxxxxxxxxxxxxxxx'],
    ['prefix in prose', 'a Paystack export of all `txf_` successes'],
    ['key placeholders', 'sk_live_xxxxxxxxxxxx, pk_live_ key'],
    ['database URL placeholder', 'postgresql://postgres.slrtjxtzhowhwhebjprv:<password>@aws-0.pooler.supabase.com:6543/postgres'],
    ['migration history timestamp', '20261201162425 0234_payment_exception_two_admin_refund'],
    ['md5 and sha256', 'live 937f2aeb15224742f6fba86653cdbaa4 and 14f1538a7fc4772bad488b930479ade123aa2d7fa5ed08531c426e38d9b8010a'],
    ['uuid and deployment id', '5eca7da6-1d2e-4f3a-9b8c-7d6e5f4a3b2c dpl_4FBX16ThBjeLGN4rmyU1ygBBvN3a'],
    ['money amounts and counts', '35,000 kobo on 1,000,000; 4033 tests; 112/112 rows; run 46678255589'],
    ['dates and times', '2026-12-01 16:04:30 UTC, 09:47:44'],
    ['Paystack test card', 'Use test card 4084 0840 8408 4081'],
    ['env variable names', 'T_NOTIFICATIONS, AUTH_REQUIRED, VITE_SUPABASE_URL'],
    ['epoch milliseconds', 'created 1796144063773'],
    ['account number placeholder', 'Account number: 0123456789'],
  ])('%s', (_name, text) => {
    expect(scanText(text, 'doc')).toEqual([]);
  });
});

describe('reporting', () => {
  it('masks values so the CI log never re-publishes them', () => {
    const [f] = scanText('ref txf_7c2e9a41b05d4f3e8a61c9d2b7f04e15', 'doc');
    expect(f.value).toBe('txf_***(36 chars)');
    expect(JSON.stringify(scanText('mail fixture.person@guard-fixture.ng, +2348052719364', 'doc'))).not.toMatch(/fixture\.person|52719364/);
    expect(mask('fixture.person@guard-fixture.ng', 'email')).toBe('***@guard-fixture.ng');
  });

  it('reports the line number', () => {
    expect(scanText('line one\nline two +2348052719364', 'doc')[0]).toMatchObject({ line: 2, rule: 'phone' });
  });
});

describe('scope', () => {
  it('covers Markdown anywhere and text files under docs/', () => {
    expect(isDocumentationPath('README.md')).toBe(true);
    expect(isDocumentationPath('supabase/auth-migration/README.md')).toBe(true);
    expect(isDocumentationPath('docs/design-source/x.html')).toBe(true);
    expect(isDocumentationPath('docs/data.csv')).toBe(true);
    expect(isDocumentationPath('src/lib/x.ts')).toBe(false);
    expect(isDocumentationPath('node_modules/pkg/README.md')).toBe(false);
  });

  it('the repository documentation is clean', () => {
    const files: string[] = listDocumentationFiles(ROOT);
    expect(files.length).toBeGreaterThan(30);
    const findings = files.flatMap((f) => scanText(readFileSync(join(ROOT, f), 'utf8'), f));
    expect(findings).toEqual([]);
  });

  it('docs/repair-tracker.md keeps only the private-reference sentence', () => {
    const t = readFileSync(join(ROOT, 'docs', 'repair-tracker.md'), 'utf8');
    expect(t).toContain('Three payment references are held privately for reconciliation.');
    expect(t).not.toMatch(/txf_[0-9a-f]{20,}/i);
  });
});

describe('command line', () => {
  it('exits 0 on the clean repository', () => {
    expect(() => execFileSync('node', [SCRIPT], { cwd: ROOT, stdio: 'pipe' })).not.toThrow();
  });

  it('exits 1 and masks the value for sensitive PR text', () => {
    const r = spawnSync('node', [SCRIPT, '--env-text', 'PR body'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, SENSITIVE_SCAN_TEXT: 'refund txf_7c2e9a41b05d4f3e8a61c9d2b7f04e15 now' },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('PR body:1  payment-reference  txf_***(36 chars)');
    expect(r.stderr).not.toContain('7c2e9a41');
  });

  it('scans commit messages in a range (clean passes, sensitive fails, masked)', () => {
    const repo = mkdtempSync(join(tmpdir(), 'docs-guard-'));
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' });
    try {
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'base');
      git('commit', '-q', '--allow-empty', '-m', 'clean message: docs only');
      const clean = spawnSync('node', [SCRIPT, '--commits', 'HEAD~1..HEAD'], { cwd: repo, encoding: 'utf8' });
      expect(clean.status).toBe(0);
      git('commit', '-q', '--allow-empty', '-m', 'refund txf_7c2e9a41b05d4f3e8a61c9d2b7f04e15 for the buyer');
      const bad = spawnSync('node', [SCRIPT, '--commits', 'HEAD~2..HEAD'], { cwd: repo, encoding: 'utf8' });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toMatch(/commit [0-9a-f]{7}:1 {2}payment-reference {2}txf_\*\*\*\(36 chars\)/);
      expect(bad.stderr).not.toContain('7c2e9a41');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('VENTS published contact numbers', () => {
  it('the official support WhatsApp number (regionConfig) is allowed in docs, in every written form', () => {
    const cfg = readFileSync(join(ROOT, 'src', 'lib', 'regionConfig.ts'), 'utf8');
    const intl = /supportWhatsApp:\s*'([^']+)'/.exec(cfg)![1];
    const digits = intl.replace(/\D/g, '');
    const local = '0' + digits.slice(3);
    expect(scanText(`WhatsApp ${intl}`, 'doc')).toEqual([]);
    expect(scanText(`WhatsApp ${local}`, 'doc')).toEqual([]);
    expect(scanText(`https://wa.me/${digits}`, 'doc')).toEqual([]);
  });

  it('a different number of the same shape is still blocked', () => {
    const cfg = readFileSync(join(ROOT, 'src', 'lib', 'regionConfig.ts'), 'utf8');
    const intl = /supportWhatsApp:\s*'([^']+)'/.exec(cfg)![1];
    const other = intl.slice(0, -1) + String((Number(intl.slice(-1)) + 3) % 10);
    expect(rules(`WhatsApp ${other}`)).toContain('phone');
  });
});
