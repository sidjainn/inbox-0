// The workflow file, as fields and prose — and the memory tab's read-only
// rendering of the same markdown. Kept apart from both tabs because it is
// neither: a self-contained converter that knows nothing about the app.

import { esc } from './format.js';

// ---------- the file, as fields and prose ----------
// A workflow is stored as markdown because the sweep reads it and the user may
// want to diff it. Neither is a reason to make them read `##` and `---` to
// change a rule, so the frontmatter becomes a form and the prose is edited as
// the prose it renders to. The markdown subset here is exactly what these files
// use — headings, bullets, quotes, tables, bold, inline code — and `source`
// stays one click away for anything this doesn't round-trip cleanly.

export const FM_FIELDS = ['trigger', 'applies_to', 'silence_days', 'max_followups'];

export function splitFile(text) {
  const m = String(text).match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  return m ? { fm: m[1], body: m[2] } : { fm: '', body: String(text) };
}

// long or punctuation-bearing values ride a folded block — always valid YAML,
// and it's the shape these files were already written in
function fmEmit(key, value) {
  const v = String(value).replace(/\s+/g, ' ').trim();
  return (v.length > 68 || /[:#]/.test(v)) ? [`${key}: >`, '  ' + v] : [`${key}: ${v}`];
}

// patch the key in place rather than regenerate the block: `resources`, comments
// and key order are the user's, and a save shouldn't rewrite what wasn't edited
export function fmSet(fm, key, value) {
  const lines = fm.split('\n');
  const out = [];
  let i = 0;
  let found = false;
  while (i < lines.length) {
    const m = lines[i].match(/^([a-z_]+):\s*(.*)$/);
    if (m && m[1] === key) {
      found = true;
      const folded = m[2] === '>' || m[2] === '|';
      i += 1;
      if (folded) while (i < lines.length && /^\s+\S/.test(lines[i])) i += 1;
      out.push(...fmEmit(key, value));
      continue;
    }
    out.push(lines[i]);
    i += 1;
  }
  if (!found) out.push(...fmEmit(key, value));
  return out.join('\n');
}

export function fmKeys(fm) {
  return fm.split('\n').map(l => (l.match(/^([a-z_]+):/) || [])[1]).filter(Boolean);
}

function mdInline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
}

export function mdToHtml(md) {
  const lines = String(md).replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  const cells = (row) => row.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i += 1; continue; }
    const h = l.match(/^(#{1,3})\s+(.*)$/);
    if (h) { out.push(`<h${h[1].length}>${mdInline(h[2])}</h${h[1].length}>`); i += 1; continue; }
    if (/^[-*]\s+/.test(l)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) { items.push(`<li>${mdInline(lines[i].replace(/^[-*]\s+/, ''))}</li>`); i += 1; }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^>\s?/.test(l)) {
      const q = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { q.push(mdInline(lines[i].replace(/^>\s?/, ''))); i += 1; }
      out.push(`<blockquote>${q.join('<br>')}</blockquote>`);
      continue;
    }
    if (/^\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) { rows.push(lines[i]); i += 1; }
      const head = cells(rows[0]);
      const body = rows.slice(/^\|[\s:|-]+\|?$/.test(rows[1] || '') ? 2 : 1).map(cells);
      out.push(`<table><thead><tr>${head.map(c => `<th>${mdInline(c)}</th>`).join('')}</tr></thead>`
        + `<tbody>${body.map(r => `<tr>${r.map(c => `<td>${mdInline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    // A horizontal rule. Matched here rather than left to the paragraph branch,
    // which cannot consume it — see below.
    if (/^([-*_])\1{2,}\s*$/.test(l)) { out.push('<hr>'); i += 1; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^([-*>#|])/.test(lines[i])) { para.push(lines[i]); i += 1; }
    // Any other line opening with a markdown character that matched none of the
    // blocks above — "#### h4", "**bold**" alone on a line — reaches this point
    // with the paragraph guard already false, so the loop consumes nothing and
    // `i` never moves. That is an infinite loop, not a bad render: it hangs the
    // whole tab with no console error. Take the line as prose and step over it.
    if (!para.length) { para.push(lines[i]); i += 1; }
    out.push(`<p>${mdInline(para.join(' '))}</p>`);
  }
  return out.join('');
}

function inlineToMd(node) {
  let s = '';
  node.childNodes.forEach((n) => {
    if (n.nodeType === 3) s += n.nodeValue;
    else if (n.nodeName === 'BR') s += '\n';
    else if (n.nodeName === 'CODE') s += '`' + n.textContent + '`';
    else if (n.nodeName === 'STRONG' || n.nodeName === 'B') s += '**' + inlineToMd(n) + '**';
    else if (n.nodeName === 'EM' || n.nodeName === 'I') s += '*' + inlineToMd(n) + '*';
    else s += inlineToMd(n);
  });
  return s;
}

export function htmlToMd(root) {
  // {md, kind} — spacing follows how these files are written: the title takes a
  // blank line, and a section heading sits tight against whatever it introduces
  const blocks = [];
  const push = (md, kind) => { if (md.trim()) blocks.push({ md, kind }); };
  root.childNodes.forEach((n) => {
    if (n.nodeType === 3) { push(n.nodeValue.trim()); return; }
    if (n.nodeType !== 1) return;
    switch (n.nodeName) {
      case 'H1': push('# ' + inlineToMd(n).trim(), 'title'); break;
      case 'H2': push('## ' + inlineToMd(n).trim(), 'heading'); break;
      case 'H3': push('### ' + inlineToMd(n).trim(), 'heading'); break;
      case 'UL': case 'OL':
        push([...n.children].map(li => '- ' + inlineToMd(li).trim()).join('\n'), 'list');
        break;
      case 'BLOCKQUOTE':
        push(inlineToMd(n).split('\n').map(l => '> ' + l.trim()).join('\n'));
        break;
      case 'TABLE': {
        const rows = [...n.querySelectorAll('tr')].map(tr => [...tr.children].map(c => inlineToMd(c).trim()));
        if (!rows.length) break;
        push([
          '| ' + rows[0].join(' | ') + ' |',
          '|' + rows[0].map(() => '---').join('|') + '|',
          ...rows.slice(1).map(r => '| ' + r.join(' | ') + ' |'),
        ].join('\n'), 'table');
        break;
      }
      case 'BR': break;
      default: push(inlineToMd(n).trim());
    }
  });
  return blocks
    .map((b, i) => {
      if (i === blocks.length - 1) return b.md;
      return b.md + (b.kind === 'heading' ? '\n' : '\n\n');
    })
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim() + '\n';
}
