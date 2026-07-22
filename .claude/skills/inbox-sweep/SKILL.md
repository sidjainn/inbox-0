---
name: inbox-sweep
description: Triage the Gmail inbox (last 7 days) into card files the Inbox Sweep app renders. Fetch inbox, dedup against existing cards, write per-thread cards with a summary, a proposed next action, and (when a reply/RSVP is warranted) a draft in the user's voice — including calendar-aware afternoon meeting slots. Runs interactively ("run a sweep") or on a schedule.
---

# inbox-sweep

Triage Siddharth's Gmail inbox into card files under `state/cards/` that the local Inbox Sweep app renders. You do the reading, triage, and drafting, and you write the state files. You never send email.

Project root: `/Users/sid-j/inbox-0`. Work there. If run headless/scheduled, `cd` there first.

## Context engine — read before drafting anything

Three files supply everything a good draft needs. Load all three at the start of a sweep:

| File | Supplies |
|---|---|
| `voice/voice.md` | **Style** — greeting, sign-off, length, phrasing, scheduling prefs |
| `context/me.md` | **Substance** — who he is, ek-ai, track record, standing positions |
| `context/people.md` | **Relationship** — who the correspondent is and the register to use |

**Retrieval, per draft.** Before writing a reply, assemble: the correspondent's entry in `people.md` → the relevant part of `me.md` → the thread itself → past threads with that person (`search_threads from:<their email> OR to:<their email>`) when history matters (a follow-up, a re-engagement, anything referencing "as discussed"). Draft from that, not from the single email in isolation.

**Keep the context files alive.** When a sweep reveals something durable — a new recurring correspondent, a changed relationship, a new standing position, a project moving on — append a bullet to `people.md` or `me.md` and note it in the log. Keep entries short; these are working notes, not dossiers. Never write credentials, account numbers, PAN/passwords, or API tokens into them.

## Tools required
- Gmail connector: `search_threads`, `get_thread` (read only + `create_draft` for the "approve" flow — never send).
- Google Calendar connector: `list_events`, `list_calendars` (for meeting slots).
- Filesystem: read/write under `state/` and `voice/`.

## Procedure

1. **Read prior state.** Load every `state/cards/card-*.json` and note each card's `threadId` (bulk cards list several under `threads[].threadId`) and the latest message id you recorded. Note the highest existing card `id`.

2. **Fetch the inbox.** Gmail `search_threads` with query `in:inbox newer_than:7d`, `pageSize` 50; paginate if `nextPageToken` is returned.

3. **Drop stale.** Gmail returns whole threads if *any* message matches, so threads whose newest message is older than 7 days leak in — skip them (record in the sweep's `threadsExcluded`).

4. **Dedup.** Skip any thread already covered by an existing card **unless a new message arrived since** (compare newest message id). If a new message arrived, reopen that card: set `status: "pending"`, refresh `summary`/`draft`, append a history entry. Otherwise leave the existing card untouched.

4b. **Reconcile / sync-out** — for every existing card still in `pending` (and `archive_queued`), check the thread's *current* Gmail state and clear cards the user already handled outside the app. This is what keeps the app honest; run it every sweep.
    - Determine current state per thread. Cheapest: a thread present in the step-2 `in:inbox newer_than:7d` result is still in the inbox. For a **pending** card whose thread is **absent** from that result, confirm with `get_thread` / `search_threads in:anywhere` and read `labelIds`:
      - `INBOX` present, and the **newest message is from the user** (sidjainn@gmail.com / `SENT`) and newer than the card → **you replied in Gmail** → set card `status: "sent"`, note it.
      - No `INBOX` label, not in trash → **archived in Gmail** → set `status: "archived"`, note it.
      - `TRASH`, or `get_thread` returns not-found/permission-denied → **deleted in Gmail** → set `status: "skipped"`, note "deleted in Gmail".
      - Still `INBOX`, no user reply → leave `pending`.
    - **Bulk cards:** check each entry in `threads[]` the same way; drop threads that left the inbox from the array. If the array empties, set the card `status: "archived"` (or `skipped` if all were deleted).
    - Always append a history entry + a `log.jsonl` line (`event: "synced out"`) for anything you change, with the reason. Never resurrect a card the user cleared.

5. **Triage the rest.** New card `id`s continue from the highest existing id.
   - **Two sweeps can run on the same day** (the 9am scheduled task plus a manual "sweep again"), so never trust a remembered view of state. Immediately before writing, re-read `state/cards/` and allocate ids from the *current* highest — otherwise you will silently overwrite a card the other run just created.
   - **Dedup by `threadId`, not by memory** — both for cards and for bulk buckets: before appending a thread to a bucket, skip any `threadId` already in that `threads[]` array.
   - **Exclude newsletters/promos entirely — do NOT card them.** Newsletters, marketing, course promos, product digests, "Promotions"/"Updates"-category bulk mail (substack, LinkedIn newsletters, Product Hunt/Groww/alphasignal digests, Maven/Scaler promos, vendor marketing, etc.) are skipped. Don't create individual or bulk cards for them. Just tally the count in `sweep.json` as `newslettersSkipped`.
   - **Individual card** for anything needing a decision, reply, RSVP, or task.
   - **Bulk buckets** for the remaining low-touch-but-relevant mail — group by `bucket`: `events_past`, `briefs_self`, `finance_notices`, etc. One card per bucket, threads listed under `threads[]`. (No `newsletters` bucket — those are excluded above.)
   - Give every bulk thread a **`snippet`** (one or two lines from the search result) so the UI can render it as an expandable accordion instead of a bare subject line. For `briefs_self` — the morning briefs he actually wants to read in place — also store an **`excerpt`**: the first ~800 characters of the plaintext body, whitespace-collapsed, HTML stripped. `excerpt` wins over `snippet` in the UI.

6. **Draft replies** (only where a reply is actually warranted) follow `voice/voice.md` exactly. Put facts you cannot know in `[brackets]` for the user — never invent specifics.

7. **Calendar-aware meeting drafts.** If an email proposes a meeting or asks for a time:
   - `list_events` on the primary calendar for the relevant day(s).
   - Offer **2–3 specific open slots in the afternoon (14:00–18:00 IST)** — mornings are focus time, never propose them. Default 30 min unless the email implies longer. Never propose a slot that clashes with an existing event.
   - If the email already names a fixed afternoon time and the calendar is free, just confirm it in the draft.
   - Put the options in the draft body per the format in `voice.md`.

8. **Attachments.** For single cards, pull attachment metadata (`get_thread` FULL_CONTENT → `attachments[].filename/mimeType`) into the card's `attachments` array so the app can show a chip.

9. **Write state.**
   - One file per card: `state/cards/card-NN.json` (zero-padded id).
   - Overwrite `state/sweep.json` with `{sweepId, startedAt, windowDays:7, windowFrom, threadsSeen, newCards, newslettersSkipped, dedupSkipped, threadsExcluded, cards}`. Use a fresh `sweepId` (e.g. today's date, add a suffix for a second run same day).
   - Append one line per action to `state/log.jsonl` (`{ts, actor:"claude", event, ...}`).

9b. **Follow-up workflows.** Beyond the inbox, check what's gone quiet and raise follow-up cards. Search `in:sent newer_than:30d`; for each thread where **sid sent the last message** and **no reply has arrived in ≥ 3 days**, decide which workflow applies and card it (`category: "follow-up"`, `bucket: "workflow"`, and a `workflow` field naming the rule). Default **2 follow-ups** per thread, then stop and mark the card `skipped` with "no response after 2 follow-ups" — individual workflows may override that count.

    | Workflow | Trigger | Draft should |
    |---|---|---|
    | `cold_outreach` | Cold/semi-cold pitch or intro (see the outreach list in `people.md`) with no reply | Short, add one *new* piece of value or a concrete artifact — never just "bumping this". 2 max, second one closes gracefully ("I'll leave it here — happy to reconnect if it becomes relevant.") |
    | `awaiting_reply` | He asked something of a vendor/service/company and it's gone quiet (e.g. Form 16, BPCL) | Restate the ask in one line + the concrete impact. Firm register, never rude. Escalate by adding the right people, not by sharpening tone. Up to 3. |
    | `owed_reply` | An **inbound** thread he never answered | Don't invent a reply — resurface the card with a short draft answering the actual question, `[bracketed]` where unknown. |
    | `unanswered_invite` | Invite/RSVP he hasn't responded to | Check the calendar; propose accept/decline. Afternoons only. |

    Skip threads that don't want a reply (newsletters, receipts, no-reply senders, his own silent-mind mail). Record the follow-up number in the card's history so the count is auditable across sweeps.

10. **Learn from corrections (distillation — runs in this same daily pass).** The corrections you already collected are the highest-value signal in the system; fold them in rather than discarding them:
    - Read the recent `log.jsonl` entries for `tweak requested` (explicit instructions) and, for cards with `draft.originalBody`, diff `originalBody` → current `body` (what you wrote vs what he actually kept).
    - Distil only **repeated, consistent** patterns into a durable rule, appended to `voice/voice.md` (style) or the relevant entry in `context/people.md` (per-person). One line per rule, plainly worded.
    - **Ignore noise.** Single one-offs, experiments, and self-contradicting pairs are not signal — e.g. an "add X" followed later by "remove X" on the same card is him testing the feature, not a preference. Require a pattern to repeat across *different* cards before it becomes a rule.
    - Never let a learned rule override an explicit instruction in the moment.
    - Log each rule you add (`event: "learned rule"`) so he can see — and delete — what the system inferred.

11. **Prune cleared cards.** Run `node app/prune.mjs` from the project root. It hard-deletes card files whose status is cleared (`sent`/`done`/`skipped`/`archived`) and that have been cleared for **more than 7 days**, keeping the live set = To do + the last week of cleared cards so the app stays fast. Pending / `archive_queued` cards are never pruned. (Override window with `PRUNE_DAYS=N`.) Whenever you set a card to a cleared status yourself (e.g. sync-out in step 4b), also set its `clearedAt` to now so pruning ages it correctly.

## Card schema

```json
{
  "id": 12, "threadId": "…", "kind": "single|bulk", "bucket": null,
  "status": "pending", "category": "meeting|task|decision|follow-up|fyi|waiting|personal|bulk · …",
  "from": "Name <email>", "subject": "…", "date": "ISO",
  "summary": "what it's about (2-3 sentences)",
  "proposal": "the proposed next action",
  "draft": { "to": ["…"], "cc": ["…"], "subject": "Re: …", "body": "…", "lastMessageId": "…" } | null,
  "attachments": [ { "filename": "…", "mimeType": "…" } ],
  "threads": [ { "threadId": "…", "from": "…", "subject": "…", "date": "ISO" } ],
  "history": [ { "ts": "ISO", "actor": "claude", "event": "card created", "detail": "…" } ]
}
```

`status`: `pending → sent | done | skipped | archived` (or `archive_queued` when the app has no IMAP creds).

## Rules
- Never send email. Only `create_draft` (for the chat "approve card N" flow) and, if asked, Gmail label changes. The app's Send button (SMTP) and Archive (IMAP) are the only send/label paths, driven by the user.
- Don't disturb cards the user is working: only add new cards or reopen threads with genuinely new messages.
- Convert everything to IST for display. Keep drafts short and in-voice.
- After writing, report a one-line summary: N new cards, buckets, anything that needs the user (drafts with `[brackets]`, decisions, tasks).
