import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, Root } from 'react-dom/client';

// DEF-014 / migration 0261: account deletion is blocked while obligations
// are unresolved. The server refuses; the screen must explain why and must
// never report "Account Deleted" when the server refused.

let blockersResult: { data: unknown; error: unknown } = { data: [], error: null };
let deleteResult: { data: unknown; error: unknown } = { data: null, error: null };
const rpcCalls: string[] = [];

vi.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (name: string) => {
      rpcCalls.push(name);
      if (name === 'get_my_account_deletion_blockers') return Promise.resolve(blockersResult);
      if (name === 'delete_own_account') return Promise.resolve(deleteResult);
      return Promise.resolve({ data: null, error: null });
    },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }),
  },
  getAuthToken: () => Promise.resolve(null),
}));
vi.mock('@sentry/react', () => ({ captureException: vi.fn() }));

import { SettingsScreen } from './SettingsScreen';
import { DELETION_BLOCKER_MESSAGES, parseDeletionBlocked, deletionBlockerMessage } from '../../lib/accountDeletionBlockers';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let container: HTMLDivElement; let root: Root;
const signOut = vi.fn();
const currentUser = { id: 'user-1', email: 'a@b.com', full_name: 'A B', role: 'organizer' };

beforeEach(() => {
  blockersResult = { data: [], error: null }; deleteResult = { data: null, error: null }; rpcCalls.length = 0; signOut.mockReset();
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const button = (text: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text)) as HTMLButtonElement;

async function open() {
  await act(async () => {
    root.render(<SettingsScreen currentUser={currentUser as any} onBack={() => {}} onSignOut={signOut} isDark onToggleDark={() => {}} ventsAiEnabled onToggleVentsAi={() => {}} initialSubScreen="delete-account" />);
  });
  await flush();
}
async function typeDeleteAndSubmit() {
  const input = container.querySelector('input[placeholder="Type DELETE here"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(input, 'DELETE'); input.dispatchEvent(new Event('input', { bubbles: true })); });
  await act(async () => { button('Permanently Delete My Account').click(); });
  await flush();
}

describe('Delete Account explains obligations', () => {
  it('shows the blockers before the user types DELETE, and offers no delete button', async () => {
    blockersResult = { data: ['organizer_wallet_balance', 'upcoming_event_with_tickets'], error: null };
    await open();
    await act(async () => { button('I understand, continue').click(); });
    await flush();
    const blocked = container.querySelector('[data-testid="delete-account-blocked"]')!;
    expect(blocked).not.toBeNull();
    expect(blocked.textContent).toContain(DELETION_BLOCKER_MESSAGES.organizer_wallet_balance);
    expect(blocked.textContent).toContain(DELETION_BLOCKER_MESSAGES.upcoming_event_with_tickets);
    expect(blocked.querySelector('[role="alert"]')).not.toBeNull();
    expect(button('Permanently Delete My Account')).toBeUndefined();
    expect(rpcCalls).not.toContain('delete_own_account');
  });

  it('when the server refuses at delete time, shows why and does NOT report the account deleted', async () => {
    blockersResult = { data: [], error: null };
    deleteResult = { data: null, error: { message: 'ACCOUNT_DELETION_BLOCKED: pending_withdrawal' } };
    await open();
    await act(async () => { button('I understand, continue').click(); });
    await flush();
    await typeDeleteAndSubmit();
    expect(container.textContent).not.toContain('Account Deleted');
    expect(container.querySelector('[data-testid="delete-account-blocked"]')!.textContent).toContain(DELETION_BLOCKER_MESSAGES.pending_withdrawal);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(signOut).not.toHaveBeenCalled();
  });

  it('still works against a server without 0261 (blocker lookup missing -> normal confirm step)', async () => {
    blockersResult = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
    await open();
    await act(async () => { button('I understand, continue').click(); });
    await flush();
    expect(container.querySelector('input[placeholder="Type DELETE here"]')).not.toBeNull();
  });
});

describe('blocker codes', () => {
  it('every code the migration can return has a message', () => {
    const sql = readFileSync(resolve(__dirname, '../../../supabase/migrations/0261_account_deletion_obligation_guard.sql'), 'utf8');
    const codes = Array.from(sql.matchAll(/SELECT \d+(?: AS ord)?, '([a-z_]+)'/g)).map((m) => m[1]);
    expect(codes).toHaveLength(10);
    for (const c of codes) expect(DELETION_BLOCKER_MESSAGES[c], c).toBeTruthy();
  });
  it('parses the server refusal and falls back for unknown codes', () => {
    expect(parseDeletionBlocked({ message: 'ACCOUNT_DELETION_BLOCKED: a_b,c_d' })).toEqual(['a_b', 'c_d']);
    expect(parseDeletionBlocked({ message: 'Not authenticated' })).toBeNull();
    expect(deletionBlockerMessage('something_new')).toContain('support@getvents.com');
  });
});
