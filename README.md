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
bin/js app/server.mjs      # http://localhost:4177
```

A fresh install opens on the **Setup** tab and walks you through the rest.

**There is nothing to install first.** No `npm install`, no lockfile, no `node_modules` — `app/server.mjs` imports only built-in modules (`node:http`, `node:tls`, `node:child_process`), and SMTP and IMAP are hand-rolled over `node:tls`. The one thing it needs is a JavaScript runtime, and `bin/js` finds it: Node 18+ or Bun, on `PATH` or wherever nvm, volta, fnm, asdf, mise, Homebrew or MacPorts put it. That matters because Claude Code and most editors spawn non-interactive shells that never source your `~/.zshrc`, so a machine with a perfectly good nvm-installed node looks empty to a plain `node app/server.mjs`. If there really is no runtime, `bin/js` says so and gives you the one command that fixes it; if node is somewhere unusual, `JS_RUNTIME=/path/to/node bin/js app/server.mjs`.

You'll also want the Gmail + Google Calendar connectors enabled in Claude, and the **`claude` CLI signed in** — that's a separate login from the Claude app, and it's what every button here shells out to. The Setup tab checks both for you and says which one is missing.

### The setup screen

Five steps, split along one line: **Claude does what it can do, and asks for what only you can grant.** Every step checks its result rather than asserting it, so nothing says "done" that hasn't been proved.

| Step | Who does it |
|---|---|
| **Connections** | *Claude checks.* Whether the CLI is signed in — a separate login from the Claude app, and `--version` answers without it — then one real call each to Gmail, Calendar and Drive, since a connector that lists as enabled can still refuse the call. Whichever is missing, you get the steps that fix it. |
| **Your voice and context** | *Claude does it.* One button reads 25–40 of your own sent emails and writes all three context files — `voice/voice.md`, `context/people.md`, `context/me.md` — recording the patterns, never the content. If it can't reach Gmail it writes nothing and says so, rather than guessing a voice every later draft would be written against. |
| **Sending & archiving** | *You create it, the app stores and verifies it.* Create the Gmail app password, paste it into the form; the app writes `.env` and authenticates against SMTP and IMAP in the same request, translating Gmail's refusal into the fix. |
| **The daily routine** | *The app writes it, Claude in the chat creates it.* Paste the composed routine into a Claude chat — the Routines tab's own box only makes cloud routines, which can't see this folder. Then set it to **Auto**; the step confirms itself the first morning the routine sweeps. |
| **Workflows** | *Later.* A pointer to the Workflows tab; the sweep works without any. |

The screen opens itself only on an install with no cards behind it, once, and never after you've clicked a tab. It stays in the **Setup** tab afterwards for re-checking, and `don't open this for me again` stops it opening at all.

### One-time: the app password (enables Send + Archive)

Step 3 above, in full. One Gmail app password powers **both** Send (SMTP) and Archive (IMAP). Claude's Gmail connector has no send tool, and the local server can't call the connector — so both are done by the app on your click:

1. Google Account → Security → 2-Step Verification → **App passwords** → create one named `inbox-sweep`. Only you can do this.
2. Gmail → Settings → Forwarding and POP/IMAP → **Enable IMAP** (needed for Archive; Send works without it)
3. Paste it into Setup → **sending & archiving** → **save and verify**

That last step writes `.env` (chmod 600, gitignored) and authenticates against SMTP and IMAP in the same request, so a password that doesn't work says so immediately rather than on your first Send. Nothing to restart — `.env` is read fresh on every send and archive. Afterwards the screen shows the shape of the password and the account it authenticated as, never the value; **replace it** and **forget it** are next to it. `.env.example` is still there if you'd rather write the file yourself.

Claude never reads `.env` — only the server does, to talk to Gmail. And the server listens on loopback only (`HOST` to change that), because these routes act on your mail without a credential of their own.

Without `.env` nothing breaks, it just degrades gracefully: Send is disabled (say `approve card N` → Claude makes a Gmail draft you send), and Archive queues locally (say `apply archives` → Claude archives via the connector).

---

## Daily use

Cards appear **newest first**, split across three tabs — **To do · Sent · Cleared** — each with a live count. "To do" is your working set. **Sent** is what actually left your outbox, whether from the Send button or from you replying in Gmail. **Cleared** is everything else you've dealt with — archived, done, skipped — each card stamped with which it was, and sorted by when you cleared it rather than by the age of the mail. Nothing is lost in the merge: any cleared card can still be reopened, and an archived one un-archived, from the card itself.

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
   - archived there → **Cleared**, stamped `archived`
   - deleted/trashed → **Cleared**, stamped `skipped`
5. **Triage** — newsletters, promos, marketing and digests are **excluded entirely** (never carded, just counted). Everything else becomes either an individual card (needs a decision, reply, RSVP, or task) or a bulk bucket card (`events_past`, `briefs_self`, `finance_notices`).
6. **Draft** — replies follow `voice/voice.md`. Anything Claude can't know is left as a `[bracketed placeholder]` — it never invents specifics.
7. **Meeting-aware drafting** — if an email asks for a time, Claude checks your calendar and offers 2–3 genuinely free **afternoon** slots (14:00–18:00 IST). Mornings are protected focus time and are never offered.
8. **Write state** — card files, `sweep.json`, and one append-only line per mutation in `log.jsonl`.
9. **Prune** — `app/prune.mjs` hard-deletes cards that have been *cleared* for more than 7 days. Pending cards are never pruned; open loops stay until handled.

### Runs every morning

A routine in Claude (`inbox-sweep-daily`) runs the `inbox-sweep` skill each morning, so cards are waiting before you open the page. Claude's schedule, not the app's — it doesn't need this page open, and there's no second scheduler in the server to disagree with it.

**The app writes the routine; Claude in the chat creates it.** The buttons here can't: a headless `claude -p` run reaches only a session-scoped scheduler, which hands back a job id and then loses the job when the run exits seconds later — a routine that reports itself created and never fires. And the **Routines** tab's own "what do you want automated?" box makes **Cloud** routines only, which run on Anthropic's servers and have never seen this folder, your mail or this skill; that failure reads as a wrong path (`/Users/…/inbox-0 doesn't exist`) when the real problem is a wrong machine.

So Setup → **the daily routine** composes it — project path, machine name, your time — behind a copy button, and you paste it into an ordinary Claude chat, which makes a **local** routine on your machine. Two things to do after: set the routine's permissions to **Auto** in **Code → Routines** (new ones default to **Manual**, which means the 9am run stops at its first tool call and waits for you), and run it once by hand so the Gmail and Calendar approvals happen while you're watching.

The app never asks you to tick a box saying you did it: the routine's prompt writes `"trigger": "routine"` into `state/sweep.json`, so the step turns green by itself the first morning it actually sweeps.

A local routine fires while the Claude app is running — if it's closed at 9am, the run happens at next launch. Worth knowing: it runs in-app against the connectors, so it doesn't need the `claude -p` login that **Sync now** and the ai-tweak box do.

### Or hit Sync now

**Sync now**, next to the tally in the masthead, runs a sweep on demand — same skill, same procedure, no chat required. The server shells out to `claude -p` with a narrow tool allow-list: Gmail and Calendar **reads**, writes confined to `state/`, `voice/` and `context/`, and the only shell command it may run is `sh bin/js app/prune.mjs`. Nothing in an email can talk it into more than that.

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

The tab opens with what a workflow actually is — *a rule that watches what you sent, not what arrived* — and three ways to a first one:

- **a template** — the four committed `*.example.md` rules, each shown as the trigger it will enforce with its numbers beneath. One click copies it into `workflows/` as yours.
- **a sentence** — *"chase pilot signups that go quiet for 5 days, twice"* → Claude writes the whole file, frontmatter and prose, and lands you in the editor.
- **blank** — the empty template, if you'd rather fill it in yourself.

All three open the editor rather than going live behind your back: a rule that will chase people on your behalf is worth reading once before it fires. The explainer folds itself away once you have rules, and the tab goes back to being a list of them.

Each live rule is listed with its trigger and cadence, and has three verbs:

- **rewrite** — the draft cards' tweak box, pointed at a rule: *"wait a week, not 3 days"*, *"only for investors"*, *"one nudge, then stop"*. The whole file comes back rewritten, so the frontmatter and the prose move together. A reply that isn't a valid workflow file is rejected rather than written, and a rewrite lands you in the editor to read before it fires.
- **edit** (✎) — frontmatter as a small form, prose rendered and edited as prose. No `---` or `##` to read past. Keys the form doesn't model — `resources`, and its Drive ids — are patched around and come through untouched; `</>` switches to the raw file mid-edit and back.
- **the switch** — flips `enabled:` in place, leaving your comments and key order alone. The rule stops firing; the file and your tuning stay. Switched-off workflows sit under their own heading at the bottom of the tab.
- **delete** (🗑) — asks first, then moves the file to `workflows/.trash/`. Nothing is unlinked: these files are gitignored, so there's no history to recover one from. Put it back with `mv` if you change your mind.

`README.md` and the committed `*.example.md` templates aren't listed: the sweep never runs them. Every change lands in `log.jsonl` like any other mutation.

Claude writes the first three for you — one button on the setup screen does all three from one read of your sent mail, and a sentence in chat redoes any single one later (*"rebuild people.md from my threads"*). `me.md` is the one worth reading closely: email shows less about what you're building than the other two, so it's the most likely to be thin. Every one of these ships a committed `.example.md` template; the real files are gitignored because they name real people, and workflows real Drive IDs. Copy a template, drop the `.example`, fill it in — or let the button do it and edit from there.

A sweep without them still works; it just drafts carefully around everything it doesn't know. The first routine run on a fresh install says so in its own summary.

Workflows are the one people tune most. `workflows/cold-outreach.md`, for instance, sets a 3-day silence threshold, caps at two nudges, insists the follow-up carry something new rather than "just bumping this", and can attach a Drive file (a pilot signup form, a deck) for the draft to offer. Change a number, change the behaviour — or set `enabled: false` in its frontmatter to switch a workflow off without deleting it.

---

## Design decisions & constraints

Some of these are the interesting part — most were forced by real boundaries:

- **Claude can't send email, by design.** The Gmail connector exposes `create_draft` but no send. Rather than work around it, sending is an explicit human click in the app over SMTP. Same for archiving: the *server* can't call Claude's connector, so it does label changes itself over IMAP with the same app password.
- **Archive is a label change, never a delete.** It removes `\Inbox` via Gmail's `X-GM-LABELS`; the thread stays in All Mail. Undo re-adds it.
- **Replies thread properly, via IMAP.** Gmail threads on the `In-Reply-To`/`References` headers, which need the original's RFC-822 Message-ID — and the Claude connector never exposes it (its message ids are Gmail's internal ones). Subject matching alone is *not* enough: replies sent without those headers start a brand-new thread. So before each send the server looks the real Message-ID up over IMAP (`UID SEARCH X-GM-MSGID` in All Mail) and sets both headers. If the lookup fails the mail still goes out, just unthreaded, and the card history says so.
- **The UI polls local state, not Gmail.** Refreshing the page never fetches mail — only a sweep does. This keeps the app instant and makes Gmail access explicit.
- **Rewrites use the CLI, not the API.** `claude -p` uses your existing subscription instead of billing tokens. Two tradeoffs: a ~7 s cold-start floor that no flag removes without breaking auth, and a login of its own — the CLI is signed in from a terminal, not by the Claude app, and it answers `--version` either way. Setup checks by running it, since that is the only question that matters.
- **Bounded growth.** Sync-out keeps "To do" mirroring reality, and pruning caps the live set at *To do + the last week of cleared cards*, so the app stays fast indefinitely. Full history survives in `log.jsonl`.
- **Payments are never automated.** Renewals and forms become decision cards for you.
- **Setup checks, it doesn't assert.** Every step on the setup screen makes the real call — Gmail, Calendar, an SMTP login, an IMAP `SELECT` — because the failures worth catching all look fine from the outside: a connector that lists as enabled and refuses, an app password that authenticates while IMAP is switched off.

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
bin/js                               finds a JS runtime (node or bun) and runs a script with it
app/ui/index.html                    the page: markup, the stylesheet link, the module tag
app/ui/app.css                       everything the page is styled with
app/ui/js/app.js                     the card feed (tabs, drafts, tweak box, new-email box, setup)
app/ui/js/card.js                    a card as HTML
app/ui/js/markdown.js                frontmatter + markdown, for the workflow editor and memory tab
app/ui/js/format.js                  escaping and timestamps
.claude/skills/inbox-sweep/SKILL.md  the canonical sweep procedure + card schema
workflows/*.md                       follow-up rules (gitignored; .example.md templates ship)
.claude/launch.json                  dev-server config
state/                               ALL state — sweep.json, setup.json, cards/card-NN.json, log.jsonl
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
