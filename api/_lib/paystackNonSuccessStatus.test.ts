import { describe, it, expect } from 'vitest';
import { paystackNonSuccessStatus } from '../webhook/paystack';

// Wallet batch W5 (server side): an in-progress Paystack transaction (bank
// transfer / USSD) used to be reported to the app as "failed".
describe('paystackNonSuccessStatus', () => {
  it.each(['ongoing', 'pending', 'processing', 'queued'])('%s is pending, not failed', (s) => {
    expect(paystackNonSuccessStatus(s)).toBe('pending');
  });
  it('abandoned stays abandoned', () => { expect(paystackNonSuccessStatus('abandoned')).toBe('abandoned'); });
  it.each(['failed', 'reversed', undefined, null, 42])('%s is failed', (s) => {
    expect(paystackNonSuccessStatus(s)).toBe('failed');
  });
});
