# workflows/

Follow-up rules the sweep executes. One file per workflow. **These are meant to be edited by you** — add a file, change a threshold, attach a Drive doc, and the next sweep picks it up. Nothing here is compiled or registered anywhere; the skill reads this directory.

Your live `*.md` files are gitignored (they name real people and Drive IDs). The committed `*.example.md` files are working templates — copy one, drop the `.example`, fill in the specifics:

```bash
cp workflows/cold-outreach.example.md workflows/cold-outreach.md
```

`README.md` and every `*.example.md` are **templates, never executed** — the sweep only runs the other `*.md` files here.

## Contract

Each workflow is a markdown file with frontmatter for the mechanical bits and prose for the judgement:

```yaml
---
name: cold_outreach          # goes into the card's `workflow` field
enabled: true                # set false to switch this workflow off without deleting it
trigger: <plain-English condition the sweep evaluates>
silence_days: 3              # how long a thread must be quiet before it fires
max_followups: 2             # then stop; card is marked skipped with a reason
applies_to: <who/what kind of thread — narrow this so it doesn't over-fire>
resources:                   # optional; omit if none
  - title: <Drive file title>
    driveId: <id>
    use: <what the draft should do with it>
---
```

**Turning a workflow off:** set `enabled: false` and the sweep skips it (and notes it skipped it), leaving the file and your tuning intact. A missing `enabled` counts as on, so existing workflows keep firing. To remove one entirely, delete the file.

The app's **Workflows** tab does all of this from the browser — list, edit, disable/enable, create, rewrite from an instruction ("wait a week, not 3 days"), and delete — writing these same files. Delete asks first and moves the file to `workflows/.trash/`; `mv` it back to undo, or `rm` it there to finish the job.

**Your first one** is easiest from the tab: it offers each template above as a one-click copy, or writes a whole rule from a sentence — *"chase pilot signups that go quiet for 5 days, twice"* — and opens it in the editor for you to argue with. Same files either way; `cp` from a shell is exactly equivalent.

Then, in prose: **what the draft must do**, **what it must never do**, and ideally one example line in your voice.

## Rules the sweep applies to all workflows

- A workflow raises a **card** (`category: follow-up`, `bucket: workflow`, `workflow: <name>`). It never sends anything — same rule as everywhere else.
- The follow-up number is recorded in card history so the count survives across sweeps.
- At `max_followups`, stop. Mark the card `skipped` with "no response after N follow-ups". Don't quietly keep nudging.
- **Drive access is allow-listed:** the sweep may only open files named in a workflow's `resources`. It must not search Drive or open anything else, even if it looks relevant.
- Never fire on newsletters, receipts, no-reply senders, or your own systems' mail.
- If a workflow would fire but the context makes it pointless (the thing already happened, a meeting is already booked), skip it and say why in the sweep summary.

## Adding one

Drop a new `.md` in here following the contract. Good candidates: pilot-user onboarding chase, investor update cadence, invoice/payment follow-up.
