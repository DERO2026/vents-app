# QR scanning and check-in (VENTS 1.4.0)

Status: code and local tests only. Nothing here has been tested on a phone,
and migration 0273 has NOT been applied to production.

## Who can check tickets in

- The camera scanner and Door Manager are for the event's own organizer and
  VENTS staff (admin, sub-admin). There is no delegated door-staff role
  (OEL-09): door staff sign in with the organizer's account.
- Server: `verify_entry_pass` / `manual_check_in` accept the ticket's
  organizer or an admin. With 0273, `verify_entry_pass_at_event` /
  `manual_check_in_at_event` also require the caller to manage the door's
  event (`is_event_door_manager`).

## What a scan checks (server, in order)

Signature (HMAC) → pass version and expiry (event day + 2 days) → ticket
exists → pass matches the ticket's event and holder → organizer or admin →
payment confirmed for paid tiers (0220) → status `active` (refunded and
cancelled are refused) → not already checked in. The ticket row is locked
(`FOR UPDATE`) and the update re-checks `checked_in = false`, so two doors
scanning one pass at once admit it once (tested: 4 simultaneous scans, one
admission).

Each check-in records the server time, the scanning account, and (since
1.4.0 for the camera scanner) the device id and gate. Every attempt,
including refusals, goes to `scan_log`.

## The door's event (QR-01, QR-09)

Before 1.4.0 the server was never told which event the door was for, so an
organizer's ticket for another of their events was checked in, and used up,
at the wrong door.

- App 1.4.0 refuses a pass whose event differs from the open event before
  calling the server, and looks up a typed code's event first. It refuses
  (never admits) on these client checks. These refusals are not logged on
  the server.
- With 0273 the server does the same check, logs the refusal in this
  event's scan log (without the other ticket's id) and returns `other_event`.
  The app uses 0273 when it exists and otherwise falls back to the old calls.
- Older app builds still in use keep the old behaviour until updated.

## Offline and poor connectivity

There is NO offline admission. A scan that gets no answer is shown as
"OFFLINE — RETRY" / "CONNECTION SLOW" and the guest is not admitted on the
device's say-so. This is deliberate: an offline device cannot know whether
the same pass (or a screenshot of it) was already used at another door.

A check-in whose answer was lost may still have been committed. One
automatic retry follows a timeout or network error. If this device had an
unanswered attempt for the same ticket and the server then says it was
checked in by the same account since that attempt (2-minute clock
tolerance, 15-minute memory), the result is "CHECK-IN CONFIRMED" with the
reason, instead of turning the guest away as a duplicate.

Known limit: door staff share the organizer's account, so a screenshot of
the same pass scanned at another door in the same minute as a lost answer
would also be shown as "confirmed" on this device. The window is small; the
fix would be for the server to return the device id of the first check-in.

## Ticket type

The result shows the ticket type (the name at purchase; a tier renamed later
keeps its purchase-time name, D2a). With 0273 an "already scanned" result
also shows the type and holder.

## Not built: tier mismatch at the door

There is no setting for which tier a door admits (e.g. a VIP entrance), so
there is nothing to compare a ticket's tier with. Flagging a tier mismatch
needs that definition first (owner decision).

## Camera

The camera permission primer appears before the system prompt (Apple
5.1.1(iv)). If the OS stops the camera (backgrounding, another app), the
scanner starts a fresh stream instead of freezing. A typed-code fallback
is available when the camera can't be used.
