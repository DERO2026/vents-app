// Event times shown in emails (TIX-11).
//
// Events are created and held in Nigeria time (src/lib/regionConfig.ts:
// timezoneOffset '+01:00'). Formatting without an explicit zone used the
// server's own zone -- UTC on serverless functions -- so emails showed every
// event one hour early, and an event between 00:00 and 00:59 on the previous
// day. The zone is now fixed to Africa/Lagos and labelled WAT. Lagos has no
// daylight saving, so the label is always correct; it is written out rather
// than taken from Intl because some ICU builds print "GMT+1" instead.
export const EVENT_TIME_ZONE = 'Africa/Lagos';
export const EVENT_TIME_ZONE_LABEL = 'WAT';

export function formatEventDateTime(eventDate: string | null | undefined): string {
  if (!eventDate) return 'See app';
  const d = new Date(eventDate);
  if (Number.isNaN(d.getTime())) return 'See app';
  const text = d.toLocaleString('en-NG', { dateStyle: 'full', timeStyle: 'short', timeZone: EVENT_TIME_ZONE });
  return `${text} ${EVENT_TIME_ZONE_LABEL}`;
}
