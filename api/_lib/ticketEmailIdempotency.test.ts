import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// N-03: the ticket email's network-error retry could deliver the same email
// twice (a timeout after Resend accepted the first attempt). Both attempts
// must carry one Idempotency-Key, and every request must use a fresh one so
// a deliberate resend later is not suppressed.

afterEach(() => { vi.unstubAllGlobals(); delete process.env.RESEND_API_KEY; });

describe('sendTicketEmailResend', () => {
  it('a retry after a network error reuses the same Idempotency-Key', async () => {
    process.env.RESEND_API_KEY = 're_test';
    const calls: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      calls.push(init);
      if (calls.length === 1) throw new Error('socket hang up');
      return new Response('{}', { status: 200 });
    }));
    const mod: any = await import('../notify/status-email');
    expect(typeof mod.sendTicketEmailResend).toBe('function');
    const ok = await mod.sendTicketEmailResend('a@example.com', 'S', '<p/>', 'ticket-email/k1');
    expect(ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0].headers['Idempotency-Key']).toBe('ticket-email/k1');
    expect(calls[1].headers['Idempotency-Key']).toBe('ticket-email/k1');
  });

  it('the handler derives the key per request (fresh UUID) and per recipient', () => {
    const src = readFileSync(join(__dirname, '..', 'notify', 'status-email.ts'), 'utf8');
    expect(src).toMatch(/const requestKey = crypto\.randomUUID\(\);/);
    expect(src).toMatch(/sendTicketEmailResend\(attendeeEmail,[^\n]*`ticket-email\/\$\{requestKey\}\//);
  });
});
