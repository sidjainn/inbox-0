// prune.mjs — delete cleared cards (sent/done/skipped/archived) that have been
// cleared for more than PRUNE_DAYS (default 7). Pending / archive_queued cards
// are never touched. Also ages out the context/.history/ snapshots a sweep
// takes before it edits a context file. Run by the daily sweep; hard delete,
// no rollup.
// Usage: bin/js app/prune.mjs   (PRUNE_DAYS=14 bin/js app/prune.mjs to override)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CARDS = path.join(ROOT, 'state', 'cards');
const ATTACH = path.join(ROOT, 'state', 'attachments');
const HISTORY = path.join(ROOT, 'context', '.history');
const LOG = path.join(ROOT, 'state', 'log.jsonl');
const DAYS = Number(process.env.PRUNE_DAYS || 7);
const CLEARED = new Set(['sent', 'done', 'skipped', 'archived']);
const cutoff = Date.now() - DAYS * 86400000;

function clearedAtOf(card) {
  if (card.clearedAt) return card.clearedAt;
  if (card.history?.length) return card.history[card.history.length - 1].ts; // last mutation ≈ when cleared
  return card.date;
}

let pruned = 0;
for (const f of fs.readdirSync(CARDS).filter((f) => /^card-\d+\.json$/.test(f))) {
  const p = path.join(CARDS, f);
  const card = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!CLEARED.has(card.status)) continue; // never prune pending / archive_queued
  const clearedAt = clearedAtOf(card);
  if (new Date(clearedAt).getTime() > cutoff) continue; // still within retention
  fs.unlinkSync(p);
  // The files the user attached go with the card. Named off the card file
  // rather than re-derived from the id, so the two can't disagree about
  // padding and leave the bytes behind with nothing pointing at them.
  const files = card.draft?.attachments?.length || 0;
  fs.rmSync(path.join(ATTACH, f.replace(/\.json$/, '')), { recursive: true, force: true });
  fs.appendFileSync(LOG, JSON.stringify({
    ts: new Date().toISOString(), actor: 'prune', event: 'pruned cleared card',
    cardId: card.id,
    detail: `status ${card.status}, cleared ${clearedAt}, older than ${DAYS}d${files ? ` (+${files} attachment(s))` : ''}`,
  }) + '\n');
  pruned += 1;
}
console.log(`pruned ${pruned} cleared card(s) cleared more than ${DAYS} day(s) ago`);

// Context snapshots: the copy a sweep takes of voice.md / people.md before it
// edits them, so an automatic edit can be read and undone. They age out on the
// same window as cleared cards — but the newest snapshot of each file is kept
// whatever its age, because that is the undo point for the most recent edit and
// a file nobody has touched in a fortnight is exactly the one still worth
// reverting. Aged by mtime, not by filename, so the naming stays the skill's
// business and not this file's.
let snapshots = 0;
if (fs.existsSync(HISTORY)) {
  const newest = new Map(); // original file name -> mtime of its latest snapshot
  const files = fs.readdirSync(HISTORY)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ f, mtime: fs.statSync(path.join(HISTORY, f)).mtimeMs, of: f.split('.')[0] }));
  for (const s of files) {
    if (!(newest.get(s.of) >= s.mtime)) newest.set(s.of, s.mtime);
  }
  for (const s of files) {
    if (s.mtime > cutoff) continue;
    if (newest.get(s.of) === s.mtime) continue; // last line of retreat for that file
    fs.unlinkSync(path.join(HISTORY, s.f));
    snapshots += 1;
  }
  if (snapshots) {
    fs.appendFileSync(LOG, JSON.stringify({
      ts: new Date().toISOString(), actor: 'prune', event: 'pruned context snapshots',
      detail: `${snapshots} snapshot(s) older than ${DAYS}d; newest per file kept`,
    }) + '\n');
  }
}
console.log(`pruned ${snapshots} context snapshot(s) older than ${DAYS} day(s)`);
