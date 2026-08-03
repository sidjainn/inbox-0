# Inbox Sweep

A Claude-native inbox triage app. Claude reads your Gmail, decides what actually needs you, and writes a **card** for each one — with a summary, a proposed next action, and (where a reply is warranted) a draft written in your voice. A tiny local server renders those cards at **http://localhost:4177**, and you clear them with buttons or by talking to Claude.

Every card, every click, and every draft revision lands on your filesystem. Nothing is hidden in a database.

---

## The idea

Most "AI email" tools try to be the whole product: their model, their backend, their UI. This one splits the job along the line of what each side is actually good at.

| | Owns |
|---|---|
| **Claude** | Reading the inbox, triage, summaries, proposed actions, drafting in your voice, mutating state files |
| **The app** | Rendering cards, the Send button, real Gmail archive, the audit log |
| **You** | Every irreversible action — sending, archiving, deciding |

Claude never sends email. The app never decides what matters. State is plain JSON on disk, so both sides — and you — can read and edit it.

```
Gmail ──> Claude (sweep: triage + draft) ──> state/cards/*.json ──> local server ──> browser
                                                    ^                     |
                                                    └── your clicks ──────┘
```

---

## Quick start

```bash
# 1. clone, then open the folder in Claude Code
# 2. start the server (or let Claude do it)
node app/server.mjs        # http://localhost:4177

# 3. in Claude Code, say:
"run a sweep"
```

Requires Node 18+ and the Gmail + Google Calendar connectors enabled in Claude. No npm install — the server has **zero dependencies** (`node:http`, `node:tls`, `node:child_process`).

### One-time: the app password (enables Send + Archive)

One Gmail app password powers **both** Send (SMTP) and Archive (IMAP). Claude's Gmail connector has no send tool, and the local server can't call the connector — so both are done by the app on your click:

1. Google Account → Security → 2-Step Verification → **App passwords** → create one named `inbox-sweep`
2. Gmail → Settings → Forwarding and POP/IMAP → **Enable IMAP** (needed for Archive; Send works without it)
3. `cp .env.example .env` and paste the password in — **you** do this; Claude never reads it
4. Restart the server

Without `.env` nothing breaks, it just degrades gracefully: Send is disabled (say `approve card N` → Claude makes a Gmail draft you send), and Archive queues locally (say `apply archives` → Claude archives via the connector).

---

## Daily use

Cards appear **newest first**, split across tabs — **To do · Sent · Archived · Done · Skipped** — each with a live count. "To do" is your working set; cleared cards move to their own tab so the list never piles up.

**The four buttons on every card:**

| Button | What it does |
|---|---|
| **Send Reply** | Sends the draft over Gmail SMTP straight from the card. Lands in your Gmail Sent folder. |
| **Archive** | Archives the thread in **real Gmail** immediately over IMAP (removes the `\Inbox` label). Becomes **Undo Archive**, which puts it back. |
| **Done** | Marks the card handled. No Gmail action. |
| **Skip** | Dismisses the card. No Gmail action. |

**Also on each draft card:**

- **AI tweak box** — type an instruction ("shorter", "firmer", "mention I'm out Friday") and hit **rewrite**. The server shells out to `claude -p` headless using your existing login (no per-token billing) with your `voice.md` + the card's context. Expect ~7–15 s; that's the CLI cold-start floor, not the model.
- **Inline editing** — click into the draft and type; saves on click-away.
- **Attachment chips** — filename + type, linking to the thread in Gmail.
- Or steer it from chat: `card 3: shorter, mention I'm out Friday`

### New email

The box above the tabs goes the other way: instead of triaging what arrived, you say what you want sent.

```
ask aditya how the pharma pilot numbers are looking, need them before friday
```

Hit **compose** and you get a card like any other — summary, proposed action, draft, tweak box, Send button:

- **The recipient is resolved from `context/people.md`**, so first names work. No address is ever invented: if it can't find a real one, the card says `[no recipient resolved]`, Send stays disabled, and you name the address in chat (`card 23: send it to priya@northwind.com`).
- The draft follows `voice/voice.md` and matches the register recorded for that person.
- Facts it can't know arrive as `[bracketed placeholders]` for you to fill.
- Compose cards have no Gmail thread yet, so they get **Done** instead of **Archive**. Sending starts a new thread.
- Same ~10–20 s CLI cold start as the tweak box.

---

## What a sweep actually does

1. **Fetch** — `in:inbox newer_than:7d` from the Gmail connector.
2. **Drop stale** — Gmail returns a whole thread if *any* message matches, so threads whose newest message is older than 7 days get filtered out.
3. **Dedup** — threads already carded are skipped, unless a new message arrived (then the card reopens with a refreshed summary).
4. **Sync-out** — every still-pending card is re-checked against live Gmail, so anything you handled *directly in Gmail* clears itself:
   - replied there → **Sent**
   - archived there → **Archived**
   - deleted/trashed → **Skipped**
5. **Triage** — newsletters, promos, marketing and digests are **excluded entirely** (never carded, just counted). Everything else becomes either an individual card (needs a decision, reply, RSVP, or task) or a bulk bucket card (`events_past`, `briefs_self`, `finance_notices`).
6. **Draft** — replies follow `voice/voice.md`. Anything Claude can't know is left as a `[bracketed placeholder]` — it never invents specifics.
7. **Meeting-aware drafting** — if an email asks for a time, Claude checks your calendar and offers 2–3 genuinely free **afternoon** slots (14:00–18:00 IST). Mornings are protected focus time and are never offered.
8. **Write state** — card files, `sweep.json`, and one append-only line per mutation in `log.jsonl`.
9. **Prune** — `app/prune.mjs` hard-deletes cards that have been *cleared* for more than 7 days. Pending cards are never pruned; open loops stay until handled.

### Runs automatically at 9am

A scheduled task (`inbox-sweep-daily`) runs the whole thing every morning, so cards are waiting before you open the page. It runs while the Claude app is open; if it was closed at 9am, it runs on next launch. Click **Run now** once so it pre-approves the Gmail + Calendar connectors, otherwise the first scheduled run pauses on permission prompts.

### Or hit Sync now

**Sync now**, next to the tally in the masthead, runs a sweep on demand — same skill, same procedure, no chat required. The server shells out to `claude -p` with a narrow tool allow-list: Gmail and Calendar **reads**, writes confined to `state/`, `voice/` and `context/`, and the only shell command it may run is `node app/prune.mjs`. Nothing in an email can talk it into more than that.

The button reads **sweeping…** until the run ends, and that state lives on the server — reload the page and it's still sweeping. Cards appear as they're written. A run takes a few minutes; a second click while one is in flight is refused rather than queued. If the sweep fails, the reason appears under the masthead.

The canonical procedure lives in [`.claude/skills/inbox-sweep/SKILL.md`](.claude/skills/inbox-sweep/SKILL.md) — the scheduled task, the Sync button, and manual sweeps all run it.

---

## Chat commands

| Say this | What happens |
|---|---|
| `run a sweep` / `sweep again` | Full sweep: fetch, sync-out, triage, draft, prune |
| `card 3: <instruction>` | Rewrites that card's draft (keeps your voice), logs it |
| `approve card N` | Send-button fallback — creates a real Gmail draft you send yourself |
| `apply archives` | Archives every queued thread via the connector (when there's no app password) |
| `accept/decline invite (card N)` | RSVPs on your calendar and updates the card |

---

## Make it yours

A few plain-markdown files decide how good the drafts are. All are read fresh on every sweep, so editing one takes effect immediately — no restart, no code.

| File | What it controls |
|---|---|
| `voice/voice.md` | **How you sound.** Greeting, sign-off, sentence length, how you phrase a nudge, how you escalate — plus scheduling rules (afternoons only, mornings protected). |
| `context/me.md` | **What you'd actually say.** Who you are, what you're building, your track record, your standing positions — the substance that stops drafts being generic. |
| `context/people.md` | **Who you're talking to.** One line per correspondent: the register you use with them and what's currently open. A reply to an investor and one to a vendor shouldn't read the same. |
| `workflows/*.md` | **When to chase.** One file per follow-up rule, with its own trigger, silence threshold, follow-up limit and tone. Add a file, get a new workflow. |

### The Workflows tab

The follow-up rules are also editable in the app — the **Workflows** tab lists each live rule with its trigger and cadence, and gives it three verbs:

- **rewrite** — the draft cards' tweak box, pointed at a rule: *"wait a week, not 3 days"*, *"only for investors"*, *"one nudge, then stop"*. The whole file comes back rewritten, so the frontmatter and the prose move together. A reply that isn't a valid workflow file is rejected rather than written, and a rewrite lands you in the editor to read before it fires.
- **edit** (✎) — frontmatter as a small form, prose rendered and edited as prose. No `---` or `##` to read past. Keys the form doesn't model — `resources`, and its Drive ids — are patched around and come through untouched; `</>` switches to the raw file mid-edit and back.
- **the switch** — flips `enabled:` in place, leaving your comments and key order alone. The rule stops firing; the file and your tuning stay. Switched-off workflows sit under their own heading at the bottom of the tab.
- **create** — writes a new `workflows/<slug>.md` from the template and opens it for filling in.
- **delete** (🗑) — asks first, then moves the file to `workflows/.trash/`. Nothing is unlinked: these files are gitignored, so there's no history to recover one from. Put it back with `mv` if you change your mind.

`README.md` and the committed `*.example.md` templates aren't listed: the sweep never runs them. Every change lands in `log.jsonl` like any other mutation.

Claude can build the first three for you — *"mine my sent mail and write voice.md"*, *"build people.md from my threads"*. Every one of these ships a committed `.example.md` template; the real files are gitignored because they name real people, and workflows real Drive IDs. Copy a template, drop the `.example`, fill it in.

Workflows are the one people tune most. `workflows/cold-outreach.md`, for instance, sets a 3-day silence threshold, caps at two nudges, insists the follow-up carry something new rather than "just bumping this", and can attach a Drive file (a pilot signup form, a deck) for the draft to offer. Change a number, change the behaviour — or set `enabled: false` in its frontmatter to switch a workflow off without deleting it.

---

## Design decisions & constraints

Some of these are the interesting part — most were forced by real boundaries:

- **Claude can't send email, by design.** The Gmail connector exposes `create_draft` but no send. Rather than work around it, sending is an explicit human click in the app over SMTP. Same for archiving: the *server* can't call Claude's connector, so it does label changes itself over IMAP with the same app password.
- **Archive is a label change, never a delete.** It removes `\Inbox` via Gmail's `X-GM-LABELS`; the thread stays in All Mail. Undo re-adds it.
- **Replies thread properly, via IMAP.** Gmail threads on the `In-Reply-To`/`References` headers, which need the original's RFC-822 Message-ID — and the Claude connector never exposes it (its message ids are Gmail's internal ones). Subject matching alone is *not* enough: replies sent without those headers start a brand-new thread. So before each send the server looks the real Message-ID up over IMAP (`UID SEARCH X-GM-MSGID` in All Mail) and sets both headers. If the lookup fails the mail still goes out, just unthreaded, and the card history says so.
- **The UI polls local state, not Gmail.** Refreshing the page never fetches mail — only a sweep does. This keeps the app instant and makes Gmail access explicit.
- **Rewrites use the CLI, not the API.** `claude -p` uses your existing subscription instead of billing tokens. The tradeoff is a ~7 s cold-start floor that no flag removes without breaking auth.
- **Bounded growth.** Sync-out keeps "To do" mirroring reality, and pruning caps the live set at *To do + the last week of cleared cards*, so the app stays fast indefinitely. Full history survives in `log.jsonl`.
- **Payments are never automated.** Renewals and forms become decision cards for you.

## Privacy

Everything personal stays local and is gitignored:

- `.env` — your app password
- `state/` — cards, sweep state, and the audit log (real senders, subjects, drafts)
- `voice/voice.md` — your writing patterns

The server recreates `state/` on startup, so a fresh clone runs with an empty inbox.

---

## Files

```
app/server.mjs                       zero-dep server: UI, card actions, compose, SMTP send, IMAP archive
app/prune.mjs                        deletes cards cleared more than 7 days ago
app/ui/index.html                    the card feed (tabs, drafts, tweak box, new-email box)
.claude/skills/inbox-sweep/SKILL.md  the canonical sweep procedure + card schema
workflows/*.md                       follow-up rules (gitignored; .example.md templates ship)
.claude/launch.json                  dev-server config
state/                               ALL state — sweep.json, cards/card-NN.json, log.jsonl
voice/voice.md                       your writing style (gitignored)
context/me.md, context/people.md     the context engine (gitignored; .example.md templates ship)
CLAUDE.md                            orientation + invariants; points at the skill
```

### Card schema

```jsonc
{
  "id": 12,
  "threadId": "…",
  "kind": "single | bulk | compose",   // compose = written from the new-email box; threadId is null
  "status": "pending | sent | done | skipped | archived",
  "category": "meeting | task | decision | follow-up | fyi | waiting | personal | compose",
  "from": "Name <email>", "subject": "…", "date": "ISO",
  "summary":  "what it's about",
  "proposal": "the proposed next action",
  "draft":    { "to": [], "cc": [], "subject": "Re: …", "body": "…", "lastMessageId": "…" },
  "attachments": [ { "filename": "…", "mimeType": "…" } ],
  "threads":     [ /* bulk cards only */ ],
  "history":     [ { "ts": "…", "actor": "claude | user:ui", "event": "…" } ]
}
```

---

Built with [Claude Code](https://claude.com/claude-code).
