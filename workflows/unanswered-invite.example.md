---
name: unanswered_invite
enabled: true
trigger: a calendar invite or a request for time that you haven't responded to
silence_days: 3
max_followups: 1
applies_to: >
  Invites where you are an attendee with responseStatus "needsAction", and
  emails asking you to pick a time. Not event marketing or bulk invite blasts.
---

# Unanswered invite / RSVP

## What the draft must do
- **Check the calendar first** (`list_events`, primary). Decide from real availability, never from the invite alone.
- Follow the scheduling rules in `voice/voice.md` — your protected hours and your preferred window. If the proposed time is free and inside that window, confirm it in one line.
- If it clashes, or lands in protected hours, decline that slot and counter with 2–3 genuinely free slots inside your preferred window.
- Name the timezone explicitly — contacts may be in other zones.

## Prefer the calendar action over an email
If it's a real calendar invite, the right move is usually an RSVP, not a reply. Propose `accept/decline invite (card N)` in the card's `proposal` and only draft an email when there's something to say alongside it.

## Never
- Never accept anything inside your protected hours.
- Never propose a slot that collides with an existing event, including the buffer either side of a meeting that has travel implied.
- Never RSVP on your behalf — the card proposes, you confirm.
