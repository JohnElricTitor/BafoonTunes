// The three areas of the screen (Sounds, Layers, Instrument) can be:
//   - collapsed to a slim bar (the chevron button; click again or the bar to bring it back)
//   - shown fullscreen on their own (the expand button; Esc or the button again to leave)
//   - resized by dragging the edge between areas (double-click the edge to reset)
// The instrument scales to whatever height its area has. Remembered between sessions.
import { emit } from './state.js';

const $ = id => document.getElementById(id);
const KEY = 'tunes.panels';
const LIB_MIN = 200, LIB_MAX = 520, LIB_DEFAULT = 272;
const DEV_MIN = 240, LAYERS_MIN = 120;

const ui = { libW: LIB_DEFAULT, devH: null, collapsed: { library: false, layers: false, instrument: false } };
try {
  const saved = JSON.parse(localStorage.getItem(KEY));
  if (saved) {
    if (Number.isFinite(saved.libW)) ui.libW = saved.libW;
    if (Number.isFinite(saved.devH)) ui.devH = saved.devH;
    for (const k of Object.keys(ui.collapsed)) ui.collapsed[k] = !!saved.collapsed?.[k];
  }
} catch { /* */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(ui)); } catch { /* */ } };

const NAMES = { library: 'Sounds', layers: 'Layers', instrument: 'Instrument' };
const el = {};
const defaultDevH = () => Math.round((innerHeight - 58) * 0.55 + 100);

const ICON = {
  // chevrons point the way the panel will go
  collapse: { library: '‹', layers: '▴', instrument: '▾' },
  expand: { library: '›', layers: '▾', instrument: '▴' },
  full: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg>',
  popOut: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2h5v5M14 2 8 8M12 10v4H2V4h4"/></svg>',
  popIn: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8v5H3V3h5M8 8l6-6M8 4v4h4"/></svg>',
  exitFull: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg>',
};

export function initPanels() {
  el.app = $('app');
  el.library = $('panelLibrary');
  el.layers = document.querySelector('[data-panel-el="layers"]');
  el.instrument = $('panelInstrument');
  el.stage = document.querySelector('.stage');

  // buttons: collapse + fullscreen in each area's header
  el.ctls = [...document.querySelectorAll('.panel-ctl')]; // kept: the instrument's may move to the pop-out window
  for (const ctl of el.ctls) {
    const p = ctl.dataset.panel;
    ctl.innerHTML = (p === 'instrument' ? `<button class="pc-pop" data-act="pop"></button>` : '')
      + `<button class="pc-full" data-act="full"></button><button class="pc-fold" data-act="fold"></button>`;
    ctl.addEventListener('pointerdown', e => e.stopPropagation()); // don't scrub / drag what's underneath
    ctl.querySelector('.pc-full').onclick = e => { e.stopPropagation(); toggleFullscreen(p); };
    ctl.querySelector('.pc-fold').onclick = e => { e.stopPropagation(); setCollapsed(p, !ui.collapsed[p]); };
  }
  // ⧉ tears the showing instrument off into its own window (tearoff.js); dragging its tab out does too
  document.querySelector('.panel-ctl[data-panel="instrument"] .pc-pop').onclick = e => { e.stopPropagation(); emit('popoutCurrent'); };
  document.querySelector('.panel-rail[data-panel="library"]').onclick = () => setCollapsed('library', false);
  // a collapsed Layers / Instrument bar opens again when clicked
  for (const p of ['layers', 'instrument']) {
    el[p].addEventListener('click', e => {
      if (ui.collapsed[p] && !e.target.closest('button, .ruler, .device-export')) setCollapsed(p, false);
    });
  }

  // drag handles
  dragHandle(document.querySelector('.split-v[data-split="library"]'), e => {
    ui.libW = clamp(e.clientX - el.app.getBoundingClientRect().left, LIB_MIN, LIB_MAX);
  }, () => { ui.libW = LIB_DEFAULT; });
  dragHandle(document.querySelector('.split-h[data-split="instrument"]'), e => {
    ui.devH = clampDevH(el.stage.getBoundingClientRect().bottom - e.clientY);
  }, () => { ui.devH = null; });

  // the instrument sizes itself from its area's real height
  new ResizeObserver(() => el.instrument.style.setProperty('--dev-h', `${el.instrument.clientHeight}px`)).observe(el.instrument);
  addEventListener('resize', () => apply());
  document.addEventListener('fullscreenchange', renderButtons);
  apply();
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function clampDevH(h) {
  const stage = el.stage.getBoundingClientRect();
  const stageH = stage.height || innerHeight - 58;
  // no taller than the instrument can use: in a narrow window it's limited by its width,
  // so extra height would just be empty space (better given to the layers)
  const useful = (stage.width - 40) / 1.795 + 104 + 6;
  return Math.round(clamp(Math.min(h, useful), DEV_MIN, Math.max(DEV_MIN, stageH - LAYERS_MIN)));
}

function dragHandle(handle, onMove, onReset) {
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { handle.setPointerCapture(e.pointerId); } catch { /* */ }
    document.body.classList.add('resizing');
    let raf = 0;
    const move = ev => { onMove(ev); if (!raf) raf = requestAnimationFrame(() => { raf = 0; apply(false); }); };
    const up = () => {
      document.body.classList.remove('resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      apply();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('dblclick', () => { onReset(); apply(); });
}

export function setCollapsed(p, on) {
  if (on && document.fullscreenElement === el[p]) document.exitFullscreen?.();
  ui.collapsed[p] = on;
  // never fold both Layers and Instrument: the stage would be empty
  if (on && p === 'layers' && ui.collapsed.instrument) ui.collapsed.instrument = false;
  if (on && p === 'instrument' && ui.collapsed.layers) ui.collapsed.layers = false;
  apply();
}

function toggleFullscreen(p) {
  const doc = el[p].ownerDocument; // the pop-out window has its own fullscreen
  if (doc.fullscreenElement) { doc.exitFullscreen?.(); return; }
  if (ui.collapsed[p]) setCollapsed(p, false);
  el[p].requestFullscreen?.().catch(() => emit('toast', 'Fullscreen is not available here.'));
}



function apply(persist = true) {
  const c = ui.collapsed;
  el.app.style.setProperty('--lib-w', c.library ? '40px' : `${Math.round(ui.libW)}px`);
  el.library.classList.toggle('collapsed', c.library);
  el.layers.classList.toggle('collapsed', c.layers);
  el.instrument.classList.toggle('collapsed', c.instrument);
  el.stage.classList.toggle('layers-collapsed', c.layers);
  el.stage.classList.toggle('instrument-collapsed', c.instrument);
  // the instrument's height: fixed (resizable) when both areas are open, otherwise it fills
  el.instrument.style.height = c.layers || c.instrument ? '' : `${clampDevH(ui.devH ?? defaultDevH())}px`;
  renderButtons();
  if (persist) save();
  emit('panels');
}

function renderButtons() {
  for (const ctl of el.ctls || []) {
    const p = ctl.dataset.panel;
    const isFull = el[p].ownerDocument.fullscreenElement === el[p];
    const full = ctl.querySelector('.pc-full');
    const fold = ctl.querySelector('.pc-fold');
    full.innerHTML = isFull ? ICON.exitFull : ICON.full;
    full.title = isFull ? `Leave fullscreen (Esc)` : `Show ${NAMES[p]} fullscreen`;
    fold.textContent = ui.collapsed[p] ? ICON.expand[p] : ICON.collapse[p];
    fold.title = ui.collapsed[p] ? `Show ${NAMES[p]}` : `Collapse ${NAMES[p]}`;
    fold.classList.toggle('hidden', isFull);
    const popBtn = ctl.querySelector('.pc-pop');
    if (popBtn) {
      popBtn.innerHTML = ICON.popOut;
      popBtn.title = 'Give this instrument its own window (or drag its tab out)';
    }
  }
}
