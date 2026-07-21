# Inbox Sweep

Claude-native email triage. Claude reads your Gmail inbox (last 7 days), writes one card per thing-that-needs-you into `state/`, and a tiny local server renders them at **http://localhost:4177**. You clear cards with buttons and by talking to Claude. Everything is logged to `state/log.jsonl`.

## Runs automatically at 9am

A scheduled task (`inbox-sweep-daily`) runs the sweep every morning at 9:00, so cards are waiting when you open the page — no chat needed. It runs while this app is open; if the app was closed at 9am, it runs on next launch. Manage it in the **Scheduled** section of the sidebar. First time, click **Run now** once so it pre-approves the Gmail + Calendar connectors (otherwise the first scheduled run pauses on permission prompts). You can still sweep manually any time (below).

## Daily use (manual, ~2 min)

1. Open this folder in Claude Code, say **"run a sweep"**.
2. Cards appear in the Browser pane, **newest first**, split across tabs — **To do · Sent · Archived · Done · Skipped** (each with a live count). "To do" is your working set; cleared cards move to their tab so the list never piles up. The four card buttons:
   - **Send Reply** — sends the draft over Gmail SMTP, right from the card (needs the app password; see below). Card stamps *sent*.
   - **Archive** — with the app password set, archives the thread in **real Gmail immediately** over IMAP (removes the INBOX label; thread stays in All Mail, nothing deleted). The card then shows **Undo Archive**, which re-adds the label. Without the password, Archive falls back to queuing — say **"apply archives"** in chat and Claude archives via the connector.
   - **Done** — marks the card handled; no Gmail action (e.g. after you read an attachment in Gmail yourself).
   - **Skip** — dismisses the card; no Gmail action, no follow-up expected.

   Also on each draft card:
   - **ai tweak box** (under the draft): type an instruction — "shorter", "firmer", "mention I'm out Friday" — hit **rewrite**. The server runs `claude -p` headless (your login, no per-token billing) with your voice.md + card context; the draft updates in place. Iterate freely; every instruction is logged. Expect ~7 s per rewrite — that's the CLI cold-start floor, not the model.
   - **attachment chips** — if the email has attachments, a chip shows the filename; click it to open the thread in Gmail (the connector can't fetch attachment content, so viewing/downloading happens in Gmail).
   - or edit the draft inline, or tell Claude in chat: `card 3: shorter, mention I'm out Friday`
3. Header shows `N / M cleared`. Done when it stamps *inbox swept*.

## One-time: the app password (Send + Archive)

One Gmail app password powers **both** Send (SMTP) and Archive (IMAP). The Claude connector has no send tool and the app can't call the connector, so both are done by **you**, via this app:

1. Google Account → Security → 2-Step Verification → **App passwords** → create one named `inbox-sweep`
2. Gmail → Settings → Forwarding and POP/IMAP → **Enable IMAP** (needed for real Archive; Send works without it)
3. `cp .env.example .env`, paste the password in — **you** do this, Claude never touches it
4. Restart the server

No `.env` → Send is disabled (`approve card N` → Gmail draft) and Archive queues (`apply archives` → Claude archives via connector).

> Note: Send (SMTP) and Archive (IMAP) are exercised live only once your password is set — until then they're built but unverified against your account, same as any first real send.

## How drafting matches your voice

`voice/voice.md` was mined from ~25 of your sent emails (greeting habits, sign-off "Regards, sid", length, follow-up phrasing). Every draft follows it. Edit the file to steer; Claude re-reads it each sweep. Facts Claude can't know arrive as `[bracketed placeholders]` — tweak before sending.

## Design decisions & edge cases

- **7-day window.** Sweeps dedup by `threadId`, so overlapping windows don't duplicate cards; a thread with a new message gets its card reopened.
- **Newsletters/promos are excluded** — they never become cards (the sweep tallies them as `newslettersSkipped` and moves on). Transactional/finance, event, brief, and personal mail still get cards.
- **Sync-out.** Every sweep re-checks pending cards against live Gmail: replied → Sent, archived → Archived, deleted → Skipped, so the app tracks what you do in Gmail directly.
- **Pruning keeps it fast.** Cleared cards (Sent/Archived/Done/Skipped) are hard-deleted 7 days after they clear (`app/prune.mjs`, run by the daily sweep). To do never prunes — open loops stay until handled. History lives on in `state/log.jsonl`.
- **SMTP replies thread by subject** (`Re: …`). Gmail groups them fine; the connector doesn't expose RFC-822 Message-IDs, so `In-Reply-To` can't be set. If a recipient's client splits the thread, use `approve card N` (real Gmail draft, perfectly threaded) instead.
- **Sent replies land in your Gmail Sent folder** (Gmail does this for SMTP app-password sends automatically).
- **Nothing is deleted, ever.** "Archive" only removes the INBOX label; threads stay searchable.
- **Payments/renewals** (e.g. Google One) become decision cards — the app never touches money.
- **Attachments** aren't fetched; cards link you to Gmail for those.
- **Your own automation mail** (silent-mind briefs) gets bucketed for bulk archive; ask Claude for a Gmail filter if you want them to skip the inbox entirely.

## Files

    app/server.mjs      zero-dependency node server (UI + actions + SMTP)
    app/ui/index.html   the card feed
    state/              ALL state: sweep.json, cards/card-NN.json, log.jsonl
    voice/voice.md      your writing style
    CLAUDE.md           the sweep procedure Claude follows
