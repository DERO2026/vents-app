#!/usr/bin/env node
// Repository security guard (Batch 2E): documentation, source code, scripts,
// configuration, commit messages and PR text.
//
// Each tracked file gets a policy by path (classifyPath):
//   doc      Markdown/text anywhere, text under docs/      -> every rule
//   code     source, scripts, SQL, config, env, workflows  -> every rule
//   fixture  tests (*.test.*, *.spec.*), qa-harness/,       -> credential rules only
//            scripts/local-pg-test/                            (secret, password-literal
//                                                              with a real host); their
//                                                              emails/phones/refs are
//                                                              format fixtures
//   skip     binaries, lockfiles, this guard's own test file (it holds the
//            invented positive examples), generated assets
//
// Rules:
//   payment-reference  VENTS/Paystack payment references (txf_, payout_,
//                      wdep_, aisub_ + 20 or more hex characters; vents_<ms>_<rand>;
//                      Paystack TRF_/RCP_/CUS_/AUTH_ codes)
//   secret             API keys, webhook secrets, JWTs, cloud/GitHub tokens,
//                      private keys, database URLs with a literal password
//   email              email addresses (example/test domains and VENTS's own
//                      domain are allowed)
//   phone              Nigerian (+234 / 0 + 10 digits) and international numbers
//   financial-id       bank account numbers / BVN / NIN next to their label,
//                      card numbers that pass the Luhn check
//   password-literal   a password/secret/token/API-key variable or property
//                      assigned a credential-shaped string literal (code only)
//
// Harmless examples pass: placeholders (+2348012345678, 08012345678,
// user@example.com, txf_<reference>, sk_live_xxx..., <password>), test cards,
// sequential or repeated digits. Values in findings are masked, so the CI log
// never re-publishes what it found.
//
// Usage:
//   node scripts/ci/check-sensitive-docs.mjs                 scan every tracked file
//   node scripts/ci/check-sensitive-docs.mjs --commits A..B  also scan commit messages
//   SENSITIVE_SCAN_TEXT="..." node ... --env-text "PR text"  also scan text from env
// Exit code 1 when anything is found.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ALLOWED_EMAIL_DOMAINS = [
  /(^|\.)example\.(com|org|net)$/i, /\.example$/i, /\.test$/i, /\.invalid$/i, /(^|\.)localhost$/i,
  /(^|\.)getvents\.com$/i, // VENTS's own role addresses (support@, noreply@)
  /^users\.noreply\.github\.com$/i, /^anthropic\.com$/i, // commit attribution lines
  /^resend\.dev$/i, // Resend's documented test inboxes (delivered@resend.dev)
  /^db\.[a-z0-9]+\.supabase\.co$/i, /\.pooler\.supabase\.com$/i, // database hosts in connection strings, not mailboxes
  /\.ingest\.(?:[a-z]{2}\.)?sentry\.io$/i, // public Sentry DSN host
];
// Obvious placeholder addresses (name@gmail.com in a form hint, you@yourcompany.com).
const PLACEHOLDER_EMAIL_LOCAL = /^(you|your\.?name|name|user(name)?|john(\.?doe)?|jane(\.?doe)?|someone|email|example|test|first\.?last|firstname\.?lastname|me|buyer|customer|admin|support|hello|info|noreply|no-reply)$/i;
const PLACEHOLDER_EMAIL_DOMAIN = /^(your-?(company|domain|business)\.(com|ng)|(company|domain|email|mail|test)\.com|[a-z]\.(com|ng|io))$/i;
// TLDs that are really file extensions (icon@2x.png, pkg@1.2.3.tgz).
const FILE_EXT_TLD = /^(png|jpe?g|gif|svg|webp|ico|css|js|mjs|cjs|ts|tsx|json|md|html?|tgz|zip|map|lock)$/i;
// VENTS's own published contact numbers, allowed by SHA-256 of their digits
// (so this file holds no number in plain text). Today: the support WhatsApp
// number (src/lib/regionConfig.ts supportWhatsApp). Add others the same way.
export const ALLOWED_PHONE_SHA256 = new Set([
  '6bd56d0af387aa698ae9630ee0753e976b9009cf8a553a3adaa0cb87b58d14e5',
]);
export function isAllowedPhone(digits) {
  const d = String(digits).replace(/\D/g, '');
  const forms = [d, d.startsWith('0') ? '234' + d.slice(1) : null].filter(Boolean);
  return forms.some((f) => ALLOWED_PHONE_SHA256.has(createHash('sha256').update(f).digest('hex')));
}
const TEST_CARDS = new Set([
  '4084084084084081', '4111111111111111', '4242424242424242', '5555555555554444',
  '5060666666666666666', '5531886652142950', '507850785078507812', '4000000000000002',
]);

export function mask(value, rule) {
  const v = String(value);
  if (rule === 'email') return `***@${v.split('@').pop()}`;
  if (rule === 'password-literal') return `${(v.match(/^[A-Za-z_$][\w$]*/) || ['value'])[0]} = ***`;
  const prefix = (v.match(/^[A-Za-z]{2,6}_/) || [''])[0]; // keep only a reference/key prefix such as txf_
  return `${prefix}***(${v.length} chars)`;
}

function digitsOnly(s) { return s.replace(/\D/g, ''); }

export function isPlaceholderDigits(d) {
  if (!d) return true;
  if (/^(\d)\1+$/.test(d)) return true;
  return ['1234567', '0123456', '9876543', '0000000', '1111111'].some((p) => d.includes(p));
}

function isPlaceholderHex(h) {
  const x = h.toLowerCase();
  return /^(.)\1+$/.test(x) || x.startsWith('0123456789abcdef') || /^(?:x+|0+|(?:deadbeef)+)$/.test(x);
}

function luhn(d) {
  let sum = 0, dbl = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (dbl) { n *= 2; if (n > 9) n -= 9; }
    sum += n; dbl = !dbl;
  }
  return sum % 10 === 0;
}

function jwtRole(payloadB64) {
  try {
    const json = JSON.parse(Buffer.from(payloadB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    if (json.sub || json.email || json.session_id) return 'user-session';
    return String(json.role || 'unknown');
  } catch { return 'unknown'; }
}

const PASSWORD_PLACEHOLDER = /^(<[^>]*>|\$\{?[A-Z_a-z]+\}?|\[[^\]]*\]|\*+|x+|password|passw(or)?d|pass|pwd|secret|your[_-][a-z_-]+|\.\.\.|…)$/i;

export function isDummyPassword(v) {
  return PASSWORD_PLACEHOLDER.test(v) || v.length < 6 || /\$\{|^\$[A-Za-z_]|[[\]{}<>]/.test(v)
    || /^env\([A-Za-z_][\w]*\)$/.test(v) // config reference such as env(SMTP_PASSWORD)
    || /^%[A-Z][A-Z0-9_]*%$/.test(v) // Vite HTML env placeholder such as %VITE_..._KEY%
    || /your|replace|placeholder|insert|change_?me|example|dummy|redacted/i.test(v)
    || /^(test|dummy|fake|changeme|example|placeholder|local|secret|password)\w*$/i.test(v);
}

// A credential-shaped literal: no whitespace, at least 8 characters, not an
// identifier-like key name, mixes character classes (or is long and random).
export function looksLikeCredential(v) {
  if (v.length < 8 || /\s/.test(v) || isDummyPassword(v)) return false;
  if (/^(process\.env|import\.meta|https?:|\/|\.)/.test(v)) return false;
  if (/\//.test(v) || /\.[a-z]{1,5}$/.test(v)) return false; // paths and file names
  if (/^[a-z0-9_.:-]+$/.test(v) || /^[A-Z0-9_]+$/.test(v)) return false; // key names, enum values, constants
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length;
  return classes >= 3 || (v.length >= 20 && classes >= 2);
}
const CREDENTIAL_NAME = /(?:^|[_$a-z])(?:pass(?:word|wd|phrase)?|pwd|secret|api_?key|private_?key|client_?secret|auth_?token|access_?token|refresh_?token|session_?token|bearer|service_?role(?:_?key)?)$/i;

// Each rule: { id, re (global), check(match) -> true when it is a real finding }
export const RULES = [
  { id: 'payment-reference', re: /\b(?:txf|payout|wdep|aisub)_([0-9a-f]{20,})\b/gi, check: (m) => !isPlaceholderHex(m[1]) },
  { id: 'payment-reference', re: /\bvents_(\d{13})_([a-z0-9]{5,})\b/g, check: (m) => !isPlaceholderDigits(m[1]) },
  { id: 'payment-reference', re: /\b(?:TRF|RCP|CUS|AUTH)_([a-z0-9]{8,})\b/g, check: (m) => /\d/.test(m[1]) && !isPlaceholderHex(m[1]) },
  { id: 'secret', re: /\b(?:sk|rk)_(?:live|test)_([0-9A-Za-z]{10,})\b/g, check: (m) => !/^x+$/i.test(m[1]) },
  { id: 'secret', re: /\bwhsec_[0-9A-Za-z]{16,}\b/g, check: () => true },
  // JWTs: Supabase's anon key is public by design; any other role (service_role,
  // authenticated user sessions, unknown) is a credential.
  { id: 'secret', re: /\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}\b/g, check: (m) => jwtRole(m[1]) !== 'anon' },
  { id: 'secret', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[abpr]-[0-9A-Za-z-]{20,})\b/g, check: () => true },
  { id: 'secret', re: /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g, check: () => true },
  { id: 'secret', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@/]+:([^\s@/]+)@/gi, check: (m) => !isDummyPassword(m[1]) },
  { id: 'email', re: /(?<![\w.%+:\/-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,}))(?![\w-])/g,
    check: (m) => !FILE_EXT_TLD.test(m[2]) && !ALLOWED_EMAIL_DOMAINS.some((d) => d.test(m[1]))
      && !PLACEHOLDER_EMAIL_DOMAIN.test(m[1]) && !PLACEHOLDER_EMAIL_LOCAL.test(m[0].split('@')[0]) },
  // Nigerian mobile: +234 / 234 / 0, then 7/8/9 + 0/1, then 8 digits (separators allowed).
  { id: 'phone', re: /(?<![\w+])(?:\+?234[\s-]?|0)([789][01]\d[\s-]?\d{3}[\s-]?\d{4})(?![\w])/g, check: (m) => !isPlaceholderDigits(digitsOnly(m[1])) && !isAllowedPhone(digitsOnly(m[0])) },
  // International (non-Nigerian): + country code and 8-14 more digits with separators.
  { id: 'phone', re: /(?<![\w+])\+(?!234)([1-9]\d{0,2}(?:[\s.-]?\(?\d{1,4}\)?){2,6})(?![\w])/g,
    check: (m) => {
      const d = digitsOnly(m[1]);
      if (d.length < 9 || d.length > 15) return false;
      if (/^1\D*555/.test(m[1].replace(/^1/, '1 ')) || /^1555/.test(d)) return false; // fictional US numbers
      return !isPlaceholderDigits(d.slice(1)) && !isAllowedPhone(d);
    } },
  { id: 'financial-id', re: /\b(?:account\s*(?:number|no\.?|#)|acct\.?\s*(?:no\.?|#)?|nuban|bvn|nin)\b[^0-9\n]{0,20}(\d{10,11})\b/gi,
    check: (m) => !isPlaceholderDigits(m[1]) },
  { id: 'financial-id', re: /(?<![\w-])((?:\d[ -]?){12,18}\d)(?![\w-])/g,
    check: (m) => { const d = digitsOnly(m[1]); return d.length >= 13 && d.length <= 19 && /^[3-6]/.test(d) && luhn(d) && !TEST_CARDS.has(d) && !isPlaceholderDigits(d); } },
  { id: 'password-literal', re: /([A-Za-z_$][\w$]*)['"]?\s*[:=]\s*(['"`])((?:(?!\2)[^\\\n]){8,})\2/g,
    check: (m) => CREDENTIAL_NAME.test(m[1]) && looksLikeCredential(m[3]) },
];

// Which rules apply to which kind of file.
const RULES_BY_POLICY = {
  doc: new Set(['payment-reference', 'secret', 'email', 'phone', 'financial-id', 'password-literal']),
  code: new Set(['payment-reference', 'secret', 'email', 'phone', 'financial-id', 'password-literal']),
  fixture: new Set(['secret']),
};

export function scanText(text, source = 'text', policy = 'doc') {
  const findings = [];
  const active = RULES_BY_POLICY[policy] || RULES_BY_POLICY.doc;
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      if (!active.has(rule.id)) continue;
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (rule.check(m)) findings.push({ source, line: i + 1, rule: rule.id, value: mask(m[0], rule.id) });
        if (m[0].length === 0) rule.re.lastIndex++;
      }
    }
  });
  return findings;
}

// Documentation: Markdown and text anywhere, plus every text file under docs/.
const DOC_RE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const DOCS_DIR_TEXT_RE = /^docs\/.*\.(md|mdx|txt|html?|csv|json|ya?ml)$/i;
export function isDocumentationPath(p) {
  if (/(^|\/)node_modules\//.test(p)) return false;
  return DOC_RE.test(p) || DOCS_DIR_TEXT_RE.test(p);
}

// This guard's own test holds the invented positive examples on purpose.
const SELF_TEST_FILES = new Set(['src/lib/sensitiveDocsGuard.security.test.ts']);
const BINARY_OR_GENERATED = /\.(png|jpe?g|gif|webp|ico|icns|pdf|woff2?|ttf|otf|eot|zip|gz|tgz|jar|keystore|jks|p12|mp4|mov|mp3|wav|aab|apk|ipa|car|svg|lottie)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|(^|\/)node_modules\//i;
const FIXTURE_PATH = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)__tests__\/|^qa-harness\/|^scripts\/local-pg-test\//;
export function classifyPath(p) {
  if (SELF_TEST_FILES.has(p) || BINARY_OR_GENERATED.test(p)) return 'skip';
  if (isDocumentationPath(p)) return 'doc';
  if (FIXTURE_PATH.test(p)) return 'fixture';
  return 'code';
}

export function listTrackedFiles(cwd = process.cwd()) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean);
}

export function scanRepository(cwd = process.cwd()) {
  const findings = [];
  for (const f of listTrackedFiles(cwd)) {
    const policy = classifyPath(f);
    if (policy === 'skip') continue;
    let text;
    try { text = readFileSync(`${cwd}/${f}`, 'utf8'); } catch { continue; }
    if (text.includes('\u0000')) continue; // binary
    findings.push(...scanText(text, f, policy));
  }
  return findings;
}

export function listDocumentationFiles(cwd = process.cwd()) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean).filter(isDocumentationPath);
}

function main(argv) {
  const findings = scanRepository();
  const ci = argv.indexOf('--commits');
  if (ci >= 0 && argv[ci + 1]) {
    const log = execFileSync('git', ['log', '--format=%H%n%B%n--END--', argv[ci + 1]], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    for (const block of log.split('--END--\n')) {
      const [sha, ...body] = block.split('\n');
      if (sha && sha.trim()) findings.push(...scanText(body.join('\n'), `commit ${sha.slice(0, 7)}`));
    }
  }
  const ei = argv.indexOf('--env-text');
  if (ei >= 0) findings.push(...scanText(process.env.SENSITIVE_SCAN_TEXT || '', argv[ei + 1] || 'env text'));
  if (findings.length === 0) {
    console.log('Sensitive data scan: no findings.');
    return 0;
  }
  console.error(`Sensitive data scan: ${findings.length} finding(s). Values are masked.`);
  for (const f of findings) console.error(`  ${f.source}:${f.line}  ${f.rule}  ${f.value}`);
  console.error('Remove the value, or replace it with a placeholder (user@example.com, +2348012345678, txf_<reference>).');
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
