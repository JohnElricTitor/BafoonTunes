// The instrument tabs (MPK mini, Omnichord), like browser tabs:
//   - click a tab to switch: the old instrument slides out, the new one slides in
//   - press and hold a tab, drag it away from the tab bar and let go: that instrument
//     tears off into its own window, right where you let go (another screen, a tablet used
//     as a second screen…)
//   - drag the tab at the top of that window back over the main window's instrument area to
//     dock it again (or close the window, or press Dock)
// The real instrument moves between windows, so it keeps playing, recording and taking MIDI.
import { emit, on } from './state.js';
import { preloadOmni } from './omnichord.js';

const INSTRUMENTS = [
  { id: 'mpk', name: 'MPK mini', view: 'viewMpk' },
  { id: 'omni', name: 'Omnichord', view: 'viewOmni' },
];
const info = id => INSTRUMENTS.find(i => i.id === id);
const TAB_KEY = 'tunes.instrument';

let dev, tabBar, stage, empty;
let current = null;          // the instrument showing in the main window
const torn = new Map();      // id -> { win, ro, mo, timer, view } for instruments in their own window
let finishSlide = null;

/** Elements by id in the main window or any torn-off window. */
export function findInWindows(id) {
  for (const t of torn.values()) {
    if (t.win.closed) continue;
    const e = t.win.document.getElementById(id);
    if (e) return e;
  }
  return null;
}

const viewEl = id => document.getElementById(info(id).view) || findInWindows(info(id).view);
const tabEl = id => tabBar.querySelector(`[data-inst="${id}"]`);
const docked = () => INSTRUMENTS.filter(i => !torn.has(i.id)).map(i => i.id);

export function initInstrumentTabs() {
  dev = document.getElementById('panelInstrument');
  tabBar = dev.querySelector('.inst-tabs');
  stage = dev.querySelector('.inst-stage');
  empty = document.createElement('div');
  empty.className = 'inst-empty hidden';
  empty.innerHTML = '<b>Your instruments are in their own windows.</b><span>Drag a window\'s tab back here to dock it.</span>';
  stage.appendChild(empty);

  for (const t of tabBar.querySelectorAll('[data-inst]')) {
    t.title = `${info(t.dataset.inst).name}: click to show. Drag it out to give it its own window.`;
    tabDrag(t);
  }
  on('popoutCurrent', () => { if (current) tearOff(current); });

  let saved = 'mpk';
  try { saved = localStorage.getItem(TAB_KEY) === 'omni' ? 'omni' : 'mpk'; } catch { /* */ }
  show(saved, false);
}

// ---------------------------------------------------------------- switching

function show(inst, animate) {
  if (torn.has(inst)) { torn.get(inst).win.focus(); return; }
  if (inst === current) return;
  finishSlide?.();
  for (const t of tabBar.querySelectorAll('[data-inst]')) {
    t.classList.toggle('on', t.dataset.inst === inst);
    t.setAttribute('aria-selected', String(t.dataset.inst === inst));
  }
  // the MPK's status and Calibrate only matter while the MPK is showing here
  dev.querySelector('.device-status').classList.toggle('hidden', inst !== 'mpk');
  if (inst === 'omni') preloadOmni();
  try { localStorage.setItem(TAB_KEY, inst); } catch { /* */ }
  empty.classList.add('hidden');

  const incoming = viewEl(inst);
  const outgoing = current && !torn.has(current) ? viewEl(current) : null;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!animate || !outgoing || reduced) {
    for (const id of docked()) viewEl(id).classList.toggle('hidden', id !== inst);
    current = inst;
    return;
  }
  const order = INSTRUMENTS.map(i => i.id);
  const dir = order.indexOf(inst) > order.indexOf(current) ? 'left' : 'right'; // where the old one goes
  current = inst;
  incoming.classList.remove('hidden');
  stage.classList.add('sliding');
  outgoing.classList.add('slide-out', `to-${dir}`);
  incoming.classList.add('slide-in', `from-${dir === 'left' ? 'right' : 'left'}`);
  const done = () => {
    clearTimeout(timer);
    incoming.removeEventListener('animationend', onEnd);
    finishSlide = null;
    stage.classList.remove('sliding');
    outgoing.classList.add('hidden');
    outgoing.classList.remove('slide-out', 'to-left', 'to-right');
    incoming.classList.remove('slide-in', 'from-left', 'from-right');
  };
  const timer = setTimeout(done, 600);
  const onEnd = e => { if (e.target === incoming) done(); };
  incoming.addEventListener('animationend', onEnd);
  finishSlide = done;
}

/** Nothing (or something else) left to show here after a tab left. */
function showSomethingDocked() {
  const left = docked();
  if (left.length) { show(left.includes(current) ? current : left[0], false); return; }
  current = null;
  dev.querySelector('.device-status').classList.add('hidden');
  empty.classList.remove('hidden');
}

// ---------------------------------------------------------------- dragging a tab out

const TEAR_DISTANCE = 60; // px away from the tab bar before letting go tears it off

function tabDrag(tab) {
  let start = null, ghost = null, dragging = false;
  tab.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { tab.setPointerCapture(e.pointerId); } catch { /* */ }
    start = { x: e.clientX, y: e.clientY };
    dragging = false;
  });
  tab.addEventListener('pointermove', e => {
    if (!start) return;
    if (!dragging && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
    if (!dragging) {
      dragging = true;
      ghost = document.createElement('div');
      ghost.className = 'tab-ghost';
      ghost.textContent = `⧉ ${info(tab.dataset.inst).name}`;
      document.body.appendChild(ghost);
      document.body.classList.add('tab-dragging');
    }
    ghost.style.left = `${e.clientX}px`;
    ghost.style.top = `${e.clientY}px`;
    ghost.classList.toggle('ready', farFromBar(e.clientX, e.clientY));
  });
  const end = e => {
    if (!start) return;
    const wasDrag = dragging;
    start = null;
    dragging = false;
    ghost?.remove();
    ghost = null;
    document.body.classList.remove('tab-dragging');
    const inst = tab.dataset.inst;
    if (!wasDrag) { show(inst, true); return; } // a click
    if (e.type === 'pointerup' && farFromBar(e.clientX, e.clientY)) tearOff(inst, { x: e.screenX, y: e.screenY });
  };
  tab.addEventListener('pointerup', end);
  tab.addEventListener('pointercancel', end);
}

function farFromBar(x, y) {
  const r = tabBar.getBoundingClientRect();
  const dx = Math.max(r.left - x, 0, x - r.right);
  const dy = Math.max(r.top - y, 0, y - r.bottom);
  return Math.hypot(dx, dy) > TEAR_DISTANCE;
}

// ---------------------------------------------------------------- torn-off windows

export function tearOff(inst, at) {
  if (torn.has(inst)) { torn.get(inst).win.focus(); return; }
  const view = viewEl(inst);
  finishSlide?.();
  const r = (view.classList.contains('hidden') ? dev : view).getBoundingClientRect();
  const w = Math.round(Math.max(720, r.width + 40)), h = Math.round(Math.max(480, r.height + 70));
  const left = Math.round(at ? at.x - w / 2 : screenX + (outerWidth - w) / 2);
  const top = Math.round(at ? at.y - 20 : screenY + 90);
  const win = open('', `bafoons-inst-${inst}`, `popup,width=${w},height=${h},left=${left},top=${top}`);
  if (!win) { emit('toast', 'The new window was blocked. Allow pop-ups for BafoonsTunes and try again.'); return; }

  const d = win.document;
  d.open();
  d.write(`<!doctype html><html><head><meta charset="utf-8"><title>${info(inst).name} · BafoonsTunes</title></head><body class="popout"></body></html>`);
  d.close();
  for (const s of document.querySelectorAll('link[rel="stylesheet"], style, link[rel="icon"]')) {
    const c = d.importNode(s, true);
    if (s.href) c.href = s.href; // absolute, so it loads in the new window
    d.head.appendChild(c);
  }
  const head = d.createElement('div');
  head.className = 'po-head';
  head.innerHTML = `<button class="po-tab" title="Drag this tab back onto the main window's instruments to dock it">⠿ ${info(inst).name}</button>`
    + '<span class="po-hint">drag the tab back to the main window to dock it</span>'
    + '<button class="btn small po-dock">Dock</button>';
  d.body.append(head);
  d.body.appendChild(view); // moves the real instrument (everything keeps working)
  view.classList.remove('hidden', 'slide-in', 'slide-out', 'to-left', 'to-right', 'from-left', 'from-right');
  view.classList.add('torn');

  const entry = { win, view };
  torn.set(inst, entry); // before choosing what the main window shows next
  tabEl(inst).classList.add('hidden');
  showSomethingDocked();

  const syncBody = () => { d.body.className = `popout ${document.body.className}`; };
  syncBody();
  const mo = new MutationObserver(syncBody); // drag highlights etc. follow along
  mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  const ro = new win.ResizeObserver(() => view.style.setProperty('--dev-h', `${view.clientHeight}px`));
  ro.observe(view);
  head.querySelector('.po-dock').onclick = () => dock(inst);
  dockDrag(head.querySelector('.po-tab'), inst, win);
  win.addEventListener('pagehide', () => dock(inst)); // closing the window docks it
  const timer = setInterval(() => { if (win.closed) dock(inst); }, 500);
  Object.assign(entry, { ro, mo, timer });
  emit('popout', win); // keyboard shortcuts and key releases listen in the new window too
  emit('instruments');
  win.focus();
}

export function dock(inst) {
  const t = torn.get(inst);
  if (!t) return;
  torn.delete(inst);
  clearInterval(t.timer);
  t.ro.disconnect();
  t.mo.disconnect();
  dev.querySelector('.inst-tabs-target')?.classList.remove('inst-tabs-target');
  tabBar.classList.remove('dock-target');
  const view = t.view; // kept, so it comes back even if the window is already gone
  if (view) {
    view.classList.remove('torn');
    view.style.removeProperty('--dev-h');
    view.classList.add('hidden');
    // back in its place among the views (order matters for the slide direction)
    const after = INSTRUMENTS.slice(INSTRUMENTS.findIndex(i => i.id === inst) + 1).map(i => document.getElementById(i.view)).find(Boolean);
    stage.insertBefore(view, after || empty);
  }
  tabEl(inst).classList.remove('hidden');
  try { if (!t.win.closed) t.win.close(); } catch { /* */ }
  emit('instruments');
  current = current && !torn.has(current) && current !== inst ? current : null;
  show(inst, false);
}

/** In a torn-off window: drag its tab over the main window's instrument area to dock it. */
function dockDrag(tab, inst, win) {
  let active = false;
  const overMain = e => {
    // the main window's instrument area, in screen coordinates
    const r = dev.getBoundingClientRect();
    const bx = (outerWidth - innerWidth) / 2;
    const ox = screenX + bx, oy = screenY + (outerHeight - innerHeight) - bx;
    return e.screenX >= ox + r.left - 20 && e.screenX <= ox + r.right + 20
      && e.screenY >= oy + r.top - 30 && e.screenY <= oy + r.bottom + 20;
  };
  tab.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { tab.setPointerCapture(e.pointerId); } catch { /* */ }
    active = true;
    win.document.body.classList.add('tab-dragging');
  });
  tab.addEventListener('pointermove', e => {
    if (!active) return;
    tabBar.classList.toggle('dock-target', overMain(e)); // the main tabs light up
  });
  const end = e => {
    if (!active) return;
    active = false;
    win.document.body.classList.remove('tab-dragging');
    const hit = e.type === 'pointerup' && overMain(e);
    tabBar.classList.remove('dock-target');
    if (hit) dock(inst);
  };
  tab.addEventListener('pointerup', end);
  tab.addEventListener('pointercancel', end);
}

addEventListener('beforeunload', () => { for (const t of torn.values()) { try { t.win.close(); } catch { /* */ } } });
