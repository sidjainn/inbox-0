// Formatting shared across the tabs: escaping, and the several shapes a
// timestamp takes on this page. Pure functions of their arguments — no state,
// no DOM — so they can be read, and changed, without holding the app in mind.
export function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

export function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

export function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60); if (h < 24) return `${h} hr${h > 1 ? 's' : ''} ago`;
  const d = Math.floor(h / 24); return `${d} day${d > 1 ? 's' : ''} ago`;
}

// what a card shows: relative within a day ("3 hrs ago"), date + time beyond it
// ("23 Jul, 5:30 pm"). Re-rendered every poll, so the relative form stays fresh.
export function whenLabel(iso) {
  if (!iso) return '';
  const secs = (Date.now() - new Date(iso).getTime()) / 1000;
  return secs < 86400 ? ago(iso)
    : new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
}
// the exact moment, for the hover tooltip
export function whenTitle(iso) {
  return iso ? new Date(iso).toLocaleString('en-IN',
    { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : '';
}

export function whenAgo(iso) {
  return iso ? ago(iso) : '';
}

export function gutterFor(text) {
  return String(text).split('\n').map((_, i) => i + 1).join('<br>');
}
