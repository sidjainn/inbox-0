---
name: unanswered_invite
trigger: a calendar invite or a request for time that sid hasn't responded to
silence_days: 3
max_followups: 1
applies_to: >
  Invites where he is an attendee with responseStatus "needsAction", and
  emails asking him to pick a time. Not event marketing or luma blasts.
---

# Unanswered invite / RSVP

## What the draft must do
- **Check the calendar first** (`list_events`, primary). Decide from real availability, never from the invite alone.
- If the proposed time is free **and in the afternoon**, confirm it in one line.
- If it clashes, or lands before 13:00 IST, decline that slot and counter with 2–3 genuinely free slots between **14:00 and 18:00 IST**. Mornings are protected focus time and are never offered.
- Name the timezone explicitly (IST) — several of his contacts are in Toronto and the US.

## Prefer the calendar action over an email
If it's a real calendar invite, the right move is usually an RSVP, not a reply. Propose `accept/decline invite (card N)` in the card's `proposal` and only draft an email when there's something to say alongside it.

## Never
- Never accept anything before 13:00 IST.
- Never propose a slot that collides with an existing event, including the buffer either side of a meeting that has travel implied.
- Never RSVP on his behalf — the card proposes, he confirms.
