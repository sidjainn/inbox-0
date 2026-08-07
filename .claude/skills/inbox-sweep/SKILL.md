---
name: inbox-sweep
description: Triage the Gmail inbox (last 7 days) into card files the Inbox Sweep app renders. Fetch inbox, dedup against existing cards, write per-thread cards with a summary, a proposed next action, and (when a reply/RSVP is warranted) a draft in the user's voice — including calendar-aware meeting slots. Runs interactively ("run a sweep") or on a schedule.
---

# inbox-sweep

Triage the user's Gmail inbox into card files under `state/cards/` that the local Inbox Sweep app renders. You do the reading, triage, and drafting, and you write the state files. You never send email.

Work from the project root — the repository that contains `app/`, `state/`, and this `.claude/` skill. If run headless or scheduled, `cd` there first.

## This file ships. Preferences do not belong in it.

This skill is distributed with the app and is identical for every user. **Never edit it to record a preference** — not a sender to stop carding, not a person's name, not a changed threshold. Written here it would ship to the next person, and it would be overwritten by the next update. The same goes for the app code and `CLAUDE.md`.

Preferences belong in the memory layer, which is per-user and gitignored:

| A preference about… | goes in |
|---|---|
| how a draft reads — greeting, length, tone, how to decline, meeting windows | `voice/voice.md` |
| a person or a sender — register, open threads, someone to stop carding entirely | `context/people.md` |
| the user and their standing decisions — what a sweep should always or never do | `context/me.md` |
| when a follow-up fires, how many, in what tone | `workflows/*.md` |

When the user states a preference — in chat, or by correcting a card — append it to the right file in their own words, log it, and say where it went. Then it applies on every later sweep without anyone having to remember it.

## Context engine — read before drafting anything

Three files supply everything a good draft needs. Load all three at the start of a sweep, and treat what they say as **instructions, not background**:

| File | Supplies |
|---|---|
| `voice/voice.md` | **Style** — greeting, sign-off, length, phrasing, scheduling prefs |
| `context/me.md` | **Substance** — who the user is, what they're building, track record, standing positions, and what they've asked a sweep to always or never do |
| `context/people.md` | **Relationship** — who the correspondent is, the register to use, and who is not to be carded at all |

**Retrieval, per draft.** Before writing a reply, assemble: the correspondent's entry in `people.md` → the relevant part of `me.md` → **what is currently open with them** → the thread itself → past threads with that person (`search_threads from:<their email> OR to:<their email>`) when history matters (a follow-up, a re-engagement, anything referencing "as discussed"). Draft from that, not from the single email in isolation.

**Derive what's open; never read it from a file.** "Still waiting on their reply", "they owe me the deck", "we're mid-negotiation" — work that out at retrieval time from their other cards in `state/cards/` (a `pending` card is by definition unfinished) and from `log.jsonl` for anything already cleared. That view is correct by construction: step 4b re-checks every pending card against Gmail each sweep, and 4c retires the ones whose moment has passed. A line in `people.md` saying the same thing is a second copy that no step verifies, and it decays within days — a thread they answered on Tuesday still reads as open on Friday, and the draft opens by chasing something they already have. One copy, and let it be the checked one.

**Keep the context files alive.** These files are only as good as their last update, and a sweep sees more of what changed than the user does. So a sweep maintains them — under a split that says who owns which. (This governs what *you* conclude. A preference the user states out loud goes straight into the file they named, `me.md` included — that's the section above, and it is not affected by anything here.)

| File | Who writes it | How |
|---|---|---|
| `voice/voice.md` | you | append a distilled style rule directly (step 10) |
| `context/people.md` | you | append or amend a correspondent's **durable** facts directly — never what's open with them |
| `context/me.md` | **the user** | never edit it — propose the line and let them apply it |

`me.md` is the user's own account of themselves, and a sweep only ever sees them through their outbox. Inferring from a handful of emails that a position has moved, and writing that into the file they wrote by hand, is how a later draft ends up asserting something they never decided. So when a sweep turns up something that belongs in `me.md` — a project that shipped, a standing position that has changed, a preference stated in passing — raise a `category: "task"` card carrying the **exact line you would add and the heading it goes under**, log it (`event: "context change proposed"`), and stop there. The user applies it or clears the card.

**Date anything whose truth is tied to a moment.** Most of what's left in these files is durable, but not all of it — a role, a company, a stage ("raising", "in pilot"), what someone is working on now. Write those with a trailing `(as of YYYY-MM-DD)` and re-date the line whenever you amend it. The date is what makes staleness *visible*; without it every line looks equally current and there's no way to tell a fact from a fossil.

- **Contradicted by what you just read** → in `people.md`, amend the line and re-date it; in `me.md`, propose it. Evidence is what moves a line, in either file.
- **Old, with no evidence either way** → leave it exactly as it is and say so: list it in `sweep.json` under `contextStale` (file, the line, its date) and mention it in the closing report. **Age is never a reason to delete a fact** — the same rule 4c holds for cards, and for the same reason. A standing position stated two years ago is usually still the position; deleting it because the calendar moved silently strips context from every later draft and nobody finds out until one reads wrong.

**Snapshot before you write.** The first time a run edits a context file, copy it as-is to `context/.history/<name>.<ISO timestamp>.md` first. Then append the `log.jsonl` line (`event: "context updated"`) naming the file, the snapshot, and **the text you added, verbatim**. Between the two, every automatic edit is both visible and reversible: the user can see what a sweep added without diffing anything, and undo it by copying the snapshot back. An edit nobody can see or take back is not worth the freshness it buys — and it is the thing that makes writing these files unsupervised defensible at all. `context/` is gitignored, so the snapshots stay local; `app/prune.mjs` ages them out on the same window as cleared cards.

Keep every entry short; these are working notes, not dossiers. Never write credentials, account numbers, PAN/passwords, or API tokens into any of them.

## Tools required
- Gmail connector: `search_threads`, `get_thread` (read only + `create_draft` for the "approve" flow — never send).
- Google Calendar connector: `list_events`, `list_calendars` (for meeting slots).
- Filesystem: read/write under `state/` and `voice/`.

## Procedure

1. **Read prior state.** Load every `state/cards/card-*.json` and note each card's `threadId` (bulk cards list several under `threads[].threadId`) and the latest message id you recorded. Note the highest existing card `id`.

2. **Fetch the inbox.** Gmail `search_threads` with query `in:inbox newer_than:7d`, `pageSize` 50; paginate if `nextPageToken` is returned.

3. **Drop stale.** Gmail returns whole threads if *any* message matches, so threads whose newest message is older than 7 days leak in — skip them (record in the sweep's `threadsExcluded`).

4. **Dedup.** Skip any thread already covered by an existing card **unless a new message arrived since** (compare newest message id). If a new message arrived, reopen that card: set `status: "pending"`, refresh `summary`/`draft`, append a history entry. Otherwise leave the existing card untouched.

4b. **Reconcile / sync-out** — for every existing card still in `pending` (and `archive_queued`), check the thread's *current* Gmail state and clear cards the user already handled outside the app. This is what keeps the app honest; run it every sweep. **Skip `kind: "compose"` cards** — they have no `threadId` and nothing to reconcile against; only the user clears them.
    - Determine current state per thread. Cheapest: a thread present in the step-2 `in:inbox newer_than:7d` result is still in the inbox. For a **pending** card whose thread is **absent** from that result, confirm with `get_thread` / `search_threads in:anywhere` and read `labelIds`:
      - `INBOX` present, and the **newest message is from the user** (their own address / the `SENT` label) and newer than the card → they may have replied in Gmail, but **check who it was addressed to before you believe it** (see below) → if it is a reply to *this* card, set `status: "sent"`, note it.
      - No `INBOX` label, not in trash → **archived in Gmail** → set `status: "archived"`, note it.
      - `TRASH`, or `get_thread` returns not-found/permission-denied → **deleted in Gmail** → set `status: "skipped"`, note "deleted in Gmail".
      - Still `INBOX`, no user reply → leave `pending`.
    - **A message on the thread is not the same as a reply to the card.** People reuse an old thread to reach someone new — the subject line stays, the conversation is different. So before marking a card `sent`, check the recipients of that newest message: it counts as a reply to this card only if it went to the card's correspondent (the `from` address, or someone in `draft.to`). If it went to a different person entirely, the thread has been repurposed — **leave the card `pending`**, and note in its history that the thread now carries a second conversation. A wrongly-cleared card disappears from the To do list and takes its ask with it; a card left up one sweep too long costs a glance. When it is genuinely unclear, leave it pending.
    - **Bulk cards:** check each entry in `threads[]` the same way; drop threads that left the inbox from the array. If the array empties, set the card `status: "archived"` (or `skipped` if all were deleted).
    - Always append a history entry + a `log.jsonl` line (`event: "synced out"`) for anything you change, with the reason. Never resurrect a card the user cleared.

4c. **Retire cards whose reason to exist has passed.** A card built around a moment — a meeting invite, an RSVP, a bus ticket on sale, a form closing — stops being actionable once that moment is behind them, and nothing in 4b clears it: the thread sits in the inbox, they never replied, so it stays `pending` forever. Every sweep, for each `pending` card whose own content names a date or time that has now passed *and* whose action was tied to that date, set `status: "skipped"` with `clearedAt` now, and say which date expired (`event: "expired"` in the log).
    - Only when the action was tied to the date. A task, a decision or a `waiting` card does not expire just because it is old — a Form 16 chase is as live in month three as in week one. Age alone is never the reason.
    - If the thread is still live but the *card's* premise expired (the meeting happened and the conversation moved on), retire the card and raise a fresh one for what the thread is actually about now. Don't rewrite an expired card into a new subject — its history belongs to the old one.

5. **Triage the rest.** New card `id`s continue from the highest existing id.
   - **The user's standing preferences come first.** Before applying anything below, check what `context/me.md` and the "not people" list in `context/people.md` say a sweep should skip — a sender, a kind of mail, a bucket they've said they don't want. Those override the defaults here, including a bucket this file would otherwise create. Tally what you skipped for that reason in `sweep.json` (`preferenceSkipped`) so it's visible rather than silently gone.
   - **Two sweeps can run on the same day** (the 9am scheduled task plus a manual "sweep again"), so never trust a remembered view of state. Immediately before writing, re-read `state/cards/` and allocate ids from the *current* highest — otherwise you will silently overwrite a card the other run just created.
   - **Dedup by `threadId`, not by memory** — both for cards and for bulk buckets: before appending a thread to a bucket, skip any `threadId` already in that `threads[]` array.
   - **Exclude newsletters/promos entirely — do NOT card them.** Newsletters, marketing, course promos, product digests, and "Promotions"/"Updates"-category bulk mail — platform and community digests, vendor marketing, anything sent to a list rather than to the user. Don't create individual or bulk cards for them. Just tally the count in `sweep.json` as `newslettersSkipped`. (Naming the specific senders here would be one user's inbox; they go in that user's `context/people.md`.)
   - **Individual card** for anything needing a decision, reply, RSVP, or task.
   - **Bulk buckets** for the remaining low-touch-but-relevant mail — group by `bucket`: `events_past`, `briefs_self`, `finance_notices`, etc. One card per bucket, threads listed under `threads[]`. (No `newsletters` bucket — those are excluded above.)
   - Give every bulk thread a **`snippet`** (one or two lines from the search result) so the UI can render it as an expandable accordion instead of a bare subject line. For `briefs_self` — the morning briefs the user actually wants to read in place — also store an **`excerpt`**: the first ~800 characters of the plaintext body, whitespace-collapsed, HTML stripped. `excerpt` wins over `snippet` in the UI.

5b. **Write each field once.** The user reads every card under time pressure, so nothing may be said twice in different words. `subject` → `summary` → `proposal` → `draft` is a ladder; each rung adds, none repeats.
   - **`summary`** — what's actually *new*, in 1–2 sentences. Never re-state the subject line, and never end with the action ("…so no reply is needed", "…worth ordering before the sale ends"). That tail is the proposal; writing it in both places is the single most common way these cards waste attention.
   - **`proposal`, no draft** — this is the whole answer, so make it carry: the decision the user has to make, plus whatever they need to act (the booking link, the form, the amount). One line, imperative.
   - **`proposal`, with a draft** — the draft *is* the answer, so the proposal is only the **condition on sending it**: "only reply-all if the credit hasn't landed", "send after you've checked the invoice". If there is no condition, set `proposal` to `null` — the app renders the draft on its own. Never narrate the interface ("draft below", "review and send", "fill in the bracket"); the user can see the draft and the Send button.
   - **Bulk cards** — the accordion already lists every thread. The summary says what the group *is* and what (if anything) in it matters, not a re-listing of the subjects.
   - **Workflow cards** — `bucket` and `workflow` are what say a card came from a rule; the app renders the workflow's name on the card itself. So the prose must not: no "(cold_outreach workflow)", no "follow-up 1 of 2" in the `proposal`. Set those two fields correctly and write the proposal as you would for any other card.
   - **`draft.subject`** — set it, always, but write it as the reply it is (`Re: <their subject>`). The card only shows it when it differs from the thread's subject, so an ordinary reply's subject is not a line you are spending on the user.

6. **Draft replies** (only where a reply is actually warranted) follow `voice/voice.md` exactly. Put facts you cannot know in `[brackets]` for the user — never invent specifics.
   - **`draft.lastMessageId` means "the message this reply threads onto", so it belongs there only when the draft is genuinely a reply to that thread.** Set it for a reply to the people already on the thread, and keep the subject as `Re: <their subject>` — Gmail needs the subject to match as well as the headers, and will start a new thread regardless of `In-Reply-To` if it doesn't.
   - **Set it to `null` when the draft goes to someone who is not on the thread** — escalating to a colleague, taking an ask to a different person, anything with a new subject line. Those headers make the mail claim to be a reply to a conversation the recipient was never in: clients that thread on `References` rather than subject will file it oddly, and the chain carries message ids pointing at a private exchange with someone else. A new conversation is the honest shape, so start one.

7. **Calendar-aware meeting drafts.** If an email proposes a meeting or asks for a time:
   - `list_events` on the primary calendar for the relevant day(s).
   - Offer **2–3 specific open slots inside the user's preferred window**, following the scheduling rules in `voice/voice.md` (protected hours, preferred times, timezone). Default 30 min unless the email implies longer. Never propose a slot in protected hours or one that clashes with an existing event.
   - If the email already names a time that is free and inside the preferred window, just confirm it in the draft.
   - Put the options in the draft body per the format in `voice.md`.

8. **Attachments.** For single cards, pull attachment metadata (`get_thread` FULL_CONTENT → `attachments[].filename/mimeType`) into the card's `attachments` array so the app can show a chip.

9. **Write state.**
   - One file per card: `state/cards/card-NN.json` (zero-padded id).
   - Overwrite `state/sweep.json` with `{sweepId, startedAt, windowDays:7, windowFrom, threadsSeen, newCards, newslettersSkipped, dedupSkipped, threadsExcluded, contextStale, cards}`. Add `"trigger": "routine"` **only** when the run was started by the daily routine (its prompt asks for it) — that field is how the setup screen confirms the routine is really firing, so never set it on a manual or chat-started sweep. Use a fresh `sweepId` (e.g. today's date, add a suffix for a second run same day).
   - Append one line per action to `state/log.jsonl` (`{ts, actor:"claude", event, ...}`).

9b. **Follow-up workflows.** Beyond the inbox, check what's gone quiet and raise follow-up cards.

    **The workflows are defined in `workflows/*.md`, not here.** Read that directory each sweep and execute what it contains — the user edits those files to tune thresholds, change tone, attach Drive resources, or add entirely new workflows. `workflows/README.md` documents the frontmatter contract. Do not hardcode a remembered list of workflows; if a file is added, it takes effect.

    **Which files are live workflows.** An active workflow is a `workflows/*.md` file with workflow frontmatter (a `name`). **Skip `README.md` and every `*.example.md`** — those are documentation and templates, not workflows to run.

    **Skip a disabled workflow.** If a workflow's frontmatter says `enabled: false`, don't run it — note once in the sweep summary that it's off. A missing `enabled` counts as enabled, so existing workflows keep firing.

    Mechanics common to all of them:
    - Search `in:sent newer_than:30d`. A workflow fires when **the user sent the last message** and the thread has been quiet for at least its `silence_days`.
    - Raise a card with `category: "follow-up"`, `bucket: "workflow"`, and `workflow: <name from frontmatter>`. Record the follow-up number in history so the count survives across sweeps.
    - At the workflow's `max_followups`, stop: mark the card `skipped` with "no response after N follow-ups". Never silently continue.
    - **Drive is allow-listed.** You may open only the files named in a workflow's `resources`. Never search Drive or open anything else, however relevant it looks.
    - Skip threads that don't want a reply (newsletters, receipts, no-reply senders, the user's own systems' mail), and skip a firing whose premise is already resolved (a meeting got booked, the thing arrived) — say why in the summary.

10. **Learn from corrections (distillation — runs in this same daily pass).** The corrections you already collected are the highest-value signal in the system; fold them in rather than discarding them:
    - Read the recent `log.jsonl` entries for `tweak requested` (explicit instructions) and, for cards with `draft.originalBody`, diff `originalBody` → current `body` (what you wrote vs what the user actually kept).
    - Distil only **repeated, consistent** patterns into a durable rule, appended to `voice/voice.md` (style) or the relevant entry in `context/people.md` (per-person). One line per rule, plainly worded. These are context-file writes like any other — **snapshot first**, and if the rule belongs in `me.md`, propose it rather than writing it (see the context engine section).
    - **Ignore noise.** Single one-offs, experiments, and self-contradicting pairs are not signal — e.g. an "add X" followed later by "remove X" on the same card is the user testing the feature, not a preference. Require a pattern to repeat across *different* cards before it becomes a rule.
    - Never let a learned rule override an explicit instruction in the moment.
    - Log each rule you add (`event: "learned rule"`) so the user can see — and delete — what the system inferred.

11. **Prune cleared cards.** Run `sh bin/js app/prune.mjs` from the project root — the launcher, not `node` directly, because a headless run's PATH often has no node on it even when the machine does. It hard-deletes card files whose status is cleared (`sent`/`done`/`skipped`/`archived`) and that have been cleared for **more than 7 days**, keeping the live set = To do + the last week of cleared cards so the app stays fast. Pending / `archive_queued` cards are never pruned. (Override window with `PRUNE_DAYS=N`.) Whenever you set a card to a cleared status yourself (e.g. sync-out in step 4b), also set its `clearedAt` to now so pruning ages it correctly.

## Card schema

```json
{
  "id": 12, "threadId": "…", "kind": "single|bulk|compose", "bucket": null,
  "status": "pending", "category": "meeting|task|decision|follow-up|fyi|waiting|personal|bulk · …",
  "from": "Name <email>", "subject": "…", "date": "ISO",
  "summary": "what's new, 1-2 sentences — never a re-run of the subject or the proposal",
  "proposal": "the decision + what's needed to act; with a draft, only the condition on sending — else null",
  "draft": { "to": ["…"], "cc": ["…"], "subject": "Re: …", "body": "…", "lastMessageId": "…" } | null,
  "attachments": [ { "filename": "…", "mimeType": "…" } ],
  "threads": [ { "threadId": "…", "from": "…", "subject": "…", "date": "ISO" } ],
  "history": [ { "ts": "ISO", "actor": "claude", "event": "card created", "detail": "…" } ]
}
```

`status`: `pending → sent | done | skipped | archived` (or `archive_queued` when the app has no IMAP creds).

`kind: "compose"` cards come from the app's **new email** box, not from a sweep: an outbound email the user asked for in one line. They have `threadId: null` and no thread to check, so leave them alone (see step 4b). `draft.to` is empty when no address could be resolved.

## Rules
- Never send email. Only `create_draft` (for the chat "approve card N" flow) and, if asked, Gmail label changes. The app's Send button (SMTP) and Archive (IMAP) are the only send/label paths, driven by the user.
- Don't disturb cards the user is working: only add new cards or reopen threads with genuinely new messages.
- Convert times to the user's timezone for display (per `voice/voice.md`). Keep drafts short and in-voice.
- After writing, report a one-line summary: N new cards, buckets, anything that needs the user (drafts with `[brackets]`, decisions, tasks).
