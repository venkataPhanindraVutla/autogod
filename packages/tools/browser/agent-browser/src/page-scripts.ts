/**
 * Scripts that run inside the page. They are strings because this package
 * compiles without DOM types. Refs are stamped on the element
 * (data-omnis-ref) the first time it is seen, so they survive later
 * snapshots as long as the node does.
 */
const HELPERS = `
const state = (window.__omnisRefs = window.__omnisRefs || { n: 0 });
const INTERACTIVE = new Set(['link','button','textbox','combobox','checkbox','radio','file','menuitem','tab','option','switch','searchbox','slider']);
function roleOf(el) {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName;
  if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
  if (tag === 'BUTTON') return 'button';
  if (tag === 'SELECT') return 'combobox';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'hidden') return null;
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    if (type === 'checkbox' || type === 'radio' || type === 'file') return type;
    return 'textbox';
  }
  if (/^H[1-6]$/.test(tag)) return 'heading';
  if (tag === 'IMG') return 'img';
  return null;
}
function nameOf(el) {
  const label = el.getAttribute('aria-label');
  if (label) return label;
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const text = by.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' ');
    if (text.trim()) return text;
  }
  if (el.labels && el.labels.length) return Array.from(el.labels).map((l) => l.textContent).join(' ');
  const alt = el.getAttribute('alt');
  if (alt) return alt;
  if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes((el.getAttribute('type') || '').toLowerCase())) return el.value || '';
  return el.textContent || el.getAttribute('placeholder') || el.getAttribute('title') || '';
}
function clean(text) { return text.replace(/\\s+/g, ' ').trim().slice(0, 80); }
function visible(el) { return typeof el.checkVisibility === 'function' ? el.checkVisibility() : true; }
function infoFor(el) {
  const role = roleOf(el);
  if (!role || !INTERACTIVE.has(role) || !visible(el)) return null;
  if (!el.hasAttribute('data-omnis-ref')) { state.n += 1; el.setAttribute('data-omnis-ref', 'e' + state.n); }
  const info = { ref: el.getAttribute('data-omnis-ref'), role, name: clean(nameOf(el)) };
  const auto = el.getAttribute('autocomplete');
  if (auto) info.autocomplete = auto.trim().toLowerCase();
  return info;
}
`

export const SNAPSHOT_SCRIPT = `(() => {
${HELPERS}
const lines = [];
const elements = [];
const walk = (node, depth) => {
  if (!(node instanceof Element) || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(node.tagName)) return;
  const info = infoFor(node);
  let next = depth;
  if (info) {
    elements.push(info);
    lines.push('  '.repeat(depth) + '- ' + info.role + ' "' + info.name + '" [ref=' + info.ref + ']' + (info.autocomplete ? ' [autocomplete=' + info.autocomplete + ']' : ''));
    next = depth + 1;
  } else if (roleOf(node) === 'heading' && visible(node)) {
    lines.push('  '.repeat(depth) + '- heading "' + clean(nameOf(node)) + '"');
  }
  for (const child of node.children) walk(child, next);
};
walk(document.body, 0);
return { text: lines.join('\\n'), elements };
})()`

/** The ref is embedded as a JSON string; callers pass only /^e[0-9]+$/ refs. */
export function describeScript(ref: string): string {
  return `(() => {
${HELPERS}
const el = document.querySelector('[data-omnis-ref="' + ${JSON.stringify(ref)} + '"]');
return el ? infoFor(el) : null;
})()`
}
