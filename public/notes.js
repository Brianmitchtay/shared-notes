// The notes screens: the home list of notes, and a note (checklist or text).
import { el, icon, uid, ago, store, toast, sheet, ask, field, autosize, COLORS } from './ui.js';
import { state, root, PREVIEW, APP_NAME, hooks, pendingSaves, debounced, call, netBadge } from './core.js';

// ---------- home ----------
export async function openHome() {
  state.view = 'home';
  state.note = null;
  renderHome();
  try {
    state.notes = await API.listNotes();
    if (state.view === 'home') renderHome();
  } catch (e) {
    if (e.status === 401) { state.user = null; hooks.route(); }
  }
}

function noteMeta(n) {
  let main;
  if (n.kind === 'list') {
    const things = `${n.item_count} item${n.item_count === 1 ? '' : 's'}`;
    main = n.item_count ? `${n.todo_count} ${todoLabel(n).toLowerCase()} · ${things}` : 'Empty list';
  } else {
    main = (n.snippet || '').split('\n')[0] || 'Empty note';
  }
  const who = n.updated_by ? `${n.updated_by}, ` : '';
  return [el('span', { class: 'meta-main' }, main), el('span', { class: 'meta-when' }, `${who}${ago(n.updated_at)}`)];
}

// ----- tags -----
const sameTag = (a, b) => a.toLowerCase() === b.toLowerCase();
function allTags(notes) {
  const seen = new Map();
  for (const n of notes) for (const t of n.tags || []) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}
const usedColors = (notes) => COLORS.filter((c) => notes.some((n) => n.color === c));

// The home-screen filter chosen on this device: any number of colors and
// tags. A note shows if it matches any of them. Choices that no longer exist
// (a tag nobody uses any more) are dropped.
function currentFilter() {
  let saved;
  try { saved = JSON.parse(store.get('sn-filter', 'null')); } catch { /* ignore */ }
  if (!saved) { const t = store.get('sn-tag', ''); saved = { colors: [], tags: t ? [t] : [] }; } // older single-tag filter
  const tags = allTags(state.notes);
  const colors = usedColors(state.notes);
  return {
    colors: (saved.colors || []).filter((c) => colors.includes(c)),
    tags: tags.filter((t) => (saved.tags || []).some((x) => sameTag(x, t))),
  };
}
const setFilter = (f) => store.set('sn-filter', JSON.stringify(f));
const filterActive = (f) => f.colors.length + f.tags.length > 0;
const matchesFilter = (n, f) => !filterActive(f)
  || f.colors.includes(n.color) || (n.tags || []).some((t) => f.tags.some((x) => sameTag(x, t)));

function renderHome() {
  const tags = allTags(state.notes);
  const colors = usedColors(state.notes);
  const filter = currentFilter();
  const shown = state.notes.filter((n) => matchesFilter(n, filter));
  const toggleIn = (arr, v, same = (a, b) => a === b) =>
    arr.some((x) => same(x, v)) ? arr.filter((x) => !same(x, v)) : [...arr, v];
  const chip = (props, ...kids) => el('button', { class: 'chip', ...props }, ...kids);
  const chips = [
    chip({ 'aria-pressed': String(!filterActive(filter)), onclick: () => { setFilter({ colors: [], tags: [] }); renderHome(); } }, 'All'),
    ...colors.map((c) => chip({
      class: `chip color-chip c-${c}`, 'aria-label': c, 'aria-pressed': String(filter.colors.includes(c)),
      onclick: () => { setFilter({ ...filter, colors: toggleIn(filter.colors, c) }); renderHome(); },
    }, el('span', { class: 'dot' }))),
    ...tags.map((t) => chip({
      'aria-pressed': String(filter.tags.some((x) => sameTag(x, t))),
      onclick: () => { setFilter({ ...filter, tags: toggleIn(filter.tags, t, sameTag) }); renderHome(); },
    }, t)),
  ];

  const list = el('div', { class: 'notes' });
  if (!shown.length) {
    list.append(el('p', { class: 'empty' }, filterActive(filter) ? 'No notes match this filter.' : 'No notes yet. Tap + to start one.'));
  }
  for (const n of shown) {
    list.append(el('a', { class: 'card' + (n.color ? ` c-${n.color}` : ''), href: `#/n/${n.id}` },
      el('div', { class: 'card-title' },
        el('span', { class: 'kind ' + n.kind }),
        el('span', { class: 'card-name' }, n.title || 'Untitled'),
        (n.tags || []).map((t) => el('span', { class: 'tag' }, t))),
      el('div', { class: 'card-meta' }, noteMeta(n))));
  }
  root.replaceChildren(
    el('header', { class: 'bar' },
      el('h1', { class: 'bar-title' }, APP_NAME),
      netBadge(),
      el('a', { class: 'icon-btn', href: '#/cal', 'aria-label': 'Calendar' }, icon('calendar')),
    state.requestsId && el('a', { class: 'icon-btn', href: `#/n/${state.requestsId}`, 'aria-label': 'Feature requests' }, icon('bug')),
      el('button', { class: 'icon-btn', 'aria-label': 'Account', onclick: accountMenu }, icon('more'))),
    el('main', { class: 'page' },
      PREVIEW && el('p', { class: 'preview-note' }, 'Preview. Changes are saved on this device only.'),
      chips.length > 1 && el('nav', { class: 'chips', 'aria-label': 'Filter by color or tag' }, chips),
      list),
    el('button', { class: 'fab', 'aria-label': 'New note', onclick: newNoteMenu }, icon('plus')));
}

function accountMenu() {
  sheet(`Signed in as ${state.user}`, [{
    label: 'Sign out',
    run: async () => {
      try { await API.logout(); } catch (e) {
        if (e.offline) return toast("You're offline. Sign out once you're connected.");
      }
      state.user = null; location.hash = ''; hooks.route();
    },
  }]);
}

function newNoteMenu() {
  sheet('New', [
    { label: 'Checklist', run: () => createNote('list') },
    { label: 'Text note', run: () => createNote('text') },
  ]);
}

async function createNote(kind) {
  const id = uid();
  const filter = currentFilter();
  const ok = await call(() => API.createNote({ id, title: '', kind }));
  if (!ok) return;
  // A new note gets the filter's tags (and its color, if just one is chosen),
  // so it shows in the list being viewed.
  const patch = {};
  if (filter.tags.length) patch.tags = filter.tags;
  if (filter.colors.length === 1) patch.color = filter.colors[0];
  if (Object.keys(patch).length) await call(() => API.updateNote(id, patch));
  state.focusTitle = true;
  location.hash = `#/n/${id}`;
}

// ---------- note ----------
export async function openNote(id) {
  state.view = 'note';
  if (state.note?.id !== id) {
    state.note = null;
    root.replaceChildren(
      el('header', { class: 'bar' }, backButton()),
      el('main', { class: 'page' }, el('p', { class: 'empty' }, 'Loading…')));
  }
  try {
    const n = await API.getNote(id);
    if (state.view !== 'note' || !location.hash.includes(id)) return;
    state.note = n;
    renderNote();
  } catch (e) {
    if (e.status === 401) { state.user = null; return hooks.route(); }
    toast(e.status === 404 ? 'That note no longer exists.'
      : e.offline ? "You're offline, and this note isn't saved on this device yet." : "Couldn't load the note.");
    location.hash = '';
  }
}

const backButton = () => el('a', { class: 'icon-btn', href: '#/', 'aria-label': 'Back' }, icon('back'));

function trackEditing(input) {
  input.addEventListener('focus', () => { state.editing = true; });
  input.addEventListener('blur', () => { state.editing = false; });
}

function renderNote() {
  const n = state.note;
  const title = el('input', {
    class: 'title-input', value: n.title, placeholder: 'Untitled', maxlength: 200, 'aria-label': 'Title',
    autocomplete: 'off', enterkeyhint: 'done',
    oninput: () => {
      n.title = title.value;
      debounced('title', () => call(() => API.updateNote(n.id, { title: n.title })), 600);
    },
    onkeydown: (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (n.kind === 'list') state.refs.add?.focus();
        else state.refs.ta?.focus();
      }
    },
  });
  trackEditing(title);
  state.refs = { title };

  const header = el('header', { class: 'bar' },
    backButton(), title, netBadge(),
    el('button', { class: 'icon-btn', 'aria-label': 'Note options', onclick: noteMenu }, icon('more')));

  const main = n.kind === 'list' ? listBody() : textBody();
  root.replaceChildren(header, main);
  if (n.kind === 'text') autosize(state.refs.ta);
  else autosizeItems();
  if (state.focusTitle) { state.focusTitle = false; title.focus(); }
}

function noteMenu() {
  const n = state.note;
  const isRequests = n.role === 'requests';
  const actions = [];
  actions.push({ label: 'Note properties', run: propertiesMenu });
  if (n.kind === 'list' && n.items.length) {
    actions.push({
      label: 'Check everything',
      run: () => {
        n.items.forEach((i) => { i.checked = true; });
        updateList();
        call(() => API.setAllChecked(n.id, true));
      },
    }, {
      label: 'Uncheck everything',
      run: async () => {
        if (!(await ask('Uncheck every item on this list?', 'Uncheck everything'))) return;
        n.items.forEach((i) => { i.checked = false; });
        updateList();
        call(() => API.setAllChecked(n.id, false));
      },
    });
  }
  if (!isRequests) actions.push({
    label: 'Delete note',
    danger: true,
    run: async () => {
      const msg = `Delete “${n.title || 'Untitled'}” for both of you? This can't be undone.`;
      if (!(await ask(msg, 'Delete note', true))) return;
      pendingSaves.clear();
      await call(() => API.deleteNote(n.id));
      location.hash = '';
    },
  });
  sheet(n.title || 'Untitled', actions);
}

// Note properties: color and tags (home-screen notes), and the name of the
// unchecked tab (lists). One Save sends everything in one request.

function propertiesMenu() {
  const n = state.note;
  const isRequests = n.role === 'requests';
  const fields = [];

  let color = n.color || null;
  const swatches = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Color' });
  const drawSwatches = () => swatches.replaceChildren(...[null, ...COLORS].map((c) => el('button', {
    class: 'swatch ' + (c ? `c-${c}` : 'none'), type: 'button', role: 'radio',
    'aria-checked': String(color === c), 'aria-label': c || 'No color',
    onclick: () => { color = c; drawSwatches(); },
  }, color === c && icon('check'))));

  const chosen = new Map((n.tags || []).map((t) => [t.toLowerCase(), t]));
  const options = allTags([...state.notes, n]);
  const picker = el('div', { class: 'tag-picker' });
  const choose = (t) => { chosen.set(t.toLowerCase(), options.find((o) => sameTag(o, t)) || t); };
  const drawTags = () => picker.replaceChildren(...options.map((t) => el('button', {
    class: 'chip', type: 'button', 'aria-pressed': String(chosen.has(t.toLowerCase())),
    onclick: () => { chosen.has(t.toLowerCase()) ? chosen.delete(t.toLowerCase()) : choose(t); drawTags(); },
  }, t)));
  const newTag = el('input', {
    class: 'sheet-input', placeholder: options.length ? 'New tag' : 'Add a tag, e.g. Shopping', maxlength: 30,
    autocomplete: 'off', enterkeyhint: 'enter', 'aria-label': 'New tag',
    onkeydown: (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const t = newTag.value.trim();
      if (!t) return;
      if (!options.some((o) => sameTag(o, t))) options.push(t);
      choose(t);
      newTag.value = '';
      drawTags();
    },
  });

  const tabName = el('input', {
    class: 'sheet-input', value: n.todo_label || '', placeholder: DEFAULT_TODO, maxlength: 30,
    autocomplete: 'off', enterkeyhint: 'done', 'aria-label': 'Name of the unchecked tab',
  });

  if (!isRequests) {
    drawSwatches();
    drawTags();
    fields.push(field('Color', swatches), field('Tags', picker, newTag));
  }
  if (n.kind === 'list') fields.push(field('Name of the unchecked tab', tabName));

  const save = async () => {
    const patch = {};
    if (!isRequests) {
      if (color !== (n.color || null)) patch.color = color;
      const typed = newTag.value.trim(); // typed but Enter not pressed
      if (typed) choose(typed);
      const tags = [...chosen.values()];
      const key = (a) => a.map((t) => t.toLowerCase()).sort().join('\n');
      if (key(tags) !== key(n.tags || [])) patch.tags = tags;
    }
    if (n.kind === 'list') {
      const t = tabName.value.trim();
      const label = t && t !== DEFAULT_TODO ? t : null;
      if (label !== (n.todo_label || null)) patch.todo_label = label;
    }
    if (!Object.keys(patch).length) return;
    Object.assign(n, patch);
    if (n.kind === 'list') updateList();
    const r = await call(() => API.updateNote(n.id, patch));
    if (r?.tags) n.tags = r.tags;
  };

  sheet(n.title || 'Untitled', [
    { node: el('div', { class: 'sheet-panel' }, fields) },
    { label: 'Save', primary: true, run: save },
  ]);
}

// ----- text notes -----
// List items and the add box are one-line textareas that grow, so long
// items wrap instead of running off the side.
function autosizeItems() {
  state.refs.ul?.querySelectorAll('.item-text').forEach(autosize);
  autosize(state.refs.add);
}
window.addEventListener('resize', () => { if (state.view === 'note') autosizeItems(); });

function textBody() {
  const n = state.note;
  const ta = el('textarea', {
    class: 'body-input', placeholder: 'Start writing…', value: n.body, 'aria-label': 'Note',
    oninput: () => {
      n.body = ta.value;
      autosize(ta);
      debounced('body', () => call(() => API.updateNote(n.id, { body: n.body })), 700);
    },
  });
  trackEditing(ta);
  state.refs.ta = ta;
  return el('main', { class: 'page text-page' }, ta);
}

// ----- checklists -----
const getMode = (id) => store.get(`sn-mode-${id}`, 'all');
const setMode = (id, m) => store.set(`sn-mode-${id}`, m);
const todoCount = (n) => n.items.filter((i) => !i.checked && i.text).length;
const DEFAULT_TODO = 'To get';
const todoLabel = (n) => n.todo_label || DEFAULT_TODO;

function listBody() {
  const n = state.note;
  const segAll = el('button', { class: 'seg-btn', role: 'tab', onclick: () => switchMode('all') });
  const segTodo = el('button', { class: 'seg-btn', role: 'tab', onclick: () => switchMode('todo') });
  const seg = el('div', { class: 'seg', role: 'tablist' }, segAll, segTodo);

  const ul = el('ul', { class: 'items' });
  const isRequests = n.role === 'requests';
  const add = el('textarea', {
    class: 'add-input', placeholder: isRequests ? 'Add a request or bug' : 'Add item', 'aria-label': 'Add item',
    autocomplete: 'off', enterkeyhint: 'enter', maxlength: 500, rows: 1,
    onkeydown: onAddKey, onpaste: onAddPaste, onblur: onAddBlur, oninput: onAddInput,
  });
  const addRow = el('label', { class: 'add-row' }, icon('plus'), add);

  state.refs = { ...state.refs, ul, segAll, segTodo, add };
  updateList();

  if (window.Sortable) {
    Sortable.create(ul, {
      handle: '.handle',
      animation: 150,
      ghostClass: 'ghost',
      delay: 0,
      onStart: () => { state.dragging = true; },
      onEnd: () => {
        state.dragging = false;
        const ids = [...ul.children].map((li) => li.dataset.id).filter(Boolean);
        const byId = new Map(n.items.map((i) => [i.id, i]));
        n.items = [...ids.map((id) => byId.get(id)), ...n.items.filter((i) => !ids.includes(i.id))];
        const saved = n.items.filter((i) => !i.pending).map((i) => i.id);
        call(() => API.reorderItems(n.id, saved));
      },
    });
  }

  return el('main', { class: 'page list-page' },
    isRequests && el('p', { class: 'hint-line' }, 'Ideas and bugs for this app. Check one off once it’s done. Drag to set priority.'),
    seg, ul, addRow);
}

function switchMode(mode) {
  setMode(state.note.id, mode);
  updateList();
}

// Re-renders the items and counts for the open list, leaving the title and the
// add-item box (and their focus) alone.
function updateList() {
  const n = state.note;
  const { ul, segAll, segTodo } = state.refs;
  if (!ul) return;
  const mode = getMode(n.id);
  const todo = todoCount(n);
  segAll.replaceChildren('All ', el('span', { class: 'count' }, n.items.filter((i) => i.text).length));
  segTodo.replaceChildren(todoLabel(n) + ' ', el('span', { class: 'count' }, todo));
  segAll.setAttribute('aria-selected', String(mode === 'all'));
  segTodo.setAttribute('aria-selected', String(mode === 'todo'));
  ul.classList.toggle('todo-mode', mode === 'todo');

  const visible = mode === 'todo' ? n.items.filter((i) => !i.checked) : n.items;
  const rows = visible.map(itemRow);
  if (!rows.length) {
    rows.push(el('li', { class: 'empty' },
      mode === 'todo' && n.items.length
        ? (n.todo_label ? `Nothing left in “${n.todo_label}”.` : 'Nothing left to get.')
        : 'No items yet. Add one below.'));
  }
  ul.replaceChildren(...rows);
  autosizeItems();
}

function rowInput(id) {
  return state.refs.ul?.querySelector(`li[data-id="${id}"] .item-text`);
}

function itemRow(item) {
  const input = el('textarea', {
    class: 'item-text', value: item.text, 'aria-label': 'Item', autocomplete: 'off',
    enterkeyhint: 'next', maxlength: 500, rows: 1,
    onblur: () => commitText(item, input),
    onkeydown: (e) => onItemKey(e, item, input),
    oninput: () => { // items are one line of text, however it wraps
      if (/[\r\n]/.test(input.value)) input.value = input.value.replace(/[\r\n]+/g, ' ');
      autosize(input);
    },
  });
  trackEditing(input);
  const box = el('button', {
    class: 'check', role: 'checkbox', 'aria-checked': String(item.checked),
    'aria-label': item.checked ? `Uncheck ${item.text}` : `Check ${item.text}`,
    onclick: () => toggle(item, li),
  }, icon('check'));
  const li = el('li', { class: 'item' + (item.checked ? ' done' : ''), dataset: { id: item.id } },
    box, input, el('span', { class: 'handle', 'aria-hidden': 'true' }, icon('grip')));
  return li;
}

function toggle(item, li) {
  const n = state.note;
  item.checked = !item.checked;
  if (!item.pending) call(() => API.updateItem(item.id, { checked: item.checked }));

  if (getMode(n.id) === 'todo' && item.checked) {
    li.classList.add('done', 'leaving');
    toast(n.todo_label ? `Done: ${item.text || 'item'}` : `Got ${item.text || 'it'}`, {
      action: 'Undo',
      onAction: () => {
        item.checked = false;
        call(() => API.updateItem(item.id, { checked: false }));
        updateList();
      },
    });
    setTimeout(updateList, 280);
  } else {
    updateList();
  }
}

function commitText(item, input) {
  const n = state.note;
  if (!n || !n.items.includes(item)) return; // already removed
  const text = input.value.trim();

  if (item.pending) {
    const idx = n.items.indexOf(item);
    if (!text) { n.items.splice(idx, 1); updateList(); return; }
    item.text = text;
    item.pending = false;
    const prev = n.items.slice(0, idx).reverse().find((i) => !i.pending);
    call(() => API.addItems(n.id, [{ id: item.id, text, checked: item.checked }], prev?.id));
    return;
  }
  if (!text) {
    n.items.splice(n.items.indexOf(item), 1);
    call(() => API.deleteItem(item.id));
    updateList();
    return;
  }
  if (text !== item.text) {
    item.text = text;
    call(() => API.updateItem(item.id, { text }));
  }
}

function onItemKey(e, item, input) {
  const n = state.note;
  if (e.isComposing) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    if (!input.value.trim()) { state.refs.add.focus(); return; }
    commitText(item, input);
    // New empty item right after this one, like a notes app.
    const fresh = { id: uid(), text: '', checked: false, pending: true };
    n.items.splice(n.items.indexOf(item) + 1, 0, fresh);
    updateList();
    rowInput(fresh.id)?.focus();
  } else if (e.key === 'Backspace' && input.value === '') {
    e.preventDefault();
    const mode = getMode(n.id);
    const visible = mode === 'todo' ? n.items.filter((i) => !i.checked) : n.items;
    const prev = visible[visible.indexOf(item) - 1];
    n.items.splice(n.items.indexOf(item), 1);
    if (!item.pending) call(() => API.deleteItem(item.id));
    updateList();
    const target = prev ? rowInput(prev.id) : state.refs.add;
    target?.focus();
    if (target?.setSelectionRange) target.setSelectionRange(target.value.length, target.value.length);
  }
}

function addItemsAtEnd(newItems) {
  const n = state.note;
  n.items.push(...newItems);
  updateList();
  call(() => API.addItems(n.id, newItems.map(({ id, text, checked }) => ({ id, text, checked }))));
}

function onAddKey(e) {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  const text = e.target.value.trim();
  if (!text) return;
  e.target.value = '';
  autosize(e.target);
  addItemsAtEnd([{ id: uid(), text, checked: false }]);
  e.target.scrollIntoView({ block: 'nearest' });
}

// A line break typed or dictated into the add box adds the item, like Enter.
function onAddInput(e) {
  const box = e.target;
  if (/[\r\n]/.test(box.value)) {
    const text = box.value.replace(/[\r\n]+/g, ' ').trim();
    box.value = '';
    if (text) addItemsAtEnd([{ id: uid(), text, checked: false }]);
  }
  autosize(box);
}

// Leaving the box with text in it (e.g. the ✓ above the iPhone keyboard,
// which closes the keyboard without pressing Enter) adds the item too.
function onAddBlur(e) {
  const text = e.target.value.trim();
  if (!text || state.view !== 'note' || state.note?.kind !== 'list') return;
  e.target.value = '';
  addItemsAtEnd([{ id: uid(), text, checked: false }]);
}

// Pasting several lines adds one item per line. Understands "- [x] Milk",
// "☑ Milk", "✓ Milk" etc. as already-checked items, so a list copied from
// another notes app comes across with its ticks.
function parseLines(text) {
  return text.split(/\r?\n/).map((line) => {
    const m = line.trim().match(/^(?:[-*•]\s*)?(\[( |x|X)\]|☐|☑|✓|✔|✅)?\s*(.*)$/);
    const mark = m[1] || '';
    return { text: m[3].trim().slice(0, 500), checked: /x|X|☑|✓|✔|✅/.test(mark) };
  }).filter((l) => l.text);
}

function onAddPaste(e) {
  const text = e.clipboardData?.getData('text') || '';
  if (!/\n/.test(text.trim())) return;
  e.preventDefault();
  const lines = parseLines(text);
  if (!lines.length) return;
  addItemsAtEnd(lines.map((l) => ({ id: uid(), ...l })));
  toast(`Added ${lines.length} items`);
}

// ---------- sync ----------
// Called every few seconds by app.js while a notes screen is showing.
export async function pollNotes(force) {
  if (state.view === 'home') {
    const notes = await API.listNotes();
    if (state.view === 'home' && JSON.stringify(notes) !== JSON.stringify(state.notes)) {
      state.notes = notes;
      renderHome();
    }
  } else if (state.view === 'note' && state.note) {
    const id = state.note.id;
    const fresh = await API.getNote(id);
    const stillIdle = !state.editing && !state.dragging && !state.inflight && !pendingSaves.size;
    if (state.view === 'note' && state.note?.id === id && fresh.rev !== state.note.rev && (stillIdle || force)) {
      state.note = fresh;
      applyRemote();
    }
  }
}

function applyRemote() {
  const n = state.note;
  const { title, ta } = state.refs;
  if (title && document.activeElement !== title) title.value = n.title;
  if (n.kind === 'list') updateList();
  else if (ta && document.activeElement !== ta) { ta.value = n.body; autosize(ta); }
}

