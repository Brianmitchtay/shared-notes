// The calendar: tabs per owner (Shared, me, then everyone else), four views
// (day, two days, month, list), the event editor, and the calendars page
// where feeds are subscribed to.
//
// Times: the API gives start/end as UTC ms. Timed events are shown in the
// phone's own time zone; all-day events are dates (UTC midnight to UTC
// midnight, end exclusive) and show on the same dates everywhere.
// Events are fetched a month at a time (a cached window each, for offline).
import { el, icon, uid, store, toast, sheet, ask, field, autosize, COLORS } from './ui.js';
import { state, root, hooks, call, netBadge } from './core.js';

const HOUR_PX = 48;
const MIN_BLOCK_PX = 22;
const LIST_MONTHS = 2; // the list view starts with this many months
// 'week' shows two days at a time and steps through the week in pairs that
// stay inside it: Mon–Tue, Tue–Wed … Sat–Sun, then Mon–Tue of the next week.
const VIEWS = [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['list', 'List']];
const HELP_FEEDS = 'Paste a calendar feed address (it often ends in .ics, or starts with webcal://). '
  + 'Google Calendar: on a computer, open Settings → your calendar → Integrate calendar → “Secret address in iCal format”.';

// The calendar screen's own state. Kept between visits while the app is open.
const cal = {
  calendars: [],
  months: new Map(),   // 'YYYY-MM' -> events in that month's window
  date: startOfDay(new Date()), // the day the view is on
  listMonths: LIST_MONTHS,
  scrollTo: null,      // minutes from midnight to scroll the time grid to
  slide: '',           // 'left' | 'right': animate the next render after a swipe
};

// ---------- dates ----------
const pad = (n) => String(n).padStart(2, '0');
function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, 1);
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const sameDay = (a, b) => dayKey(a) === dayKey(b);
const startOfWeek = (d) => addDays(d, -((d.getDay() + 6) % 7)); // weeks start on Monday
const fromDayKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const timeValue = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
// All-day dates are stored as UTC midnights; on the phone they're local dates.
const utcToLocalDate = (ms) => { const d = new Date(ms); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
const localDateToUtc = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
const evStart = (e) => (e.all_day ? utcToLocalDate(e.start) : new Date(e.start));
const evEnd = (e) => (e.all_day ? utcToLocalDate(e.end) : new Date(e.end));
const minutesOf = (d) => d.getHours() * 60 + d.getMinutes();
const phoneTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; } };

const fmtTime = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtDay = (d) => d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const fmtLongDay = (d) => d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const fmtMonth = (d) => d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
const fmtHour = (h) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });

// ---------- tabs and visible calendars ----------
// The tab is 'shared' or a username. Shared shows every calendar; a person's
// tab shows the calendars they own.
function tabs() {
  const owners = [...new Set(cal.calendars.map((c) => c.owner).filter(Boolean))];
  const me = owners.find((o) => o.toLowerCase() === state.user?.toLowerCase());
  const others = owners.filter((o) => o !== me).sort((a, b) => a.localeCompare(b));
  const name = (owner) => cal.calendars.find((c) => c.owner === owner && c.source === 'local')?.name || owner;
  const shared = cal.calendars.find((c) => !c.owner && c.source === 'local');
  return [
    { id: 'shared', label: shared?.name || 'Shared' },
    ...(me ? [{ id: me, label: name(me) }] : []),
    ...others.map((o) => ({ id: o, label: name(o) })),
  ];
}
function currentTab() {
  const t = store.get('sn-cal-tab', 'shared');
  return tabs().some((x) => x.id === t) ? t : 'shared';
}
function currentView() {
  const v = store.get('sn-cal-view');
  if (v === '2day') return 'week'; // its earlier name
  return VIEWS.some(([x]) => x === v) ? v : 'week';
}
// The first of the two days the week view shows for `d`: Sunday pairs with Saturday.
const pairStart = (d) => (d.getDay() === 0 ? addDays(d, -1) : d);
const calendarById = (id) => cal.calendars.find((c) => c.id === id);
function visibleCalendarIds() {
  const tab = currentTab();
  return new Set(cal.calendars.filter((c) => tab === 'shared' || c.owner === tab).map((c) => c.id));
}
// Where a new event goes: the local calendar of the tab being viewed.
function defaultCalendarId() {
  const tab = currentTab();
  const local = cal.calendars.filter((c) => c.source === 'local');
  return (local.find((c) => (tab === 'shared' ? !c.owner : c.owner === tab)) || local[0])?.id;
}

// ---------- data ----------
function monthsFor(from, to) { // month keys covering the dates [from, to)
  const keys = [];
  for (let m = new Date(from.getFullYear(), from.getMonth(), 1); m < to; m = addMonths(m, 1)) keys.push(monthKey(m));
  return keys;
}
async function loadMonth(key) {
  const [y, m] = key.split('-').map(Number);
  const from = dayKey(new Date(y, m - 1, 1));
  const to = dayKey(new Date(y, m, 1));
  cal.months.set(key, await API.listEvents(from, to));
}
// Loads whatever months the dates [from, to) need. `fresh` reloads ones already loaded.
async function ensureRange(from, to, fresh = false) {
  const keys = monthsFor(from, to).filter((k) => fresh || !cal.months.has(k));
  await Promise.all(keys.map(loadMonth));
}
// Events (de-duplicated across months) overlapping [from, to), visible on this tab.
function eventsBetween(from, to) {
  const ids = visibleCalendarIds();
  const seen = new Map();
  for (const key of monthsFor(from, to)) {
    for (const e of cal.months.get(key) || []) {
      if (!ids.has(e.calendar_id) || seen.has(e.id)) continue;
      const s = evStart(e);
      const en = evEnd(e);
      if (s < to && (en > from || (+en === +s && s >= from))) seen.set(e.id, e);
    }
  }
  return [...seen.values()].sort((a, b) => b.all_day - a.all_day || a.start - b.start || a.title.localeCompare(b.title));
}
const eventsOn = (day) => eventsBetween(day, addDays(day, 1));

function visibleRange(view = currentView()) {
  const d = cal.date;
  if (view === 'day') return [d, addDays(d, 1)];
  if (view === 'week') return [pairStart(d), addDays(pairStart(d), 2)];
  if (view === 'month') {
    const first = new Date(d.getFullYear(), d.getMonth(), 1);
    const start = startOfWeek(first);
    return [start, addDays(start, 42)];
  }
  return [d, addMonths(d, cal.listMonths)];
}

// ---------- screen ----------
export async function openCalendar() {
  state.view = 'calendar';
  state.refs = {};
  if (location.hash.startsWith('#/cal/calendars')) return openCalendarsPage();
  if (!cal.calendars.length) root.replaceChildren(el('main', { class: 'page' }, el('p', { class: 'empty' }, 'Loading…')));
  else render();
  try {
    cal.calendars = await API.listCalendars();
    const [from, to] = visibleRange();
    await ensureRange(from, to, true);
    if (state.view === 'calendar' && !location.hash.startsWith('#/cal/calendars')) render();
    // Next month too, so it's there offline and swiping on is instant.
    ensureRange(to, addMonths(to, 1)).catch(() => {});
  } catch (e) {
    if (e.status === 401) { state.user = null; hooks.route(); return; }
    if (!cal.calendars.length) {
      root.replaceChildren(el('header', { class: 'bar' }, calBackButton('#/')),
        el('main', { class: 'page' }, el('p', { class: 'empty' }, e.offline ? "You're offline, and the calendar isn't saved on this device yet." : "Couldn't load the calendar.")));
    }
  }
}

// Called every few seconds by app.js while the calendar is showing.
export async function pollCalendar() {
  if (location.hash.startsWith('#/cal/calendars')) {
    const cals = await API.listCalendars();
    if (JSON.stringify(cals) !== JSON.stringify(cal.calendars)) { cal.calendars = cals; openCalendarsPage(); }
    return;
  }
  if (document.querySelector('.sheet-backdrop')) return; // don't redraw under an open editor
  const before = JSON.stringify([cal.calendars, [...cal.months]]);
  cal.calendars = await API.listCalendars();
  const [from, to] = visibleRange();
  await ensureRange(from, to, true);
  if (state.view === 'calendar' && JSON.stringify([cal.calendars, [...cal.months]]) !== before) render({ keepScroll: true });
}

const calBackButton = (href) => el('a', { class: 'icon-btn', href, 'aria-label': 'Back' }, icon('back'));

function render({ keepScroll = false } = {}) {
  const view = currentView();
  const tab = currentTab();
  const scroller = document.querySelector('.cal-body');
  const scrollTop = keepScroll && scroller ? scroller.scrollTop : null;

  const title = view === 'list' ? 'Upcoming' : fmtMonth(cal.date);
  const header = el('header', { class: 'bar' },
    calBackButton('#/'),
    el('h1', { class: 'bar-title cal-title' }, title),
    netBadge(),
    view !== 'list' && el('button', { class: 'icon-btn', 'aria-label': 'Previous', onclick: () => step(-1) }, icon('left')),
    view !== 'list' && el('button', { class: 'icon-btn', 'aria-label': 'Next', onclick: () => step(1) }, icon('right')),
    el('button', { class: 'today-btn', onclick: goToday }, 'Today'),
    el('button', { class: 'icon-btn', 'aria-label': 'Calendar options', onclick: calendarMenu }, icon('more')));

  const tabBar = el('nav', { class: 'chips cal-tabs', 'aria-label': 'Whose calendar' },
    tabs().map((t) => el('button', {
      class: 'chip', 'aria-pressed': String(t.id === tab),
      onclick: () => { store.set('sn-cal-tab', t.id); render(); },
    }, t.label)));
  const seg = el('div', { class: 'seg seg-4', role: 'tablist' },
    VIEWS.map(([v, label]) => el('button', {
      class: 'seg-btn', role: 'tab', 'aria-selected': String(v === view),
      onclick: () => switchView(v),
    }, label)));

  const body = view === 'month' ? monthView() : view === 'list' ? listView() : timeView(view);
  const main = el('main', { class: 'cal-body' + (cal.slide ? ` slide-${cal.slide}` : '') }, body);
  cal.slide = '';
  addSwipe(main, view);

  root.replaceChildren(el('div', { class: 'cal-page' }, header, el('div', { class: 'cal-controls' }, tabBar, seg), main),
    el('button', { class: 'fab', 'aria-label': 'New event', onclick: () => newEvent() }, icon('plus')));

  if (scrollTop != null) main.scrollTop = scrollTop;
  else if (view === 'day' || view === 'week') {
    const now = new Date();
    const [from, to] = visibleRange(view);
    const showsToday = now >= from && now < to;
    const minutes = cal.scrollTo ?? (showsToday ? Math.max(0, minutesOf(now) - 90) : 7 * 60);
    const grid = main.querySelector('.tgrid');
    if (grid) main.scrollTop = grid.offsetTop + (minutes / 60) * HOUR_PX - 8;
    cal.scrollTo = null;
  }
}

async function switchView(v) {
  store.set('sn-cal-view', v);
  if (v === 'list') { cal.date = startOfDay(new Date()); cal.listMonths = LIST_MONTHS; }
  if (v === 'week') cal.date = pairStart(cal.date);
  await refreshRange();
}

async function refreshRange() {
  render();
  const [from, to] = visibleRange();
  try { await ensureRange(from, to); } catch { /* offline with nothing saved: the view shows what it has */ }
  if (state.view === 'calendar') render();
}

function step(dir) {
  const view = currentView();
  if (view === 'month') cal.date = addMonths(cal.date, dir);
  else if (view === 'week') {
    // Pairs never start on a Sunday: skip from Sat–Sun to Mon–Tue and back.
    let next = addDays(pairStart(cal.date), dir);
    if (next.getDay() === 0) next = addDays(next, dir);
    cal.date = next;
  } else cal.date = addDays(cal.date, dir);
  cal.slide = dir > 0 ? 'left' : 'right';
  refreshRange();
}

function goToday() {
  const today = startOfDay(new Date());
  cal.date = currentView() === 'week' ? pairStart(today) : today;
  cal.selected = today;
  refreshRange();
}

// Swipe left/right to move on or back: a day (or the next pair of days in the
// week view), or a month in month view. Works with a finger on a phone and
// with a two-finger swipe on a laptop touchpad (horizontal wheel events).
// The touchpad state lives outside the node: the view is redrawn after a step,
// and the rest of the same swipe (its momentum) mustn't count as another one.
const wheel = { acc: 0, locked: false, idle: null };
function addSwipe(node, view) {
  if (view === 'list') return;
  node.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return; // scrolling up and down: leave it alone
    e.preventDefault(); // and don't let the browser treat it as "back"
    clearTimeout(wheel.idle);
    wheel.idle = setTimeout(() => { wheel.acc = 0; wheel.locked = false; }, 300);
    if (wheel.locked) return;
    wheel.acc += e.deltaX;
    if (Math.abs(wheel.acc) > 50) {
      wheel.locked = true;
      step(wheel.acc > 0 ? 1 : -1);
    }
  }, { passive: false });
  let x0 = null, y0 = 0, t0 = 0;
  node.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now();
  }, { passive: true });
  node.addEventListener('touchend', (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0;
    const dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy) && Date.now() - t0 < 800) step(dx < 0 ? 1 : -1);
  });
}

// ---------- day and week views ----------
function timeView(view) {
  const [first] = visibleRange(view);
  const days = view === 'day' ? 1 : 2;
  const dates = Array.from({ length: days }, (_, i) => addDays(first, i));
  const today = new Date();

  // Week view: a dot per day of the week, the two on screen highlighted.
  // Tapping a day shows it (with the day after, or Saturday for Sunday).
  const weekStart = startOfWeek(first);
  const strip = view === 'week' && el('div', { class: 'wstrip', 'aria-label': 'Days of the week' },
    Array.from({ length: 7 }, (_, i) => {
      const d = addDays(weekStart, i);
      const on = dates.findIndex((x) => sameDay(x, d));
      return el('button', {
        class: 'wday' + (on >= 0 ? ' on' : '') + (on === 0 ? ' first' : '') + (on === days - 1 ? ' last' : '')
          + (sameDay(d, today) ? ' today' : ''),
        'aria-label': fmtLongDay(d), 'aria-pressed': String(on >= 0),
        onclick: () => {
          if (on >= 0) return;
          cal.slide = d > first ? 'left' : 'right';
          cal.date = pairStart(d);
          refreshRange();
        },
      }, el('span', { class: 'wday-letter' }, d.toLocaleDateString(undefined, { weekday: 'narrow' })), el('span', { class: 'wday-dot' }));
    }));

  const heads = el('div', { class: 'tday-heads' }, el('div', { class: 'tgutter' }),
    dates.map((d) => el('button', {
      class: 'tday-head' + (sameDay(d, today) ? ' today' : ''),
      onclick: () => { cal.date = d; store.set('sn-cal-view', 'day'); refreshRange(); },
    }, el('span', { class: 'tday-dow' }, d.toLocaleDateString(undefined, { weekday: 'short' })),
      el('span', { class: 'tday-num' }, d.getDate()))));

  // All-day events (and anything that runs across midnight) sit above the grid.
  const allDay = el('div', { class: 'tallday' }, el('div', { class: 'tgutter tallday-label' }, 'all-day'),
    dates.map((d) => el('div', { class: 'tallday-col' },
      eventsOn(d).filter((e) => e.all_day).map((e) => eventChip(e)))));

  const hours = el('div', { class: 'tgutter thours' },
    Array.from({ length: 23 }, (_, i) => {
      const label = el('div', { class: 'thour' }, fmtHour(i + 1));
      label.style.top = `${(i + 1) * HOUR_PX}px`;
      return label;
    }));
  const cols = dates.map((d) => {
    const col = el('div', { class: 'tcol', onclick: (e) => {
      if (e.target !== col) return;
      const minutes = Math.floor(e.offsetY / HOUR_PX * 2) * 30; // the half hour that was tapped
      newEvent({ day: d, minutes });
    } });
    for (const it of layoutDay(eventsOn(d).filter((e) => !e.all_day), d)) {
      const top = (it.startMin / 60) * HOUR_PX;
      const height = Math.max(MIN_BLOCK_PX, ((it.endMin - it.startMin) / 60) * HOUR_PX - 2);
      const block = eventBlock(it.e, height);
      block.style.top = `${top}px`;
      block.style.height = `${height}px`;
      block.style.left = `calc(${(100 * it.col) / it.cols}% + 1px)`;
      block.style.width = `calc(${100 / it.cols}% - 3px)`;
      col.append(block);
    }
    if (sameDay(d, today)) {
      const line = el('div', { class: 'tnow' });
      line.style.top = `${(minutesOf(today) / 60) * HOUR_PX}px`;
      col.append(line);
    }
    return col;
  });
  const grid = el('div', { class: 'tgrid' }, hours, ...cols);
  grid.style.height = `${24 * HOUR_PX}px`;
  return el('div', { class: `tview days-${days}` }, el('div', { class: 'tsticky' }, strip, heads, allDay), grid);
}

// Places a day's timed events side by side where they overlap. Positions use
// clock minutes, so days with a daylight-saving change still line up.
function layoutDay(events, day) {
  const dayStart = day.getTime();
  const dayEnd = addDays(day, 1).getTime();
  const items = events.map((e) => {
    const startMin = e.start <= dayStart ? 0 : minutesOf(new Date(e.start));
    const endMin = e.end >= dayEnd ? 24 * 60 : Math.max(minutesOf(new Date(e.end)), startMin + 15);
    return { e, startMin, endMin: Math.min(endMin, 24 * 60) };
  }).sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);

  const out = [];
  let group = [];
  let groupEnd = -1;
  const flush = () => {
    const colEnds = [];
    for (const it of group) {
      let c = colEnds.findIndex((end) => end <= it.startMin);
      if (c < 0) { c = colEnds.length; colEnds.push(0); }
      colEnds[c] = it.endMin;
      it.col = c;
    }
    for (const it of group) it.cols = colEnds.length;
    out.push(...group);
    group = [];
  };
  for (const it of items) {
    if (group.length && it.startMin >= groupEnd) { flush(); groupEnd = -1; }
    group.push(it);
    groupEnd = Math.max(groupEnd, it.endMin);
  }
  if (group.length) flush();
  return out;
}

function colorClass(e) {
  const c = calendarById(e.calendar_id)?.color;
  return c ? ` c-${c}` : '';
}

function eventBlock(e, height) {
  const s = new Date(e.start);
  return el('button', { class: 'tevent' + colorClass(e) + (height < 40 ? ' short' : ''), onclick: () => openEvent(e) },
    el('span', { class: 'tevent-title' }, e.title || '(No title)'),
    el('span', { class: 'tevent-time' }, fmtTime(s) + (e.location && height >= 56 ? ` · ${e.location}` : '')));
}

function eventChip(e) {
  return el('button', { class: 'echip' + colorClass(e), onclick: () => openEvent(e) }, e.title || '(No title)');
}

// ---------- month view ----------
function monthView() {
  const d = cal.date;
  const first = new Date(d.getFullYear(), d.getMonth(), 1);
  const start = startOfWeek(first);
  const today = new Date();
  if (!cal.selected || cal.selected.getMonth() !== d.getMonth() || cal.selected.getFullYear() !== d.getFullYear()) {
    const todayInMonth = today.getMonth() === d.getMonth() && today.getFullYear() === d.getFullYear();
    cal.selected = todayInMonth ? startOfDay(today) : first;
  }
  const weeks = Math.ceil(((first.getDay() + 6) % 7 + new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()) / 7);

  const dow = el('div', { class: 'mdow' },
    Array.from({ length: 7 }, (_, i) => el('span', {}, addDays(start, i).toLocaleDateString(undefined, { weekday: 'narrow' }))));
  const grid = el('div', { class: 'mgrid' });
  for (let i = 0; i < weeks * 7; i++) {
    const day = addDays(start, i);
    const evs = eventsOn(day);
    const cell = el('button', {
      class: 'mday' + (day.getMonth() !== d.getMonth() ? ' other' : '') + (sameDay(day, today) ? ' today' : '')
        + (sameDay(day, cal.selected) ? ' selected' : ''),
      'aria-label': `${fmtLongDay(day)}, ${evs.length} event${evs.length === 1 ? '' : 's'}`,
      onclick: () => {
        if (sameDay(day, cal.selected)) { cal.date = day; store.set('sn-cal-view', 'day'); refreshRange(); return; }
        cal.selected = day;
        if (day.getMonth() !== d.getMonth()) { cal.date = new Date(day.getFullYear(), day.getMonth(), 1); refreshRange(); } else render();
      },
    }, el('span', { class: 'mnum' }, day.getDate()),
      el('span', { class: 'mdots' }, evs.slice(0, 3).map((e) => el('span', { class: 'mdot' + colorClass(e) })),
        evs.length > 3 && el('span', { class: 'mmore' }, '+')));
    grid.append(cell);
  }
  const dayEvents = eventsOn(cal.selected);
  return el('div', { class: 'mview' }, dow, grid,
    el('div', { class: 'mday-list' },
      el('h2', { class: 'list-day' }, fmtLongDay(cal.selected)),
      dayEvents.length ? dayEvents.map((e) => eventRow(e, cal.selected)) : el('p', { class: 'empty small' }, 'Nothing on. Tap + to add something.'),
      el('p', { class: 'hint-line center' }, 'Tap a selected day again to open it.')));
}

// ---------- list view ----------
function listView() {
  const [from, to] = visibleRange('list');
  const wrap = el('div', { class: 'lview' });
  let any = false;
  for (let day = from; day < to; day = addDays(day, 1)) {
    const evs = eventsOn(day);
    if (!evs.length) continue;
    any = true;
    wrap.append(el('h2', { class: 'list-day' + (sameDay(day, new Date()) ? ' today' : '') }, fmtLongDay(day)),
      ...evs.map((e) => eventRow(e, day)));
  }
  if (!any) wrap.append(el('p', { class: 'empty' }, `Nothing in the next ${cal.listMonths} months.`));
  wrap.append(el('button', { class: 'more-btn', onclick: async () => { cal.listMonths += 2; await refreshRange(); } }, 'Show more'));
  return wrap;
}

// One event in a list, as it falls on `day`.
function eventRow(e, day) {
  const s = evStart(e);
  const en = evEnd(e);
  let when;
  if (e.all_day) when = 'All day';
  else if (s >= day && en <= addDays(day, 1)) when = [fmtTime(s), fmtTime(en)];
  else if (s >= day) when = [fmtTime(s), 'onwards'];
  else if (en <= addDays(day, 1)) when = ['until', fmtTime(en)];
  else when = 'All day';
  const owner = calendarById(e.calendar_id);
  return el('button', { class: 'erow' + colorClass(e), onclick: () => openEvent(e) },
    el('span', { class: 'erow-when' }, Array.isArray(when) ? when.map((w) => el('span', {}, w)) : when),
    el('span', { class: 'erow-bar' }),
    el('span', { class: 'erow-main' },
      el('span', { class: 'erow-title' }, e.title || '(No title)'),
      el('span', { class: 'erow-sub' }, [e.location, currentTab() === 'shared' ? owner?.name : null].filter(Boolean).join(' · '))));
}

// ---------- event details and editor ----------
function openEvent(e) {
  if (e.readonly) return showEvent(e);
  editEvent(e);
}

function whenText(e) {
  const s = evStart(e);
  const en = evEnd(e);
  if (e.all_day) {
    const last = addDays(en, -1);
    return sameDay(s, last) ? `${fmtLongDay(s)} · all day` : `${fmtDay(s)} – ${fmtDay(last)} · all day`;
  }
  return sameDay(s, en) || +en === +s
    ? `${fmtLongDay(s)} · ${fmtTime(s)} – ${fmtTime(en)}`
    : `${fmtDay(s)} ${fmtTime(s)} – ${fmtDay(en)} ${fmtTime(en)}`;
}

// Plain text with web addresses turned into links (http and https only).
function linkify(text) {
  return text.split(/(https?:\/\/[^\s<>"]+)/g).map((part, i) => (i % 2
    ? el('a', { href: part, target: '_blank', rel: 'noopener noreferrer' }, part)
    : part));
}

// Read-only details, for events from a subscribed calendar.
function showEvent(e) {
  const c = calendarById(e.calendar_id);
  sheet(null, [{ node: el('div', { class: 'sheet-panel event-details' + colorClass(e) },
    el('h2', { class: 'event-title' }, e.title || '(No title)'),
    el('p', { class: 'event-when' }, whenText(e)),
    e.location && el('p', { class: 'event-loc' }, e.location),
    e.notes && el('p', { class: 'event-notes' }, linkify(e.notes)),
    el('p', { class: 'event-cal' }, el('span', { class: 'cal-dot' + (c?.color ? ` c-${c.color}` : '') }), c?.name || 'Calendar',
      el('span', { class: 'muted' }, ' · from a subscribed calendar, so it can’t be changed here'))) }]);
}

function newEvent({ day, minutes } = {}) {
  // Today if it's on screen, else the (first) day being viewed.
  const view = currentView();
  const [from, to] = visibleRange(view);
  const today = startOfDay(new Date());
  const base = day || (view === 'month' ? cal.selected : today >= from && today < to ? today : from) || today;
  let startMin = minutes;
  if (startMin == null) {
    const now = new Date();
    startMin = sameDay(base, now) ? Math.min(23 * 60, (now.getHours() + 1) * 60) : 9 * 60;
  }
  const start = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, startMin);
  editEvent(null, { start, end: new Date(start.getTime() + 3600_000) });
}

function editEvent(ev, defaults = {}) {
  const isNew = !ev;
  const locals = cal.calendars.filter((c) => c.source === 'local');
  let calendarId = ev?.calendar_id || defaultCalendarId();
  let allDay = ev ? ev.all_day : false;
  let s = ev ? evStart(ev) : defaults.start;
  let en = ev ? (ev.all_day ? addDays(evEnd(ev), -1) : evEnd(ev)) : defaults.end;

  const title = el('input', { class: 'sheet-input', value: ev?.title || '', placeholder: 'Title', maxlength: 200, 'aria-label': 'Title', autocomplete: 'off', enterkeyhint: 'done' });
  const allDayBox = el('input', { type: 'checkbox', role: 'switch', class: 'switch', 'aria-label': 'All day' });
  allDayBox.checked = allDay;
  const sDate = el('input', { type: 'date', class: 'sheet-input', value: dayKey(s), 'aria-label': 'Start date', required: true });
  const sTime = el('input', { type: 'time', class: 'sheet-input', value: timeValue(s), 'aria-label': 'Start time', step: 300 });
  const eDate = el('input', { type: 'date', class: 'sheet-input', value: dayKey(en), 'aria-label': 'End date', required: true });
  const eTime = el('input', { type: 'time', class: 'sheet-input', value: timeValue(en), 'aria-label': 'End time', step: 300 });
  const location = el('input', { class: 'sheet-input', value: ev?.location || '', placeholder: 'Location', maxlength: 200, 'aria-label': 'Location', autocomplete: 'off' });
  const notes = el('textarea', { class: 'sheet-input notes-input', placeholder: 'Notes', rows: 3, maxlength: 5000, 'aria-label': 'Notes', oninput: () => autosize(notes) });
  notes.value = ev?.notes || '';
  const msg = el('p', { class: 'error', role: 'alert' });

  const read = (dateInput, timeInput) => {
    if (!dateInput.value) return null;
    const d = fromDayKey(dateInput.value);
    if (allDayBox.checked) return d;
    const [h, m] = (timeInput.value || '00:00').split(':').map(Number);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m);
  };
  // Moving the start keeps the length, like most calendar apps.
  let length = en - s;
  const startChanged = () => {
    const ns = read(sDate, sTime);
    if (!ns) return;
    const ne = new Date(ns.getTime() + Math.max(0, length));
    eDate.value = dayKey(ne);
    if (!allDayBox.checked) eTime.value = timeValue(ne);
  };
  const endChanged = () => { const a = read(sDate, sTime); const b = read(eDate, eTime); if (a && b) length = b - a; };
  sDate.addEventListener('change', startChanged);
  sTime.addEventListener('change', startChanged);
  eDate.addEventListener('change', endChanged);
  eTime.addEventListener('change', endChanged);
  const times = [sTime, eTime];
  const showTimes = () => times.forEach((t) => { t.hidden = allDayBox.checked; });
  allDayBox.addEventListener('change', () => { showTimes(); endChanged(); });
  showTimes();

  const calPicker = el('div', { class: 'tag-picker' });
  const drawCals = () => calPicker.replaceChildren(...locals.map((c) => el('button', {
    class: `chip cal-chip c-${c.color || 'green'}`, type: 'button', 'aria-pressed': String(c.id === calendarId),
    onclick: () => { calendarId = c.id; drawCals(); },
  }, el('span', { class: 'dot' }), c.name)));
  drawCals();

  const save = async () => {
    msg.textContent = '';
    const a = read(sDate, sTime);
    const b = read(eDate, eTime);
    if (!a || !b) { msg.textContent = 'Pick the dates.'; return; }
    const body = {
      calendar_id: calendarId,
      title: title.value.trim(),
      location: location.value.trim(),
      notes: notes.value.trim(),
      all_day: allDayBox.checked,
    };
    if (body.all_day) {
      body.start = localDateToUtc(a);
      body.end = localDateToUtc(addDays(b, 1));
      body.tz = null;
    } else {
      body.start = a.getTime();
      body.end = b.getTime();
      body.tz = phoneTz();
    }
    if (!body.title) { msg.textContent = 'Give it a title.'; title.focus(); return; }
    if (body.end < body.start || (body.all_day && body.end <= body.start)) { msg.textContent = 'The end is before the start.'; return; }
    close();
    const ok = await call(() => (isNew ? API.createEvent({ id: uid(), ...body }) : API.updateEvent(ev.id, body)));
    if (!ok) return;
    if (!isNew && !body.all_day && !ev.all_day) cal.scrollTo = Math.max(0, minutesOf(a) - 60);
    await reloadVisible();
  };

  const remove = async () => {
    if (!(await ask(`Delete “${ev.title || 'this event'}” for both of you?`, 'Delete event', true))) return;
    close();
    await call(() => API.deleteEvent(ev.id));
    await reloadVisible();
  };

  const form = el('div', { class: 'sheet-panel event-form' },
    title,
    el('label', { class: 'switch-row' }, el('span', {}, 'All day'), allDayBox),
    field('Starts', el('div', { class: 'dt-row' }, sDate, sTime)),
    field('Ends', el('div', { class: 'dt-row' }, eDate, eTime)),
    field('Calendar', calPicker),
    location, notes, msg,
    el('button', { class: 'sheet-btn primary-btn', type: 'button', onclick: save }, isNew ? 'Add event' : 'Save'),
    !isNew && el('button', { class: 'sheet-btn danger', type: 'button', onclick: remove }, 'Delete event'));
  const close = sheet(isNew ? 'New event' : 'Edit event', [{ node: form }]);
  autosize(notes);
  if (isNew) title.focus();
}

async function reloadVisible() {
  const [from, to] = visibleRange();
  try { await ensureRange(from, to, true); } catch { /* offline: the cached copy already has the change */ }
  if (state.view === 'calendar') render({ keepScroll: cal.scrollTo == null });
}

// ---------- menu and the calendars page ----------
function calendarMenu() {
  sheet('Calendar', [
    { label: 'Calendars & subscriptions', run: () => { location.hash = '#/cal/calendars'; } },
  ]);
}

function syncedAgo(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

async function openCalendarsPage() {
  state.view = 'calendar';
  const draw = () => {
    const groups = [{ title: 'Shared', cals: cal.calendars.filter((c) => !c.owner) },
      ...tabs().filter((t) => t.id !== 'shared').map((t) => ({ title: t.label, cals: cal.calendars.filter((c) => c.owner === t.id) }))];
    root.replaceChildren(
      el('header', { class: 'bar' }, calBackButton('#/cal'), el('h1', { class: 'bar-title cal-title' }, 'Calendars'), netBadge()),
      el('main', { class: 'page' },
        groups.map((g) => el('section', { class: 'cal-group' },
          el('h2', { class: 'list-day' }, g.title),
          g.cals.map((c) => el('button', { class: 'cal-row', onclick: () => editCalendar(c) },
            el('span', { class: 'cal-dot' + (c.color ? ` c-${c.color}` : '') }),
            el('span', { class: 'cal-row-main' },
              el('span', { class: 'cal-row-name' }, c.name),
              el('span', { class: 'cal-row-sub' + (c.sync_error ? ' error-text' : '') },
                c.source === 'local' ? 'Events you add here'
                  : c.sync_error ? `Couldn't sync: ${c.sync_error}`
                  : `${c.url_hint || 'Feed'} · synced ${c.synced_at ? syncedAgo(c.synced_at) : 'never'}`)))))),
        el('button', { class: 'sheet-btn primary-btn wide', onclick: subscribe }, 'Subscribe to a calendar'),
        el('p', { class: 'hint-line' }, 'Subscribed calendars are read-only here and refresh about every 30 minutes. '
          + 'Anyone signed in can see every calendar.')));
  };
  draw();
  try { cal.calendars = await API.listCalendars(); if (location.hash.startsWith('#/cal/calendars')) draw(); } catch { /* keep what we have */ }
}

function editCalendar(c) {
  let color = c.color;
  const name = el('input', { class: 'sheet-input', value: c.name, maxlength: 60, 'aria-label': 'Name', autocomplete: 'off' });
  const swatches = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Color' });
  const draw = () => swatches.replaceChildren(...COLORS.map((x) => el('button', {
    class: `swatch c-${x}`, type: 'button', role: 'radio', 'aria-checked': String(color === x), 'aria-label': x,
    onclick: () => { color = x; draw(); },
  }, color === x && icon('check'))));
  draw();
  const actions = [
    { node: el('div', { class: 'sheet-panel' }, field('Name', name), field('Color', swatches)) },
    { label: 'Save', primary: true, run: () => {
      const patch = {};
      if (name.value.trim() && name.value.trim() !== c.name) patch.name = name.value.trim();
      if (color !== c.color) patch.color = color;
      if (!Object.keys(patch).length) return;
      Object.assign(c, patch);
      openCalendarsPage();
      call(() => API.updateCalendar(c.id, patch));
    } },
  ];
  if (c.source === 'ics') {
    actions.push({ label: 'Refresh now', run: async () => {
      try { Object.assign(c, await API.refreshCalendar(c.id)); toast(c.sync_error ? `Couldn't sync: ${c.sync_error}` : 'Refreshed'); }
      catch (e) { toast(e.offline ? "You're offline." : `Couldn't sync: ${e.message}`); }
      cal.months.clear();
      openCalendarsPage();
    } });
    actions.push({ label: 'Remove subscription', danger: true, run: async () => {
      if (!(await ask(`Remove “${c.name}” for both of you? Its events disappear from Familia (not from where they came from).`, 'Remove', true))) return;
      await call(() => API.deleteCalendar(c.id));
      cal.calendars = cal.calendars.filter((x) => x.id !== c.id);
      cal.months.clear();
      openCalendarsPage();
    } });
  }
  sheet(c.name, actions);
}

function subscribe() {
  let owner = 'me';
  let color = 'teal';
  const url = el('input', { class: 'sheet-input', placeholder: 'https://… or webcal://…', 'aria-label': 'Calendar address', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', inputmode: 'url' });
  const name = el('input', { class: 'sheet-input', placeholder: 'Name (optional)', maxlength: 60, 'aria-label': 'Name', autocomplete: 'off' });
  const ownerPicker = el('div', { class: 'tag-picker' });
  const myName = tabs().find((t) => t.id.toLowerCase() === state.user?.toLowerCase())?.label || 'Me';
  const drawOwner = () => ownerPicker.replaceChildren(...[['me', myName], ['shared', 'Shared']].map(([v, label]) => el('button', {
    class: 'chip', type: 'button', 'aria-pressed': String(owner === v), onclick: () => { owner = v; drawOwner(); },
  }, label)));
  drawOwner();
  const swatches = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Color' });
  const drawSw = () => swatches.replaceChildren(...COLORS.map((x) => el('button', {
    class: `swatch c-${x}`, type: 'button', role: 'radio', 'aria-checked': String(color === x), 'aria-label': x,
    onclick: () => { color = x; drawSw(); },
  }, color === x && icon('check'))));
  drawSw();
  const msg = el('p', { class: 'error', role: 'alert' });
  const btn = el('button', { class: 'sheet-btn primary-btn', type: 'button', onclick: async () => {
    msg.textContent = '';
    if (!url.value.trim()) { msg.textContent = 'Paste the calendar’s address.'; return; }
    btn.disabled = true;
    btn.textContent = 'Adding…';
    try {
      const c = await API.addCalendar({ url: url.value.trim(), name: name.value.trim() || undefined, owner, color });
      close();
      toast(`Added “${c.name}” (${c.event_count} event${c.event_count === 1 ? '' : 's'})`);
      cal.months.clear();
      openCalendarsPage();
    } catch (e) {
      msg.textContent = e.offline ? "You're offline. Subscribing needs a connection." : e.message;
      btn.disabled = false;
      btn.textContent = 'Subscribe';
    }
  } }, 'Subscribe');
  const close = sheet('Subscribe to a calendar', [{ node: el('div', { class: 'sheet-panel' },
    el('p', { class: 'hint-line' }, HELP_FEEDS),
    field('Address', url), field('Name', name), field('Belongs to', ownerPicker), field('Color', swatches),
    msg, btn) }]);
  url.focus();
}
