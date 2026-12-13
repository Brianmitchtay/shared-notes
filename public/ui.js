// Small DOM and UI helpers shared by every screen. No app state here.

// ---------- tiny DOM helpers ----------
export function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return e;
}

export const ICONS = {
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  more: '<svg viewBox="0 0 24 24" class="fill"><circle cx="12" cy="5.5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="18.5" r="1.7"/></svg>',
  grip: '<svg viewBox="0 0 24 24" class="fill"><circle cx="9" cy="7" r="1.5"/><circle cx="15" cy="7" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="17" r="1.5"/><circle cx="15" cy="17" r="1.5"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5.5 12.5l4 4 9-9"/></svg>',
  calendar: '<svg viewBox="0 0 24 24"><rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/></svg>',
  left: '<svg viewBox="0 0 24 24"><path d="M14.5 6l-6 6 6 6"/></svg>',
  right: '<svg viewBox="0 0 24 24"><path d="M9.5 6l6 6-6 6"/></svg>',
  bug: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="8" height="12" rx="4"/><path d="M10 8.2a2 2 0 0 1 4 0M12 12v8M8 12H4.5M8 16.5H5M16 12h3.5M16 16.5h3M10.3 5.5 9 4M13.7 5.5 15 4"/></svg>',
};
export function icon(name) {
  const s = document.createElement('span');
  s.className = 'icon';
  s.innerHTML = ICONS[name];
  return s;
}

export const uid = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
        (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)
      );

export function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  const d = Math.floor(s / 86400);
  return d < 7 ? `${d}d ago` : new Date(t).toLocaleDateString();
}

export const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

// ---------- feedback ----------
let toastTimer;
export function toast(text, opts = {}) {
  document.querySelector('.toast')?.remove();
  const t = el('div', { class: 'toast', role: 'status' },
    el('span', {}, text),
    opts.action && el('button', { onclick: () => { t.remove(); opts.onAction(); } }, opts.action));
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), opts.action ? 5000 : 2500);
}

// Bottom sheet. Each action is a button, or { node } to put any element in.
// An action's run() can return false to keep the sheet open (e.g. a form that
// didn't pass its checks). Returns close().
export function sheet(title, actions, onCancel) {
  const close = () => wrap.remove();
  const cancel = () => { close(); onCancel?.(); };
  const wrap = el('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === wrap) cancel(); } },
    el('div', { class: 'sheet', role: 'dialog', 'aria-label': title || 'Menu' },
      title && el('div', { class: 'sheet-title' }, title),
      actions.map((a) => a.node || el('button', {
        class: 'sheet-btn' + (a.danger ? ' danger' : '') + (a.primary ? ' primary-btn' : ''),
        onclick: () => { if (a.run() !== false) close(); },
      }, a.label)),
      el('button', { class: 'sheet-btn cancel', onclick: cancel }, 'Cancel')));
  document.body.append(wrap);
  return close;
}

// In-page replacement for confirm(). Resolves true if the action is chosen.
export function ask(title, label, danger = false) {
  return new Promise((resolve) => {
    sheet(title, [{ label, danger, run: () => resolve(true) }], () => resolve(false));
  });
}

// A labelled group of controls in a sheet.
export const field = (label, ...kids) => el('div', { class: 'field' }, el('div', { class: 'field-label' }, label), ...kids);

// Grows a textarea to fit its text.
export function autosize(ta) {
  if (!ta || !ta.isConnected) return;
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
}

// Note and calendar colors. Keep in step with COLORS in lib/util.js and the
// .c-* classes in styles.css.
export const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
