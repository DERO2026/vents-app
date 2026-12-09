import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatEventDateTime, EVENT_TIME_ZONE } from './eventTime';

// TIX-11: event times in emails are shown in Africa/Lagos (WAT, UTC+1, no
// daylight saving) whatever zone the server process runs in. The suite is run
// under several TZ values (see the release notes); every expectation below is
// independent of the process zone.
describe('formatEventDateTime (Africa/Lagos, WAT)', () => {
  const cases: Array<[string, string]> = [
    // evening event stored in UTC
    ['2026-12-20T18:00:00Z', 'Sunday, 20 December 2026 at 19:00 WAT'],
    // the same instant stored with the Nigeria offset
    ['2026-12-20T19:00:00+01:00', 'Sunday, 20 December 2026 at 19:00 WAT'],
    // just after midnight in Lagos: still the previous day in UTC
    ['2026-12-30T23:30:00Z', 'Thursday, 31 December 2026 at 00:30 WAT'],
    // exactly midnight in Lagos
    ['2026-12-19T23:00:00Z', 'Sunday, 20 December 2026 at 00:00 WAT'],
    // one minute before midnight in Lagos: must stay on the same day
    ['2026-12-20T22:59:00Z', 'Sunday, 20 December 2026 at 23:59 WAT'],
    // year boundary
    ['2026-12-31T23:00:00Z', 'Friday, 1 January 2027 at 00:00 WAT'],
    // month boundary, non-leap year
    ['2027-02-28T23:30:00Z', 'Monday, 1 March 2027 at 00:30 WAT'],
    // leap day
    ['2028-02-28T23:30:00Z', 'Tuesday, 29 February 2028 at 00:30 WAT'],
    // mid-year (Lagos never changes offset)
    ['2027-07-15T11:00:00Z', 'Thursday, 15 July 2027 at 12:00 WAT'],
  ];
  for (const [input, expected] of cases) {
    it(`${input} -> ${expected}`, () => {
      expect(formatEventDateTime(input)).toBe(expected);
    });
  }

  it('falls back to "See app" for a missing or unreadable date', () => {
    expect(formatEventDateTime(null)).toBe('See app');
    expect(formatEventDateTime(undefined)).toBe('See app');
    expect(formatEventDateTime('')).toBe('See app');
    expect(formatEventDateTime('not a date')).toBe('See app');
  });

  it('uses a fixed zone, not the server zone', () => {
    expect(EVENT_TIME_ZONE).toBe('Africa/Lagos');
  });

  it('the ticket confirmation email formats its date only through this helper', () => {
    const src = readFileSync(resolve(__dirname, '../notify/status-email.ts'), 'utf8');
    expect(src).toContain("import { formatEventDateTime } from '../_lib/eventTime.js'");
    expect(src).toContain('formatEventDateTime(ev.event_date)');
    expect(src).not.toMatch(/toLocaleString\('en-NG',\s*\{\s*dateStyle/);
  });
});
