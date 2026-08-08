// inbox-sweep server — serves the card UI, owns filesystem state mutations
// triggered from the UI, and sends approved replies over Gmail SMTP.
// Zero dependencies: node:http + node:tls only.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const STATE = path.join(ROOT, 'state');
const CARDS = path.join(STATE, 'cards');
const WORKFLOWS = path.join(ROOT, 'workflows');
const PORT = Number(process.env.PORT || 4177);

// state/ is gitignored (personal email data); recreate the skeleton so a fresh
// clone runs without it.
fs.mkdirSync(CARDS, { recursive: true });

function loadEnv() {
  const env = {};
  const p = path.join(ROOT, '.env');
  if (fs.existsSync(p)) {
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[2]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

// Patch keys in place rather than rewriting the file: .env is the user's, and
// may hold their own comments and keys this app knows nothing about. An empty
// value clears a key, since loadEnv already treats blank as unset.
function writeEnv(patch) {
  const p = path.join(ROOT, '.env');
  let text = fs.existsSync(p)
    ? fs.readFileSync(p, 'utf8')
    : '# Written by the setup screen. Secrets — never commit; .gitignore covers it.\n';
  for (const [key, value] of Object.entries(patch)) {
    const re = new RegExp(`^\\s*${key}\\s*=.*$`, 'm');
    if (re.test(text)) text = text.replace(re, `${key}=${value}`);
    else text = (text && !text.endsWith('\n') ? `${text}\n` : text) + `${key}=${value}\n`;
  }
  fs.writeFileSync(p, text, { mode: 0o600 });
  fs.chmodSync(p, 0o600); // mode above only applies when the file is created
}

function appendLog(entry) {
  fs.appendFileSync(
    path.join(STATE, 'log.jsonl'),
    JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
  );
}

function cardFile(id) {
  return path.join(CARDS, `card-${String(id).padStart(2, '0')}.json`);
}

function readCards() {
  if (!fs.existsSync(CARDS)) return [];
  return fs
    .readdirSync(CARDS)
    .filter((f) => /^card-\d+\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(CARDS, f), 'utf8')))
    .sort((a, b) => a.id - b.id);
}

function readCard(id) {
  const p = cardFile(id);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function saveCard(card) {
  fs.writeFileSync(cardFile(card.id), JSON.stringify(card, null, 2) + '\n');
}

// ---------- attachments ----------
// The bytes live beside the cards, not inside them: /api/state re-reads and
// re-serialises every card file every 1.5s, and a base64 screenshot in the JSON
// would ride along on each poll. The card keeps the metadata, the directory
// keeps the file, and the name is the join between them.

const ATTACH = path.join(STATE, 'attachments');
const ATTACH_MAX_BYTES = 10 * 1024 * 1024; // one file
const ATTACH_MAX_TOTAL = 15 * 1024 * 1024; // everything on one card
// Gmail rejects a message over 25MB *encoded*, and base64 adds a third, so 15MB
// of files is about 20MB on the wire — under the ceiling with room for the body.

function attachDir(id) {
  return path.join(ATTACH, `card-${String(id).padStart(2, '0')}`);
}

// The name arrives from a browser file picker, so it is attacker-shaped in the
// same way any upload is: take the basename, drop what a filename may not hold,
// and never let it address anything but its own card's directory.
function safeName(name) {
  const base = path.basename(String(name || '')).replace(/[/\\:*?"<>|\x00-\x1f]/g, '').trim();
  return base.slice(0, 120) || 'attachment';
}

function uniqueName(dir, name) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
}

const mb = (n) => `${Math.round(n / 1048576)}MB`;

// An upload off the wire, checked and decoded but not yet written anywhere.
// Separating this from the write is what lets the compose route reject a file
// that cannot be carried *before* it spends a CLI run composing the email that
// was going to carry it.
function decodeUpload(f) {
  const buf = Buffer.from(typeof f?.data === 'string' ? f.data : '', 'base64');
  if (!buf.length) throw Object.assign(new Error('that file is empty'), { code: 400 });
  if (buf.length > ATTACH_MAX_BYTES) {
    throw Object.assign(new Error(`too big — one file can be at most ${mb(ATTACH_MAX_BYTES)}`), { code: 413 });
  }
  return { name: f.name, type: f.type, buf };
}

function assertFits(existing, uploads) {
  const total = existing.reduce((n, a) => n + a.size, 0) + uploads.reduce((n, u) => n + u.buf.length, 0);
  if (total > ATTACH_MAX_TOTAL) {
    throw Object.assign(new Error(`over the limit — ${mb(ATTACH_MAX_TOTAL)} of files per email`), { code: 413 });
  }
}

// Writes uploads into the card's directory and returns the metadata to record.
// Names are resolved one at a time against the directory as it fills, so two
// files called shot.png in the same batch land as shot.png and shot (2).png.
function saveAttachments(cardId, existing, uploads) {
  assertFits(existing, uploads);
  const dir = attachDir(cardId);
  fs.mkdirSync(dir, { recursive: true });
  return uploads.map((u) => {
    const name = uniqueName(dir, safeName(u.name));
    fs.writeFileSync(path.join(dir, name), u.buf);
    return { name, type: safeType(u.type), size: u.buf.length, addedAt: new Date().toISOString() };
  });
}

// Reads what the draft claims it has. Note `draft.attachments`, not
// `card.attachments`: that one is the *incoming* mail's files, which a sweep
// writes as {filename, mimeType} and the card links back to Gmail. These are
// the ones going the other way, and they hang off the draft that will carry
// them. A missing file is raised rather than skipped — sending an email that
// silently lost its attachment is worse than not sending it, because nothing
// downstream ever says so.
function cardAttachments(card) {
  const dir = attachDir(card.id);
  return (card.draft?.attachments || []).map((a) => {
    const p = path.join(dir, a.name);
    if (!fs.existsSync(p)) throw new Error(`attachment "${a.name}" is missing from state/attachments`);
    return { name: a.name, type: a.type, data: fs.readFileSync(p) };
  });
}

const CLEARED_STATUSES = new Set(['sent', 'done', 'skipped', 'archived']);

function touch(card, actor, event, detail) {
  card.history.push({ ts: new Date().toISOString(), actor, event, ...(detail ? { detail } : {}) });
  // stamp when a card enters a cleared state so prune.mjs can age it precisely
  if (CLEARED_STATUSES.has(card.status)) { if (!card.clearedAt) card.clearedAt = new Date().toISOString(); }
  else delete card.clearedAt;
  saveCard(card);
  appendLog({ actor, event, cardId: card.id, subject: card.subject, ...(detail ? { detail } : {}) });
}

// ---------- minimal SMTP client (smtp.gmail.com:465, AUTH LOGIN) ----------

function encodeHeader(text) {
  return /[^\x20-\x7e]/.test(text) ? `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=` : text;
}

// "Jane Doe <jane@example.com>" — without a display name recipients just
// see the raw address, since Gmail only adds your name in its own web client.
function formatFrom(user, name) {
  if (!name) return user;
  const enc = encodeHeader(name);
  return enc === name ? `"${name.replace(/"/g, '')}" <${user}>` : `${enc} <${user}>`;
}

// Runs a scripted SMTP conversation: each step waits for its `expect` code, then
// writes `send`. The step marked `last` resolves on its response without writing,
// so the same machine drives a real send and a login-only check.
function smtpScript(script) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect(465, 'smtp.gmail.com', { servername: 'smtp.gmail.com' });
    sock.setTimeout(20000, () => fail(new Error('SMTP timeout')));
    let buf = '';
    let step = 0;
    let settled = false;

    function fail(err) {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(err);
    }

    sock.on('error', fail);
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      // response complete when the last line is "NNN <text>" (space, not dash)
      const lines = buf.split('\r\n').filter(Boolean);
      const lastLine = lines[lines.length - 1];
      if (!lastLine || !/^\d{3} /.test(lastLine)) return;
      const code = Number(lastLine.slice(0, 3));
      const current = script[step];
      buf = '';
      if (!current) return;
      if (code !== current.expect) {
        return fail(new Error(`SMTP step ${step}: expected ${current.expect}, got "${lastLine}"`));
      }
      if (current.last) {
        settled = true;
        sock.end();
        return resolve();
      }
      sock.write(current.send + '\r\n');
      step += 1;
      // after the final write (QUIT queued as next expect), resolve on its 250 above
      if (step === script.length) {
        settled = true;
        sock.end();
        resolve();
      }
    });
  });
}

// The wire format of the message, shared by the Send button (SMTP) and the
// "draft in gmail" button (IMAP APPEND). One builder on purpose: the draft the
// user opens in Gmail has to be the same bytes Send would have transmitted,
// otherwise reading the draft teaches them the wrong thing about the button.
// SMTP's dot-stuffing is *not* applied here — that belongs to the transport,
// and an IMAP literal must carry the message unescaped.
// A media type we are willing to put in a header. Anything else becomes
// octet-stream — the browser's guess is not worth a malformed Content-Type.
function safeType(type) {
  return /^[\w.+-]+\/[\w.+-]+$/.test(type || '') ? type : 'application/octet-stream';
}

// Non-ASCII filenames go out as RFC 2231, which is the one encoding for a
// *parameter*: RFC 2047's =?UTF-8?B?…?= is for header bodies and is not legal
// here, however many clients accept it anyway.
function filenameParams(name) {
  if (!/[^\x20-\x7e]/.test(name)) return `filename="${name.replace(/"/g, '')}"`;
  return `filename*=UTF-8''${encodeURIComponent(name)}`;
}

function attachmentPart(a) {
  const lines = (a.data.toString('base64').match(/.{1,76}/g) || []).join('\r\n');
  return [
    `Content-Type: ${safeType(a.type)}`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; ${filenameParams(a.name)}`,
    '',
    lines,
  ];
}

function buildMime({ user, fromName, to, cc = [], subject, body, inReplyTo, references, attachments = [] }) {
  const headers = [
    `From: ${formatFrom(user, fromName)}`,
    `To: ${to.join(', ')}`,
    cc.length ? `Cc: ${cc.join(', ')}` : null,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <sweep-${Date.now()}-${Math.random().toString(36).slice(2)}@gmail.com>`,
    // without these two the reply starts a brand-new Gmail thread
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : null,
    inReplyTo ? `References: ${[references, inReplyTo].filter(Boolean).join(' ')}` : null,
    'MIME-Version: 1.0',
  ];

  // A message with nothing attached stays exactly the single-part text/plain it
  // has always been — the common case does not pay for the feature, and a plain
  // reply's bytes are unchanged by this.
  let rest;
  if (!attachments.length) {
    rest = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', body];
  } else {
    // The boundary must not occur in any part. Random, and prefixed with
    // something base64's alphabet cannot produce, so it can't collide with the
    // encoded files either.
    const b = `=_sweep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    rest = [
      `Content-Type: multipart/mixed; boundary="${b}"`,
      '',
      `--${b}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      body,
      ...attachments.flatMap((a) => [`--${b}`, ...attachmentPart(a)]),
      `--${b}--`,
      '',
    ];
  }

  return [...headers, ...rest]
    .filter((l) => l !== null)
    .join('\r\n')
    .replace(/\r?\n/g, '\r\n');
}

function smtpSend({ user, pass, fromName, to, cc = [], subject, body, inReplyTo, references, attachments = [] }) {
  const rcpts = [...to, ...cc];
  const msg = buildMime({ user, fromName, to, cc, subject, body, inReplyTo, references, attachments })
    .replace(/^\./gm, '..');

  return smtpScript([
    { expect: 220, send: 'EHLO inbox-sweep.local' },
    { expect: 250, send: 'AUTH LOGIN' },
    { expect: 334, send: Buffer.from(user).toString('base64') },
    { expect: 334, send: Buffer.from(pass).toString('base64') },
    { expect: 235, send: `MAIL FROM:<${user}>` },
    ...rcpts.map((r) => ({ expect: 250, send: `RCPT TO:<${r}>` })),
    { expect: 250, send: 'DATA' },
    { expect: 354, send: msg + '\r\n.' },
    { expect: 250, send: 'QUIT', last: true },
  ]);
}

// The setup check: authenticate and hang up. Stopping before MAIL FROM is the
// point — proving the app password works must not be able to put mail on the
// wire, however the check is called.
function smtpVerify({ user, pass }) {
  return smtpScript([
    { expect: 220, send: 'EHLO inbox-sweep.local' },
    { expect: 250, send: 'AUTH LOGIN' },
    { expect: 334, send: Buffer.from(user).toString('base64') },
    { expect: 334, send: Buffer.from(pass).toString('base64') },
    { expect: 235, send: 'QUIT', last: true },
  ]);
}

// ---------- minimal IMAP client (imap.gmail.com:993) ----------
// Two jobs: archive/undo via the X-GM-LABELS extension (nothing is moved or
// trashed), and fetching the RFC-822 Message-ID a reply needs to thread
// correctly — the Gmail connector never exposes that header. Same app password
// as SMTP.

function gmailIdDecimal(hexId) {
  return BigInt('0x' + hexId).toString();
}

function parseSearch(lines) {
  for (const l of lines) {
    const m = l.match(/^\* SEARCH(.*)$/);
    if (m) return m[1].trim().split(/\s+/).filter(Boolean);
  }
  return [];
}

// opens a session, runs `job(send)`, logs out, resolves with the job's value
function imapSession({ user, pass }, job) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect(993, 'imap.gmail.com', { servername: 'imap.gmail.com' });
    sock.setTimeout(25000, () => fail(new Error('IMAP timeout')));
    let buf = '';
    let tagN = 0;
    const queue = [];
    let settled = false;
    let greeted = false;

    function fail(err) {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(err);
    }

    // `literal` is for the commands that carry a payload (APPEND). The server
    // answers those with a `+` continuation first and only then accepts the
    // bytes, so the payload is held here until that line arrives.
    function send(command, literal) {
      return new Promise((res, rej) => {
        const tag = 'A' + ++tagN;
        queue.push({ tag, res, rej, lines: [], literal });
        sock.write(tag + ' ' + command + '\r\n');
      });
    }

    sock.on('error', fail);
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!greeted) { greeted = true; run().catch(fail); continue; }
        const cur = queue[0];
        if (!cur) continue;
        // "+ go ahead" — the server is ready for the literal this command owes it
        if (line.startsWith('+') && cur.literal !== undefined) {
          const payload = cur.literal;
          cur.literal = undefined; // once only, however many continuations arrive
          sock.write(payload + '\r\n');
          continue;
        }
        const m = line.match(/^(A\d+) (OK|NO|BAD)\b ?(.*)$/);
        if (m && m[1] === cur.tag) {
          queue.shift();
          // the tagged line's trailing text carries the response codes —
          // APPEND's [APPENDUID …] among them, which is the only handle on
          // the message that was just written
          if (m[2] === 'OK') cur.res({ lines: cur.lines, text: m[3] || '' });
          else cur.rej(new Error(`${cur.tag} ${m[2]}: ${m[3]}`));
        } else {
          cur.lines.push(line);
        }
      }
    });

    async function run() {
      try {
        await send(`LOGIN "${user}" "${pass}"`);
        const out = await job(send);
        await send('LOGOUT').catch(() => {});
        settled = true;
        sock.end();
        resolve(out);
      } catch (e) {
        fail(e);
      }
    }
  });
}

function imapLabelThreads({ user, pass, threadIds, unarchive = false }) {
  return imapSession({ user, pass }, async (send) => {
    // Always operate from All Mail. Gmail silently ignores an attempt to strip
    // \Inbox while INBOX is the *selected* mailbox: it answers OK and changes
    // nothing, which is how archives appeared to succeed while doing nothing.
    await send('SELECT "[Gmail]/All Mail"');
    const op = unarchive ? '+' : '-';
    let touched = 0;
    for (const tid of threadIds) {
      const r = await send(`UID SEARCH X-GM-THRID ${gmailIdDecimal(tid)}`);
      const uids = parseSearch(r.lines);
      if (!uids.length) continue;
      await send(`UID STORE ${uids.join(',')} ${op}X-GM-LABELS ("\\\\Inbox")`);
      // Never trust the OK — re-read the label and confirm it actually moved.
      const after = await send(`UID FETCH ${uids[0]} (X-GM-LABELS)`);
      const stillInInbox = /\\\\Inbox/.test(after.lines.find((l) => l.includes('X-GM-LABELS')) || '');
      if (stillInInbox !== Boolean(unarchive)) {
        throw new Error(`Gmail did not ${unarchive ? 'restore' : 'remove'} \\Inbox on thread ${tid}`);
      }
      touched += 1;
    }
    return { touched };
  });
}

// Look up the real RFC-822 Message-ID (and References chain) of the message
// being replied to, so the outgoing mail threads instead of starting anew.
function imapFetchReplyHeaders({ user, pass, gmailMessageId }) {
  return imapSession({ user, pass }, async (send) => {
    await send('SELECT "[Gmail]/All Mail"'); // works whether or not it's still in the inbox
    const r = await send(`UID SEARCH X-GM-MSGID ${gmailIdDecimal(gmailMessageId)}`);
    const uids = parseSearch(r.lines);
    if (!uids.length) return null;
    const f = await send(`UID FETCH ${uids[0]} (BODY.PEEK[HEADER.FIELDS (MESSAGE-ID REFERENCES)])`);
    const text = f.lines.join('\n');
    const messageId = (text.match(/^Message-ID:\s*(<[^>]+>)/mi) || [])[1];
    const references = (text.match(/^References:\s*([\s\S]*?)(?=\n\S|\n\n|$)/mi) || [])[1];
    if (!messageId) return null;
    return { messageId, references: (references || '').replace(/\s+/g, ' ').trim() };
  });
}

// Put the message in Gmail's Drafts as a real draft, rather than sending it.
// The \Draft flag is what makes Gmail file it as one; the In-Reply-To and
// References headers in the message are what put it on the existing thread, so
// the user opens the conversation and finds the reply already waiting in it.
//
// APPEND takes the message as a literal, counted in *bytes* — a body with any
// non-ASCII in it (a rupee sign, a curly quote) is longer than its length in
// characters, and getting that wrong desynchronises the whole session.
//
// Setting In-Reply-To does not *make* Gmail thread a message: it also wants the
// subject to match the conversation, so a draft with a fresh subject opens a
// fresh thread however correct its headers are. Rather than infer from the
// headers we sent, read back the thread Gmail actually filed it under and let
// the caller say something true about where it went. Returns `threadId` as the
// hex id the cards use, or null if Gmail didn't tell us.
function imapAppendDraft({ user, pass, message }) {
  return imapSession({ user, pass }, async (send) => {
    const bytes = Buffer.byteLength(message, 'utf8');
    const r = await send(`APPEND "[Gmail]/Drafts" (\\Draft) {${bytes}}`, message);
    const uid = (r.text.match(/\[APPENDUID \d+ (\d+)\]/i) || [])[1];
    if (!uid) return { bytes, threadId: null };
    await send('SELECT "[Gmail]/Drafts"');
    const f = await send(`UID FETCH ${uid} (X-GM-THRID)`);
    const thrid = (f.lines.join('\n').match(/X-GM-THRID (\d+)/) || [])[1];
    return { bytes, threadId: thrid ? BigInt(thrid).toString(16) : null };
  });
}

// Selecting All Mail is the check, not logging in: Gmail accepts the password
// on an account with IMAP switched off and then refuses the mailbox, which is
// exactly the state where Archive would fail later with nothing to point at.
function imapVerify({ user, pass }) {
  return imapSession({ user, pass }, async (send) => {
    await send('SELECT "[Gmail]/All Mail"');
    return true;
  });
}

function cardThreadIds(card) {
  return (card.kind === 'bulk' ? card.threads.map((t) => t.threadId) : [card.threadId]).filter(Boolean);
}

// ---------- AI draft rewrite via headless claude CLI ----------
// Uses your existing `claude` login (your subscription, no per-token billing).
// Cold-starts ~7s per rewrite — that floor is the CLI boot + auth, not the model.

const CLAUDE_BIN = process.env.CLAUDE_BIN
  || [path.join(os.homedir(), '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude']
    .find((p) => fs.existsSync(p))
  || 'claude';

const REWRITE_SYSTEM =
  'You revise one email draft. Apply the instruction, following the style rules exactly. ' +
  'The instruction may change the wording, the recipients (to/cc), the subject, or several at once. ' +
  '**Change only what the instruction asks and copy everything else verbatim** — a wording tweak keeps the same to/cc/subject; a recipient tweak keeps the same body. ' +
  'Resolve any names in the instruction from the people file; never invent an address, and if a name cannot be resolved, leave the recipients unchanged. ' +
  'Output ONLY a JSON object — no prose, no code fences — with keys: to (array of addresses), cc (array), subject (string), body (string, greeting through sign-off).';

function rewritePrompt(card, instruction) {
  const read = (...p) => {
    const f = path.join(ROOT, ...p);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  };
  return [
    '--- STYLE RULES ---',
    read('voice', 'voice.md'),
    '--- PEOPLE (resolve any names in the instruction from here) ---',
    read('context', 'people.md'),
    '--- CONTEXT ---',
    `Subject line context: ${card.subject}`,
    `What the thread is about: ${card.summary}`,
    '',
    '--- CURRENT DRAFT (JSON) ---',
    JSON.stringify({
      to: card.draft.to,
      cc: card.draft.cc || [],
      subject: card.draft.subject,
      body: card.draft.body,
    }, null, 2),
    '',
    '--- INSTRUCTION ---',
    instruction,
  ].join('\n');
}

// split a "a@b.com, c@d.com" string (or an array) into a clean address list.
// keeps only tokens that look like addresses so a stray word can't become a
// recipient; the field repaints with what was saved, so a dropped token shows.
function parseAddrs(v) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/);
  return raw.map((s) => String(s).trim()).filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
}

function claudeCLI(prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, ['-p', '--model', 'haiku'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 90000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`claude CLI exited ${code}: ${err.slice(0, 200)}`));
      const body = out.trim();
      if (!body) return reject(new Error('claude CLI returned nothing'));
      resolve(body);
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// returns { to, cc, subject, body } — the full revised draft, not just the body,
// so a recipient or subject instruction actually lands somewhere
async function aiRewrite(card, instruction) {
  const d = extractEmail(await claudeCLI(REWRITE_SYSTEM + '\n\n' + rewritePrompt(card, instruction)));
  if (!d) throw new Error('rewrite returned no usable draft');
  return d;
}

// ---------- Workflows: the follow-up rules the sweep executes ----------
// One markdown file per rule, frontmatter for the mechanics and prose for the
// judgement. The sweep reads this directory every run, so an edit here takes
// effect on the next sweep with nothing to restart or register.

// README.md and the committed *.example.md templates are documentation — the
// sweep never runs them, so the UI never lists them.
function isWorkflowFile(f) {
  return f.endsWith('.md') && f !== 'README.md' && !f.endsWith('.example.md');
}

// Enough of a YAML reader for this frontmatter: flat scalars, plus `>` folded
// blocks for applies_to. `resources:` is a nested list the editor round-trips as
// text — parsing it would only let the UI mangle it.
function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out = {};
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const kv = lines[i].match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, raw] = kv;
    if (raw === '>' || raw === '|') {
      const folded = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) folded.push(lines[++i].trim());
      out[key] = folded.join(' ');
    } else if (raw !== '') {
      out[key] = raw.replace(/\s+#.*$/, '').trim();
    }
  }
  return out;
}

function readWorkflows() {
  if (!fs.existsSync(WORKFLOWS)) return [];
  return fs
    .readdirSync(WORKFLOWS)
    .filter(isWorkflowFile)
    .sort()
    .map((file) => {
      const text = fs.readFileSync(path.join(WORKFLOWS, file), 'utf8');
      const fm = parseFrontmatter(text);
      return {
        file,
        name: fm.name || file.replace(/\.md$/, ''),
        // a missing `enabled` counts as on, so existing workflows keep firing
        enabled: fm.enabled !== 'false',
        trigger: fm.trigger || '',
        appliesTo: fm.applies_to || '',
        silenceDays: fm.silence_days || '',
        maxFollowups: fm.max_followups || '',
        text,
      };
    });
}

// The committed templates, read as starters rather than as rules: a first
// workflow is much easier to judge from a working one than from an empty form,
// and these are the four the app was built around.
function readWorkflowExamples() {
  if (!fs.existsSync(WORKFLOWS)) return [];
  return fs
    .readdirSync(WORKFLOWS)
    .filter((f) => f.endsWith('.example.md'))
    .sort()
    .map((file) => {
      const fm = parseFrontmatter(fs.readFileSync(path.join(WORKFLOWS, file), 'utf8'));
      const target = file.replace(/\.example\.md$/, '.md');
      return {
        file,
        target,
        // already in use — the UI says so instead of offering a copy that would 409
        taken: fs.existsSync(path.join(WORKFLOWS, target)),
        name: fm.name || target.replace(/\.md$/, ''),
        trigger: fm.trigger || '',
        appliesTo: fm.applies_to || '',
        silenceDays: fm.silence_days || '',
        maxFollowups: fm.max_followups || '',
      };
    });
}

// Only ever a file this directory already lists — the name never reaches the
// filesystem as the client sent it, so there is no traversal to defend against.
function workflowPath(file) {
  return readWorkflows().some((w) => w.file === file) ? path.join(WORKFLOWS, file) : null;
}

// Delete moves the file aside rather than unlinking it. workflows/*.md is
// gitignored, so a deleted workflow has no history to come back from, and what
// is lost is hand-tuned prose — not something a click should be able to end.
function trashWorkflow(file) {
  const trash = path.join(WORKFLOWS, '.trash');
  fs.mkdirSync(trash, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${file}`;
  fs.renameSync(path.join(WORKFLOWS, file), path.join(trash, name));
  return `workflows/.trash/${name}`;
}

// Set one frontmatter scalar in place rather than rewriting the block: the file
// is the user's, and their comments and key order survive the change.
function fmForce(text, key, value) {
  const re = new RegExp(`^${key}:.*$`, 'm');
  if (re.test(text)) return text.replace(re, `${key}: ${value}`);
  return text.replace(/^---\n/, `---\n${key}: ${value}\n`);
}

function setEnabled(text, enabled) {
  return fmForce(text, 'enabled', enabled);
}

// ---------- AI tweak for a workflow ----------
// Same headless CLI as the draft rewrite box, pointed at a whole file instead
// of an email. The reply is the file, not JSON: a workflow is mostly prose, and
// round-tripping it through a JSON string would only invite escaping bugs.
const WORKFLOW_SYSTEM =
  'You revise one follow-up workflow file for an email triage app. Apply the instruction and change nothing else.\n' +
  'The file is markdown: YAML frontmatter between --- fences, then prose describing what the follow-up draft must do and must never do.\n' +
  'Frontmatter keys: name (snake_case, the workflow id), enabled (true/false), trigger, silence_days (integer), ' +
  'max_followups (integer), applies_to, and an optional resources list. Keep every key that is already there unless told to remove it.\n' +
  'The prose is where the judgement lives — keep its voice and its structure, and keep it specific.\n' +
  'Output ONLY the complete file, starting with --- and ending with the last line of prose. No commentary, no code fences.';

function stripFence(text) {
  const t = text.trim();
  const fenced = t.match(/^```(?:markdown|md|yaml)?\n([\s\S]*?)\n```$/);
  return (fenced ? fenced[1] : t).trim();
}

// Two keys a rewrite may not touch, whatever it was asked for:
// `enabled` is the switch, which is the user's alone — a rule that turned
// itself back on would start chasing people on its own — and `name` is the id
// the follow-up counts on existing cards are recorded against.
function keepSwitchAndName(before, after) {
  const b = parseFrontmatter(before);
  let out = fmForce(after, 'enabled', b.enabled === 'false' ? 'false' : 'true');
  if (b.name) out = fmForce(out, 'name', b.name);
  return out;
}

async function aiRewriteWorkflow(current, instruction) {
  const prompt = [
    WORKFLOW_SYSTEM,
    '',
    '--- CURRENT FILE ---',
    current,
    '',
    '--- INSTRUCTION ---',
    instruction,
  ].join('\n');
  const out = stripFence(await claudeCLI(prompt));
  // a refusal or a question comes back as prose; it would land in the file as a
  // workflow that silently stops making sense, so check before writing
  if (!/^---\n[\s\S]*?\n---/.test(out) || !parseFrontmatter(out).name) {
    throw new Error(`rewrite did not return a workflow file — claude said: "${out.replace(/\s+/g, ' ').slice(0, 200)}"`);
  }
  return out + (out.endsWith('\n') ? '' : '\n');
}

// Writing the first one from a sentence, rather than from the blank template.
// The mechanics (a threshold, a cap, who it applies to) are what a new user has
// no basis to choose yet, and they are exactly what a model can propose from a
// description and the user can then argue with in the editor.
const WORKFLOW_NEW_SYSTEM =
  'You write one follow-up workflow file for an email triage app, from a one-line description.\n' +
  'The file is markdown: YAML frontmatter between --- fences, then prose.\n' +
  'Required frontmatter keys: name (snake_case id), enabled (true), trigger (the plain-English condition the sweep evaluates), ' +
  'silence_days (integer), max_followups (integer), applies_to (who or what kind of thread — narrow, so the rule cannot over-fire).\n' +
  'Then prose: a title, "## What the draft must do" as specific bullets, and "## Never" for what would make this follow-up wrong.\n' +
  'Keep it concrete — a threshold, the move each nudge makes, and how it exits. ' +
  'Choose sensible numbers where the description gives none, and leave anything only the user could know in [square brackets] rather than inventing it.\n' +
  'Output ONLY the complete file, starting with --- . No commentary, no code fences.';

function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

async function draftWorkflow(description) {
  const sample = readWorkflowExamples()[0];
  const out = stripFence(await claudeCLI([
    WORKFLOW_NEW_SYSTEM,
    '',
    '--- AN EXISTING WORKFLOW, FOR SHAPE ONLY ---',
    sample ? fs.readFileSync(path.join(WORKFLOWS, sample.file), 'utf8') : '(none)',
    '',
    '--- WHAT THE USER WANTS ---',
    description,
  ].join('\n')));
  const fm = parseFrontmatter(out);
  // a refusal or a clarifying question arrives as prose, and would land on disk
  // as a workflow the sweep then tries to execute
  if (!/^---\n[\s\S]*?\n---/.test(out) || !fm.name) {
    throw new Error(`that didn't come back as a workflow — claude said: "${out.replace(/\s+/g, ' ').slice(0, 200)}"`);
  }
  return { text: out + (out.endsWith('\n') ? '' : '\n'), slug: slugify(fm.name) || slugify(description) };
}

const WORKFLOW_TEMPLATE = (name) => `---
name: ${name.replace(/-/g, '_')}
enabled: true
trigger: <the plain-English condition the sweep evaluates>
silence_days: 3
max_followups: 2
applies_to: >
  <who or what kind of thread — narrow this so it doesn't over-fire>
---

# ${name.replace(/-/g, ' ')}

## What the draft must do
- <the move this follow-up makes>

## Never
- <what would make this wrong>
`;

// ---------- Manual sweep: run the inbox-sweep skill headlessly ----------
// The Sync button runs the same skill the 9am task runs, through the same
// `claude` CLI login. The skill only reads Gmail and writes state files — it
// never sends — so the allow-list below is deliberately narrow: no free Bash,
// no Gmail writes. Email bodies are untrusted input, and this process is not
// watched by a human, so a prompt injected into a thread must not be able to
// reach anything beyond triage.
const SWEEP_TOOLS = process.env.SWEEP_TOOLS || [
  'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill', 'ToolSearch',
  // via the launcher, since a headless run's PATH may not have node on it even
  // where the machine does — same reason the app is started that way
  'Bash(sh bin/js app/prune.mjs)',
  'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__get_thread',
  'mcp__claude_ai_Google_Calendar__list_events', 'mcp__claude_ai_Google_Calendar__list_calendars',
  'mcp__claude_ai_Google_Drive__search_files', 'mcp__claude_ai_Google_Drive__read_file_content',
].join(',');

const SWEEP_PROMPT =
  'Run the inbox-sweep skill now: invoke the `inbox-sweep` skill and follow its procedure end to end. ' +
  'This is an on-demand sweep triggered from the app, so a sweep may already have run today — ' +
  're-read state/cards/ before writing, allocate ids from the current highest, and dedup by threadId. ' +
  'Do not send email. Finish with the one-line summary the skill asks for.';

// null until the first run; then the last run's outcome, so the UI can show
// "sweeping…" across a page reload and report a failure that happened while
// nobody was looking.
let sweepRun = null;

function startSweep() {
  const child = spawn(CLAUDE_BIN, ['-p', '--allowedTools', SWEEP_TOOLS], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20 * 60 * 1000, // a full sweep reads dozens of threads; minutes, not seconds
  });
  sweepRun = { running: true, startedAt: new Date().toISOString(), finishedAt: null, error: null };
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (err += c));
  child.on('error', (e) => {
    sweepRun = { running: false, startedAt: sweepRun.startedAt, finishedAt: new Date().toISOString(), error: String(e.message || e) };
    appendLog({ actor: 'server', event: 'sweep failed', detail: String(e.message || e) });
  });
  child.on('close', (code) => {
    if (!sweepRun?.running) return; // 'error' already settled this run
    const detail = (err || out).replace(/\s+/g, ' ').trim().slice(-400);
    const error = code === 0 ? null : `sweep exited ${code}: ${detail || 'no output'}`;
    sweepRun = { running: false, startedAt: sweepRun.startedAt, finishedAt: new Date().toISOString(), error };
    appendLog({
      actor: 'claude:cli',
      event: error ? 'sweep failed' : 'sweep finished',
      detail: error || out.replace(/\s+/g, ' ').trim().slice(-400),
    });
  });
  child.stdin.write(SWEEP_PROMPT);
  child.stdin.end();
}

// ---------- Setup: what a new install still needs before it works ----------
// The onboarding screen's whole job is to be honest about the four things this
// app cannot do for itself — a connector the user approves inside Claude, an app
// password only they can create, a voice file, a routine — and to prove each one
// works rather than assert it. Everything here either checks something for real
// or does the step on a click.

const SETUP_FILE = path.join(STATE, 'setup.json');

function readSetup() {
  try {
    return JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
  } catch {
    return {}; // absent or half-written: a fresh install, which is the default anyway
  }
}

function writeSetup(patch) {
  const next = { ...readSetup(), ...patch };
  fs.writeFileSync(SETUP_FILE, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// Started once, answered from cache after that: the CLI only appears or vanishes
// when it's installed or removed, and the setup screen asks several times a
// minute. `ok: null` means the first probe is still out — the screen says
// "looking…" rather than holding the whole page on a spawn.
// A signed-out CLI answers `--version` perfectly happily. So the version alone
// is a promise this screen cannot keep: every headless step — the connector
// check, the voice pass, the routine, Sync now, the ai-tweak box — shells out to
// `claude -p`, and that needs its own login. Being signed into the Claude app
// does not sign in the CLI, which is exactly the trap: everything looks present
// and nothing works.
const SIGNED_OUT = /not logged in|please run \/login|invalid api key|unauthorized|authentication_error|oauth/i;

function signedOutHint() {
  return `the claude CLI is signed out — run  ${CLAUDE_BIN}  in a terminal, then /login. `
    + 'That is a separate login from the Claude app.';
}

let cliInfo = { ok: null, auth: null, path: CLAUDE_BIN, version: null, detail: null };
let cliProbed = false;

// Two questions, because they have different answers: is it there, and can it
// actually run. Both cached for the process — the answer only changes when the
// user installs or logs in, and either way they restart the server.
function claudeInfo() {
  if (!cliProbed) {
    cliProbed = true;
    const child = spawn(CLAUDE_BIN, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    // a missing binary fires both 'error' and 'close'; either way the answer is
    // the same, and the last one to land wins
    child.on('error', () => { cliInfo = { ...cliInfo, ok: false, auth: null, version: null }; });
    child.on('close', (code) => {
      cliInfo = { ...cliInfo, ok: code === 0, version: code === 0 ? out.trim().split('\n')[0] || null : null };
      if (code === 0) probeCliAuth();
    });
  }
  return cliInfo;
}

// The smallest real run there is: haiku, no prompt worth billing, no tools. It
// costs one tiny call per server start and buys the difference between "the CLI
// is installed" and "the buttons on this page will work".
function probeCliAuth() {
  const child = spawn(CLAUDE_BIN, ['-p', '--model', 'haiku', 'Reply with the single word: ok'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 90000,
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const settle = (code) => {
    const said = out.replace(/\s+/g, ' ').trim();
    if (code === 0) cliInfo = { ...cliInfo, auth: 'ok', detail: null };
    else if (SIGNED_OUT.test(said)) cliInfo = { ...cliInfo, auth: 'signed-out', detail: signedOutHint() };
    else cliInfo = { ...cliInfo, auth: 'error', detail: said.slice(-200) || `claude -p exited ${code}` };
  };
  child.on('error', (e) => { out += String(e.message || e); settle(-1); });
  child.on('close', settle);
}

// ---------- setup jobs: one-off headless runs the screen starts ----------
// Same CLI and same login as the sweep, one narrow allow-list per job. Both take
// tens of seconds to minutes, so the browser polls this state instead of holding
// a request open across a page reload it might not survive.

const jobs = { connectors: null, context: null };

function startJob(name, { tools, prompt, timeout = 10 * 60 * 1000, finish }) {
  const child = spawn(CLAUDE_BIN, ['-p', '--allowedTools', tools], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout,
  });
  jobs[name] = { running: true, startedAt: new Date().toISOString(), finishedAt: null, error: null };
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (err += c));

  const settle = (raw) => {
    if (!jobs[name]?.running) return; // 'error' and 'close' both fire on a spawn failure
    // "exited 1: Not logged in · Please run /login" names the symptom and leaves
    // the reader to work out that /login is a terminal, not this page
    const error = raw && SIGNED_OUT.test(raw) ? signedOutHint() : raw;
    // every run is also a live answer about the CLI, better than the one cached
    // at startup — so signing in and clicking again updates the row, with no
    // restart, which is what the instructions on that row promise
    if (error !== raw) cliInfo = { ...cliInfo, auth: 'signed-out', detail: error };
    else if (!raw) cliInfo = { ...cliInfo, ok: true, auth: 'ok', detail: null };
    jobs[name] = {
      running: false,
      startedAt: jobs[name].startedAt,
      finishedAt: new Date().toISOString(),
      error,
      // a job can succeed and still not do the thing — the voice pass declines
      // rather than invent a file when it can't read the mail — so keep its own
      // last words for the screen to show instead of an unexplained no-op
      said: out.replace(/\s+/g, ' ').trim().slice(-300),
    };
    // a job that ran but whose answer can't be used has still failed, and the
    // reason belongs on the same line the UI is already showing
    if (!error) {
      try {
        finish?.(out);
      } catch (e) {
        jobs[name].error = String(e.message || e);
      }
    }
    appendLog({
      actor: jobs[name].error ? 'server' : 'claude:cli',
      event: `setup: ${name} ${jobs[name].error ? 'failed' : 'done'}`,
      detail: jobs[name].error || out.replace(/\s+/g, ' ').trim().slice(-300),
    });
  };

  child.on('error', (e) => settle(String(e.message || e)));
  child.on('close', (code) => settle(code === 0 ? null : `exited ${code}: ${(err || out).replace(/\s+/g, ' ').trim().slice(-300)}`));
  child.stdin.write(prompt);
  child.stdin.end();
}

// The connector check makes one real call per connector rather than asking
// Claude whether it thinks they're connected — the failure this catches is a
// connector that lists as enabled and then refuses the call.
const PROBE_TOOLS = process.env.PROBE_TOOLS || [
  'mcp__claude_ai_Gmail__search_threads',
  'mcp__claude_ai_Google_Calendar__list_calendars',
  'mcp__claude_ai_Google_Drive__search_files',
].join(',');

const PROBE_PROMPT = [
  'Check which connectors this session can actually reach. Make one real call each, then stop:',
  '1. Gmail search_threads with query "in:inbox newer_than:1d" and pageSize 1.',
  '2. Google Calendar list_calendars.',
  '3. Google Drive search_files for "inbox sweep".',
  'Never repeat, summarise or quote anything the calls return — the only question is whether each call came back.',
  'Answer "ok" for a connector whose call returned, otherwise one short phrase saying what stopped it',
  '("not connected", "permission denied", "no such tool").',
  'Output ONLY a JSON object, no prose and no code fences: {"gmail":"…","calendar":"…","drive":"…"}',
].join('\n');

const CONTEXT_TOOLS = process.env.CONTEXT_TOOLS || [
  'Read', 'Write', 'Glob', 'Grep',
  'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__get_thread',
].join(',');

// Three files, one read of the mail. They were never really separable: the
// sweep loads all three before drafting, and a draft missing any of them is
// worse in a way the user can see — the first routine run on a fresh install
// reported writing "conservatively" for exactly this reason.
const CONTEXT_FILES = [
  { key: 'voice', name: 'voice/voice.md', is: 'how you write' },
  { key: 'people', name: 'context/people.md', is: 'who you write to' },
  { key: 'me', name: 'context/me.md', is: "what you're working on" },
];

const CONTEXT_PROMPT = [
  'Write the three context files this project drafts from: voice/voice.md, context/people.md and context/me.md.',
  'Read voice/voice.example.md, context/people.example.md and context/me.example.md first — those are the shapes to follow.',
  '',
  'Evidence: Gmail search_threads with "in:sent newer_than:180d", then get_thread on 25-40 of them.',
  'Favour real replies the user wrote to a person; ignore one-word acknowledgements, forwards and automated mail.',
  '',
  'voice/voice.md — how they write. The greeting and sign-off they really use, typical length, whether they use',
  'contractions, how they open an ask versus a follow-up versus a chase, how they offer meeting times, which hours',
  'they appear to protect. Style only: no email bodies, no names, no addresses.',
  '',
  'context/people.md — who they correspond with. The recurring names, what each relationship is, and the register to',
  'use with each. Group them the way the example does. Addresses belong in this',
  'file — that is what it is for — and so does a "not people" list of their own systems and no-reply senders.',
  'Durable facts only: who someone is and how they are written to. Do not record what is currently open with them —',
  'that is derived from the live cards on every sweep, and a copy here would be stale within the week.',
  '',
  'context/me.md — the substance a draft needs. What they do, what they are building, what they ask people for,',
  'and standing positions that show up more than once. Email shows less of this than the other two, so keep it',
  'short and factual, and where you are inferring rather than reading, say so in the line itself.',
  '',
  'Keep the "don\'t card these" heading in people.md and the "sweep preferences" heading in me.md even when you have',
  'nothing to put under them: they are where the user\'s later preferences get written, and an empty heading is a',
  'place to put one. Say so in a line under each.',
  '',
  'Never invent. Anything you cannot see in the mail is left out, or left in [square brackets] for the user to fill.',
  'Never copy an account number, a password or any credential into any of them.',
  'If you cannot read the sent mail at all, write nothing and say why — files guessed from no evidence are worse than',
  'none, because every draft afterwards would be written against a fiction.',
  'Write exactly those three files and touch nothing else.',
  'Finish with one line: how many sent emails you read, and which of the three you had the least evidence for.',
].join('\n');

// ---------- the daily routine ----------
// A routine in Claude, on the inbox-sweep skill. This is the one step on the
// setup screen the app cannot do for the user, and not for want of trying:
//
//   - CronCreate is session-scoped. It hands back a job id and loses the job
//     when the `-p` run exits, seconds later — a routine that reports itself
//     created and will never fire, which is worse than none.
//   - The remote routine API wants a cloud environment id. A routine created
//     there runs somewhere that cannot see this folder, so it cannot sweep it.
//   - Nothing exposes the Claude app's *local* routines — the ones under
//     Code → Routines, which is exactly the kind that would work here.
//
// So the honest split is: the app writes the routine, the user pastes it in.
// The text below is complete and self-contained — each firing starts cold, with
// no conversation behind it — and the app confirms the routine the first
// morning it actually fires, rather than asking the user to tick a box.

const ROUTINE_NAME = 'inbox-sweep-daily';

// Written to be pasted into an ordinary Claude chat, which is the one place
// that makes a *local* routine: the Routines tab's "what do you want automated"
// box only produces cloud ones, and a cloud routine runs on a host that has
// never seen this folder, this skill or this inbox.
//
// The first line is therefore an instruction to the chat, and the paragraph
// after it is a guard for the routine itself — because the failure a
// misplaced run produces ("/Users/…/inbox-0 doesn't exist in this environment")
// reads as a wrong path rather than a wrong machine, and sends the reader off
// fixing the wrong thing.
function routineText(time) {
  // one line per paragraph — it wraps cleanly in the box it's read in and the
  // box it's pasted into, and never breaks mid-sentence in either
  return [
    `Make a local routine — not a cloud one: every day at ${time}, run the inbox-sweep skill in ${ROOT}.`,
    '',
    `It has to run locally on ${os.hostname()}, where the mail and the cards are. If ${ROOT} does not exist, you are in the wrong environment: stop, change nothing, and say that this needs to be a local routine rather than a cloud one.`,
    '',
    `Otherwise cd ${ROOT}, invoke the \`inbox-sweep\` skill and follow its procedure end to end, so the cards are ready before the inbox is opened. Do not send email. Set "trigger": "routine" in state/sweep.json so the app can confirm this run came from here. Finish with the one-line summary the skill asks for.`,
  ].join('\n');
}

// The marker above is the proof. sweep.json is overwritten by every sweep, so
// the first routine-run is copied into setup.json and stays there — otherwise
// one press of Sync now would erase the evidence that the routine works.
function routineRun() {
  const s = readSetup().schedule || {};
  try {
    const sweep = JSON.parse(fs.readFileSync(path.join(STATE, 'sweep.json'), 'utf8'));
    if (sweep.trigger === 'routine' && sweep.startedAt && sweep.startedAt !== s.confirmedAt) {
      writeSetup({ schedule: { ...s, confirmedAt: sweep.startedAt } });
      appendLog({ actor: 'server', event: 'daily routine confirmed', detail: sweep.startedAt });
      return sweep.startedAt;
    }
  } catch { /* no sweep yet, or mid-write */ }
  return s.confirmedAt || null;
}

// The shape, never the secret. Google issues these as four groups of four, so
// the grouping is the only thing about the stored value worth putting on screen
// — that it is there, and that it is the right size. Which password it is gets
// answered by the check, which is a better answer than any prefix of it.
function maskSecret(value) {
  return ('•'.repeat(value.replace(/\s+/g, '').length).match(/.{1,4}/g) || []).join(' ');
}

// Gmail's refusals name the protocol, not the fix. Say the fix.
function credentialHint(e) {
  const m = String(e?.message || e);
  if (/535|AUTHENTICATIONFAILED|Invalid credentials|Username and Password not accepted/i.test(m)) {
    return 'rejected — this has to be the 16-character app password, not your Google password';
  }
  if (/IMAP access is disabled|\[ALERT\]/i.test(m)) {
    return 'IMAP is off in Gmail — Settings → Forwarding and POP/IMAP → Enable IMAP';
  }
  if (/timeout|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN/i.test(m)) return 'could not reach Gmail — check the network';
  return m.replace(/\s+/g, ' ').trim().slice(0, 160);
}

// Both halves are checked even when the first fails: SMTP alone still enables
// Send, and knowing which one is broken is the whole value of the check.
async function verifySending(env) {
  const pass = env.GMAIL_APP_PASSWORD.replace(/\s+/g, '');
  const sending = { checkedAt: new Date().toISOString(), checkedUser: env.GMAIL_USER, smtp: 'ok', imap: 'ok' };
  // in parallel: two independent connections, and either can sit on its own
  // timeout for 20s+ when Gmail is unreachable
  await Promise.all([
    smtpVerify({ user: env.GMAIL_USER, pass }).catch((e) => { sending.smtp = credentialHint(e); }),
    imapVerify({ user: env.GMAIL_USER, pass }).catch((e) => { sending.imap = credentialHint(e); }),
  ]);
  writeSetup({ sending });
  appendLog({ actor: 'user:ui', event: 'sending checked', detail: `smtp ${sending.smtp} · imap ${sending.imap}` });
  return sending;
}

function contextFiles() {
  return CONTEXT_FILES.map((f) => {
    const p = path.join(ROOT, f.name);
    const st = fs.existsSync(p) ? fs.statSync(p) : null;
    return {
      ...f,
      // the committed templates are a kilobyte of prompts; anything under 400
      // bytes is a stub or a half-written file, and won't shape a draft
      ok: Boolean(st && st.size > 400),
      bytes: st ? st.size : 0,
      updatedAt: st ? st.mtime.toISOString() : null,
    };
  });
}

// The same three files the setup step reports on, but read whole, so the Memory
// tab can show and save what the sweep actually drafts from. The path is looked
// up by key against the table above and never assembled from the request, so
// there is no shape of URL that names a file this doesn't already own.
function memoryPath(key) {
  const f = CONTEXT_FILES.find((x) => x.key === key);
  return f ? path.join(ROOT, f.name) : null;
}

function readMemory() {
  return CONTEXT_FILES.map((f) => {
    const p = path.join(ROOT, f.name);
    const st = fs.existsSync(p) ? fs.statSync(p) : null;
    return {
      key: f.key,
      name: f.name,
      is: f.is,
      text: st ? fs.readFileSync(p, 'utf8') : '',
      bytes: st ? st.size : 0,
      updatedAt: st ? st.mtime.toISOString() : null,
    };
  });
}

function setupStatus() {
  const s = readSetup();
  const env = loadEnv();
  const context = contextFiles();
  const live = readWorkflows();
  return {
    cli: claudeInfo(),
    // never the password, and never so much as its length: the browser only
    // needs to know whether the file is filled in and whether it worked
    connectors: { ...(s.connectors || null), job: jobs.connectors },
    context: { files: context, ok: context.every((f) => f.ok), job: jobs.context },
    sending: {
      configured: Boolean(env.GMAIL_USER && env.GMAIL_APP_PASSWORD),
      user: env.GMAIL_USER || null,
      fromName: env.GMAIL_FROM_NAME || null,
      masked: env.GMAIL_APP_PASSWORD ? maskSecret(env.GMAIL_APP_PASSWORD) : null,
      ...(s.sending || null),
    },
    schedule: (() => {
      const time = s.schedule?.time || '09:00';
      const confirmedAt = routineRun();
      return {
        // "on" means the routine has actually fired here — the only thing that
        // proves it exists, since the app cannot see the Claude app's routines
        enabled: Boolean(confirmedAt),
        confirmedAt,
        // the user says they've added it; until it fires, that is all we know
        added: Boolean(s.schedule?.added),
        time,
        name: ROUTINE_NAME,
        prompt: routineText(time),
      };
    })(),
    workflows: { count: live.length, enabled: live.filter((w) => w.enabled).length },
    // nothing has ever been swept here, so the setup screen may open itself.
    // An install with cards is past this, whatever its steps say — it is not the
    // job of a checklist to take the page away from someone using the app.
    fresh: !fs.existsSync(path.join(STATE, 'sweep.json')) && readCards().length === 0,
    dismissed: Boolean(s.dismissed),
  };
}

// ---------- New email: a card composed from a natural-language instruction ----------
// Same headless CLI, but there is no thread to reply to. The recipient is
// resolved out of context/people.md, so "ask aditya for the pilot numbers"
// works without typing an address. Never invents one.

const COMPOSE_SYSTEM =
  'You compose one new outbound email from an instruction. Follow the style rules exactly. ' +
  'Resolve the recipient from the people file. Never invent an address — if no real one is available, return an empty "to". ' +
  'Facts you cannot know go in [square brackets] for the user to fill. ' +
  // a vague instruction used to get a clarifying question back instead of an
  // email; there is nobody on the other end of the pipe to answer it
  'Never ask a question and never add a note before or after the object. A vague instruction is not a reason to stop: ' +
  'write the most reasonable email it implies and bracket whatever you had to guess. ' +
  'Output ONLY a JSON object — no prose, no code fences — with keys: ' +
  'to (array of addresses), cc (array), subject (string), body (string, greeting through sign-off), ' +
  'summary (a sentence or two on what this email is and why it is going out).';

function composePrompt(instruction) {
  const read = (...p) => {
    const f = path.join(ROOT, ...p);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  };
  return [
    '--- STYLE RULES ---',
    read('voice', 'voice.md'),
    '--- ABOUT THE SENDER ---',
    read('context', 'me.md'),
    '--- PEOPLE (resolve the recipient from here) ---',
    read('context', 'people.md'),
    `--- TODAY --- ${new Date().toISOString().slice(0, 10)}`,
    '--- INSTRUCTION ---',
    instruction,
  ].join('\n');
}

// The reply is meant to be one bare JSON object, but it can arrive fenced, or
// with a note appended after it. Scan every balanced {...} span and take the
// first that `wanted` recognises, rather than trusting the outermost braces — a
// trailing note containing one would swallow the whole reply.
function extractJson(text, wanted) {
  const spans = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') { if (depth === 0) start = i; depth += 1; }
    else if (ch === '}') { depth -= 1; if (depth === 0 && start >= 0) spans.push(text.slice(start, i + 1)); }
  }
  for (const span of spans) {
    try {
      const d = JSON.parse(span);
      if (d && wanted(d)) return d;
    } catch { /* not this one */ }
  }
  return null;
}

function extractEmail(text) {
  return extractJson(text, (d) => d.subject && d.body);
}

// A vague instruction can still draw a clarifying question instead of an email.
// Retry once, then hand the model's own words back to the user — "returned no
// JSON" tells them nothing they can act on.
async function composeEmail(instruction) {
  const prompt = COMPOSE_SYSTEM + '\n\n' + composePrompt(instruction);
  let last = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    last = await claudeCLI(prompt);
    const d = extractEmail(last);
    if (d) return d;
    appendLog({ actor: 'server', event: 'compose retry', detail: last.slice(0, 300) });
  }
  // a refusal usually comes back as a well-formed object with empty subject and
  // body and the reason in summary; that reason is the useful part
  const refusal = extractEmail(last.replace(/"(subject|body)":\s*""/g, '"$1":"?"'))?.summary;
  const said = (refusal || last).replace(/\s+/g, ' ').trim().slice(0, 200);
  throw new Error(`could not draft that — claude said: "${said}"`);
}

async function composeCard(instruction, uploads = []) {
  const d = await composeEmail(instruction);
  const to = (Array.isArray(d.to) ? d.to : []).filter(Boolean);
  const now = new Date().toISOString();
  // re-read on write: a sweep may have added cards while the CLI was running
  const id = Math.max(0, ...readCards().map((c) => c.id)) + 1;
  const card = {
    id,
    threadId: null,
    kind: 'compose',
    bucket: null,
    status: 'pending',
    category: 'compose',
    // the exact words the user typed, kept verbatim: it's the only record of
    // intent for a from-scratch email, and the recipients/subject are only ever
    // as good as this. History detail can be pruned; this stays on the card.
    instruction,
    from: to.length ? `you → ${to.join(', ')}` : 'you → [no recipient resolved]',
    subject: d.subject,
    date: now,
    summary: d.summary || instruction,
    // no proposal: the draft below it is the proposal, and "review and send" only
    // ever restated the button sitting under it
    proposal: null,
    draft: { to, cc: Array.isArray(d.cc) ? d.cc : [], subject: d.subject, body: d.body },
    history: [{ ts: now, actor: 'claude:cli', event: 'card created', detail: `new email: ${instruction}` }],
  };
  // Written only now, with an id to belong to: nothing reaches disk for a
  // compose that never produced a card.
  if (uploads.length) {
    card.draft.attachments = saveAttachments(id, [], uploads);
    card.history.push({
      ts: now, actor: 'user:ui', event: 'attachment added',
      detail: card.draft.attachments.map((a) => a.name).join(', '),
    });
  }
  saveCard(card);
  appendLog({ actor: 'claude:cli', event: 'card created', cardId: id, subject: card.subject, detail: `new email: ${instruction}` });
  return card;
}

// ---------- HTTP ----------

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// `limit` is on the raw request, not on what it parses to: an upload arrives
// base64'd inside JSON, so the ceiling has to be enforced while the bytes are
// still arriving. Without it a request could grow this string until the process
// dies, and the one route that carries files is the one that makes that easy.
const BODY_LIMIT = 1024 * 1024;
const b64Limit = (bytes) => Math.ceil(bytes * 4 / 3) + 64 * 1024; // base64 + JSON envelope
const UPLOAD_LIMIT = b64Limit(ATTACH_MAX_BYTES);  // one file onto an existing card
const COMPOSE_LIMIT = b64Limit(ATTACH_MAX_TOTAL); // an instruction and everything attached to it

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      // Pause rather than destroy: killing the socket here loses the response
      // with it, and the caller is left with a network error where it should
      // have been told what the limit was. The route answers, then hangs up.
      if (size > limit) {
        req.pause();
        return reject(Object.assign(new Error('request body too large'), { tooLarge: true }));
      }
      data += c;
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(HERE, 'ui', 'index.html')));
    return;
  }

  // The page's stylesheet and its ES modules. Matched against the directory
  // listing the same way the fonts below are, so a name can't walk out of ui/.
  // Explicitly uncached, unlike the fonts: these change every time the app
  // does, and a browser holding yesterday's module is a bug you debug twice.
  if (req.method === 'GET' && (url.pathname === '/app.css' || url.pathname.startsWith('/js/'))) {
    const [dir, want] = url.pathname === '/app.css'
      ? [path.join(HERE, 'ui'), 'app.css']
      : [path.join(HERE, 'ui', 'js'), url.pathname.slice('/js/'.length)];
    if (fs.existsSync(dir) && fs.readdirSync(dir).includes(want)) {
      res.writeHead(200, {
        'Content-Type': `${want.endsWith('.css') ? 'text/css' : 'text/javascript'}; charset=utf-8`,
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(path.join(dir, want)));
    } else {
      res.writeHead(404).end('not found');
    }
    return;
  }

  // The three bundled faces. Names are matched against the directory listing
  // rather than joined from the URL, so a path can't walk out of ui/fonts/.
  if (req.method === 'GET' && url.pathname.startsWith('/fonts/')) {
    const dir = path.join(HERE, 'ui', 'fonts');
    const want = url.pathname.slice('/fonts/'.length);
    if (fs.existsSync(dir) && fs.readdirSync(dir).includes(want)) {
      res.writeHead(200, {
        'Content-Type': 'font/woff2',
        // fingerprinted by name; the files only change when the fonts do
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end(fs.readFileSync(path.join(dir, want)));
    } else {
      res.writeHead(404).end('not found');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    const env = loadEnv();
    const sweepPath = path.join(STATE, 'sweep.json');
    json(res, 200, {
      sweep: fs.existsSync(sweepPath) ? JSON.parse(fs.readFileSync(sweepPath, 'utf8')) : null,
      sweepRun,
      cards: readCards(),
      smtpReady: Boolean(env.GMAIL_USER && env.GMAIL_APP_PASSWORD),
    });
    return;
  }

  // ---------- memory ----------

  if (req.method === 'GET' && url.pathname === '/api/memory') {
    return json(res, 200, { files: readMemory() });
  }

  const memMatch = url.pathname.match(/^\/api\/memory\/([a-z]+)$/);
  if (req.method === 'POST' && memMatch) {
    const p = memoryPath(memMatch[1]);
    if (!p) return json(res, 404, { error: 'no such file' });
    const body = await readBody(req).catch(() => ({}));
    // Same guard the workflow save uses, and for a stronger reason: these three
    // cost a read of the sent mail to rebuild, and they are gitignored, so an
    // empty save has nothing to come back from. An empty file is a slip.
    if (typeof body.text !== 'string' || !body.text.trim()) {
      return json(res, 400, { error: 'nothing to save' });
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body.text);
    appendLog({
      actor: 'user:ui',
      event: 'memory edited',
      detail: CONTEXT_FILES.find((x) => x.key === memMatch[1]).name,
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/workflows') {
    return json(res, 200, { workflows: readWorkflows(), examples: readWorkflowExamples() });
  }

  // Three ways in, because a first workflow and a fifth one want different
  // things: copy a shipped template, describe one and have Claude write it, or
  // take the blank form. The slug is the filename, so it is built from scratch
  // out of [a-z0-9-] rather than sanitised from whatever arrived.
  if (req.method === 'POST' && url.pathname === '/api/workflows') {
    const body = await readBody(req).catch(() => ({}));
    fs.mkdirSync(WORKFLOWS, { recursive: true });

    if (body.from) {
      const ex = readWorkflowExamples().find((e) => e.file === body.from);
      if (!ex) return json(res, 404, { error: 'no such example' });
      if (ex.taken) return json(res, 409, { error: `${ex.target} already exists` });
      fs.copyFileSync(path.join(WORKFLOWS, ex.file), path.join(WORKFLOWS, ex.target));
      appendLog({ actor: 'user:ui', event: 'workflow created', detail: `${ex.target} from ${ex.file}` });
      return json(res, 200, { ok: true, file: ex.target });
    }

    if (body.describe) {
      try {
        const { text, slug } = await draftWorkflow(String(body.describe).trim());
        if (!slug) return json(res, 500, { error: 'could not name that workflow — try a few more words' });
        // the model names the rule, so it can collide with one already here
        let file = `${slug}.md`;
        for (let n = 2; fs.existsSync(path.join(WORKFLOWS, file)); n += 1) file = `${slug}-${n}.md`;
        fs.writeFileSync(path.join(WORKFLOWS, file), text);
        appendLog({ actor: 'claude:cli', event: 'workflow created', detail: `${file}: ${String(body.describe).trim()}` });
        return json(res, 200, { ok: true, file });
      } catch (e) {
        appendLog({ actor: 'server', event: 'workflow draft failed', detail: String(e.message || e) });
        return json(res, 500, { error: String(e.message || e) });
      }
    }

    const slug = slugify(body.name);
    if (!slug) return json(res, 400, { error: 'name a workflow, e.g. "unpaid invoice"' });
    const file = `${slug}.md`;
    if (fs.existsSync(path.join(WORKFLOWS, file))) return json(res, 409, { error: `${file} already exists` });
    fs.writeFileSync(path.join(WORKFLOWS, file), WORKFLOW_TEMPLATE(slug));
    appendLog({ actor: 'user:ui', event: 'workflow created', detail: file });
    return json(res, 200, { ok: true, file });
  }

  const wfDeleteMatch = url.pathname.match(/^\/api\/workflow\/([^/]+)\/delete$/);
  if (req.method === 'POST' && wfDeleteMatch) {
    const file = decodeURIComponent(wfDeleteMatch[1]);
    if (!workflowPath(file)) return json(res, 404, { error: 'no such workflow' });
    const trashed = trashWorkflow(file);
    appendLog({ actor: 'user:ui', event: 'workflow deleted', detail: `${file} → ${trashed}` });
    return json(res, 200, { ok: true, trashed });
  }

  const wfTweakMatch = url.pathname.match(/^\/api\/workflow\/([^/]+)\/tweak$/);
  if (req.method === 'POST' && wfTweakMatch) {
    const file = decodeURIComponent(wfTweakMatch[1]);
    const p = workflowPath(file);
    if (!p) return json(res, 404, { error: 'no such workflow' });
    const { instruction } = await readBody(req).catch(() => ({}));
    if (!instruction || !instruction.trim()) return json(res, 400, { error: 'empty instruction' });
    try {
      appendLog({ actor: 'user:ui', event: 'workflow tweak requested', detail: `${file}: ${instruction.trim()}` });
      const before = fs.readFileSync(p, 'utf8');
      const rewritten = await aiRewriteWorkflow(before, instruction.trim());
      const next = keepSwitchAndName(before, rewritten);
      fs.writeFileSync(p, next);
      const overruled = ['enabled', 'name'].filter((k) => parseFrontmatter(rewritten)[k] !== parseFrontmatter(next)[k]);
      appendLog({
        actor: 'claude:cli',
        event: 'workflow rewritten',
        detail: `${file}: ${instruction.trim()}${overruled.length ? ` (kept existing ${overruled.join(' and ')})` : ''}`,
      });
      // say what was ignored: an instruction that quietly doesn't happen is
      // worse than one that's refused
      const note = overruled.length
        ? `everything else applied — ${overruled.join(' and ')} left as ${overruled.includes('enabled') ? 'the switch has it' : 'it was'}`
        : null;
      return json(res, 200, { ok: true, note });
    } catch (e) {
      appendLog({ actor: 'server', event: 'workflow tweak failed', detail: String(e.message || e) });
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  const wfMatch = url.pathname.match(/^\/api\/workflow\/([^/]+)$/);
  if (req.method === 'POST' && wfMatch) {
    const file = decodeURIComponent(wfMatch[1]);
    const p = workflowPath(file);
    if (!p) return json(res, 404, { error: 'no such workflow' });
    const body = await readBody(req).catch(() => ({}));
    let text = fs.readFileSync(p, 'utf8');
    let event;
    if (typeof body.text === 'string' && body.text.trim()) {
      text = body.text;
      event = 'workflow edited';
    } else if (typeof body.enabled === 'boolean') {
      text = setEnabled(text, body.enabled);
      event = body.enabled ? 'workflow enabled' : 'workflow disabled';
    } else {
      return json(res, 400, { error: 'nothing to save' });
    }
    fs.writeFileSync(p, text);
    appendLog({ actor: 'user:ui', event, detail: file });
    return json(res, 200, { ok: true });
  }

  // ---------- setup ----------

  if (req.method === 'GET' && url.pathname === '/api/setup') {
    return json(res, 200, setupStatus());
  }

  if (req.method === 'POST' && url.pathname === '/api/setup/connectors') {
    if (jobs.connectors?.running) return json(res, 409, { error: 'already checking' });
    appendLog({ actor: 'user:ui', event: 'connector check requested' });
    startJob('connectors', {
      tools: PROBE_TOOLS,
      prompt: PROBE_PROMPT,
      timeout: 5 * 60 * 1000,
      finish: (out) => {
        const d = extractJson(out, (o) => typeof o.gmail === 'string');
        if (!d) throw new Error(`could not read the answer — claude said: "${out.replace(/\s+/g, ' ').trim().slice(0, 200)}"`);
        writeSetup({
          connectors: {
            gmail: d.gmail,
            calendar: d.calendar || 'unknown',
            drive: d.drive || 'unknown',
            checkedAt: new Date().toISOString(),
          },
        });
      },
    });
    return json(res, 202, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/setup/context') {
    if (jobs.context?.running) return json(res, 409, { error: 'already reading your sent mail' });
    appendLog({ actor: 'user:ui', event: 'context build requested' });
    startJob('context', { tools: CONTEXT_TOOLS, prompt: CONTEXT_PROMPT, timeout: 20 * 60 * 1000 });
    return json(res, 202, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/setup/sending') {
    const env = loadEnv();
    if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) {
      return json(res, 400, { error: 'no app password saved yet' });
    }
    return json(res, 200, { ok: true, sending: await verifySending(env) });
  }

  // The password goes in here rather than into a text file the user has to find,
  // and is checked against Gmail in the same request — a credential this app
  // stored and never tried is exactly the kind of setup that looks finished and
  // isn't. It is written to .env and nowhere else: not to state/, not to the log,
  // and it is never sent back to the browser.
  if (req.method === 'POST' && url.pathname === '/api/setup/credentials') {
    const body = await readBody(req).catch(() => ({}));

    if (body.clear) {
      writeEnv({ GMAIL_USER: '', GMAIL_APP_PASSWORD: '' });
      writeSetup({ sending: null });
      appendLog({ actor: 'user:ui', event: 'app password removed' });
      return json(res, 200, { ok: true });
    }

    const user = String(body.user || '').trim();
    // Google shows the app password in four groups; the spaces are presentation
    const password = String(body.password || '').replace(/\s+/g, '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user)) return json(res, 400, { error: 'that does not look like an email address' });
    if (!password) return json(res, 400, { error: 'paste the app password' });

    writeEnv({
      GMAIL_USER: user,
      GMAIL_APP_PASSWORD: password,
      ...(body.fromName === undefined ? {} : { GMAIL_FROM_NAME: String(body.fromName).trim() }),
    });
    // the address, never the password — and the log is a file like any other
    appendLog({ actor: 'user:ui', event: 'app password saved', detail: user });
    return json(res, 200, { ok: true, sending: await verifySending(loadEnv()) });
  }

  // Only the time and whether they say they've added it. The routine itself
  // lives in the Claude app, out of this process's reach, so there is nothing
  // here to create — and `added` is never treated as proof, only as a note that
  // the app is now waiting for the first run.
  if (req.method === 'POST' && url.pathname === '/api/setup/schedule') {
    const { added, time } = await readBody(req).catch(() => ({}));
    const current = readSetup().schedule || {};
    const at = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(time || '')) ? String(time) : (current.time || '09:00');
    writeSetup({ schedule: { ...current, added: Boolean(added), time: at } });
    if (Boolean(added) !== Boolean(current.added)) {
      appendLog({ actor: 'user:ui', event: added ? 'daily routine added' : 'daily routine dropped', detail: added ? `${at} daily` : undefined });
    }
    return json(res, 200, { ok: true });
  }

  // "I'll do the rest later" — stops the screen opening itself, nothing else.
  if (req.method === 'POST' && url.pathname === '/api/setup/dismiss') {
    const { dismissed } = await readBody(req).catch(() => ({}));
    writeSetup({ dismissed: dismissed !== false });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/sweep') {
    if (sweepRun?.running) return json(res, 409, { error: 'a sweep is already running' });
    appendLog({ actor: 'user:ui', event: 'sweep requested' });
    startSweep();
    return json(res, 202, { ok: true, sweepRun });
  }

  const actionMatch = url.pathname.match(/^\/api\/card\/(\d+)\/action$/);
  if (req.method === 'POST' && actionMatch) {
    const card = readCard(Number(actionMatch[1]));
    if (!card) return json(res, 404, { error: 'no such card' });
    const { action } = await readBody(req).catch(() => ({}));

    try {
      if (action === 'send') {
        if (!card.draft) return json(res, 400, { error: 'card has no draft' });
        if (!card.draft.to?.length) {
          return json(res, 400, { error: 'no recipient — say "card N: send it to <address>" in chat' });
        }
        const env = loadEnv();
        if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) {
          return json(res, 400, { error: 'SMTP not configured — fill .env (see .env.example)' });
        }
        const pass = env.GMAIL_APP_PASSWORD.replace(/\s+/g, '');
        // fetch the original's Message-ID over IMAP so the reply threads
        // properly; if it can't be found we still send, just unthreaded
        let hdrs = null;
        if (card.draft.lastMessageId) {
          hdrs = await imapFetchReplyHeaders({
            user: env.GMAIL_USER, pass, gmailMessageId: card.draft.lastMessageId,
          }).catch((e) => {
            appendLog({ actor: 'server', event: 'threading lookup failed', cardId: card.id, detail: String(e.message || e) });
            return null;
          });
        }
        // read before dialing: a file that vanished under the card should stop
        // the send, not truncate it
        const files = cardAttachments(card);
        await smtpSend({
          user: env.GMAIL_USER,
          pass,
          fromName: env.GMAIL_FROM_NAME,
          to: card.draft.to,
          cc: card.draft.cc || [],
          subject: card.draft.subject,
          body: card.draft.body,
          inReplyTo: hdrs?.messageId,
          references: hdrs?.references,
          attachments: files,
        });
        card.status = 'sent';
        const withFiles = files.length ? ` with ${files.length} attachment(s): ${files.map((f) => f.name).join(', ')}` : '';
        touch(card, 'user:ui', 'sent', `to ${card.draft.to.join(', ')}${withFiles}${hdrs ? ' (threaded)' : ' (new thread — no Message-ID found)'}`);
      } else if (action === 'gmail_draft') {
        // The Send button without the sending: same bytes, same threading, left
        // in Gmail for the user to read, edit and send there. Nothing leaves the
        // machine, so this stays a safe way to see what a card would have sent.
        if (!card.draft) return json(res, 400, { error: 'card has no draft' });
        if (!card.draft.to?.length) {
          return json(res, 400, { error: 'no recipient — say "card N: send it to <address>" in chat' });
        }
        const env = loadEnv();
        if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) {
          return json(res, 400, { error: 'IMAP not configured — fill .env (see .env.example)' });
        }
        const pass = env.GMAIL_APP_PASSWORD.replace(/\s+/g, '');
        let hdrs = null;
        if (card.draft.lastMessageId) {
          hdrs = await imapFetchReplyHeaders({
            user: env.GMAIL_USER, pass, gmailMessageId: card.draft.lastMessageId,
          }).catch((e) => {
            appendLog({ actor: 'server', event: 'threading lookup failed', cardId: card.id, detail: String(e.message || e) });
            return null;
          });
        }
        const appended = await imapAppendDraft({
          user: env.GMAIL_USER,
          pass,
          message: buildMime({
            user: env.GMAIL_USER,
            fromName: env.GMAIL_FROM_NAME,
            to: card.draft.to,
            cc: card.draft.cc || [],
            subject: card.draft.subject,
            body: card.draft.body,
            inReplyTo: hdrs?.messageId,
            references: hdrs?.references,
            attachments: cardAttachments(card),
          }),
        });
        // where it landed, not where it was aimed
        const onThread = Boolean(card.threadId && appended.threadId === card.threadId);
        const where = onThread ? 'on the thread'
          : !hdrs ? 'new thread — no Message-ID found to reply to'
          : appended.threadId ? 'new thread — Gmail did not thread it, the subject differs from the conversation'
          : 'thread unknown — Gmail did not report where it filed it';
        // Deliberately leaves the card pending. Drafting is not finishing: the
        // mail is still unsent, and the card is the only thing still saying so.
        // If they send it from Gmail the next sweep's sync-out sees their reply
        // on the thread and clears the card itself, which is the same route as
        // any other reply sent outside the app.
        touch(card, 'user:ui', 'drafted in gmail', `to ${card.draft.to.join(', ')} (${where}) — unsent, send it from Gmail`);
      } else if (action === 'done') {
        card.status = 'done';
        touch(card, 'user:ui', 'marked done');
      } else if (action === 'skip') {
        card.status = 'skipped';
        touch(card, 'user:ui', 'skipped');
      } else if (action === 'archive') {
        const env = loadEnv();
        const tids = cardThreadIds(card);
        if (env.GMAIL_USER && env.GMAIL_APP_PASSWORD) {
          await imapLabelThreads({ user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD.replace(/\s+/g, ''), threadIds: tids });
          card.status = 'archived';
          touch(card, 'user:ui', 'archived in gmail', `${tids.length} thread(s)`);
        } else {
          card.status = 'archive_queued';
          touch(card, 'user:ui', 'archive queued (no imap creds — say "apply archives")', `${tids.length} thread(s)`);
        }
      } else if (action === 'undo_archive') {
        const env = loadEnv();
        const tids = cardThreadIds(card);
        if (card.status === 'archived' && env.GMAIL_USER && env.GMAIL_APP_PASSWORD) {
          await imapLabelThreads({ user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD.replace(/\s+/g, ''), threadIds: tids, unarchive: true });
          card.status = 'pending'; // set before touch() — touch() is what persists the file
          touch(card, 'user:ui', 'un-archived in gmail', `${tids.length} thread(s)`);
        } else {
          card.status = 'pending';
          touch(card, 'user:ui', 'archive undone (was queued)');
        }
      } else if (action === 'reopen') {
        card.status = 'pending';
        touch(card, 'user:ui', 'reopened');
      } else {
        return json(res, 400, { error: `unknown action "${action}"` });
      }
      json(res, 200, { ok: true, card });
    } catch (e) {
      appendLog({ actor: 'server', event: 'action failed', cardId: card.id, detail: String(e.message || e) });
      json(res, 500, { error: String(e.message || e) });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/compose') {
    let body;
    try {
      body = await readBody(req, COMPOSE_LIMIT);
    } catch (e) {
      if (!e.tooLarge) return json(res, 400, { error: 'could not read that' });
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: `over the limit — ${mb(ATTACH_MAX_TOTAL)} of files per email` }));
      res.on('finish', () => req.destroy());
      return;
    }
    const instruction = body.instruction;
    if (!instruction || !instruction.trim()) return json(res, 400, { error: 'empty instruction' });

    // Files ride in with the instruction rather than being staged first: there
    // is no card to own them until the CLI has run, and a staging directory
    // would then need collecting every time someone attached a screenshot and
    // changed their mind. Checked here, written on the far side of the compose.
    let uploads;
    try {
      uploads = (Array.isArray(body.files) ? body.files : []).map(decodeUpload);
      assertFits([], uploads);
    } catch (e) {
      return json(res, e.code || 400, { error: e.message });
    }

    try {
      const said = uploads.length ? `${instruction.trim()} (+${uploads.length} attachment(s))` : instruction.trim();
      appendLog({ actor: 'user:ui', event: 'compose requested', detail: said });
      const card = await composeCard(instruction.trim(), uploads);
      json(res, 200, { ok: true, card });
    } catch (e) {
      appendLog({ actor: 'server', event: 'compose failed', detail: String(e.message || e) });
      json(res, 500, { error: String(e.message || e) });
    }
    return;
  }

  const tweakMatch = url.pathname.match(/^\/api\/card\/(\d+)\/tweak$/);
  if (req.method === 'POST' && tweakMatch) {
    const card = readCard(Number(tweakMatch[1]));
    if (!card || !card.draft) return json(res, 404, { error: 'no such draft' });
    const { instruction } = await readBody(req).catch(() => ({}));
    if (!instruction || !instruction.trim()) return json(res, 400, { error: 'empty instruction' });
    try {
      appendLog({ actor: 'user:ui', event: 'tweak requested', cardId: card.id, detail: instruction });
      const d = await aiRewrite(card, instruction.trim());
      // apply each field, but never let the model blank out recipients it was
      // told to leave alone: fall back to the current values when it returns
      // nothing usable for a field
      const next = {
        to: Array.isArray(d.to) ? d.to.filter(Boolean) : card.draft.to,
        cc: Array.isArray(d.cc) ? d.cc.filter(Boolean) : (card.draft.cc || []),
        subject: (typeof d.subject === 'string' && d.subject.trim()) ? d.subject.trim() : card.draft.subject,
        body: d.body,
      };
      const changed = [];
      if (next.body !== card.draft.body) changed.push('body');
      if (next.to.join(',') !== card.draft.to.join(',')) changed.push('to');
      if (next.cc.join(',') !== (card.draft.cc || []).join(',')) changed.push('cc');
      if (next.subject !== card.draft.subject) changed.push('subject');
      // keep the first machine-written version — the diff vs what you actually
      // send is the training signal the daily distillation pass learns from
      if (!card.draft.originalBody) card.draft.originalBody = card.draft.body;
      Object.assign(card.draft, next);
      // compose cards show their recipients in the header line
      if (card.kind === 'compose') {
        card.from = next.to.length ? `you → ${next.to.join(', ')}` : 'you → [no recipient resolved]';
      }
      touch(card, 'claude:cli', 'draft rewritten', `instruction: ${instruction.trim()}${changed.length ? ` (${changed.join(', ')})` : ' (no change)'}`);
      json(res, 200, { ok: true });
    } catch (e) {
      appendLog({ actor: 'server', event: 'tweak failed', cardId: card.id, detail: String(e.message || e) });
      json(res, 500, { error: String(e.message || e) });
    }
    return;
  }

  const draftMatch = url.pathname.match(/^\/api\/card\/(\d+)\/draft$/);
  if (req.method === 'POST' && draftMatch) {
    const card = readCard(Number(draftMatch[1]));
    if (!card || !card.draft) return json(res, 404, { error: 'no such draft' });
    const patch = await readBody(req).catch(() => ({}));
    const changed = [];
    if (typeof patch.body === 'string' && patch.body.trim() && patch.body !== card.draft.body) {
      if (!card.draft.originalBody) card.draft.originalBody = card.draft.body;
      card.draft.body = patch.body;
      changed.push('body');
    }
    // to/cc are sent as raw strings from the inline fields; parse to a clean list
    for (const field of ['to', 'cc']) {
      if (patch[field] === undefined) continue;
      const next = parseAddrs(patch[field]);
      if (next.join(',') !== (card.draft[field] || []).join(',')) {
        card.draft[field] = next;
        changed.push(field);
      }
    }
    if (changed.length) {
      // a compose card's header line mirrors its recipients — keep it in sync
      if (card.kind === 'compose' && changed.includes('to')) {
        card.from = card.draft.to.length ? `you → ${card.draft.to.join(', ')}` : 'you → [no recipient resolved]';
      }
      touch(card, 'user:ui', 'draft edited inline', changed.join(', '));
    }
    return json(res, 200, { ok: true });
  }

  // ---------- attachments ----------
  // Attaching is only ever the user's act: nothing here is reachable by a sweep
  // or by the CLI, and a card that has already been sent or cleared cannot grow
  // a file — the record of what went out has to stay what went out.

  const attachMatch = url.pathname.match(/^\/api\/card\/(\d+)\/attach$/);
  if (req.method === 'POST' && attachMatch) {
    const card = readCard(Number(attachMatch[1]));
    if (!card || !card.draft) return json(res, 404, { error: 'no such draft' });
    if (card.status !== 'pending') return json(res, 400, { error: 'card is already cleared' });

    let body;
    try {
      body = await readBody(req, UPLOAD_LIMIT);
    } catch (e) {
      if (!e.tooLarge) return json(res, 400, { error: 'could not read the upload' });
      // say the limit, then close: the rest of the upload is still coming and
      // there is no point reading it to the end just to throw it away
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: `too big — one file can be at most ${mb(ATTACH_MAX_BYTES)}` }));
      res.on('finish', () => req.destroy());
      return;
    }
    if (typeof body.data !== 'string' || !body.data) return json(res, 400, { error: 'no file data' });

    const existing = card.draft.attachments || [];
    let saved;
    try {
      saved = saveAttachments(card.id, existing, [decodeUpload(body)]);
    } catch (e) {
      return json(res, e.code || 400, { error: e.message });
    }
    card.draft.attachments = [...existing, ...saved];
    touch(card, 'user:ui', 'attachment added', `${saved[0].name} (${saved[0].size} bytes)`);
    return json(res, 200, { ok: true, card });
  }

  const attachRmMatch = url.pathname.match(/^\/api\/card\/(\d+)\/attach\/remove$/);
  if (req.method === 'POST' && attachRmMatch) {
    const card = readCard(Number(attachRmMatch[1]));
    if (!card || !card.draft) return json(res, 404, { error: 'no such draft' });
    const { name } = await readBody(req).catch(() => ({}));
    const hit = (card.draft.attachments || []).find((a) => a.name === name);
    if (!hit) return json(res, 404, { error: 'no such attachment' });
    fs.rmSync(path.join(attachDir(card.id), hit.name), { force: true });
    card.draft.attachments = card.draft.attachments.filter((a) => a !== hit);
    if (!card.draft.attachments.length) delete card.draft.attachments;
    touch(card, 'user:ui', 'attachment removed', hit.name);
    return json(res, 200, { ok: true, card });
  }

  // Serving it back is how the user checks they attached the right screenshot.
  // The name is matched against the card's own list rather than joined onto a
  // path, so nothing outside that card's directory is addressable, and only an
  // image is allowed to render in the page's own origin.
  const attachGetMatch = url.pathname.match(/^\/api\/card\/(\d+)\/attach\/(.+)$/);
  if (req.method === 'GET' && attachGetMatch) {
    const card = readCard(Number(attachGetMatch[1]));
    const want = decodeURIComponent(attachGetMatch[2]);
    const hit = (card?.draft?.attachments || []).find((a) => a.name === want);
    const p = hit && path.join(attachDir(card.id), hit.name);
    if (!hit || !fs.existsSync(p)) return json(res, 404, { error: 'no such attachment' });
    res.writeHead(200, {
      'Content-Type': hit.type,
      'Content-Length': hit.size,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${hit.type.startsWith('image/') ? 'inline' : 'attachment'}; ${filenameParams(hit.name)}`,
    });
    res.end(fs.readFileSync(p));
    return;
  }

  json(res, 404, { error: 'not found' });
});

// Loopback only. Every route here acts on the user's mail without asking for a
// credential — Send puts mail on the wire, and the setup screen now posts a
// Gmail app password — none of which has any business being reachable from the
// rest of the network. HOST is there for anyone who was deliberately using this
// from another device and wants that back.
const HOST = process.env.HOST || '127.0.0.1';

server.listen(PORT, HOST, () => {
  appendLog({ actor: 'server', event: 'server started', detail: `${HOST}:${PORT}` });
  console.log(`inbox-sweep on http://localhost:${PORT}`);
});
