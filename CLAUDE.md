# inbox-sweep

Claude-native inbox app. Claude does the reading/triage/drafting and mutates state files; the local server renders the cards and owns the Send button; the user clears cards from the Browser pane + chat. Every step is appended to `state/log.jsonl`.

## Layout

- `state/sweep.json` — current sweep metadata (id, window, counts, exclusions)
- `state/cards/card-NN.json` — one card per file; THE source of truth the UI renders
- `state/log.jsonl` — append-only audit log (`{ts, actor, event, ...}`; actors: `claude`, `user:ui`, `server`)
- `voice/voice.md` — sid's writing style; follow it for every draft
- `app/server.mjs` — serves UI on port 4177, handles card actions, sends approved replies via Gmail SMTP (`.env`)
- `.env` — Gmail app password (user-managed; never read it aloud, never commit)

## Card schema

`{id, threadId, kind: single|bulk, bucket, status, category, from, subject, date, summary, proposal, draft: {to, cc?, subject, body, lastMessageId} | null, threads?: [...], history: [...]}`

Statuses: `pending → sent | done | skipped | archived` (or `archive_queued` when no IMAP creds). `attachments?: [{filename, mimeType}]` shows chips linking to the Gmail thread.

Archive is real-time when `.env` has the app password: the server removes the `\Inbox` label over IMAP (`imapLabelThreads`). Undo Archive re-adds it. Without creds, Archive sets `archive_queued` and the user runs "apply archives" (below).

The full sweep procedure lives in the **`inbox-sweep` skill** (`.claude/skills/inbox-sweep/SKILL.md`) — it's the canonical version and is what the daily 9am scheduled task runs. The summary below mirrors it.

## Running a sweep ("run a sweep" / "sweep again")

1. Start server if needed: `preview_start` name `inbox-sweep`; open http://localhost:4177.
2. Gmail MCP `search_threads` query `in:inbox newer_than:7d`, pageSize 50 (paginate if needed).
3. Drop threads whose last inbox message is older than 7 days (search matches whole threads; stale ones leak in).
4. Dedup against existing cards by `threadId`: skip threads already carded UNLESS a new message arrived since (compare latest message id) — then reopen the card (`status: pending`) with an updated summary and note in history.
4b. **Reconcile / sync-out** (run every sweep): for each still-`pending` card, check the thread's current Gmail state and clear what the user handled directly — replied in Gmail → `sent`; archived → `archived`; deleted/trashed/not-found → `skipped`. For bulk cards, drop threads that left the inbox; empty the array → clear the card. Log each change as `event: "synced out"`. Never resurrect a cleared card.
5. Triage: **exclude newsletters/promos/marketing/digests entirely — never card them** (just tally `newslettersSkipped`). Individual card for anything needing a decision/reply/rsvp; bulk buckets (`events_past`, `briefs_self`, `finance_notices`, …) for the remaining relevant mail. Ids continue from the highest existing card id.
6. Drafts follow `voice/voice.md`. Unknown facts go in `[brackets]` for the user to tweak — never invent specifics. For single cards, fetch attachment metadata (`get_thread` FULL_CONTENT → `attachments[].filename/mimeType`) into the card's `attachments` array.
   - **Meeting emails:** if the email proposes/asks for a time, `list_events` on the primary calendar and offer 2–3 free **afternoon** slots (14:00–18:00 IST; mornings are focus time — never offer them). Never clash with an existing event. See voice.md → "Scheduling & meeting replies".
7. Write card files, update `sweep.json`, append log entries (actor `claude`).
8. **Prune:** run `node app/prune.mjs` — hard-deletes cleared cards (`sent`/`done`/`skipped`/`archived`) cleared more than 7 days ago (keeps live set = To do + last week cleared; pending never pruned). The server stamps `clearedAt` when a card is cleared; set it yourself when clearing via sync-out.

## Chat commands to honor

- `card N: <instruction>` — rewrite that card's draft per instruction (keep voice.md), bump history, log. (The card UI also has its own ai-tweak box — server shells out to `claude -p --model haiku` using the local login; both paths land in the same state files.)
- `approve card N` — Send-button fallback: Gmail MCP `create_draft` with `replyToMessageId: draft.lastMessageId`, then set status `done`, log. User sends from Gmail.
- `apply archives` — for every card with status `archive_queued`: `unlabel_thread(threadId, ["INBOX"])` for each thread (bulk cards: every entry in `threads`), then status `archived`, log each thread. Report count.
- `accept/decline invite (card N)` — calendar MCP `respond_to_event`, then update card, log.
- `sweep again` — procedure above.

## Rules

- Claude NEVER sends email. Sending happens only via the server's Send button (user click) or by the user in Gmail. `create_draft` is the only Gmail write besides labels.
- Never edit a card the user is mid-editing without saying so; on conflict, user's inline edit wins.
- Log everything you do to state (one line per mutation).
