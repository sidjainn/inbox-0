// The app: its state, the tabs, the one delegated listener each event type
// gets, and the poll that drives repaints. The pure pieces live beside this
// file — formatting, the markdown converter, and the card renderer.

import { esc, ago, whenAgo, gutterFor } from './format.js';
import { FM_FIELDS, splitFile, fmSet, fmKeys, mdToHtml, htmlToMd } from './markdown.js';
import { cardHtml, openThreads, attachIcon, fmtBytes } from './card.js';

const $ = (s, el) => (el || document).querySelector(s);
let lastPayload = '';
let lastState = null;
let activeTab = 'todo';
let firstPaintDone = false;

// Three, not five. "To do" is the working set; everything else is a record of
// what already happened, and splitting that record four ways sorted by which
// button cleared the card — a distinction the card's own stamp already carries,
// and which nothing downstream reads. Sent keeps its own tab because sending is
// the one irreversible outward act in the app and "did that actually go out?"
// is the question people ask twice. Between them the matchers cover every
// status, including archive_queued: a card that matches no tab is invisible.
const TABS = [
  { key: 'todo',    label: 'To do',   match: c => c.status === 'pending' },
  { key: 'sent',    label: 'Sent',    match: c => c.status === 'sent' },
  { key: 'cleared', label: 'Cleared', match: c => ['done', 'skipped', 'archived', 'archive_queued'].includes(c.status) },
];

// The tabs on the right of the ribbon: not filters over the cards but the
// app's own furniture — what it's connected to, what it knows about you, what
// it watches for. Listed once, because three places were asking "is this a
// card tab?" and each had its own answer.
const SIDE_TABS = ['setup', 'memory', 'workflows'];

let lastSweepAt = null;
let smtpReady = false; // renderSynced runs on its own timer too, so it needs this outside render()

function renderSynced() {
  const el = $('#date');
  const send = smtpReady
    ? '<span class="send-ok">send enabled</span>'
    : '<span class="send-off" title="create a gmail app password and fill .env (see .env.example) — or say &quot;approve card N&quot; in chat for a gmail draft">send disabled</span>';
  if (!lastSweepAt) { el.innerHTML = `no sweep yet — hit sync now · ${send}`; return; }
  const abs = new Date(lastSweepAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  el.innerHTML = `last synced ${esc(abs)} · looks back 7 days · ${send}`;
}

// The sweep runs server-side and takes minutes, so its state comes from
// /api/state rather than from this click: the button still reads "sweeping…"
// after a reload, and a failure that happened with the page closed still shows.
function renderSweepRun(run) {
  const btn = $('#sweep-btn');
  const running = Boolean(run?.running);
  btn.disabled = running;
  btn.classList.toggle('working', running);
  btn.textContent = running ? 'sweeping…' : 'sync now';
  $('#sweep-err').textContent = run && !running && run.error ? '✕ ' + run.error : '';
}

async function sweep() {
  const btn = $('#sweep-btn');
  const err = $('#sweep-err');
  btn.disabled = true;
  btn.classList.add('working');
  btn.textContent = 'sweeping…';
  err.textContent = '';
  const r = await fetch('/api/sweep', { method: 'POST' }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok) {
    err.textContent = '✕ ' + (out.error || 'could not start the sweep');
    btn.disabled = false;
    btn.classList.remove('working');
    btn.textContent = 'sync now';
    return;
  }
  poll(true);
}

// ---------- setup: what a new install still needs ----------
// Its own poll, like workflows: this is not card state, and while a job runs the
// screen has to keep changing with nothing being clicked.
let setup = null;
let lastSetupPayload = '';
let setupOpened = false; // the screen has had its one chance to open itself
let setupErr = '';
let editingCreds = false; // the app password form is open over the concealed line
let credBusy = '';        // label while a step-3 request is in flight — rendered, so repaints keep it
let credErr = '';

async function loadSetup(force) {
  const r = await fetch('/api/setup').catch(() => null);
  if (!r || !r.ok) return;
  const text = await r.text();
  const first = !setup;
  // never repaint over a password being typed — an unrelated job finishing
  // elsewhere on the screen would otherwise empty the field mid-paste. Left
  // unrecorded, so the next poll paints it as soon as the field is done with.
  if (!force && document.activeElement?.closest?.('.creds')) return;
  // repaint only on change, so a poll can't eat the time field mid-edit
  if (!force && text === lastSetupPayload) return;
  lastSetupPayload = text;
  setup = JSON.parse(text);
  // A new install opens here rather than on an empty To do list. Once only,
  // never after the user has picked a tab for themselves, and never on an
  // install that already has cards to show.
  if (first && !setupOpened) {
    setupOpened = true;
    if (!setup.dismissed && setup.fresh && !setupReady()) activeTab = 'setup';
  }
  if (lastState) render(lastState);
  else if (activeTab === 'setup') $('#main').innerHTML = setupHtml();
}

// The two steps without which nothing works at all. Sending, the routine and
// workflows are real steps but the app is useful without them, so they don't
// hold the screen open.
function setupReady() {
  return Boolean(setup && setup.connectors?.gmail === 'ok' && setup.context?.ok);
}

function setupDone() {
  if (!setup) return 0;
  const c = setup.connectors || {};
  return [
    c.gmail === 'ok' && c.calendar === 'ok',
    setup.context?.ok,
    setup.sending?.smtp === 'ok' && setup.sending?.imap === 'ok',
    setup.schedule?.enabled,
    setup.workflows?.count > 0,
  ].filter(Boolean).length;
}

function pill(state) {
  const label = { ok: 'done', busy: 'working', todo: 'needs you', opt: 'optional', wait: 'waiting' }[state];
  return `<span class="pill ${state}">${label}</span>`;
}

function stepHtml(n, title, state, body) {
  return `
  <article class="card step" data-state="${state}">
    <div class="card-top">
      <span class="no">Step ${n}</span>
      <span class="tag">${esc(title)}</span>
      ${pill(state)}
    </div>
    ${body}
  </article>`;
}

function connectionsStep() {
  const c = setup.connectors || {};
  const job = c.job;
  const cli = setup.cli || {};
  const checked = Boolean(c.checkedAt);
  const state = job?.running ? 'busy' : (c.gmail === 'ok' && c.calendar === 'ok' ? 'ok' : 'todo');
  const row = (what, value, need) => {
    const ok = value === undefined || value === null ? 'wait' : (value === 'ok' ? 'yes' : 'no');
    const said = value === 'ok' ? 'reachable' : (value || 'not checked yet');
    return `<div class="check" data-ok="${ok}">
      <span class="dot"></span><span class="what">${esc(what)}</span>
      <span class="said">${esc(said)}${need ? ` <span class="need">· ${esc(need)}</span>` : ''}</span>
    </div>`;
  };
  const missing = checked && (c.gmail !== 'ok' || c.calendar !== 'ok');
  // installed but signed out is its own failure, and the one that looks least
  // like one: the version answers, the connectors are fine, and every button
  // here is dead
  const signedOut = cli.auth === 'signed-out';
  const cliSays = cli.ok === false
    ? `not found at ${cli.path} — install Claude Code, or set CLAUDE_BIN`
    : cli.ok === null ? 'looking…'
    : cli.auth === null ? `${cli.version || 'installed'} · checking sign-in…`
    : cli.auth === 'ok' ? `${cli.version || 'installed'} · signed in`
    : signedOut ? `${cli.version || 'installed'} · signed out`
    : `${cli.version || 'installed'} · ${cli.detail || 'not answering'}`;
  const cliDot = cli.ok === false || cli.auth === 'signed-out' || cli.auth === 'error' ? 'no'
    : cli.ok && cli.auth === 'ok' ? 'yes' : 'wait';
  return stepHtml(1, 'connections', signedOut ? 'todo' : state, `
    <div class="checks">
      <div class="check" data-ok="${cliDot}">
        <span class="dot"></span><span class="what">claude CLI</span>
        <span class="said">${esc(cliSays)}
          <span class="need">· drafts, rewrites, the daily routine</span></span>
      </div>
      ${row('Gmail', c.gmail, 'required — the inbox itself')}
      ${row('Google Calendar', c.calendar, 'meeting slots in replies')}
      ${row('Google Drive', c.drive, 'optional — files a workflow attaches')}
    </div>
    ${signedOut ? `
    <div class="why"><b>The CLI is signed out.</b> Being signed into the Claude app doesn't sign in the command-line Claude, and it's the command line this app shells out to — so the check below, the voice pass, the routine, Sync now and the ai-tweak box on every card are all dark until it is. Nothing else here is wrong.</div>
    <ol class="guide">
      <li>Open a terminal and run <code>${esc(cli.path)}</code></li>
      <li>Type <code>/login</code> and follow it through the browser.</li>
      <li>Come back and run the check.</li>
    </ol>` : ''}
    ${missing && !signedOut ? `<ol class="guide">
      <li>Open Claude → <b>Settings → Connectors</b>.</li>
      <li>Enable <b>Gmail</b> and <b>Google Calendar</b> for the account you want swept.</li>
      <li>Run the check again — it takes about half a minute.</li>
    </ol>` : ''}
    <div class="actions">
      <button class="${state === 'ok' ? '' : 'primary'} ${job?.running ? 'working' : ''}" data-setup-check
        ${job?.running ? 'disabled' : ''}>${job?.running ? 'checking…' : (checked ? 'check again' : 'check connections')}</button>
      ${c.checkedAt && !job?.running ? `<span class="note">checked ${esc(whenAgo(c.checkedAt))}</span>` : ''}
    </div>
    ${job?.error ? `<div class="err">✕ ${esc(job.error)}</div>` : ''}`);
}

function contextStep() {
  const c = setup.context || {};
  const files = c.files || [];
  const job = c.job;
  const state = job?.running ? 'busy' : (c.ok ? 'ok' : 'todo');
  const written = files.filter(f => f.ok).length;
  return stepHtml(2, 'your voice and context', state, `
    <div class="why"><code>voice/voice.md</code> is <b>how you write</b> — greeting, sign-off, length, how you nudge someone who's gone quiet, which hours you keep clear. <code>context/people.md</code> is <b>who you're writing to</b>, and your context with each of them gets. <code>context/me.md</code> is <b>what you're actually working on</b>, so a draft can be specific instead of vague.</div>
    <div class="why">AI writes the first pass of all 3 from 25–40 of your own sent emails, recording the <b>patterns, not the content</b>.</div>
    <div class="checks">
      ${files.map(f => `
      <div class="check" data-ok="${f.ok ? 'yes' : 'no'}">
        <span class="dot"></span><span class="what">${esc(f.name.split('/').pop())}</span>
        <span class="said">${f.ok
          ? `${(f.bytes / 1024).toFixed(1)} kB · written ${esc(whenAgo(f.updatedAt))}`
          : 'not written yet'} <span class="need">· ${esc(f.is)}</span></span>
      </div>`).join('')}
    </div>
    <div class="actions">
      <button class="${c.ok ? '' : 'primary'} ${job?.running ? 'working' : ''}" data-setup-context
        ${job?.running ? 'disabled' : ''}>${job?.running ? 'reading your sent mail…'
          : (c.ok ? 'write them again' : (written ? 'write the missing ones' : 'read my sent mail and write them'))}</button>
      <span class="note">${job?.running ? 'a few minutes — you can leave this page' : 'needs Gmail connected'}</span>
    </div>
    ${job?.error ? `<div class="err">✕ ${esc(job.error)}</div>` : ''}
    ${!c.ok && job && !job.running && !job.error && job.said
      ? `<div class="note">it ran but didn't write them — claude said: <i>${esc(job.said)}</i></div>` : ''}
    <div class="note">These are also where your preferences live. Say <i>stop showing me the emails from my xyz</i> or <i>always show anything from my accountant</i> in chat</div>`);
}

function sendingStep() {
  const s = setup.sending || {};
  const both = s.smtp === 'ok' && s.imap === 'ok';
  const state = credBusy ? 'busy' : (both ? 'ok' : (s.configured ? 'todo' : 'opt'));
  // saved and working collapses to the concealed line; anything else shows the
  // form, because anything else is a password that needs typing or replacing
  const form = !s.configured || editingCreds;
  // a check in flight says so on the row it will answer, rather than leaving the
  // last answer — or "not checked yet" — standing as if it were current
  const line = (value) => (credBusy ? 'checking…' : (value || 'not checked yet'));
  const dot = (value) => (credBusy ? 'wait' : (value === 'ok' ? 'yes' : 'no'));
  return stepHtml(3, 'sending & archiving', state, `
    <div class="why">AI's Gmail connector <b>cannot send mail</b> - and it's why nothing gets sent until you explicitly click. The app sends instead: using your Gmail app password - the <b>Send</b> button (SMTP) and <b>Archive</b> (IMAP). Only you can create that password; paste it below and the app stores it in <code>.env</code> and checks it against Gmail on the spot.</div>
    ${form ? `
    <ol class="guide">
      <li>Google Account → <b>Security</b> → 2-Step Verification → <b>App passwords</b>. Create one called <code>inbox-sweep</code> and copy the 16 characters.</li>
      <li>Gmail → Settings → <b>Forwarding and POP/IMAP</b> → <b>Enable IMAP</b>. Archive needs it; Send works without.</li>
    </ol>

    <div class="creds">
      <label for="cred-user">gmail address</label>
      <input type="email" id="cred-user" value="${esc(s.user || '')}" placeholder="you@gmail.com" spellcheck="false" autocomplete="off">
      <label for="cred-pass">app password</label>
      <input type="password" id="cred-pass" placeholder="the 16 characters — spaces are fine" autocomplete="new-password" spellcheck="false">
      <label for="cred-name">from name</label>
      <input type="text" id="cred-name" value="${esc(s.fromName || '')}" placeholder="the name recipients see" spellcheck="false" autocomplete="off">
    </div>` : `
    <div class="checks">
      <div class="check" data-ok="yes"><span class="dot"></span><span class="what">app password</span>
        <span class="said"><span class="masked">${esc(s.masked || '')}</span> <span class="need">· in .env, chmod 600, gitignored</span></span></div>
      <div class="check" data-ok="${dot(s.smtp)}"><span class="dot"></span><span class="what">send · SMTP</span>
        <span class="said">${esc(line(s.smtp))}${!credBusy && s.smtp === 'ok' ? ` <span class="need">· as ${esc(s.checkedUser || s.user || '')}</span>` : ''}</span></div>
      <div class="check" data-ok="${dot(s.imap)}"><span class="dot"></span><span class="what">archive · IMAP</span>
        <span class="said">${esc(line(s.imap))}</span></div>
    </div>`}
    <div class="actions">
      ${form
        ? `<button class="primary ${credBusy ? 'working' : ''}" data-setup-creds ${credBusy ? 'disabled' : ''}>${esc(credBusy || 'save and verify')}</button>
           ${s.configured ? `<button data-setup-creds-cancel ${credBusy ? 'disabled' : ''}>cancel</button>` : ''}`
        : `<button class="${both ? '' : 'primary'} ${credBusy ? 'working' : ''}" data-setup-send ${credBusy ? 'disabled' : ''}>${esc(credBusy || 'verify again')}</button>
           <button data-setup-creds-edit ${credBusy ? 'disabled' : ''}>replace it</button>
           <button data-setup-creds-clear ${credBusy ? 'disabled' : ''}>forget it</button>`}
      ${s.checkedAt && !form && !credBusy ? `<span class="note">checked ${esc(whenAgo(s.checkedAt))}</span>` : ''}
    </div>
    <div class="err" id="cred-err">${esc(credErr)}</div>
    <div class="note">It's written to <code>.env</code> in this folder and read straight from there on the next send - nothing to restart.</div>
    <div class="note">Skippable. Without it Send is disabled and Archive doesn't reflect in gmail.</div>`);
}

function routineStep() {
  const s = setup.schedule || {};
  // Confirmed means it has actually fired here. Added-but-not-yet-fired is its
  // own state and says so — this is the one step the app can't prove on demand,
  // so it waits for the morning rather than calling itself done.
  const state = s.enabled ? 'ok' : (s.added ? 'wait' : 'opt');
  const at = new Date(`2000-01-01T${s.time || '09:00'}`).toLocaleTimeString('en-IN',
    { hour: 'numeric', minute: '2-digit', hour12: true });
  return stepHtml(4, 'the daily routine', state, `
    <div class="why">Set it up to run every morning automatically.</div>
    ${s.enabled ? `<div class="checks">
      <div class="check" data-ok="yes"><span class="dot"></span><span class="what">${esc(s.name)}</span>
        <span class="said">confirmed — it swept on its own ${esc(whenAgo(s.confirmedAt))}</span></div>
    </div>
    <div class="note">Nothing more to do — this is the routine reporting its own run, not a setting. Change the time in Claude → Code → Routines if you want it earlier.</div>` : `
    <div class="actions">
      <input type="time" id="setup-time" value="${esc(s.time || '09:00')}" aria-label="time of the daily sweep">
      <button data-setup-time>use this time</button>
      <button class="primary" data-copy-routine>copy the routine</button>
    </div>
    <pre class="paste" id="routine-text">${esc(s.prompt || '')}</pre>
    <ol class="guide">
      <li><b>Paste it into the chat on the side.</b></li>
      <li>In <b>Code → Routines</b>, open the new routine and set its permissions to <b>Auto</b>. New routines default to <b>Manual</b>, which will keep asking you for permissions all the time to read your mail and calendar.</li>
    </ol>
    <div class="actions">
      <button ${s.added ? '' : 'class="primary"'} data-setup-schedule>${s.added ? 'added — waiting for its first run' : "I've added it"}</button>
      ${s.added ? '<button data-setup-schedule-off>never mind</button>' : ''}
    </div>`}`);
}

function workflowsStep() {
  const n = setup.workflows?.count || 0;
  return stepHtml(5, 'workflows', n ? 'ok' : 'opt', `
    <div class="why"><b>Workflows are the follow-ups.</b> A sweep only sees what arrived; a workflow watches what <i>you</i> sent and raises a card when a thread goes quiet - "chase a cold outreach after 3 days of silence, at most twice, and make every nudge carry something new".</div>
    <div class="why">Nothing to do here now: the sweep works without any. When you want one, the <b>Workflows</b> tab has four working templates, and can write one from a sentence.</div>
    <div class="actions">
      <button data-tab="workflows">open workflows</button>
      ${n ? `<span class="note">${n} rule${n > 1 ? 's' : ''} · ${setup.workflows.enabled} firing</span>` : ''}
    </div>`);
}

function setupHtml() {
  if (!setup) return '<div class="empty">loading…</div>';
  return `
  <div class="intro">
    <h2>A proactive inbox - ready drafts, workflows for follow-ups!</h2>
    <p>Every morning AI reads the last 7 days of your Gmail, and writes <b>one card per thread that actually needs you</b> - what it's about, what to do about it, and, where a reply is warranted, a draft already written in your voice. You skim the cards, fix a draft by typing a sentence at it, and click Send.</p>
    <p><b>The AI never sends anything.</b></p>
    <p>5 steps to onboarding.</p>
  </div>
  ${setupErr ? `<div class="err">✕ ${esc(setupErr)}</div>` : ''}
  ${connectionsStep()}
  ${contextStep()}
  ${sendingStep()}
  ${routineStep()}
  ${workflowsStep()}
  <div class="setup-foot">
    <span class="fill">${setupDone()} of 5 done${setupReady() ? ' · the essentials are in place' : ''}</span>
    ${setup.dismissed
      ? '<span>this page stays in the Setup tab</span>'
      : '<button data-setup-dismiss>don\'t open this for me again</button>'}
  </div>`;
}

// Saving carries a secret, and verifying takes two TLS round trips to Gmail —
// so this is both the one request in the app that must not be logged or echoed
// back, and one slow enough that a background poll will repaint over it. The
// busy label is therefore state the step renders from, not a class on a button
// the next repaint would throw away.
async function sendingAction(url, body, label) {
  credBusy = label;
  credErr = '';
  // .env lands before the Gmail check comes back, so a poll mid-request would
  // otherwise see a configured install and collapse the form out from under the
  // save that is still running. It closes when the check answers, not before.
  if (body?.password) editingCreds = true;
  if (activeTab === 'setup') $('#main').innerHTML = setupHtml();
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  credBusy = '';
  if (!r || !r.ok) credErr = out.error || 'that did not go through';
  else if (body?.password) editingCreds = false; // saved and checked — collapse to the concealed line
  lastSetupPayload = ''; // repaint even if the server's answer is unchanged: the busy label has to come off
  loadSetup(true);
}

async function setupPost(pathname, body, btn) {
  setupErr = '';
  if (btn) { btn.disabled = true; btn.classList.add('working'); }
  const r = await fetch(pathname, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok) setupErr = out.error || 'that did not go through';
  loadSetup(true);
}

// ---------- workflows: the follow-up rules, edited in place ----------
// Not card state, so they live outside the /api/state poll and are fetched when
// the tab is opened or after a change.
let workflows = null;
let wfExamples = []; // the committed templates, offered as starters
let editingWf = null; // file open in the editor; a repaint while it's set would eat the typing
let wfSource = null;  // that file shown as raw markdown instead of the form
let wfErr = '';
let wfNote = ''; // something the app did differently from what was asked, said out loud
let confirmDeleteWf = null; // file whose delete is waiting on a second click

// ---------- memory: the three files every draft is written against ----------
// Always three, so `memory` is null while unknown and never a meaningful [].
let memory = null;
let editingMem = null; // key open in the editor; a repaint while set would eat the typing
let memErr = '';

async function loadMemory() {
  const r = await fetch('/api/memory').catch(() => null);
  const out = r && r.ok ? await r.json().catch(() => null) : null;
  // as with the workflow list: a request that didn't come back means "unknown",
  // not "empty", and blanking the tab on a blip loses whatever is being read
  if (out && Array.isArray(out.files)) { memory = out.files; memErr = ''; }
  else {
    memErr = 'could not reach the server — this is the last copy it gave';
    if (memory === null) memory = [];
  }
  if (lastState) render(lastState); // refreshes the tab count
  if (activeTab === 'memory') renderMemory(true);
}

const memWritten = (f) => Boolean(f.text.trim());

function memoryHtml(f) {
  const editing = editingMem === f.key;
  const written = memWritten(f);
  return `
  <article class="card ${written ? '' : 'off'}" id="mem-${esc(f.key)}">
    <div class="card-top">
      <span class="no" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="tag">${esc(f.is)}</span>
      <span class="when">${written
        ? `${(f.bytes / 1024).toFixed(1)} kB · ${esc(whenAgo(f.updatedAt))}`
        : 'not written yet'}</span>
      <span class="wf-ctl">
        <button class="icon-btn" data-mem-${editing ? 'cancel' : 'edit'}="${esc(f.key)}"
          title="${editing ? 'discard changes' : 'edit this file'}"
          aria-label="${editing ? 'cancel' : 'edit'}">${editing ? '✕' : '✎'}</button>
      </span>
    </div>
    ${editing ? `
    <div class="wf-editor">
      <div class="wf-gutter" data-wf-gutter="mem:${esc(f.key)}">${gutterFor(f.text)}</div>
      <textarea class="wf-edit" data-wf-text="mem:${esc(f.key)}" spellcheck="false">${esc(f.text)}</textarea>
    </div>
    <div class="actions"><button class="primary" data-mem-save="${esc(f.key)}">save</button></div>`
    : (written
      ? `<div class="wf-body">${mdToHtml(f.text)}</div>`
      : `<div class="why">Nothing here yet. <b>Setup → your voice and context</b> writes the first pass of all three from your own sent mail — or press ✎ and write it yourself.</div>`)}
    <div class="err" data-mem-err="${esc(f.key)}"></div>
  </article>`;
}

function renderMemory(force) {
  if (editingMem && !force) return;
  const list = memory === null ? '<div class="empty">loading…</div>' : memory.map(memoryHtml).join('');
  const bare = Array.isArray(memory) && memory.length > 0 && memory.every(f => !memWritten(f));
  $('#main').innerHTML = `
    ${memErr ? `<div class="err">${esc(memErr)}</div>` : ''}
    <details class="wf-help"${bare ? ' open' : ''}>
      <summary>what these three are</summary>
      <div class="inner">
        <h2>What every draft is written against</h2>
        <p>A sweep reads all three before it writes a word. <b>voice</b> is how you sound, <b>people</b> is who you're talking to and in what register, <b>me</b> is what you're actually working on — so a draft can be specific instead of vague.</p>
        <p>They're also where your preferences live. Saying <i>stop showing me the morning briefs</i> in chat writes a line into one of these; this tab is the same line, editable by hand.</p>
        <p>They stay on this machine — gitignored, never committed, and the only copy is the one on disk.</p>
      </div>
    </details>
    ${list}`;
}

async function saveMemory(key) {
  const ta = document.querySelector(`[data-wf-text="mem:${key}"]`);
  const err = document.querySelector(`[data-mem-err="${key}"]`);
  if (!ta) return;
  if (err) err.textContent = '';
  const r = await fetch(`/api/memory/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: ta.value }),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : null;
  if (!r || !r.ok) {
    if (err) err.textContent = `✕ ${out?.error || 'could not save — the server did not answer'}`;
    return;
  }
  editingMem = null;
  await loadMemory();
  renderMemory(true);
}

async function loadWorkflows() {
  const r = await fetch('/api/workflows').catch(() => null);
  const out = r && r.ok ? await r.json().catch(() => null) : null;
  // A request that didn't come back means "unknown", not "none". This used to
  // fall through to [], so a restarting server — or any blip during a save —
  // emptied the tab and left it empty, with nothing scheduled to fill it again.
  if (out && Array.isArray(out.workflows)) {
    workflows = out.workflows;
    wfExamples = Array.isArray(out.examples) ? out.examples : [];
  } else {
    wfErr = 'could not reach the server — this is the last list it gave';
    if (workflows === null) workflows = [];
  }
  if (lastState) render(lastState); // refreshes the tab count
  if (activeTab === 'workflows') renderWorkflows(true); // fresh data always repaints, editor or not
}

// The heading is what the rule *does*, not what the file is called: the trigger
// sentence says it in the user's own words, and the id is already on the badge.
// "awaiting_reply" over "sid asked something of a vendor and it has gone quiet"
// was a label above its own explanation.
function workflowHeading(w) {
  const t = (w.trigger || w.name.replace(/_/g, ' ')).trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function workflowEditor(w) {
  const { fm, body } = splitFile(w.text);
  if (wfSource === w.file) {
    return `<div class="wf-editor">
      <div class="wf-gutter" data-wf-gutter="${esc(w.file)}">${gutterFor(w.text)}</div>
      <textarea class="wf-edit" data-wf-text="${esc(w.file)}" spellcheck="false">${esc(w.text)}</textarea>
    </div>`;
  }
  // keys this form doesn't model — `resources` above all — are carried through
  // the save untouched, and said out loud so that isn't invisible
  const kept = fmKeys(fm).filter(k => !FM_FIELDS.includes(k) && k !== 'name' && k !== 'enabled');
  return `
    <div class="wf-fields">
      <label>fires when</label>
      <input type="text" data-wf-field="trigger" data-card="${esc(w.file)}" value="${esc(w.trigger)}">
      <label>applies to</label>
      <textarea data-wf-field="applies_to" data-card="${esc(w.file)}">${esc(w.appliesTo)}</textarea>
      <label>quiet for</label>
      <div class="wf-pair">
        <input type="number" min="0" data-wf-field="silence_days" data-card="${esc(w.file)}" value="${esc(w.silenceDays)}">
        <span>days · then at most</span>
        <input type="number" min="0" data-wf-field="max_followups" data-card="${esc(w.file)}" value="${esc(w.maxFollowups)}">
        <span>follow-ups</span>
      </div>
      ${kept.length ? `<div class="wf-kept">kept as written: ${esc(kept.join(', '))}</div>` : ''}
    </div>
    <div class="wf-body" contenteditable="true" data-wf-body="${esc(w.file)}">${mdToHtml(body)}</div>`;
}

function workflowHtml(w) {
  const editing = editingWf === w.file;
  const cadence = [w.silenceDays && `fires after ${w.silenceDays}d quiet`, w.maxFollowups && `max ${w.maxFollowups}`]
    .filter(Boolean).join(' · ');
  return `
  <article class="card ${w.enabled ? '' : 'off'}">
    <div class="card-top">
      <span class="no" title="workflow id: ${esc(w.name)}">${esc(w.file)}</span>
      <span class="tag">workflow</span>
      <span class="when">${esc(cadence)}</span>
      <span class="wf-ctl">
        ${editing ? `<button class="icon-btn ${wfSource === w.file ? 'on' : ''}" data-wf-source="${esc(w.file)}"
            title="${wfSource === w.file ? 'back to the form' : 'edit the raw file'}" aria-label="toggle source">&lt;/&gt;</button>` : ''}
        <button class="icon-btn" data-wf-${editing ? 'cancel' : 'edit'}="${esc(w.file)}"
          title="${editing ? 'discard changes' : 'edit'}" aria-label="${editing ? 'cancel' : 'edit'}">${editing ? '✕' : '✎'}</button>
        ${editing ? '' : `<button class="icon-btn danger" data-wf-delete="${esc(w.file)}"
          title="delete this workflow" aria-label="delete">🗑</button>`}
        <button class="switch" role="switch" aria-checked="${w.enabled}" data-wf-toggle="${esc(w.file)}"
          data-enabled="${w.enabled}" title="${w.enabled ? 'firing — click to switch off' : 'switched off — click to switch on'}"
          aria-label="${w.enabled ? 'switch off' : 'switch on'}"></button>
      </span>
    </div>
    <div class="lead">${esc(workflowHeading(w))}</div>
    ${editing ? '' : (w.appliesTo ? `<div class="wf-meta"><b>applies to</b> ${esc(w.appliesTo)}</div>` : '')}
    ${confirmDeleteWf === w.file ? `
    <div class="wf-confirm">
      <span class="fill">delete <b>${esc(w.file)}</b>? it stops firing and moves to <code>workflows/.trash</code>, where you can put it back or remove it for good.</span>
      <button class="primary" data-wf-delete-yes="${esc(w.file)}">delete</button>
      <button data-wf-delete-no="1">keep it</button>
    </div>` : ''}
    ${editing ? workflowEditor(w) : `
    <div class="tweak">
      <input type="text" data-wf-tweak-input="${esc(w.file)}"
        placeholder='ai tweak — "wait a week, not 3 days" · "only for investors" · "one nudge, then stop"'>
      <button data-wf-tweak="${esc(w.file)}">rewrite</button>
    </div>`}
    ${editing ? `<div class="actions"><button class="primary" data-wf-save="${esc(w.file)}">save</button></div>` : ''}
    <div class="err" data-wf-err="${esc(w.file)}"></div>
  </article>`;
}

// What a workflow is, in the tab where you'd go looking — plus the four shipped
// templates as one-click starters. A rule you can read and argue with beats a
// blank form when you've never written one.
function workflowHelp() {
  const fresh = Boolean(workflows && !workflows.length);
  const spare = wfExamples.filter(e => !e.taken);
  return `
  <details class="wf-help"${fresh ? ' open' : ''}>
    <summary>${fresh ? 'what a workflow is' : 'what a workflow is · templates'}</summary>
    <div class="inner">
      <h2>Workflows are the follow-ups.</h2>
      <p>A sweep triages what <i>arrived</i>. A workflow watches what <b>you sent</b>: you asked someone for something, the thread went quiet, and on the day it crosses your threshold it raises a card with the nudge already drafted — same card, same Send button, same voice.</p>
      <p>One markdown file per rule, and four things in it: <b>when it fires</b> (days of silence), <b>who it applies to</b>, <b>how many nudges</b> before it gives up, and in prose, what the nudge must do and must never do. This folder is read on every sweep, so an edit lands on the next one — no restart.</p>
      <p><b>For example.</b> A cold pitch quiet for three days gets at most two nudges, and each one has to carry something new — a result, a number, a demo — never "just bumping this". A vendor sitting on a document you're owed gets chased every three days, with their manager added on the second round, and stops at three.</p>
      ${spare.length ? `<div class="section-label">start from one of these</div>${spare.map(e => `
      <div class="ex">
        <div class="body">
          <div class="t">${esc(e.trigger || e.name.replace(/_/g, ' '))}</div>
          <div class="c">${esc(e.target)}${e.silenceDays ? ` · after ${esc(e.silenceDays)}d quiet` : ''}${e.maxFollowups ? ` · max ${esc(e.maxFollowups)}` : ''}</div>
        </div>
        <button data-wf-use="${esc(e.file)}">use this</button>
      </div>`).join('')}
      <div class="note">A copy lands in <code>workflows/</code> as yours to edit — the template stays put.</div>` : ''}
    </div>
  </details>`;
}

// force: this repaint is the point (a save, a fresh fetch, opening the editor).
// Without it the call is a background repaint and yields to an open editor.
function renderWorkflows(force) {
  if (editingWf && !force) return;
  let list;
  if (workflows === null) list = '<div class="empty">loading…</div>';
  else if (!workflows.length) list = '<div class="empty">no rules yet — describe one above, or take a template</div>';
  else {
    // switched-off rules are still rules — they sit under their own heading
    // rather than mixed into the live ones, so what is and isn't firing is
    // answerable at a glance, and enabling one is where you'd look for it
    const on = workflows.filter(w => w.enabled);
    const off = workflows.filter(w => !w.enabled);
    list = (on.length ? on.map(workflowHtml).join('') : '<div class="empty">every workflow is switched off</div>')
      + (off.length ? `<div class="section-label">switched off — ${off.length} not firing</div>${off.map(workflowHtml).join('')}` : '');
  }
  $('#main').innerHTML = `
    ${workflowHelp()}
    <div class="wf-new">
      <input type="text" id="wf-name"
        placeholder='describe a follow-up — "chase pilot signups that go quiet for 5 days, twice"'>
      <button class="primary" id="wf-create">claude writes it</button>
      <button id="wf-blank" title="a blank file to fill in yourself">blank</button>
    </div>
    ${wfErr ? `<div class="err">✕ ${esc(wfErr)}</div>` : ''}
    ${wfNote ? `<div class="wf-note">· ${esc(wfNote)}</div>` : ''}
    ${list}`;
}

// the file the editor currently describes, whichever view is open
function composeWorkflow(file) {
  const raw = document.querySelector(`[data-wf-text="${file}"]`);
  if (raw) return raw.value;
  const w = workflows.find(x => x.file === file);
  let { fm } = splitFile(w.text);
  document.querySelectorAll(`[data-wf-field][data-card="${file}"]`).forEach((el) => {
    fm = fmSet(fm, el.dataset.wfField, el.value);
  });
  const body = htmlToMd(document.querySelector(`[data-wf-body="${file}"]`));
  return `---\n${fm}\n---\n\n${body}`;
}

async function saveWorkflow(file, body) {
  wfErr = '';
  wfNote = '';
  const r = await fetch(`/api/workflow/${encodeURIComponent(file)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok) wfErr = out.error || 'save failed';
  editingWf = null;
  wfSource = null;
  loadWorkflows();
}

// the draft rewrite box, pointed at a rule instead of an email: the whole file
// comes back rewritten, so the frontmatter and the prose move together
async function tweakWorkflow(file) {
  const input = document.querySelector(`[data-wf-tweak-input="${file}"]`);
  const row = input?.closest('.tweak');
  const btn = row?.querySelector('button');
  const instruction = input?.value.trim();
  if (!instruction) return;
  row.classList.add('busy');
  btn.classList.add('working');
  btn.textContent = 'rewriting…';
  const r = await fetch(`/api/workflow/${encodeURIComponent(file)}/tweak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instruction }),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  row.classList.remove('busy');
  btn.classList.remove('working');
  btn.textContent = 'rewrite';
  if (!r || !r.ok) {
    const err = document.querySelector(`[data-wf-err="${file}"]`);
    if (err) err.textContent = '✕ ' + (out.error || 'rewrite failed');
    return;
  }
  editingWf = file; // land in the editor so the rewrite is read before it fires
  wfNote = out.note || ''; // e.g. the switch overruled an "enable it" in the instruction
  loadWorkflows();
}

async function deleteWorkflow(file) {
  wfErr = '';
  wfNote = '';
  const r = await fetch(`/api/workflow/${encodeURIComponent(file)}/delete`, { method: 'POST' }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  confirmDeleteWf = null;
  if (!r || !r.ok) { wfErr = out.error || 'could not delete it'; return loadWorkflows(); }
  wfNote = `${file} moved to ${out.trashed} — move it back if that was a mistake`;
  loadWorkflows();
}

// Three ways to a first rule: describe it and Claude writes the whole file,
// take one of the shipped templates, or start from the blank form. All three
// land in the editor, because a rule that will chase people on your behalf
// should be read before it fires.
async function createWorkflow(body, btn, label) {
  wfErr = '';
  wfNote = '';
  if (btn) { btn.disabled = true; btn.classList.add('working'); btn.textContent = label; }
  const r = await fetch('/api/workflows', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok) { wfErr = out.error || 'could not create'; return loadWorkflows(); }
  editingWf = out.file;
  loadWorkflows();
}

function createFromInput(mode) {
  const text = $('#wf-name')?.value.trim();
  if (!text) return;
  return mode === 'blank'
    ? createWorkflow({ name: text }, $('#wf-blank'), 'creating…')
    : createWorkflow({ describe: text }, $('#wf-create'), 'writing…');
}

function render(state) {
  lastState = state;
  const { cards, sweep } = state;
  smtpReady = Boolean(state.smtpReady);
  lastSweepAt = sweep?.startedAt || null;
  renderSynced();
  renderSweepRun(state.sweepRun);

  if (!SIDE_TABS.includes(activeTab) && !TABS.some(t => t.key === activeTab)) activeTab = 'todo';
  $('#tabs').innerHTML = TABS.map(t => {
    const n = cards.filter(t.match).length;
    return `<button class="tab ${t.key === activeTab ? 'active' : ''}" data-tab="${t.key}">${t.label}<span class="cnt">${n}</span></button>`;
  }).join('')
    + `<button class="tab ${activeTab === 'setup' ? 'active' : ''}" data-tab="setup">Setup<span class="cnt">${setup ? `${setupDone()}/5` : '·'}</span></button>`
    + `<button class="tab ${activeTab === 'memory' ? 'active' : ''}" data-tab="memory">Memory<span class="cnt">${memory ? `${memory.filter(memWritten).length}/3` : '·'}</span></button>`
    + `<button class="tab ${activeTab === 'workflows' ? 'active' : ''}" data-tab="workflows">Workflows<span class="cnt">${workflows ? workflows.length : '·'}</span></button>`;

  // these three are the app's own furniture, not the mail: the compose box and
  // the card list have nothing to say on any of them
  $('#compose').hidden = SIDE_TABS.includes(activeTab);
  $('#compose-files').hidden = $('#compose').hidden;
  if (activeTab === 'setup') { $('#main').innerHTML = setupHtml(); return; }
  if (activeTab === 'memory') { renderMemory(); return; }
  if (activeTab === 'workflows') { renderWorkflows(); return; }

  const tab = TABS.find(t => t.key === activeTab);
  // Newest first — but "newest" on a cleared card means when you dealt with it,
  // not when the mail arrived. Sorting a three-month-old thread you archived a
  // minute ago by its mail date buries it halfway down the list. The server
  // deletes clearedAt whenever a card leaves a cleared state, so pending cards
  // (and queued archives, which never get the stamp) fall back to the mail date
  // and To do sorts exactly as it did before.
  const when = c => c.clearedAt || c.date;
  const list = cards.filter(tab.match).sort((a, b) => new Date(when(b)) - new Date(when(a)));
  let html;
  if (!cards.length) html = '<div class="empty">no cards yet — say "run a sweep" in chat</div>';
  else if (!list.length) html = `<div class="empty">nothing in ${tab.label.toLowerCase()}</div>`;
  else html = list.map(c => cardHtml(c, smtpReady)).join('');
  $('#main').innerHTML = html;
  if (!firstPaintDone) { $('#main').classList.add('stagger'); firstPaintDone = true;
    setTimeout(() => $('#main').classList.remove('stagger'), 900); }
}

// what a button says while it works, and what it goes back to if it fails —
// the default restore ("undo_archive" → "undo archive") is wrong for any label
// that isn't just its action name with the underscore taken out
const ACT_BUSY = { send: 'sending…', gmail_draft: 'drafting…' };
const ACT_LABEL = { gmail_draft: 'draft in gmail' };

async function act(id, action, btn) {
  if (btn) { btn.disabled = true; btn.classList.add('working'); btn.textContent = ACT_BUSY[action] || '…'; }
  const r = await fetch(`/api/card/${id}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = document.querySelector(`[data-err="${id}"]`);
    if (err) err.textContent = '✕ ' + (out.error || r.statusText);
    if (btn) { btn.disabled = false; btn.classList.remove('working'); btn.textContent = ACT_LABEL[action] || action.replace('_', ' '); }
    return;
  }
  poll(true); // explicit click — force repaint past the focus guard (drops the spinner with the old DOM)
}

async function tweak(id) {
  const input = document.querySelector(`[data-tweak-input="${id}"]`);
  const row = input?.closest('.tweak');
  const btn = row?.querySelector('button');
  const instruction = input?.value.trim();
  if (!instruction) return;
  row.classList.add('busy');
  btn.classList.add('working');
  btn.textContent = 'rewriting…';
  const r = await fetch(`/api/card/${id}/tweak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instruction }),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok) {
    row.classList.remove('busy');
    btn.classList.remove('working');
    btn.textContent = 'rewrite';
    const err = document.querySelector(`[data-err="${id}"]`);
    if (err) err.textContent = '✕ ' + (out.error || 'rewrite failed');
    return;
  }
  row.classList.remove('busy');
  poll(true); // force repaint — the tweak input still holds focus, which blocks a normal poll
}

// ---------- attachments on a draft ----------
// Files ride up base64'd inside JSON rather than as multipart/form-data: the
// server has exactly one body reader and one content type, and a screenshot is
// not worth a second of each. The ceiling is the server's — repeated here only
// so a 40MB video fails in the picker instead of after the upload.
const ATTACH_MAX_BYTES = 10 * 1048576;   // one file
const ATTACH_TOTAL_BYTES = 15 * 1048576; // everything on one email

function fileBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error || new Error('could not read that file'));
    fr.readAsDataURL(file);
  });
}

async function attach(id, files) {
  const err = document.querySelector(`[data-err="${id}"]`);
  if (err) err.textContent = '';
  for (const file of files) {
    if (file.size > ATTACH_MAX_BYTES) {
      if (err) err.textContent = `✕ ${file.name} is ${(file.size / 1048576).toFixed(1)}MB — 10MB is the limit`;
      continue;
    }
    let r;
    try {
      r = await fetch(`/api/card/${id}/attach`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name, type: file.type, data: await fileBase64(file) }),
      });
    } catch { r = null; }
    const out = r ? await r.json().catch(() => ({})) : {};
    // stop at the first failure — the rest of a batch will hit the same limit
    if (!r || !r.ok) {
      if (err) err.textContent = '✕ ' + (out.error || 'could not attach that');
      break;
    }
  }
  poll(true);
}

async function detach(id, name) {
  const r = await fetch(`/api/card/${id}/attach/remove`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok) {
    const err = document.querySelector(`[data-err="${id}"]`);
    if (err) err.textContent = '✕ ' + (out.error || 'could not remove that');
    return;
  }
  poll(true);
}

// Files staged against a compose that hasn't happened yet. They stay here, in
// the page, until the instruction is sent: there is no card to own them and no
// id to file them under, so nothing is uploaded and nothing has to be collected
// if the user changes their mind. Closing the tab is the cleanup.
let composeFiles = [];

function renderComposeFiles() {
  const box = $('#compose-files');
  box.innerHTML = composeFiles.map((f, i) => `
    <span class="chip">
      <span>${attachIcon(f.type)} ${esc(f.name)}</span>
      <span class="size">${fmtBytes(f.size)}</span>
      <button class="drop" data-compose-rm="${i}" title="remove ${esc(f.name)}">×</button>
    </span>`).join('');
}

// Same two limits the server enforces, checked here so an oversized file is
// refused at the picker rather than after it has been read and base64'd.
function stageComposeFiles(files) {
  const err = $('#compose-err');
  err.textContent = '';
  for (const f of files) {
    if (f.size > ATTACH_MAX_BYTES) {
      err.textContent = `✕ ${f.name} is ${(f.size / 1048576).toFixed(1)}MB — 10MB is the limit`;
      continue;
    }
    if (composeFiles.reduce((n, x) => n + x.size, 0) + f.size > ATTACH_TOTAL_BYTES) {
      err.textContent = '✕ over the limit — 15MB of files per email';
      break;
    }
    composeFiles.push(f);
  }
  renderComposeFiles();
}

async function compose() {
  const row = $('#compose');
  const input = $('#compose-input');
  const btn = $('#compose-btn');
  const err = $('#compose-err');
  const instruction = input.value.trim();
  if (!instruction) return;
  row.classList.add('busy');
  btn.classList.add('working');
  btn.textContent = 'composing…';
  err.textContent = '';
  // the files go up with the instruction, in one request — the server writes
  // them only once the card that owns them has an id
  const files = [];
  for (const f of composeFiles) {
    files.push({ name: f.name, type: f.type, data: await fileBase64(f) });
  }
  const r = await fetch('/api/compose', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instruction, files }),
  }).catch(() => null);
  const out = r ? await r.json().catch(() => ({})) : {};
  row.classList.remove('busy');
  btn.classList.remove('working');
  btn.textContent = 'compose';
  if (!r || !r.ok) { err.textContent = '✕ ' + (out.error || 'compose failed'); return; }
  input.value = '';
  composeFiles = [];
  renderComposeFiles();
  activeTab = 'todo'; // the new card lands in To do
  poll(true);
  // the card is prepended by date (now), so it renders at the top
}

document.addEventListener('click', (e) => {
  if (e.target.closest('#compose-btn')) return compose();
  if (e.target.closest('#sweep-btn')) return sweep();
  const tab = e.target.closest('button[data-tab]');
  if (tab) {
    activeTab = tab.dataset.tab;
    setupOpened = true; // a tab they chose; the setup screen has lost its claim on the view
    editingWf = null;
    wfSource = null;
    wfNote = '';
    confirmDeleteWf = null;
    editingMem = null;
    // refetch every time, not just the first: the files change under this cache
    // — a sweep, another window, an edit — and a stale list is a wrong list
    if (activeTab === 'workflows') loadWorkflows();
    if (activeTab === 'memory') loadMemory();
    if (activeTab === 'setup') loadSetup(true);
    if (lastState) render(lastState);
    return;
  }
  const setupCheck = e.target.closest('button[data-setup-check]');
  if (setupCheck) return setupPost('/api/setup/connectors', {}, setupCheck);
  const setupContext = e.target.closest('button[data-setup-context]');
  if (setupContext) return setupPost('/api/setup/context', {}, setupContext);
  const setupSend = e.target.closest('button[data-setup-send]');
  if (setupSend) return sendingAction('/api/setup/sending', null, 'verifying…');
  const credsEdit = e.target.closest('button[data-setup-creds-edit]');
  if (credsEdit) { editingCreds = true; credErr = ''; $('#main').innerHTML = setupHtml(); $('#cred-pass')?.focus(); return; }
  const credsCancel = e.target.closest('button[data-setup-creds-cancel]');
  if (credsCancel) { editingCreds = false; credErr = ''; $('#main').innerHTML = setupHtml(); return; }
  const credsClear = e.target.closest('button[data-setup-creds-clear]');
  if (credsClear) return sendingAction('/api/setup/credentials', { clear: true }, 'forgetting…');
  const credsSave = e.target.closest('button[data-setup-creds]');
  if (credsSave) {
    return sendingAction('/api/setup/credentials', {
      user: $('#cred-user')?.value,
      password: $('#cred-pass')?.value,
      fromName: $('#cred-name')?.value,
    }, 'saving and checking…');
  }
  const setupTime = e.target.closest('button[data-setup-time]');
  if (setupTime) return setupPost('/api/setup/schedule', { added: setup?.schedule?.added, time: $('#setup-time')?.value }, setupTime);
  const setupSched = e.target.closest('button[data-setup-schedule]');
  if (setupSched) return setupPost('/api/setup/schedule', { added: true, time: $('#setup-time')?.value }, setupSched);
  const setupSchedOff = e.target.closest('button[data-setup-schedule-off]');
  if (setupSchedOff) return setupPost('/api/setup/schedule', { added: false, time: $('#setup-time')?.value }, setupSchedOff);
  const copyRoutine = e.target.closest('button[data-copy-routine]');
  if (copyRoutine) {
    // the whole point of this step is that pasting it is the easy part
    navigator.clipboard.writeText($('#routine-text')?.textContent || '').then(() => {
      copyRoutine.textContent = 'copied ✓';
      setTimeout(() => { copyRoutine.textContent = 'copy the routine'; }, 2000);
    }, () => { copyRoutine.textContent = 'select it and copy'; });
    return;
  }
  const setupDismiss = e.target.closest('button[data-setup-dismiss]');
  if (setupDismiss) return setupPost('/api/setup/dismiss', { dismissed: true }, setupDismiss);
  if (e.target.closest('#wf-create')) return createFromInput();
  if (e.target.closest('#wf-blank')) return createFromInput('blank');
  const wfUse = e.target.closest('button[data-wf-use]');
  if (wfUse) return createWorkflow({ from: wfUse.dataset.wfUse }, wfUse, 'copying…');
  const memEdit = e.target.closest('button[data-mem-edit]');
  if (memEdit) { editingMem = memEdit.dataset.memEdit; renderMemory(true); return; }
  const memCancel = e.target.closest('button[data-mem-cancel]');
  if (memCancel) { editingMem = null; renderMemory(true); return; }
  const memSave = e.target.closest('button[data-mem-save]');
  if (memSave) return saveMemory(memSave.dataset.memSave);
  const wfEdit = e.target.closest('button[data-wf-edit]');
  if (wfEdit) { editingWf = wfEdit.dataset.wfEdit; wfSource = null; confirmDeleteWf = null; renderWorkflows(true); return; }
  const wfCancel = e.target.closest('button[data-wf-cancel]');
  if (wfCancel) { editingWf = null; wfSource = null; wfNote = ''; renderWorkflows(true); return; }
  const wfDel = e.target.closest('button[data-wf-delete]');
  if (wfDel) { confirmDeleteWf = wfDel.dataset.wfDelete; wfNote = ''; renderWorkflows(true); return; }
  const wfDelNo = e.target.closest('button[data-wf-delete-no]');
  if (wfDelNo) { confirmDeleteWf = null; renderWorkflows(true); return; }
  const wfDelYes = e.target.closest('button[data-wf-delete-yes]');
  if (wfDelYes) return deleteWorkflow(wfDelYes.dataset.wfDeleteYes);
  const wfSrc = e.target.closest('button[data-wf-source]');
  if (wfSrc) {
    // switching view mid-edit would drop whatever is in the other one, so carry
    // it across: the form's state becomes the source text and back again
    const file = wfSrc.dataset.wfSource;
    const w = workflows.find(x => x.file === file);
    if (w) w.text = composeWorkflow(file);
    wfSource = wfSource === file ? null : file;
    renderWorkflows(true);
    return;
  }
  const wfSave = e.target.closest('button[data-wf-save]');
  if (wfSave) return saveWorkflow(wfSave.dataset.wfSave, { text: composeWorkflow(wfSave.dataset.wfSave) });
  const wfTweak = e.target.closest('button[data-wf-tweak]');
  if (wfTweak) return tweakWorkflow(wfTweak.dataset.wfTweak);
  const wfToggle = e.target.closest('button[data-wf-toggle]');
  if (wfToggle) return saveWorkflow(wfToggle.dataset.wfToggle, { enabled: wfToggle.dataset.enabled !== 'true' });
  const btn = e.target.closest('button[data-act]');
  if (btn) return act(btn.dataset.card, btn.dataset.act, btn);
  const rmAttach = e.target.closest('button[data-attach-rm]');
  if (rmAttach) return detach(rmAttach.dataset.attachRm, rmAttach.dataset.name);
  const rmStaged = e.target.closest('button[data-compose-rm]');
  if (rmStaged) {
    composeFiles.splice(Number(rmStaged.dataset.composeRm), 1);
    return renderComposeFiles();
  }
  const tw = e.target.closest('button[data-tweak]');
  if (tw) tweak(tw.dataset.tweak);
});

// The file picker, and the way a screenshot actually gets attached: pasted
// straight into the draft. The paste is swallowed rather than allowed through —
// left alone the image also lands in the contenteditable as a data: URL, which
// the next focusout would save into the body as text.
document.addEventListener('change', (e) => {
  const picker = e.target.closest?.('input[data-attach]');
  if (picker?.files?.length) attach(picker.dataset.attach, [...picker.files]);
  if (e.target.id === 'compose-file' && e.target.files.length) {
    stageComposeFiles([...e.target.files]);
    e.target.value = ''; // so picking the same file twice still fires a change
  }
});

document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  // On a draft the file uploads straight onto that card; on the compose box it
  // waits for the instruction. Either way the paste is swallowed, or the image
  // also lands in the field as a data: URL.
  const body = e.target.closest?.('.draft .body[contenteditable="true"]');
  if (body) {
    e.preventDefault();
    return attach(body.dataset.card, files);
  }
  if (e.target.id === 'compose-input') {
    e.preventDefault();
    stageComposeFiles(files);
  }
});

// Dropping a file on a page navigates to it: the app is replaced by the PDF,
// which is a worse outcome than nothing happening. So every drop carrying
// files is swallowed and then aimed — onto a pending card it attaches to that
// card's draft, anywhere else it stages on the compose box, which is the only
// other thing a file can mean here. The target highlights, so which of the two
// is about to happen is never a guess.
let dropTarget = null;
let dragging = false;

function dropZone(e) {
  const card = e.target.closest?.('article.card');
  if (card?.querySelector('.draft .body[contenteditable="true"]')) return card;
  const row = $('#compose');
  return row.hidden ? null : row; // the side tabs have nothing to attach to
}

function markDrop(el) {
  if (dropTarget === el) return;
  dropTarget?.classList.remove('dropping');
  dropTarget = el;
  dropTarget?.classList.add('dropping');
}

// Only file drags. Dragging selected text into the tweak box still behaves the
// way it does in any other text field.
const dragHasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');

document.addEventListener('dragover', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault(); // without this the drop event never fires
  dragging = true;    // hold the repaint: the list must not reshuffle under the cursor
  markDrop(dropZone(e));
});

document.addEventListener('dragleave', (e) => {
  if (e.relatedTarget) return; // still somewhere inside the page
  dragging = false;
  markDrop(null);
});

document.addEventListener('dragend', () => { dragging = false; markDrop(null); });

document.addEventListener('drop', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  dragging = false;
  const zone = dropZone(e);
  markDrop(null);
  const files = [...(e.dataTransfer?.files || [])];
  if (!zone || !files.length) return;
  if (zone.id === 'compose') return stageComposeFiles(files);
  attach(zone.querySelector('.draft .body[data-card]').dataset.card, files);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('[data-tweak-input]')) tweak(e.target.dataset.tweakInput);
  if (e.key === 'Enter' && e.target.id === 'compose-input') compose();
  if (e.key === 'Enter' && e.target.id === 'wf-name') createFromInput();
  if (e.key === 'Enter' && e.target.matches('[data-wf-tweak-input]')) tweakWorkflow(e.target.dataset.wfTweakInput);
  if (e.key === 'Enter' && e.target.matches('input.recip')) e.target.blur(); // blur → focusout saves
  if (e.key === 'Enter' && e.target.closest('.creds')) $('[data-setup-creds]')?.click();
});

// keep the gutter counting the lines the textarea actually holds…
document.addEventListener('input', (e) => {
  const ta = e.target.closest?.('.wf-edit');
  if (!ta) return;
  const g = document.querySelector(`[data-wf-gutter="${ta.dataset.wfText}"]`);
  if (g) g.innerHTML = gutterFor(ta.value);
});
// …and scrolled to the same line. `scroll` doesn't bubble, so capture it.
document.addEventListener('scroll', (e) => {
  const ta = e.target.closest?.('.wf-edit');
  if (!ta) return;
  const g = document.querySelector(`[data-wf-gutter="${ta.dataset.wfText}"]`);
  if (g) g.scrollTop = ta.scrollTop;
}, true);

// `toggle` doesn't bubble — capture it so open accordions survive the next repaint
document.addEventListener('toggle', (e) => {
  const d = e.target.closest?.('details.thr');
  if (!d) return;
  if (d.open) openThreads.add(d.dataset.thr); else openThreads.delete(d.dataset.thr);
}, true);

document.addEventListener('focusout', async (e) => {
  const body = e.target.closest('.draft .body[contenteditable="true"]');
  if (body) {
    await fetch(`/api/card/${body.dataset.card}/draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: body.innerText }),
    });
    lastPayload = '';
    return;
  }
  const recip = e.target.closest('input.recip');
  if (recip) {
    await fetch(`/api/card/${recip.dataset.card}/draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [recip.dataset.field]: recip.value }),
    });
    lastPayload = '';
  }
});

async function poll(force) {
  // interval polls yield to active typing/rewrites; forced polls (after a click) always repaint
  if (!force) {
    const ae = document.activeElement;
    if (ae && (ae.isContentEditable || ae.matches?.('[data-tweak-input], input.recip, [data-wf-tweak-input], #wf-name, .wf-edit, [data-wf-field]'))) return;
    if (document.querySelector('.tweak.busy')) return;
    if (dragging) return; // a file is mid-flight over the list; don't move it
  }
  // the setup screen changes without anything being clicked — a job finishing, a
  // connector check coming back — so follow it while it's open or working
  if (activeTab === 'setup' || ['connectors', 'context'].some(k => setup?.[k]?.job?.running)) loadSetup();
  try {
    const r = await fetch('/api/state');
    const text = await r.text();
    if (!force && text === lastPayload) return;
    lastPayload = text;
    render(JSON.parse(text));
  } catch { /* server restarting; retry next tick */ }
}
poll();
loadSetup(); // decides, once, whether a new install lands on the setup screen
loadWorkflows(); // one request at startup so the tab shows a count, not a placeholder
loadMemory();    // same, for the 0/3 → 3/3 on the Memory tab
setInterval(poll, 1500);
// ---------- theme: light or dark, remembered across reloads ----------
// The OS preference is where this *starts*, not a third mode you can sit in:
// a fresh install opens in whatever the machine is set to, and the first click
// on the switch turns that into an explicit choice that outlives the reload.
//
// Which mode we're in was decided in <head>, before the page painted — and it
// has to stay there, doubly so now: this file is a module, and modules are
// deferred. All that's left for this end is the switch itself, and syncing the
// two buttons to the choice already made.
function applyTheme(mode) {
  document.documentElement.setAttribute('data-theme', mode);
  localStorage.setItem('sweep-theme', mode);
  document.querySelectorAll('[data-theme-set]').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.themeSet === mode)));
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-theme-set]');
  if (b) applyTheme(b.dataset.themeSet);
});
applyTheme(document.documentElement.getAttribute('data-theme'));
