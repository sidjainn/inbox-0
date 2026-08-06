// prune.mjs — delete cleared cards (sent/done/skipped/archived) that have been
// cleared for more than PRUNE_DAYS (default 7). Pending / archive_queued cards
// are never touched. Run by the daily sweep; hard delete, no rollup.
// Usage: bin/js app/prune.mjs   (PRUNE_DAYS=14 bin/js app/prune.mjs to override)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CARDS = path.join(ROOT, 'state', 'cards');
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
  fs.appendFileSync(LOG, JSON.stringify({
    ts: new Date().toISOString(), actor: 'prune', event: 'pruned cleared card',
    cardId: card.id, detail: `status ${card.status}, cleared ${clearedAt}, older than ${DAYS}d`,
  }) + '\n');
  pruned += 1;
}
console.log(`pruned ${pruned} cleared card(s) cleared more than ${DAYS} day(s) ago`);
