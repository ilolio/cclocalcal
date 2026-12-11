'use strict';

const STORAGE_KEY = 'cclocalcal';

const COLORS = [
  { id: 'blue', name: '青', hex: '#3b6fd4' },
  { id: 'teal', name: '青緑', hex: '#14917f' },
  { id: 'green', name: '緑', hex: '#4b9a3c' },
  { id: 'amber', name: '橙', hex: '#d3860f' },
  { id: 'red', name: '赤', hex: '#d0453a' },
  { id: 'purple', name: '紫', hex: '#7a55c7' },
  { id: 'gray', name: '灰', hex: '#6b7280' },
];
const COLOR_HEX = Object.fromEntries(COLORS.map(c => [c.id, c.hex]));
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const HOUR_HEIGHTS = ['auto', 24, 32, 40, 48, 64, 80];
const SNAPS = [5, 10, 15, 30];
const DURATIONS = [15, 30, 45, 60, 90, 120];
const MIN_AUTO_HOUR_H = 24;
const DRAG_THRESHOLD = 4;
const DBLCLICK_MS = 400;
const UNDO_LIMIT = 200;
const AUTOSCROLL_EDGE = 32;

const DEFAULT_SETTINGS = Object.freeze({
  dayStart: 8,
  dayEnd: 20,
  hourHeight: 'auto',
  snap: 15,
  defaultDuration: 60,
  showWeekend: true,
  view: 'day',
  leftPanel: true,
  rightPanel: true,
});

let data = { events: [], tasks: [], settings: { ...DEFAULT_SETTINGS } };

const ui = {
  date: todayStr(),
  miniMonth: todayStr().slice(0, 7),
  selectedId: null,
  detailId: null,
  newId: null,
  newUndoDepth: 0,
  lastColor: 'blue',
  hourH: 48,
  drag: null,
  preview: null,
  lastClick: null,
  undo: [],
  redo: [],
  coalesceKey: null,
  storageError: null,
  toastTimer: null,
};

const $ = id => document.getElementById(id);
const S = () => data.settings;

/* ================= utilities ================= */

function pad(n) { return String(n).padStart(2, '0'); }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function toDateStr(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseDate(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function addDays(s, n) { const d = parseDate(s); d.setDate(d.getDate() + n); return toDateStr(d); }
function todayStr() { return toDateStr(new Date()); }
function nowMin() { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
function weekday(s) { return parseDate(s).getDay(); }
function weekStart(s) { return addDays(s, -((weekday(s) + 6) % 7)); }

function fmtMin(m) { return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; }
function fmtRange(a, b) { return `${fmtMin(a)}–${fmtMin(b)}`; }
function fmtDur(m) {
  const h = Math.floor(m / 60), mm = m % 60;
  if (!h) return `${mm}m`;
  return mm ? `${h}h${mm}m` : `${h}h`;
}
function fmtDurToken(m) { return m % 60 === 0 ? `${m / 60}h` : `${m}m`; }
function fmtDateShort(s) { const d = parseDate(s); return `${d.getMonth() + 1}/${d.getDate()} (${WD[d.getDay()]})`; }
function fmtDateLong(s) { const d = parseDate(s); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 (${WD[d.getDay()]})`; }

function toHalfWidth(s) {
  return s.replace(/[０-９：．]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}

// Accepts "9", "930", "0930", "9:30", "24:00" and full-width digits.
function parseTime(str) {
  const s = toHalfWidth(str.trim());
  let m;
  let h, mi;
  if ((m = s.match(/^(\d{1,2}):(\d{2})$/))) { h = +m[1]; mi = +m[2]; }
  else if ((m = s.match(/^(\d{1,2})$/))) { h = +m[1]; mi = 0; }
  else if ((m = s.match(/^(\d{1,2})(\d{2})$/))) { h = +m[1]; mi = +m[2]; }
  else return null;
  if (mi > 59 || h > 24 || (h === 24 && mi > 0)) return null;
  return h * 60 + mi;
}

// "資料作成 90m" / "レビュー 1.5h" / "電話 30分" → { title, duration }
function parseTaskInput(str) {
  const s = str.trim();
  const m = toHalfWidth(s).match(/^(.*?)\s*(\d+(?:\.\d+)?)\s*(m|min|分|h|hr|時間)$/i);
  let title = s, duration = S().defaultDuration;
  if (m) {
    title = s.slice(0, m[1].length).trim();
    const n = parseFloat(m[2]);
    duration = /^(h|hr|時間)$/i.test(m[3]) ? Math.round(n * 60) : Math.round(n);
  }
  if (!title) throw new Error('タスク名を入力してください');
  if (duration < 5 || duration > 1440) throw new Error('所要時間は 5分〜24時間 で指定してください');
  return { title, duration };
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

function mergeIntervals(list) {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function busyMinutes(evs, lo, hi) {
  return mergeIntervals(evs.map(e => [Math.max(e.start, lo), Math.min(e.end, hi)]))
    .reduce((sum, [a, b]) => sum + b - a, 0);
}

function displayTitle(e) { return e.title || '(無題)'; }
function snap(m) { return Math.round(m / S().snap) * S().snap; }
function byTime(a, b) { return a.start - b.start || a.end - b.end; }

/* ================= data / persistence ================= */

function validateSettings(src) {
  if (typeof src !== 'object' || src === null) throw new Error('settings がオブジェクトではありません');
  const s = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in src) s[k] = src[k];
  const bad = k => new Error(`settings.${k} の値が不正です: ${JSON.stringify(s[k])}`);
  if (!Number.isInteger(s.dayStart) || s.dayStart < 0 || s.dayStart > 23) throw bad('dayStart');
  if (!Number.isInteger(s.dayEnd) || s.dayEnd < 1 || s.dayEnd > 24) throw bad('dayEnd');
  if (s.dayStart >= s.dayEnd) throw new Error('settings.dayStart が dayEnd 以上です');
  if (!HOUR_HEIGHTS.includes(s.hourHeight)) throw bad('hourHeight');
  if (!SNAPS.includes(s.snap)) throw bad('snap');
  if (!DURATIONS.includes(s.defaultDuration)) throw bad('defaultDuration');
  if (!['day', 'week'].includes(s.view)) throw bad('view');
  for (const k of ['showWeekend', 'leftPanel', 'rightPanel']) if (typeof s[k] !== 'boolean') throw bad(k);
  return s;
}

function validateData(obj) {
  if (typeof obj !== 'object' || obj === null) throw new Error('データがオブジェクトではありません');
  if (!Array.isArray(obj.events)) throw new Error('events が配列ではありません');
  if (!Array.isArray(obj.tasks)) throw new Error('tasks が配列ではありません');
  const ids = new Set();
  obj.events.forEach((e, i) => {
    const p = `events[${i}]`;
    if (typeof e !== 'object' || e === null) throw new Error(`${p} がオブジェクトではありません`);
    if (typeof e.id !== 'string' || !e.id) throw new Error(`${p}.id が不正です`);
    if (ids.has(e.id)) throw new Error(`${p}.id が重複しています: ${e.id}`);
    ids.add(e.id);
    if (typeof e.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw new Error(`${p}.date が YYYY-MM-DD 形式ではありません`);
    if (!Number.isInteger(e.start) || !Number.isInteger(e.end) || e.start < 0 || e.end > 1440 || e.start >= e.end) {
      throw new Error(`${p}.start / end が不正です (0 ≤ start < end ≤ 1440 の整数)`);
    }
    if (typeof e.title !== 'string') throw new Error(`${p}.title が文字列ではありません`);
    if (!(e.color in COLOR_HEX)) throw new Error(`${p}.color が不正です: ${e.color}`);
    if (typeof e.note !== 'string') throw new Error(`${p}.note が文字列ではありません`);
  });
  obj.tasks.forEach((t, i) => {
    const p = `tasks[${i}]`;
    if (typeof t !== 'object' || t === null) throw new Error(`${p} がオブジェクトではありません`);
    if (typeof t.id !== 'string' || !t.id) throw new Error(`${p}.id が不正です`);
    if (typeof t.title !== 'string') throw new Error(`${p}.title が文字列ではありません`);
    if (!Number.isInteger(t.duration) || t.duration < 5 || t.duration > 1440) throw new Error(`${p}.duration が不正です`);
  });
  return {
    events: obj.events.map(({ id, date, start, end, title, color, note }) => ({ id, date, start, end, title, color, note })),
    tasks: obj.tasks.map(({ id, title, duration }) => ({ id, title, duration })),
    settings: validateSettings(obj.settings ?? {}),
  };
}

function load() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return;
  try {
    data = validateData(JSON.parse(raw));
  } catch (err) {
    ui.storageError = err.message;
  }
}

function save() {
  if (ui.storageError) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (err) {
    toast(`ブラウザへの保存に失敗しました: ${err.message}`, { error: true });
  }
}

function snapshot() { return JSON.stringify({ events: data.events, tasks: data.tasks }); }

function restore(snap) {
  const o = JSON.parse(snap);
  data.events = o.events;
  data.tasks = o.tasks;
  if (ui.selectedId && !findEvent(ui.selectedId)) ui.selectedId = null;
  ui.newId = null;
  ui.coalesceKey = null;
  save();
  render();
}

// Consecutive commits sharing a key (e.g. typing in one field) form a single undo step.
function commit(fn, key = null) {
  if (ui.newId && key !== `title:${ui.newId}`) ui.newId = null;
  if (!key || key !== ui.coalesceKey) {
    ui.undo.push(snapshot());
    if (ui.undo.length > UNDO_LIMIT) ui.undo.shift();
    ui.redo = [];
  }
  ui.coalesceKey = key;
  fn();
  save();
  render();
}

function undo() {
  if (!ui.undo.length) { toast('元に戻せる操作はありません'); return; }
  ui.redo.push(snapshot());
  restore(ui.undo.pop());
  toast('元に戻しました');
}

function redo() {
  if (!ui.redo.length) { toast('やり直せる操作はありません'); return; }
  ui.undo.push(snapshot());
  restore(ui.redo.pop());
  toast('やり直しました');
}

function saveSettings() {
  save();
  render();
}

/* ================= queries ================= */

function findEvent(id) { return data.events.find(e => e.id === id) || null; }
function findTask(id) { return data.tasks.find(t => t.id === id) || null; }
function eventsOn(date) { return data.events.filter(e => e.date === date).sort(byTime); }

function visibleDates() {
  if (S().view === 'day') return [ui.date];
  const start = weekStart(ui.date);
  const dates = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  return S().showWeekend ? dates : dates.slice(0, 5);
}

function rangeBounds() { return [S().dayStart * 60, S().dayEnd * 60]; }

function nextFreeSlot(date, duration) {
  const [rs, re] = rangeBounds();
  let cursor = rs;
  if (date === todayStr()) cursor = Math.max(rs, Math.ceil(nowMin() / S().snap) * S().snap);
  for (const [a, b] of mergeIntervals(eventsOn(date).map(e => [e.start, e.end]))) {
    if (b <= cursor) continue;
    if (a - cursor >= duration) break;
    cursor = Math.max(cursor, b);
  }
  if (cursor + duration > 1440) return null;
  return cursor;
}

/* ================= mutations ================= */

function createEvent(date, start, end, extra = {}) {
  const ev = { id: uid(), date, start, end, title: '', color: ui.lastColor, note: '', ...extra };
  commit(() => data.events.push(ev));
  return ev;
}

function createAndEdit(date, start, end) {
  const ev = createEvent(date, start, end);
  ui.newId = ev.id;
  ui.newUndoDepth = ui.undo.length;
  select(ev.id);
  openDetail();
}

function cancelNewEvent() {
  ui.undo.length = ui.newUndoDepth;
  ui.newId = null;
  restore(ui.undo.pop());
}

function updateEvent(id, patch, key) {
  commit(() => Object.assign(findEvent(id), patch), key);
}

function deleteEvent(id) {
  const ev = findEvent(id);
  commit(() => { data.events = data.events.filter(e => e.id !== id); });
  if (ui.selectedId === id) ui.selectedId = null;
  render();
  toast(`「${displayTitle(ev)}」を削除しました`, { action: ['元に戻す', undo] });
}

function eventToTask(id) {
  const ev = findEvent(id);
  commit(() => {
    data.events = data.events.filter(e => e.id !== id);
    data.tasks.push({ id: uid(), title: ev.title || '(無題)', duration: ev.end - ev.start });
  });
  if (ui.selectedId === id) ui.selectedId = null;
  render();
  toast(`「${displayTitle(ev)}」をタスクに戻しました`, { action: ['元に戻す', undo] });
}

function taskToEvent(taskId, date, start) {
  const t = findTask(taskId);
  const end = Math.min(1440, start + t.duration);
  let created;
  commit(() => {
    data.tasks = data.tasks.filter(x => x.id !== taskId);
    created = { id: uid(), date, start, end, title: t.title, color: ui.lastColor, note: '' };
    data.events.push(created);
  });
  select(created.id);
}

function duplicateEvent(id) {
  const ev = findEvent(id);
  const dur = ev.end - ev.start;
  const start = ev.end + dur <= 1440 ? ev.end : ev.start;
  const copy = createEvent(ev.date, start, start + dur, { title: ev.title, color: ev.color, note: ev.note });
  select(copy.id);
}

function select(id) {
  ui.selectedId = id;
  render();
}

/* ================= rendering ================= */

function render() {
  const app = $('app');
  app.classList.toggle('hide-left', !S().leftPanel);
  app.classList.toggle('hide-right', !S().rightPanel);
  renderTopbar();
  renderBanner();
  renderMiniCal();
  renderTasks();
  renderGrid();
  renderRight();
}

function renderTopbar() {
  const dates = visibleDates();
  if (S().view === 'day') {
    $('rangeLabel').textContent = fmtDateLong(ui.date);
  } else {
    const a = parseDate(dates[0]), b = parseDate(dates[dates.length - 1]);
    const tail = a.getFullYear() !== b.getFullYear() ? `${b.getFullYear()}年${b.getMonth() + 1}月${b.getDate()}日`
      : a.getMonth() !== b.getMonth() ? `${b.getMonth() + 1}月${b.getDate()}日` : `${b.getDate()}日`;
    $('rangeLabel').textContent = `${a.getFullYear()}年${a.getMonth() + 1}月${a.getDate()}日 – ${tail}`;
  }
  for (const b of $('viewSeg').children) b.classList.toggle('active', b.dataset.view === S().view);
  $('btnLeft').classList.toggle('active', S().leftPanel);
  $('btnRight').classList.toggle('active', S().rightPanel);
  renderNowInfo();
}

function currentAndNext() {
  const now = nowMin();
  const evs = eventsOn(todayStr());
  return {
    current: evs.filter(e => e.start <= now && now < e.end),
    next: evs.find(e => e.start > now) || null,
  };
}

function renderNowInfo() {
  const el = $('nowInfo');
  const now = nowMin();
  const { current, next } = currentAndNext();
  el.replaceChildren();
  if (current.length) {
    const c = current[0];
    el.append(h('span', { class: 'dot' }), '進行中 ', h('b', {}, displayTitle(c)), ` 残り${fmtDur(c.end - now)}`);
    if (current.length > 1) el.append(` 他${current.length - 1}件`);
    if (next) el.append(` ／ 次 ${fmtMin(next.start)} `, h('b', {}, displayTitle(next)));
  } else if (next) {
    el.append('次 ', h('b', {}, `${fmtMin(next.start)} ${displayTitle(next)}`), ` あと${fmtDur(next.start - now)}`);
  } else {
    el.append('今日の残り予定なし');
  }
}

function renderBanner() {
  const el = $('banner');
  if (!ui.storageError) { el.hidden = true; return; }
  el.hidden = false;
  el.replaceChildren(
    h('span', { class: 'msg' },
      `保存データを読み込めませんでした: ${ui.storageError}。解決するまで変更は保存されません。`),
    h('button', { class: 'btn', type: 'button', onclick: downloadRawStorage }, '保存データを書き出す'),
    h('button', { class: 'btn danger', type: 'button', onclick: resetStorage }, '初期化して続行'),
  );
}

function renderMiniCal() {
  const [y, m] = ui.miniMonth.split('-').map(Number);
  $('mcLabel').textContent = `${y}年${m}月`;
  const grid = $('mcGrid');
  grid.replaceChildren(...['月', '火', '水', '木', '金', '土', '日'].map(w => h('div', { class: 'mc-wd' }, w)));
  const start = weekStart(`${y}-${pad(m)}-01`);
  const today = todayStr();
  const visible = new Set(visibleDates());
  const hasEvents = new Set(data.events.map(e => e.date));
  for (let i = 0; i < 42; i++) {
    const d = addDays(start, i);
    const wd = weekday(d);
    const cls = ['mc-day'];
    if (+d.slice(5, 7) !== m) cls.push('other');
    if (wd === 0) cls.push('sun');
    if (wd === 6) cls.push('sat');
    if (d === today) cls.push('today');
    if (d === ui.date) cls.push('selected');
    else if (S().view === 'week' && visible.has(d)) cls.push('in-range');
    if (hasEvents.has(d)) cls.push('has');
    grid.append(h('button', { class: cls.join(' '), type: 'button', dataset: { date: d }, title: fmtDateLong(d) },
      String(parseDate(d).getDate())));
  }
}

function renderTasks() {
  const list = $('taskList');
  const total = data.tasks.reduce((s, t) => s + t.duration, 0);
  $('taskMeta').textContent = data.tasks.length ? `${data.tasks.length}件 · ${fmtDur(total)}` : '';
  if (!data.tasks.length) {
    list.replaceChildren(h('li', { class: 'task-empty' },
      'タスクをタイムラインへドラッグすると予定になります。予定をここへドラッグするとタスクに戻ります。'));
    return;
  }
  list.replaceChildren(...data.tasks.map(t =>
    h('li', { class: 'task', dataset: { id: t.id }, title: 'ドラッグで予定に配置 / ダブルクリックで編集' },
      h('span', { class: 'task-title' }, t.title),
      h('span', { class: 'task-dur' }, fmtDur(t.duration)),
      h('button', { class: 'icon-btn sm task-del', type: 'button', title: '削除' },
        svgX()))));
}

function svgX() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '10');
  svg.setAttribute('height', '10');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'm3 3 10 10M13 3 3 13');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.6');
  svg.append(p);
  return svg;
}

function computeHourH() {
  const hours = S().dayEnd - S().dayStart;
  if (S().hourHeight !== 'auto') return S().hourHeight;
  return Math.max(MIN_AUTO_HOUR_H, Math.floor($('calBody').clientHeight / hours));
}

function renderGrid() {
  const dates = visibleDates();
  const [rs, re] = rangeBounds();
  const today = todayStr();
  ui.hourH = computeHourH();

  const cal = $('cal');
  cal.style.setProperty('--ncols', dates.length);
  cal.classList.toggle('week', S().view === 'week');

  const head = $('calHead');
  head.replaceChildren(h('div'));
  for (const d of dates) {
    const evs = eventsOn(d);
    const wd = weekday(d);
    const outside = evs.filter(e => e.end <= rs || e.start >= re).length;
    const meta = evs.length
      ? `${evs.length}件 · ${fmtDur(busyMinutes(evs, 0, 1440))}${outside ? ` · 範囲外${outside}` : ''}`
      : '';
    const pd = parseDate(d);
    head.append(h('div', {
      class: ['dh', d === today && 'today', wd === 0 && 'sun', wd === 6 && 'sat'].filter(Boolean).join(' '),
      dataset: { date: d },
      title: S().view === 'week' ? 'クリックで日表示' : null,
    },
    h('span', { class: 'dh-date' }, `${pd.getMonth() + 1}/${pd.getDate()}`),
    h('span', { class: 'dh-wd' }, WD[wd]),
    h('span', { class: 'dh-meta' }, meta)));
  }

  const inner = $('calInner');
  inner.style.setProperty('--hour-h', `${ui.hourH}px`);
  inner.style.height = `${(S().dayEnd - S().dayStart) * ui.hourH}px`;

  const gutter = $('gutter');
  gutter.replaceChildren();
  for (let hr = S().dayStart; hr < S().dayEnd; hr++) {
    gutter.append(h('div', { class: 'gl', style: `top:${(hr - S().dayStart) * ui.hourH}px` }, `${hr}:00`));
  }

  const cols = $('cols');
  cols.replaceChildren(...dates.map(d => {
    const wd = weekday(d);
    return h('div', { class: `col${wd === 0 || wd === 6 ? ' weekend' : ''}`, dataset: { date: d } });
  }));

  renderNow();
  renderEvents();
}

function renderNow() {
  const [rs, re] = rangeBounds();
  const today = todayStr();
  const now = nowMin();
  const fullH = (re - rs) / 60 * ui.hourH;
  for (const col of $('cols').children) {
    col.querySelector('.now-line')?.remove();
    const d = col.dataset.date;
    let pastH = 0;
    if (d < today) pastH = fullH;
    else if (d === today) pastH = clamp((now - rs) / 60 * ui.hourH, 0, fullH);
    col.classList.toggle('past', pastH > 0);
    col.style.setProperty('--past-h', `${pastH}px`);
    if (d === today && now >= rs && now <= re) {
      col.append(h('div', { class: 'now-line', style: `top:${(now - rs) / 60 * ui.hourH}px` }));
    }
  }
  const gutter = $('gutter');
  gutter.querySelector('.gl.now')?.remove();
  const showNow = visibleDates().includes(today) && now >= rs && now <= re;
  const nowTop = (now - rs) / 60 * ui.hourH;
  for (const gl of gutter.children) {
    gl.classList.toggle('covered', showNow && Math.abs(parseFloat(gl.style.top) - nowTop) < 14);
  }
  if (showNow) gutter.append(h('div', { class: 'gl now', style: `top:${nowTop}px` }, fmtMin(now)));
}

// Greedy column assignment within clusters of transitively-overlapping events.
function layoutDay(evs) {
  const sorted = [...evs].sort((a, b) => a.start - b.start || b.end - a.end);
  const result = new Map();
  let cluster = [], colEnds = [], clusterEnd = -1;
  const flush = () => {
    for (const { ev, col } of cluster) result.set(ev, { col, cols: colEnds.length });
    cluster = []; colEnds = []; clusterEnd = -1;
  };
  for (const ev of sorted) {
    if (cluster.length && ev.start >= clusterEnd) flush();
    let col = colEnds.findIndex(end => end <= ev.start);
    if (col === -1) { col = colEnds.length; colEnds.push(ev.end); } else colEnds[col] = ev.end;
    cluster.push({ ev, col });
    clusterEnd = Math.max(clusterEnd, ev.end);
  }
  flush();
  return result;
}

function renderEvents() {
  const [rs, re] = rangeBounds();
  const pv = ui.preview;
  const d = ui.drag;
  const colWidth = $('cols').clientWidth / $('cols').children.length;
  for (const col of $('cols').children) {
    col.querySelectorAll('.ev').forEach(n => n.remove());
    const date = col.dataset.date;
    let evs = data.events.filter(e => e.date === date && !(pv && e.id === pv.id));
    if (pv && pv.date === date) evs.push(pv);
    evs = evs.filter(e => e.end > rs && e.start < re);
    const layout = layoutDay(evs);
    for (const ev of evs) {
      const el = buildEventEl(ev, layout.get(ev), rs, re, colWidth);
      if (ev === pv) el.classList.add('preview');
      if (d && d.active && d.overTasks && ev.id === d.id) el.classList.add('dim');
      col.append(el);
    }
  }
}

function buildEventEl(ev, { col, cols }, rs, re, colWidth) {
  const hH = ui.hourH;
  const top = (Math.max(ev.start, rs) - rs) / 60 * hH;
  const bottom = (Math.min(ev.end, re) - rs) / 60 * hH;
  const height = Math.max(bottom - top - 1, 12);
  const el = h('div', {
    class: `ev${ev.id === ui.selectedId ? ' selected' : ''}`,
    dataset: { id: ev.id },
    style: `--c:${COLOR_HEX[ev.color]};top:${top}px;height:${height}px;`
      + `left:calc(${col / cols * 100}% + 2px);width:calc(${100 / cols}% - 4px)`,
    title: `${displayTitle(ev)}\n${fmtRange(ev.start, ev.end)} (${fmtDur(ev.end - ev.start)})${ev.note ? `\n${ev.note}` : ''}`,
  });
  const time = fmtRange(ev.start, ev.end);
  if (height < 32) {
    el.classList.add('oneline');
    el.append(h('span', { class: 'ev-time' }, fmtMin(ev.start)), h('span', { class: 'ev-title' }, displayTitle(ev)));
  } else {
    const lines = Math.max(1, Math.floor((height - 4 - 15) / 15));
    const title = h('div', { class: 'ev-title', style: `--lines:${lines}` }, displayTitle(ev));
    el.append(title, h('div', { class: 'ev-time' }, `${time}`));
    if (ev.note && height >= 64 && colWidth / cols >= 120) {
      const noteLines = Math.max(1, lines - 1);
      title.style.setProperty('--lines', 1);
      el.append(h('div', { class: 'ev-note ev-title', style: `--lines:${noteLines};font-weight:400` }, ev.note));
    }
  }
  el.append(h('div', { class: 'ev-h top' }), h('div', { class: 'ev-h bottom' }));
  return el;
}

function renderRight() {
  renderSummary();
  renderDetail();
  renderAgenda();
}

function renderSummary() {
  const dates = visibleDates();
  const [rs, re] = rangeBounds();
  let count = 0, busyAll = 0, busyRange = 0;
  for (const d of dates) {
    const evs = eventsOn(d);
    count += evs.length;
    busyAll += busyMinutes(evs, 0, 1440);
    busyRange += busyMinutes(evs, rs, re);
  }
  const capacity = (re - rs) * dates.length;
  const kpi = (label, value, title) => h('div', { class: 'kpi', title },
    h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value));
  const rangeText = `表示範囲 ${fmtRange(rs, re)} × ${dates.length}日 を基準に計算`;
  $('summary').replaceChildren(
    kpi('予定', `${count}件`),
    kpi('予定時間', fmtDur(busyAll), '重複を除いた合計'),
    kpi('空き', fmtDur(capacity - busyRange), rangeText),
    kpi('稼働率', `${capacity ? Math.round(busyRange / capacity * 100) : 0}%`, rangeText),
  );
}

function renderDetail() {
  const ev = ui.selectedId && findEvent(ui.selectedId);
  const sec = $('detail');
  if (!ev) { sec.hidden = true; ui.detailId = null; return; }
  sec.hidden = false;
  const fresh = ui.detailId !== ev.id;
  ui.detailId = ev.id;
  const set = (el, value) => {
    if (fresh) { el.classList.remove('invalid'); el.value = value; return; }
    if (document.activeElement !== el && !el.classList.contains('invalid')) el.value = value;
  };
  set($('dTitle'), ev.title);
  set($('dDate'), ev.date);
  set($('dStart'), fmtMin(ev.start));
  set($('dEnd'), fmtMin(ev.end));
  set($('dNote'), ev.note);
  if (fresh) $('dError').hidden = true;
  $('dDur').textContent = fmtDur(ev.end - ev.start);
  $('dColors').replaceChildren(...COLORS.map(c => h('button', {
    class: `swatch${c.id === ev.color ? ' selected' : ''}`,
    type: 'button',
    title: c.name,
    dataset: { color: c.id },
    style: `--c:${c.hex}`,
  })));
}

function renderAgenda() {
  const dates = visibleDates();
  const [rs, re] = rangeBounds();
  const today = todayStr();
  const now = nowMin();
  const list = $('agenda');
  const items = [];
  const multi = dates.length > 1;
  let total = 0;
  for (const d of dates) {
    const evs = eventsOn(d);
    total += evs.length;
    if (multi) {
      items.push(h('li', { class: `ag-date${d === today ? ' today' : ''}` },
        h('span', {}, fmtDateShort(d)),
        h('span', { class: 'muted' }, evs.length ? `${evs.length}件 · ${fmtDur(busyMinutes(evs, 0, 1440))}` : '予定なし')));
      for (const e of evs) items.push(agendaItem(e, d, today, now));
      continue;
    }
    let cursor = rs;
    const gap = (a, b) => {
      if (b - a >= S().snap) items.push(agendaGap(d, a, b));
    };
    for (const e of evs) {
      gap(Math.max(cursor, rs), Math.min(e.start, re));
      items.push(agendaItem(e, d, today, now));
      cursor = Math.max(cursor, e.end);
    }
    gap(Math.max(cursor, rs), re);
  }
  $('agendaMeta').textContent = multi ? `${total}件` : '空き枠クリックで予定作成';
  list.replaceChildren(...items);
}

function agendaItem(e, d, today, now) {
  const cls = ['ag-item'];
  if (e.id === ui.selectedId) cls.push('selected');
  if (d === today && e.start <= now && now < e.end) cls.push('current');
  if (d < today || (d === today && e.end <= now)) cls.push('done');
  return h('li', { class: cls.join(' '), dataset: { id: e.id }, style: `--c:${COLOR_HEX[e.color]}`, title: e.note || null },
    h('span', { class: 'ag-time' }, fmtRange(e.start, e.end)),
    h('span', { class: 'ag-bar' }),
    h('span', { class: 'ag-title' }, displayTitle(e)),
    h('span', { class: 'ag-dur' }, fmtDur(e.end - e.start)));
}

function agendaGap(d, a, b) {
  return h('li', { class: 'ag-item ag-gap', dataset: { gapDate: d, gapStart: a, gapEnd: b }, title: 'クリックでこの時間に予定を作成' },
    h('span', { class: 'ag-time' }, fmtRange(a, b)),
    h('span', { class: 'ag-bar' }),
    h('span', { class: 'ag-title' }, '空き'),
    h('span', { class: 'ag-dur' }, fmtDur(b - a)));
}

/* ================= navigation & panels ================= */

function goTo(date) {
  ui.date = date;
  ui.miniMonth = date.slice(0, 7);
  render();
  scrollToNowIfToday();
}

function step(dir) {
  goTo(addDays(ui.date, dir * (S().view === 'week' ? 7 : 1)));
}

function setView(view) {
  S().view = view;
  saveSettings();
}

function togglePanel(key) {
  S()[key] = !S()[key];
  saveSettings();
}

function openDetail() {
  if (!S().rightPanel) { S().rightPanel = true; saveSettings(); }
  const t = $('dTitle');
  t.focus();
  t.select();
}

function scrollToNowIfToday() {
  const body = $('calBody');
  if (body.scrollHeight <= body.clientHeight) return;
  const [rs] = rangeBounds();
  const target = visibleDates().includes(todayStr()) ? nowMin() : rs + 60;
  body.scrollTop = Math.max(0, (target - rs) / 60 * ui.hourH - body.clientHeight / 3);
}

function scrollEventIntoView(ev) {
  const body = $('calBody');
  const [rs] = rangeBounds();
  const top = (ev.start - rs) / 60 * ui.hourH;
  const bottom = (ev.end - rs) / 60 * ui.hourH;
  if (top < body.scrollTop || bottom > body.scrollTop + body.clientHeight) {
    body.scrollTop = Math.max(0, top - 24);
  }
}

/* ================= grid pointer interactions ================= */

function slotAt(x, y) {
  const cols = [...$('cols').children];
  let col = cols.find(c => { const r = c.getBoundingClientRect(); return x >= r.left && x < r.right; });
  if (!col) col = x < cols[0].getBoundingClientRect().left ? cols[0] : cols[cols.length - 1];
  const [rs, re] = rangeBounds();
  const top = $('cols').getBoundingClientRect().top;
  return { date: col.dataset.date, raw: clamp(rs + (y - top) / ui.hourH * 60, rs, re) };
}

function pointInside(el, x, y) {
  if (!el.offsetParent) return false;
  const r = el.getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

function overTaskPanel(x, y) { return S().leftPanel && pointInside($('taskPanel'), x, y); }

function blurActiveField() {
  const a = document.activeElement;
  if (a && a !== document.body && a.matches('input, textarea, select')) a.blur();
}

function beginDrag(e, drag) {
  ui.drag = { ...drag, x0: e.clientX, y0: e.clientY, active: false, pointerId: e.pointerId };
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd);
  window.addEventListener('pointercancel', onDragCancel);
}

function endDragListeners() {
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  window.removeEventListener('pointercancel', onDragCancel);
  document.body.classList.remove('dragging', 'resizing');
  $('taskPanel').classList.remove('drop-target');
  $('dragLabel').hidden = true;
}

function onGridPointerDown(e) {
  if (e.button !== 0) return;
  const colEl = e.target.closest('.col');
  if (!colEl) return;
  e.preventDefault();
  blurActiveField();
  const evEl = e.target.closest('.ev');
  const pos = slotAt(e.clientX, e.clientY);
  if (evEl) {
    const ev = findEvent(evEl.dataset.id);
    const handle = e.target.closest('.ev-h');
    const mode = handle ? (handle.classList.contains('top') ? 'resize-top' : 'resize-bottom') : 'move';
    beginDrag(e, { mode, id: ev.id, orig: { ...ev }, grab: pos.raw - Math.max(ev.start, rangeBounds()[0]) });
  } else {
    beginDrag(e, { mode: 'create', date: pos.date, anchor: pos.raw });
  }
}

function onTaskPointerDown(e) {
  if (e.button !== 0) return;
  const li = e.target.closest('.task');
  if (!li || e.target.closest('.task-del, input')) return;
  e.preventDefault();
  blurActiveField();
  beginDrag(e, { mode: 'task', taskId: li.dataset.id });
}

function autoScroll(y) {
  const body = $('calBody');
  const r = body.getBoundingClientRect();
  if (y < r.top + AUTOSCROLL_EDGE) body.scrollTop -= 12;
  else if (y > r.bottom - AUTOSCROLL_EDGE) body.scrollTop += 12;
}

function onDragMove(e) {
  const d = ui.drag;
  if (!d || e.pointerId !== d.pointerId) return;
  if (!d.active) {
    if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < DRAG_THRESHOLD) return;
    d.active = true;
    document.body.classList.add(d.mode.startsWith('resize') ? 'resizing' : 'dragging');
  }
  const [rs, re] = rangeBounds();
  const sn = S().snap;
  const inGrid = pointInside($('calBody'), e.clientX, e.clientY);
  if (inGrid) autoScroll(e.clientY);
  const pos = slotAt(e.clientX, e.clientY);

  switch (d.mode) {
    case 'create': {
      const a = snap(d.anchor), b = snap(pos.raw);
      let start = Math.min(a, b), end = Math.max(a, b);
      if (end - start < sn) end = start + sn;
      ui.preview = { id: '__new', date: d.date, start, end: Math.min(end, 1440), title: '', color: ui.lastColor, note: '' };
      break;
    }
    case 'move': {
      d.overTasks = overTaskPanel(e.clientX, e.clientY);
      $('taskPanel').classList.toggle('drop-target', d.overTasks);
      if (d.overTasks) { ui.preview = null; break; }
      const dur = d.orig.end - d.orig.start;
      let start = snap(pos.raw - d.grab);
      start = clamp(start, rs, Math.max(rs, re - dur));
      start = clamp(start, 0, 1440 - dur);
      ui.preview = { ...d.orig, date: pos.date, start, end: start + dur };
      break;
    }
    case 'resize-bottom': {
      const end = clamp(snap(pos.raw), d.orig.start + sn, 1440);
      ui.preview = { ...d.orig, end };
      break;
    }
    case 'resize-top': {
      const start = clamp(snap(pos.raw), 0, d.orig.end - sn);
      ui.preview = { ...d.orig, start };
      break;
    }
    case 'task': {
      const t = findTask(d.taskId);
      const label = $('dragLabel');
      label.hidden = false;
      label.textContent = `${t.title} (${fmtDur(t.duration)})`;
      label.style.left = `${e.clientX}px`;
      label.style.top = `${e.clientY}px`;
      if (!inGrid) { ui.preview = null; break; }
      let start = clamp(snap(pos.raw), rs, Math.max(rs, re - t.duration));
      start = clamp(start, 0, 1440 - t.duration);
      ui.preview = { id: '__task', date: pos.date, start, end: start + t.duration, title: t.title, color: ui.lastColor, note: '' };
      break;
    }
  }
  renderEvents();
}

function onDragCancel() {
  endDragListeners();
  ui.drag = null;
  ui.preview = null;
  renderEvents();
}

function onDragEnd(e) {
  const d = ui.drag;
  if (!d || e.pointerId !== d.pointerId) return;
  endDragListeners();
  const pv = ui.preview;
  ui.drag = null;
  ui.preview = null;

  if (!d.active) { handleClick(d, e); return; }

  switch (d.mode) {
    case 'create':
      createAndEdit(pv.date, pv.start, pv.end);
      break;
    case 'move':
      if (d.overTasks) { eventToTask(d.id); break; }
      if (pv && (pv.date !== d.orig.date || pv.start !== d.orig.start)) {
        updateEvent(d.id, { date: pv.date, start: pv.start, end: pv.end });
      }
      select(d.id);
      break;
    case 'resize-top':
    case 'resize-bottom':
      if (pv.start !== d.orig.start || pv.end !== d.orig.end) updateEvent(d.id, { start: pv.start, end: pv.end });
      select(d.id);
      break;
    case 'task':
      if (pv) taskToEvent(d.taskId, pv.date, pv.start);
      else renderEvents();
      break;
  }
}

function handleClick(d, e) {
  const last = ui.lastClick;
  const isDouble = last && e.timeStamp - last.t < DBLCLICK_MS && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 6
    && last.target === (d.id || d.taskId || 'empty');
  ui.lastClick = isDouble ? null : { t: e.timeStamp, x: e.clientX, y: e.clientY, target: d.id || d.taskId || 'empty' };

  if (d.mode === 'task') {
    if (isDouble) startTaskEdit(d.taskId);
    return;
  }
  if (d.mode === 'create') {
    if (isDouble) {
      const sn = S().snap;
      const start = clamp(Math.floor(d.anchor / sn) * sn, 0, 1440 - sn);
      createAndEdit(d.date, start, Math.min(1440, start + S().defaultDuration));
    } else if (ui.selectedId) {
      select(null);
    }
    return;
  }
  select(d.id);
  if (isDouble) openDetail();
}

/* ================= tasks ================= */

function startTaskEdit(id) {
  const t = findTask(id);
  const li = $('taskList').querySelector(`.task[data-id="${CSS.escape(id)}"]`);
  if (!t || !li) return;
  const input = h('input', { class: 'task-edit', type: 'text', value: `${t.title} ${fmtDurToken(t.duration)}` });
  li.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = ok => {
    if (done) return;
    done = true;
    if (!ok) { renderTasks(); return; }
    try {
      const parsed = parseTaskInput(input.value);
      if (parsed.title === t.title && parsed.duration === t.duration) { renderTasks(); return; }
      commit(() => Object.assign(findTask(id), parsed));
    } catch (err) {
      toast(err.message, { error: true });
      renderTasks();
    }
  };
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

/* ================= export / import ================= */

function buildExportText() {
  const lines = [];
  const dates = visibleDates();
  for (const d of dates) {
    const evs = eventsOn(d);
    lines.push(`■ ${parseDate(d).getFullYear()}/${fmtDateShort(d)}`);
    if (!evs.length) lines.push('  予定なし');
    for (const e of evs) {
      lines.push(`  ${fmtMin(e.start)}-${fmtMin(e.end)}  ${displayTitle(e)}`);
      for (const n of e.note.split('\n').filter(Boolean)) lines.push(`                ${n}`);
    }
    if (evs.length) lines.push(`  計 ${evs.length}件 / ${fmtDur(busyMinutes(evs, 0, 1440))}`);
    lines.push('');
  }
  if (data.tasks.length) {
    lines.push('■ 未配置タスク');
    for (const t of data.tasks) lines.push(`  - ${t.title} (${fmtDur(t.duration)})`);
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

function openExport() {
  $('exportText').value = buildExportText();
  $('exportError').hidden = true;
  $('exportStatus').textContent = '';
  $('exportDialog').showModal();
  $('exportText').select();
}

async function copyExport() {
  const text = $('exportText').value;
  try {
    await navigator.clipboard.writeText(text);
    $('exportError').hidden = true;
    $('exportStatus').textContent = 'クリップボードにコピーしました';
  } catch (err) {
    $('exportError').hidden = false;
    $('exportError').textContent = `クリップボードへのコピーに失敗しました (${err.message})。テキストを選択して Ctrl+C でコピーしてください。`;
    $('exportText').select();
  }
}

function downloadFile(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportJson() {
  downloadFile(`cclocalcal-${todayStr()}.json`, JSON.stringify(data, null, 2));
}

async function importJson(file) {
  let parsed;
  try {
    parsed = validateData(JSON.parse(await file.text()));
  } catch (err) {
    showSettingsError(`「${file.name}」を読み込めませんでした: ${err.message}`);
    return;
  }
  if (!confirm(`現在のデータを「${file.name}」の内容（予定 ${parsed.events.length}件、タスク ${parsed.tasks.length}件）で置き換えます。よろしいですか？`)) return;
  commit(() => {
    data.events = parsed.events;
    data.tasks = parsed.tasks;
    data.settings = parsed.settings;
  });
  ui.selectedId = null;
  fillSettingsForm();
  render();
  toast('JSON を読み込みました', { action: ['元に戻す', undo] });
}

function downloadRawStorage() {
  downloadFile(`cclocalcal-raw-${todayStr()}.json`, localStorage.getItem(STORAGE_KEY) ?? '');
}

function resetStorage() {
  if (!confirm('読み込めなかった保存データを破棄し、空の状態で続行します。よろしいですか？')) return;
  ui.storageError = null;
  data = { events: [], tasks: [], settings: { ...DEFAULT_SETTINGS } };
  save();
  render();
}

/* ================= settings dialog ================= */

function fillSelect(sel, values, label) {
  sel.replaceChildren(...values.map(v => h('option', { value: String(v) }, label(v))));
}

function fillSettingsForm() {
  const s = S();
  $('sDayStart').value = String(s.dayStart);
  $('sDayEnd').value = String(s.dayEnd);
  $('sHourHeight').value = String(s.hourHeight);
  $('sSnap').value = String(s.snap);
  $('sDefaultDuration').value = String(s.defaultDuration);
  $('sShowWeekend').checked = s.showWeekend;
}

function showSettingsError(msg) {
  $('sError').hidden = !msg;
  $('sError').textContent = msg || '';
}

function setupSettings() {
  fillSelect($('sDayStart'), Array.from({ length: 24 }, (_, i) => i), v => `${pad(v)}:00`);
  fillSelect($('sDayEnd'), Array.from({ length: 24 }, (_, i) => i + 1), v => `${pad(v)}:00`);
  fillSelect($('sHourHeight'), HOUR_HEIGHTS, v => (v === 'auto' ? '画面に合わせる' : `${v}px`));
  fillSelect($('sSnap'), SNAPS, v => `${v}分`);
  fillSelect($('sDefaultDuration'), DURATIONS, v => fmtDur(v));

  const onRange = () => {
    const a = +$('sDayStart').value, b = +$('sDayEnd').value;
    if (a >= b) {
      showSettingsError('表示範囲の終了は開始より後にしてください');
      return;
    }
    showSettingsError('');
    S().dayStart = a;
    S().dayEnd = b;
    saveSettings();
  };
  $('sDayStart').addEventListener('change', onRange);
  $('sDayEnd').addEventListener('change', onRange);
  $('sHourHeight').addEventListener('change', e => {
    S().hourHeight = e.target.value === 'auto' ? 'auto' : +e.target.value;
    saveSettings();
  });
  $('sSnap').addEventListener('change', e => { S().snap = +e.target.value; saveSettings(); });
  $('sDefaultDuration').addEventListener('change', e => { S().defaultDuration = +e.target.value; saveSettings(); });
  $('sShowWeekend').addEventListener('change', e => { S().showWeekend = e.target.checked; saveSettings(); });

  $('sExportJson').addEventListener('click', exportJson);
  $('sImportJson').addEventListener('click', () => $('sImportFile').click());
  $('sImportFile').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) importJson(f);
  });
  $('sClearVisible').addEventListener('click', () => {
    const dates = new Set(visibleDates());
    const n = data.events.filter(e => dates.has(e.date)).length;
    if (!n) { showSettingsError('表示中の期間に予定はありません'); return; }
    if (!confirm(`表示中の期間の予定 ${n}件 を削除します。よろしいですか？`)) return;
    commit(() => { data.events = data.events.filter(e => !dates.has(e.date)); });
    toast(`${n}件の予定を削除しました`, { action: ['元に戻す', undo] });
  });
  $('sClearAll').addEventListener('click', () => {
    if (!confirm('すべての予定とタスクを削除します。よろしいですか？')) return;
    commit(() => { data.events = []; data.tasks = []; });
    ui.selectedId = null;
    render();
    toast('すべてのデータを削除しました', { action: ['元に戻す', undo] });
  });
}

/* ================= detail panel ================= */

function setupDetail() {
  const id = () => ui.selectedId;
  $('dTitle').addEventListener('input', e => updateEvent(id(), { title: e.target.value }, `title:${id()}`));
  $('dTitle').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.target.blur(); }
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (ui.newId === id() && !e.target.value.trim()) { cancelNewEvent(); return; }
      e.target.blur();
    }
  });
  $('dTitle').addEventListener('blur', () => { ui.coalesceKey = null; });
  $('dNote').addEventListener('input', e => updateEvent(id(), { note: e.target.value }, `note:${id()}`));
  $('dNote').addEventListener('blur', () => { ui.coalesceKey = null; });
  $('dDate').addEventListener('change', e => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) { e.target.value = findEvent(id()).date; return; }
    updateEvent(id(), { date: e.target.value });
    if (!visibleDates().includes(e.target.value)) goTo(e.target.value);
  });

  const onTime = () => {
    const s = $('dStart'), en = $('dEnd');
    const a = parseTime(s.value), b = parseTime(en.value);
    s.classList.toggle('invalid', a === null);
    en.classList.toggle('invalid', b === null);
    const err = $('dError');
    if (a === null || b === null) {
      err.hidden = false;
      err.textContent = `時刻を解釈できません: ${[a === null && s.value, b === null && en.value].filter(v => v !== false).map(v => `「${v}」`).join(' ')}（例: 9:30, 0930, 24:00）`;
      return;
    }
    if (a >= b) {
      s.classList.add('invalid');
      en.classList.add('invalid');
      err.hidden = false;
      err.textContent = '終了時刻は開始時刻より後にしてください';
      return;
    }
    err.hidden = true;
    s.classList.remove('invalid');
    en.classList.remove('invalid');
    const ev = findEvent(id());
    if (ev.start !== a || ev.end !== b) updateEvent(id(), { start: a, end: b });
    else renderDetail();
  };
  for (const el of [$('dStart'), $('dEnd')]) {
    el.addEventListener('change', onTime);
    el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
    el.addEventListener('focus', () => el.select());
  }

  $('dColors').addEventListener('click', e => {
    const b = e.target.closest('.swatch');
    if (!b) return;
    ui.lastColor = b.dataset.color;
    updateEvent(id(), { color: b.dataset.color });
  });
  $('dClose').addEventListener('click', () => select(null));
  $('dDup').addEventListener('click', () => duplicateEvent(id()));
  $('dToTask').addEventListener('click', () => eventToTask(id()));
  $('dDelete').addEventListener('click', () => deleteEvent(id()));
}

/* ================= toast ================= */

function toast(msg, { error = false, action = null } = {}) {
  const el = $('toast');
  clearTimeout(ui.toastTimer);
  el.className = `toast${error ? ' error' : ''}`;
  el.replaceChildren(h('span', {}, msg));
  if (action) {
    el.append(h('button', { type: 'button', onclick: () => { el.hidden = true; action[1](); } }, action[0]));
  }
  el.hidden = false;
  ui.toastTimer = setTimeout(() => { el.hidden = true; }, error ? 8000 : 4000);
}

/* ================= keyboard ================= */

function onKeyDown(e) {
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  const typing = t.matches?.('input, textarea, select') || t.isContentEditable;
  const mod = e.ctrlKey || e.metaKey;

  if (mod && !e.altKey && !typing) {
    const k = e.key.toLowerCase();
    if (k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (k === 'y') { e.preventDefault(); redo(); }
    return;
  }
  if (typing || mod || e.altKey) return;

  const sel = ui.selectedId && findEvent(ui.selectedId);
  switch (e.key) {
    case 't': case 'T': goTo(todayStr()); break;
    case 'ArrowLeft': step(-1); break;
    case 'ArrowRight': step(1); break;
    case 'd': case 'D': setView('day'); break;
    case 'w': case 'W': setView('week'); break;
    case '[': togglePanel('leftPanel'); break;
    case ']': togglePanel('rightPanel'); break;
    case 'n': case 'N': {
      e.preventDefault();
      const date = S().view === 'week' && visibleDates().includes(todayStr()) ? todayStr() : ui.date;
      const dur = S().defaultDuration;
      const start = nextFreeSlot(date, dur);
      if (start === null) { toast(`${fmtDateShort(date)} に ${fmtDur(dur)} の空き枠がありません`, { error: true }); break; }
      createAndEdit(date, start, Math.min(1440, start + dur));
      scrollEventIntoView(findEvent(ui.selectedId));
      break;
    }
    case 'Escape': if (ui.selectedId) select(null); break;
    case 'Enter': if (sel) { e.preventDefault(); openDetail(); } break;
    case 'Delete': case 'Backspace': if (sel) { e.preventDefault(); deleteEvent(sel.id); } break;
    case 'ArrowUp': case 'ArrowDown': {
      if (!sel) return;
      e.preventDefault();
      const delta = (e.key === 'ArrowUp' ? -1 : 1) * S().snap;
      if (e.shiftKey) {
        const end = clamp(sel.end + delta, sel.start + S().snap, 1440);
        if (end !== sel.end) updateEvent(sel.id, { end }, `key:${sel.id}`);
      } else {
        const dur = sel.end - sel.start;
        const start = clamp(sel.start + delta, 0, 1440 - dur);
        if (start !== sel.start) updateEvent(sel.id, { start, end: start + dur }, `key:${sel.id}`);
      }
      scrollEventIntoView(findEvent(sel.id));
      break;
    }
    default: return;
  }
}

/* ================= wiring ================= */

function setup() {
  $('btnToday').addEventListener('click', () => goTo(todayStr()));
  $('btnPrev').addEventListener('click', () => step(-1));
  $('btnNext').addEventListener('click', () => step(1));
  $('viewSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setView(b.dataset.view); });
  $('btnLeft').addEventListener('click', () => togglePanel('leftPanel'));
  $('btnRight').addEventListener('click', () => togglePanel('rightPanel'));
  $('btnExport').addEventListener('click', openExport);
  $('exportCopy').addEventListener('click', copyExport);
  $('btnSettings').addEventListener('click', () => {
    fillSettingsForm();
    showSettingsError('');
    $('settingsDialog').showModal();
  });
  $('nowInfo').addEventListener('click', () => {
    const { current, next } = currentAndNext();
    const target = current[0] || next;
    goTo(todayStr());
    if (target) { select(target.id); scrollEventIntoView(target); }
  });

  $('mcPrev').addEventListener('click', () => shiftMiniMonth(-1));
  $('mcNext').addEventListener('click', () => shiftMiniMonth(1));
  $('mcGrid').addEventListener('click', e => { const b = e.target.closest('.mc-day'); if (b) goTo(b.dataset.date); });

  $('calHead').addEventListener('click', e => {
    const dh = e.target.closest('.dh');
    if (!dh || S().view !== 'week') return;
    ui.date = dh.dataset.date;
    ui.miniMonth = ui.date.slice(0, 7);
    setView('day');
  });
  $('cols').addEventListener('pointerdown', onGridPointerDown);

  $('taskForm').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('taskInput');
    if (!input.value.trim()) return;
    try {
      const parsed = parseTaskInput(input.value);
      commit(() => data.tasks.push({ id: uid(), ...parsed }));
      input.value = '';
    } catch (err) {
      toast(err.message, { error: true });
    }
  });
  $('taskList').addEventListener('pointerdown', onTaskPointerDown);
  $('taskList').addEventListener('click', e => {
    const del = e.target.closest('.task-del');
    if (!del) return;
    const id = del.closest('.task').dataset.id;
    const t = findTask(id);
    commit(() => { data.tasks = data.tasks.filter(x => x.id !== id); });
    toast(`タスク「${t.title}」を削除しました`, { action: ['元に戻す', undo] });
  });

  $('agenda').addEventListener('click', e => {
    const li = e.target.closest('.ag-item');
    if (!li) return;
    if (li.dataset.gapDate) {
      const a = +li.dataset.gapStart, b = +li.dataset.gapEnd;
      createAndEdit(li.dataset.gapDate, a, Math.min(b, a + S().defaultDuration));
      return;
    }
    const ev = findEvent(li.dataset.id);
    select(ev.id);
    scrollEventIntoView(ev);
  });
  $('agenda').addEventListener('dblclick', e => {
    const li = e.target.closest('.ag-item');
    if (li && li.dataset.id) openDetail();
  });

  setupDetail();
  setupSettings();
  document.addEventListener('keydown', onKeyDown);

  let lastH = 0;
  new ResizeObserver(() => {
    const hgt = $('calBody').clientHeight;
    if (hgt === lastH) return;
    lastH = hgt;
    if (S().hourHeight === 'auto') requestAnimationFrame(renderGrid);
  }).observe($('calBody'));

  setInterval(() => {
    renderNow();
    renderNowInfo();
    renderAgenda();
  }, 30000);
}

function shiftMiniMonth(dir) {
  const [y, m] = ui.miniMonth.split('-').map(Number);
  const d = new Date(y, m - 1 + dir, 1);
  ui.miniMonth = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  renderMiniCal();
}

function init() {
  load();
  if (matchMedia('(max-width: 960px)').matches) {
    S().leftPanel = false;
    S().rightPanel = false;
  }
  setup();
  render();
  scrollToNowIfToday();
}

init();
