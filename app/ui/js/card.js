// A card, as HTML. Everything a card draws is in here, and only cardHtml and
// the open-accordion set leave: the stamps, the from-line, the link and
// attachment chips and the draft-state logic are this file's business alone.

import { esc, fmtDate, whenAgo, whenLabel, whenTitle } from './format.js';

// expanded accordions, preserved across re-renders — the toggle listener in
// app.js writes it, cardHtml reads it back on the next paint
export const openThreads = new Set();

const STAMPS = { sent: 'sent', done: 'done', skipped: 'skipped', archive_queued: 'queued', archived: 'archived' };

// "Satvik Agarwal <satvik.agarwal@razorpay.com>" — the address is furniture on a
// card: the name says who it is, and a reply already shows exactly where it's
// going in its own to: field. Kept on the tooltip for when it matters.
function fromLabel(from) {
  return String(from ?? '').replace(/\s*<[^>]*>/g, '').trim() || from;
}

// A booking form or payment link inside the proposal is an action, not prose:
// set at lead size, card 62's URL ran three lines wide. The words stay in the
// lead, the link becomes a chip you can actually click.
const URL_RE = /https?:\/\/[^\s)<>"]+/g;

function linkChip(url) {
  let label = url;
  try { label = new URL(url).hostname.replace(/^www\./, ''); } catch { /* keep the raw string */ }
  return `<a class="chip" href="${esc(url)}" target="_blank" rel="noopener">${esc(label)} <span class="arrow">open ↗</span></a>`;
}

// #all rather than #inbox: the card outlives the thread's inbox membership, and
// an archived thread under #inbox opens to nothing.
function gmailLink(threadId) {
  return `https://mail.google.com/mail/u/0/#all/${threadId}`;
}

export function attachIcon(mime) {
  if (/pdf/.test(mime)) return '📄';
  if (/calendar|ics/.test(mime)) return '📅';
  if (/image/.test(mime)) return '🖼️';
  if (/zip|compressed/.test(mime)) return '🗜️';
  return '📎';
}

export const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// The files going *out* on this draft — the mirror of the .attach row above,
// which is the incoming mail's. These ones exist on this machine and nowhere
// else yet, so the chip opens the local copy rather than Gmail: the point of it
// is to check you attached the screenshot you meant to before it leaves.
function outboundAttachments(c, pending) {
  const files = c.draft?.attachments || [];
  if (!files.length && !pending) return '';
  const chips = files.map((a) => `
    <span class="chip">
      <a href="/api/card/${c.id}/attach/${encodeURIComponent(a.name)}" target="_blank" rel="noopener">${attachIcon(a.type)} ${esc(a.name)}</a>
      <span class="size">${fmtBytes(a.size)}</span>
      ${pending ? `<button class="drop" data-attach-rm="${c.id}" data-name="${esc(a.name)}" title="remove ${esc(a.name)}">×</button>` : ''}
    </span>`).join('');
  const add = pending
    ? `<label class="chip add" title="attach a file — or paste a screenshot into the draft">
         📎 attach<input type="file" multiple data-attach="${c.id}">
       </label>`
    : '';
  return `<div class="outbox">${chips}${add}</div>`;
}

// Is there a copy of this draft sitting in Gmail Drafts, and is it still the
// text on screen? A "draft in gmail" press leaves the card up, so the card is
// what has to remember — and a rewrite *after* that press leaves Gmail holding
// the older wording, which is worth saying rather than letting them send it.
const DRAFT_EDIT_EVENTS = ['draft rewritten', 'draft edited inline', 'draft restored', 'draft corrected'];
function gmailDraftState(c) {
  const h = c.history || [];
  const i = h.map((e) => e.event).lastIndexOf('drafted in gmail');
  if (i < 0) return null;
  const stale = h.slice(i + 1).some((e) => DRAFT_EDIT_EVENTS.includes(e.event));
  return { ts: h[i].ts, stale };
}

// workflow ids are stored snake_case (cold_outreach); the card shows them as words
const workflowLabel = (w) => String(w).replace(/[_-]+/g, ' ');

// A reply's subject is the thread's subject with "Re:" on the front, so the
// draft block was reprinting the line the context row had already shown two
// rows above — on 6 of 8 live cards, character for character. It only earns its
// place when it genuinely differs: a reply retitled by hand, or a calendar
// invite whose draft subject is the raw event string rather than the card's
// tidied one. Compared with the Re:/Fwd: prefixes stripped, so "Re: X" against
// "X" counts as the echo it is.
const bareSubject = (s) => String(s || '').replace(/^((re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase();
const draftSubjectEchoesThread = (c) =>
  Boolean(c.subject) && Boolean(c.draft?.subject) && bareSubject(c.draft.subject) === bareSubject(c.subject);

export function cardHtml(c, smtpReady) {
  const cleared = ['sent', 'done', 'skipped', 'archived'].includes(c.status);
  const stamp = c.status !== 'pending'
    ? `<div class="stamp ${c.status}">${STAMPS[c.status] || c.status}</div>` : '';

  const isCompose = c.kind === 'compose';
  // a workflow card carries the id of the rule that raised it; say so on the card
  const via = c.bucket === 'workflow' && c.workflow
    ? `<span class="via" title="raised by the ${esc(workflowLabel(c.workflow))} workflow">${esc(workflowLabel(c.workflow))}</span>`
    : '';
  // the card leads with what to do. That's the proposal — or, on a composed
  // email, which has none, the line the user typed to produce it. A card with
  // neither falls through to '': the lead is dropped below when it's empty, and
  // a card missing one line is worth immeasurably more than a throw from here,
  // which takes out the whole feed rather than this one card.
  const lead = c.proposal || (isCompose ? c.instruction : '') || '';
  const leadLinks = lead.match(URL_RE) || [];
  const leadText = leadLinks.length ? lead.replace(URL_RE, '').trim() : lead;

  let draft = '';
  if (c.draft) {
    const pending = c.status === 'pending';
    // pending drafts get editable to/cc fields; cleared ones show a static line
    // ...unless dropping it would leave the line with nothing on it: a cleared
    // compose whose recipient never resolved has no to/cc to fall back on.
    const hasRecips = c.draft.to.length > 0 || (c.draft.cc?.length || 0) > 0;
    const echoes = draftSubjectEchoesThread(c) && (pending || hasRecips);
    const recips = pending
      ? `<div class="recips">
          <label>to</label><input class="recip" data-field="to" data-card="${c.id}" value="${esc(c.draft.to.join(', '))}" placeholder="add an address" spellcheck="false">
          <label>cc</label><input class="recip" data-field="cc" data-card="${c.id}" value="${esc((c.draft.cc || []).join(', '))}" placeholder="none" spellcheck="false">
        </div>
        ${echoes ? '' : `<div class="meta">${esc(c.draft.subject)}</div>`}`
      : `<div class="meta">to: ${esc(c.draft.to.join(', '))}${c.draft.cc?.length ? ` &nbsp;cc: ${esc(c.draft.cc.join(', '))}` : ''}${echoes ? '' : ` &nbsp;·&nbsp; ${esc(c.draft.subject)}`}</div>`;
    draft = `
      <div class="draft">
        <div class="label">${isCompose ? 'draft email' : 'draft reply'}</div>
        ${recips}
        <div class="body" contenteditable="${pending}" data-card="${c.id}">${esc(c.draft.body)}</div>
        ${outboundAttachments(c, pending)}
        ${c.status === 'pending' ? `
        <div class="tweak">
          <input type="text" data-tweak-input="${c.id}"
            placeholder='ai tweak — "shorter" · "mention I&#39;m out Friday" · "firmer"'>
          <button data-tweak="${c.id}">rewrite</button>
        </div>` : ''}
      </div>`;
  }

  let threads = '';
  if (c.kind === 'bulk') {
    threads = `<div class="threads">${c.threads.map(t => {
      const head = `<span class="d" title="${esc(whenTitle(t.date))}">${fmtDate(t.date)}</span><span class="s">${esc(t.from)} — ${esc(t.subject)}</span>`;
      const text = t.excerpt || t.snippet;
      // a thread with no excerpt has nothing to expand, so its only way through
      // to the mail is this link
      if (!text) return `<div class="thread-row"><span class="d" title="${esc(whenTitle(t.date))}">${fmtDate(t.date)}</span><span class="s">${esc(t.from)} — ${esc(t.subject)}</span><a class="open" href="${gmailLink(t.threadId)}" target="_blank" rel="noopener">gmail ↗</a></div>`;
      return `<details class="thr" data-thr="${t.threadId}"${openThreads.has(t.threadId) ? ' open' : ''}>
        <summary>${head}</summary>
        <div class="thr-body">${esc(text)}
          <a class="more" href="${gmailLink(t.threadId)}" target="_blank" rel="noopener">read the full thing in gmail ↗</a>
        </div>
      </details>`;
    }).join('')}</div>`;
  }

  let actions = '';
  let note = '';
  if (c.status === 'pending') {
    const btns = [];
    if (c.draft) {
      const noTo = !c.draft.to?.length;
      const off = !smtpReady ? 'disabled title="fill .env to enable Send"'
        : noTo ? 'disabled title="no recipient resolved — name them or give an address in chat"' : '';
      btns.push(`<button class="primary" data-act="send" data-card="${c.id}" ${off}>${isCompose ? 'send email' : 'send reply'}</button>`);
      // Same draft, same threading, nothing sent — it lands in Gmail's Drafts on
      // the thread for you to read and send there. Same app password as Send, so
      // it's live under exactly the same condition. The card stays on the list
      // afterwards, so say when one already exists: pressing this twice makes
      // two drafts, and the button alone gives no hint that it worked once.
      const drafted = gmailDraftState(c);
      btns.push(`<button data-act="gmail_draft" data-card="${c.id}" ${off || 'title="put this in Gmail Drafts on the thread — nothing is sent"'}>${drafted ? 'draft again in gmail' : 'draft in gmail'}</button>`);
      // below the row, not in it — a span among the buttons splits them across
      // lines and reads as though it belonged to the one before it
      if (drafted) {
        note = `<div class="note draftnote">${drafted.stale
          ? 'edited since — the copy in Gmail Drafts is the older text'
          : `in Gmail Drafts ${esc(whenAgo(drafted.ts))}, unsent — still here until you send it`}</div>`;
      }
    }
    if (c.kind === 'bulk') {
      btns.push(`<button data-act="archive" data-card="${c.id}">archive all ${c.threads.length}</button>`);
    } else if (isCompose) {
      btns.push(`<button data-act="done" data-card="${c.id}">done</button>`); // nothing to archive — no thread yet
    } else {
      btns.push(`<button data-act="archive" data-card="${c.id}">archive</button>`);
      btns.push(`<button data-act="done" data-card="${c.id}">done</button>`);
    }
    btns.push(`<button data-act="skip" data-card="${c.id}">skip</button>`);
    actions = `<div class="actions">${btns.join('')}</div>${note}<div class="err" data-err="${c.id}"></div>`;
  } else if (c.status === 'archive_queued' || c.status === 'archived') {
    actions = `<div class="actions"><button data-act="undo_archive" data-card="${c.id}">undo archive</button></div><div class="err" data-err="${c.id}"></div>`;
  } else {
    actions = `<div class="actions"><button data-act="reopen" data-card="${c.id}">reopen</button></div>`;
  }

  return `
  <article class="card ${cleared ? 'cleared' : ''}" data-status="${c.status}" id="card-${c.id}">
    ${stamp}
    <div class="card-top">
      <span class="no">Nº ${String(c.id).padStart(2, '0')}</span>
      <span class="tag">${esc(c.category)}</span>
      ${via}
      <span class="when" title="${esc(whenTitle(c.date))}">${esc(whenLabel(c.date))}</span>
    </div>
    ${leadText ? `<div class="lead">${esc(leadText)}</div>` : ''}
    ${leadLinks.length ? `<div class="links">${leadLinks.map(linkChip).join('')}</div>` : ''}
    <div class="ctx">
      <span class="txt" title="${esc(c.from)} — ${esc(c.subject)}"><span class="who">${esc(fromLabel(c.from))}</span> · ${esc(c.subject)}</span>
      ${c.threadId ? `<a class="open" href="${gmailLink(c.threadId)}" target="_blank" rel="noopener" title="open this thread in gmail">gmail ↗</a>` : ''}
    </div>
    <div class="summary">${esc(c.summary)}</div>
    ${c.instruction && c.instruction !== lead ? `<div class="asked"><b>you asked</b>${esc(c.instruction)}</div>` : ''}
    ${c.attachments?.length ? `<div class="attach">${c.attachments.map(a => `
      <a class="chip" href="${gmailLink(c.threadId)}" target="_blank" rel="noopener">${attachIcon(a.mimeType)} ${esc(a.filename)} <span class="arrow">open in gmail ↗</span></a>`).join('')}</div>` : ''}
    ${draft}
    ${threads}
    ${actions}
  </article>`;
}
