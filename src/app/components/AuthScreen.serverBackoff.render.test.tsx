import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';
import { AuthScreen } from './AuthScreen';

// AUTH-08 server layer (0260): the real login screen against a mocked
// Supabase whose rpc models 0260's server state with the owner-approved
// schedule. The point: clearing the app's storage must NOT reset the lock.

const signInWithPasswordMock = vi.fn();
const fromMock = vi.fn();
const rpcMock = vi.fn();
vi.mock('../../lib/supabase', () => ({
  supabase: {
    auth: { signInWithPassword: (...a: any[]) => signInWithPasswordMock(...a), signOut: vi.fn() },
    from: (...a: any[]) => fromMock(...a),
    rpc: (...a: any[]) => rpcMock(...a),
  },
}));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../lib/analyticsEvents', () => ({ analytics: { loggedIn: vi.fn(), loggedOut: vi.fn() } }));

const MISSING = { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.resolve_login_email(p_password, p_username) in the schema cache' }, status: 404 };
const PROFILE = { status: 'active', banned_until: null, full_name: 'Ada', username: 'ada', role: 'user', is_organizer: false };
const usersChain = (profile: any) => { const o: any = { select: () => o, eq: () => o, maybeSingle: () => Promise.resolve({ data: profile, error: null }) }; return o; };

let container: HTMLDivElement | null = null;
let root: Root | null = null;
beforeEach(() => {
  signInWithPasswordMock.mockReset(); fromMock.mockReset(); rpcMock.mockReset();
  fromMock.mockImplementation((t: string) => { if (t === 'users') return usersChain(PROFILE); throw new Error(`unexpected from(${t})`); });
  localStorage.clear();
});
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; });

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
async function login(identifier: string, password: string) {
  const onSuccess = vi.fn();
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AuthScreen initialMode="login" onBack={() => {}} onSuccess={onSuccess} silentSignOut={vi.fn()} />); await Promise.resolve(); });
  const idInput = container.querySelector('input[type="text"], input[type="email"]') as HTMLInputElement;
  const pwInput = container.querySelector('input[type="password"]') as HTMLInputElement;
  await act(async () => { setInputValue(idInput, identifier); setInputValue(pwInput, password); await Promise.resolve(); });
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Log in') as HTMLButtonElement;
  await act(async () => { button.click(); for (let i = 0; i < 12; i++) await Promise.resolve(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { onSuccess, text: () => container!.textContent || '' };
}

// Server model of 0260 (schedule: 3 free, then 30/60/120/240 s, cap 300 s).
const LOCK = (f: number) => (f <= 3 ? 0 : ([30, 60, 120, 240][f - 4] ?? 300));
let server: Record<string, { failures: number; lockedUntil: number }> = {};
let serverDown = false;
let now = 1_000_000;
beforeEach(() => {
  server = {}; serverDown = false; now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  rpcMock.mockImplementation(async (fn: string, a: any) => {
    if (fn.startsWith('login_backoff_') && serverDown) return { data: null, error: { message: 'TypeError: Failed to fetch', code: '' } };
    const k = a?.p_identifier;
    if (fn === 'login_backoff_check') return { data: Math.max(0, Math.ceil(((server[k]?.lockedUntil ?? 0) - now) / 1000)), error: null };
    if (fn === 'login_backoff_record_failure') {
      const s = (server[k] ??= { failures: 0, lockedUntil: 0 }); s.failures++; const l = LOCK(s.failures);
      s.lockedUntil = Math.max(s.lockedUntil, now + l * 1000); return { data: l, error: null };
    }
    if (fn === 'login_backoff_record_success') { delete server[k]; return { data: true, error: null }; }
    if (fn === 'get_login_account_status') return { data: [{ status: 'active', banned_until: null }], error: null };
    return { data: null, error: null, status: 204 };
  });
});
afterEach(() => vi.restoreAllMocks());
const WRONG = { data: null, error: { name: 'AuthApiError', message: 'Invalid login credentials', status: 400 } };
const OK = { data: { user: { id: 'u1', email: 'ada@example.com' } }, error: null };
const unmount = () => { if (root) act(() => root!.unmount()); container?.remove(); container = null; root = null; };
async function failTimes(n: number, id = 'ada@example.com') {
  signInWithPasswordMock.mockResolvedValue(WRONG);
  let last: any; for (let i = 0; i < n; i++) { unmount(); last = await login(id, 'wrong'); }
  return last;
}

describe('AUTH-08: server-side lock survives clearing app storage', () => {
  it('4 wrong passwords lock the account; clearing storage does not let a 5th attempt through', async () => {
    const r = await failTimes(4);
    expect(r.text()).toMatch(/wait 30 seconds/);
    localStorage.clear();                                     // the bypass attempt
    signInWithPasswordMock.mockClear(); signInWithPasswordMock.mockResolvedValue(OK);
    unmount(); const again = await login('ada@example.com', 'right-password');
    expect(signInWithPasswordMock).not.toHaveBeenCalled();     // never reaches Supabase Auth
    expect(again.text()).toMatch(/Too many attempts/);
    expect(again.onSuccess).not.toHaveBeenCalled();
  });
  it('the identifier is normalized, so changing its case does not start a new count', async () => {
    await failTimes(4, 'Ada@Example.com ');
    localStorage.clear(); signInWithPasswordMock.mockClear();
    unmount(); await login('ada@example.com', 'x');
    expect(signInWithPasswordMock).not.toHaveBeenCalled();
  });
  it('once the server lock expires the user can sign in, and success clears the server state', async () => {
    await failTimes(4);
    now += 31_000; localStorage.clear();
    signInWithPasswordMock.mockResolvedValue(OK);
    unmount(); const r = await login('ada@example.com', 'right-password');
    expect(r.onSuccess).toHaveBeenCalledTimes(1);
    await act(async () => { await new Promise((x) => setTimeout(x, 0)); });
    expect(rpcMock.mock.calls.some(([fn, a]) => fn === 'login_backoff_record_success' && a.p_identifier === 'ada@example.com')).toBe(true);
    expect(server['ada@example.com']).toBeUndefined();
  });
  it('server unreachable: fails open to the local layer, never invents a lock', async () => {
    serverDown = true;
    signInWithPasswordMock.mockResolvedValue(OK);
    const r = await login('ada@example.com', 'right-password');
    expect(r.onSuccess).toHaveBeenCalledTimes(1);
  });
  it('a network failure during sign-in is not recorded as a failed attempt on the server', async () => {
    signInWithPasswordMock.mockRejectedValue(new TypeError('Failed to fetch'));
    for (let i = 0; i < 5; i++) { unmount(); await login('ada@example.com', 'pw'); }
    expect(rpcMock.mock.calls.filter(([fn]) => fn === 'login_backoff_record_failure')).toHaveLength(0);
  });
});
