# inbox-sweep

Claude-native inbox app. Claude does the reading/triage/drafting and mutates state files; the local server renders the cards and owns the Send button; the user clears cards from the Browser pane + chat. Every step is appended to `state/log.jsonl`.

## Where things live

| Path | Owns |
|---|---|
| `.claude/skills/inbox-sweep/SKILL.md` | **The sweep procedure and the card schema.** Canonical — the 9am scheduled task and every manual sweep run it. |
| `workflows/*.md` | **Follow-up workflow definitions** (trigger, thresholds, Drive resources, tone). User-editable; the skill executes whatever is there. |
| `voice/voice.md` | Writing style — greeting, sign-off, length, scheduling preferences |
| `context/me.md` | Who the user is, what they're building, track record, standing positions |
| `context/people.md` | Per-correspondent register and open threads |
| `state/cards/card-NN.json` | One card per file — the source of truth the UI renders |
| `state/attachments/card-NN/` | Files the user attached to that card's draft — the bytes; the card's `draft.attachments` holds the metadata |
| `state/sweep.json`, `state/log.jsonl` | Sweep metadata; append-only audit log (`{ts, actor, event, …}`, actors `claude`/`user:ui`/`server`/`prune`) |
| `state/setup.json` | What the setup screen has checked and armed — connector probe result, sending check, daily schedule, dismissal |
| `app/server.mjs` | UI on :4177, card actions, SMTP send, IMAP archive + reply-threading lookup, the setup checks and the daily timer |
| `app/prune.mjs` | Deletes cards cleared more than 7 days ago |
| `bin/js` | Finds a JS runtime (node or bun, incl. version managers) and runs a script with it |
| `.env` | Gmail app password + display name — written by the Setup tab or by hand, read by the server on every send/archive. **Claude never reads it**: never open it, never echo it, never commit it |

**Don't restate the sweep procedure here.** It lived in this file once and immediately drifted out of sync with the skill. One owner per fact: procedure and schema in the skill, workflows in `workflows/`, orientation here.

## Running a sweep

Say "run a sweep" / "sweep again" → invoke the **`inbox-sweep` skill** and follow it. Start the server first if needed (`preview_start` name `inbox-sweep`, http://localhost:4177).

**Always start it through `bin/js app/server.mjs`, never `node` directly**, and run `sh bin/js app/prune.mjs` for the pruner. There are no packages to install, so a start that fails is a missing *runtime*, not a missing dependency — and `bin/js` already looked in every place node hides (PATH, Homebrew, MacPorts, nvm, volta, fnm, asdf, mise, `~/.bun`) before saying so. **Read its message and pass it on; don't go hunting through the filesystem.** Installing a runtime is the user's call — offer the command, don't run it.

The UI's **Sync now** button runs the same skill headlessly (`POST /api/sweep` → `claude -p` with a read-only Gmail/Calendar allow-list). Same state files, so a sweep may already be in flight when the user asks for one — check `sweepRun` in `/api/state` before starting a second. The **daily routine** on the Setup tab fires that same path on a server timer, so a scheduled run can be in flight too.

## Setting up

A new install lands on the **Setup** tab, which checks what it claims: the connector probe, the context pass and the sending check each make the real call rather than reporting a setting. Two of its buttons shell out to `claude -p` the way Sync now does, each with its own narrow allow-list (`/api/setup/connectors`, `/api/setup/context`). The context pass writes all three files the sweep drafts from — `voice/voice.md`, `context/people.md`, `context/me.md` — in one read of the sent mail, because a draft is only as good as the weakest of them.

Everything headless here goes through `claude -p`, which has **its own login** — the Claude app being signed in does not sign in the CLI, and `claude --version` answers either way. That's why step 1 probes with a real run: an install that looks complete and can't do anything is the failure this screen exists to catch. A job that fails on auth says so in words, with the absolute path to the binary (`~/.local/bin` is usually not on the shell's PATH).

Keep the split it's built on: **Claude does the work, the user grants what only they can grant.** A step that needs a connector approved or an app password created gets instructions and a button that verifies the result — never a checkbox the user ticks to say they did it. If you add a step, it has to be able to prove itself.

The app password is typed into that screen and written to `.env` by the server. That path is the one place a secret moves through this codebase: it goes to `.env` and nowhere else — never into `state/`, never into `log.jsonl` (the address only), never back to the browser, which sees the masked shape. Keep it that way.

## Chat commands to honor

- `card N: <instruction>` — rewrite that card's draft per instruction (keep voice.md + context), bump history, log. The card UI has its own ai-tweak box that shells out to `claude -p`; both paths land in the same state files.
- `approve card N` — Send-button fallback: Gmail `create_draft` with `replyToMessageId: draft.lastMessageId`, set status `done`, log. User sends from Gmail.
- `apply archives` — for every `archive_queued` card: `unlabel_thread(threadId, ["INBOX"])` for each thread (bulk cards: every entry in `threads`), set `archived`, log each. Report the count.
- `accept/decline invite (card N)` — calendar `respond_to_event`, update the card, log.
- any preference — *"stop showing me X"*, *"always card Y"*, *"shorter sign-off"* — append it to the memory layer per the section above, log it, and name the file it went into. Never the skill.
- `set up the daily routine` — create it as a **local** routine (a local scheduled task on this machine), running the `inbox-sweep` skill daily at `schedule.time` from `state/setup.json`. Use the text in `schedule.prompt` from `/api/setup` verbatim; it carries the project path, the machine, and the `trigger: "routine"` marker the setup screen confirms itself by. Two things it is easy to get wrong: a **cloud** routine runs where this folder, this skill and the mail don't exist — and its failure reads as a wrong path rather than a wrong machine — and a new routine defaults to **Manual** permissions, so it stalls on its first tool call at 9am with nobody there. Tell the user to set it to **Auto** in **Code → Routines**, and offer to run it once so the connector approvals happen while they're watching. Set `added: true` and the time via `POST /api/setup/schedule`, but never mark the step done: only a real run does that. If you have no way to create a local routine, hand over the text and those steps instead.

## Committing

**One commit per item.** If a turn fixes a bug, removes a line of UI, and updates docs, that's three commits — not one "address feedback" commit. Each should stand alone: someone reading `git log` later should see what changed and why without opening a diff.

- Subject: what changed, imperative, no ticket noise.
- Body: the *why*, and for a bug the actual root cause — not "fixed archiving" but what Gmail was doing and why it looked like it worked.
- Never stage `.env`, `state/`, `context/me.md`, `context/people.md`, `voice/voice.md`, or the live `workflows/*.md` (the `*.example.md` templates and the README are fine); check `git status` after a broad `git add`.

## Preferences go in the memory layer, never in the code

This app is meant to be handed to someone else. So there is a hard line through the repo:

| Ships with the app | Belongs to this user (gitignored) |
|---|---|
| `.claude/skills/inbox-sweep/SKILL.md`, `app/`, `CLAUDE.md`, `*.example.md`, `README.md` | `voice/voice.md`, `context/me.md`, `context/people.md`, `workflows/*.md`, `state/`, `.env` |

**Never encode a user's preference on the left.** Not a sender to ignore, not a name, not a tuned threshold, not "skip the Tuesday digest". A preference written into the skill ships to the next person and is lost on the next update — and it makes the skill a description of one inbox instead of a procedure.

When the user asks for something — *"don't show morning briefs from ek-ai"*, *"always card anything from my accountant"*, *"stop offering 9am slots"* — write it, **in their words**, into:

- `voice/voice.md` — how a draft reads: greeting, length, tone, how they decline, meeting windows.
- `context/people.md` — anything keyed to a person or sender: who they are, the register, and the **don't card these** list. Durable facts only — what's open with someone is derived from the cards each sweep, never stored here.
- `context/me.md` — the user and their standing decisions: **sweep preferences** that aren't about one sender.
- `workflows/*.md` — when a follow-up fires, how many, in what tone.

Then log it and tell them which file it landed in. The sweep reads all four every run, so a preference stated once keeps applying with nothing to remember and nothing to re-deploy. If a request genuinely can't be expressed there, that's a gap in the memory layer worth naming — say so rather than quietly patching the skill.

**Asked for is not the same as inferred.** Everything above is the user stating a preference, and a stated preference is written straight into the file they named — `me.md` included. What a *sweep* works out on its own is held to a stricter rule: it may write `voice/voice.md` and `context/people.md` itself, but `context/me.md` it may only propose, as a card carrying the exact line and its heading. That file is the user's account of themselves, inferred from an outbox, and every line in it gets asserted in their name to someone else. Write what they said; propose what you concluded.

## Rules

- **Claude NEVER sends email.** Sending happens only via the server's Send button (a user click) or by the user in Gmail. `create_draft` and label changes are the only Gmail writes.
- Never edit a card the user is mid-editing without saying so; on conflict, the user's inline edit wins. Never resurrect a card they cleared.
- `draft.attachments` is the user's — only the UI puts files there. Carry it through any rewrite of a draft rather than replacing the draft wholesale, or the mail goes out without the screenshot it was written around. Not to be confused with `card.attachments`, which is the *incoming* mail's files as a sweep found them.
- Never write credentials, account numbers, passwords or API tokens into any state, context or workflow file.
- Log everything you do to state — one line per mutation.
- Two sweeps can run on the same day (9am task + a manual one). Re-read `state/cards/` immediately before writing, allocate ids from the current highest, and dedup by `threadId`.
