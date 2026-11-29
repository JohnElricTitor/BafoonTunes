// The Omnichord: a second instrument, in its own tab next to the MPK mini. It works like
// omnichord.amplib.app (itself modelled on the Suzuki Omnichord), with the same sounds:
//   - chord buttons: 12 roots x 7 chord types. Click one to start the chord, click it again to stop.
//   - strum plate: drag across it to play the chord's notes one by one, like a harp.
//   - rhythm machine: the Omnichord's rhythms at the song's tempo, in time with the timeline.
//   - voices: Harp, Organ, Vibes, Guitar, Strings (synthesized, see omni-sounds.js), chosen
//     separately for the chords and the strum plate. Dropping any sound from the Sounds panel
//     onto the chords or the plate makes it "Custom".
//   - FX: the Omnichord's echo + room.
// Everything played here records into the selected layer like MPK notes, so it plays back
// and exports (FX included: recording adds "Omnichord FX" to the layer).
import { state, emit, on, drag, mod, clamp, OMNI_DEFAULTS } from './state.js';
import { engine, getSound, isPitched, loadSound, startVoice, releaseVoice, killVoice } from './engine.js';
import { tp, recordOn, recordOff, currentBeat, beatDur, setBpm } from './transport.js';
import { buildChain } from './effects.js';
import { OMNI_VOICES, OMNI_VOICE_IDS, OMNI_PATTERNS, voiceSoundId } from './omni-sounds.js';
import { addLayerEffect } from './tracks.js';

export const ROOTS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const CHORDS = [
  { label: '', name: 'major', iv: [0, 4, 7] },
  { label: 'm', name: 'minor', iv: [0, 3, 7] },
  { label: 'M7', name: 'major 7th', iv: [0, 4, 7, 11] },
  { label: 'm7', name: 'minor 7th', iv: [0, 3, 7, 10] },
  { label: '7', name: '7th', iv: [0, 4, 7, 10] },
  { label: '+', name: 'augmented', iv: [0, 4, 8] },
  { label: '°', name: 'diminished', iv: [0, 3, 6] },
];
const chordName = (r, t) => ROOTS[r] + CHORDS[t].label;

// Voicing, as on omnichord.amplib.app (MIDI: C2 = 36, C3 = 48):
//   chord buttons: the root in octave 2 for weight, then the chord in root position in octave 3.
//   strum plate:   the chord in root position repeated from octave 2 up through octave 6, leaving out
//                  notes that spill past octave 6. So the keys start on the chord's root and their
//                  number depends on the chord (Am: 13, C: 15, 4-note chords up to 20).
const chordTones = (root, type) => CHORDS[type].iv.map(i => root + i); // may run into the next octave
function chordNotes(root, type) {
  return [36 + root, ...chordTones(root, type).map(n => 48 + n)];
}
function strumNotes(root, type) {
  const out = [];
  for (let oct = 2; oct <= 6; oct++) {
    for (const n of chordTones(root, type)) if (oct + Math.floor(n / 12) <= 6) out.push(12 * (oct + 1) + n);
  }
  return out;
}

// ---------------------------------------------------------------- sounds

const isPreset = v => OMNI_VOICE_IDS.includes(v);
const presetOf = v => OMNI_VOICES.find(p => p.id === v);
/** The sound id a part plays: an Omnichord voice, or a custom sound dropped on it. */
const soundIdFor = part => (isPreset(state.omni[part]) ? voiceSoundId(part, state.omni[part]) : state.omni[part]);

/** The sound to play (loads/renders it if needed; null if it isn't ready yet). */
function soundFor(id) {
  const s = getSound(id);
  if (!s) return null;
  if (!s.loaded) { loadSound(id); return null; }
  return s;
}

// The Omnichord's own drums (rendered from the library) or the app's sampled kits.
const KITS = {
  omni: { name: 'Omnichord', k: 'omni-kick', s: 'omni-snare', h: 'omni-hat-closed', o: 'omni-hat-open', r: 'omni-rim', c: 'omni-snare', rd: 'omni-hat-closed' },
  acoustic: { name: 'Acoustic', k: 'acoustic-kick', s: 'acoustic-snare', c: 'acoustic-clap', h: 'acoustic-hat-closed', o: 'acoustic-hat-open', r: 'acoustic-rim', rd: 'acoustic-ride' },
  electronic: { name: 'Electronic', k: 'electronic-kick', s: 'electronic-snare', c: 'electronic-clap', h: 'electronic-hat-closed', o: 'electronic-hat-open', r: 'electronic-rim', rd: 'acoustic-ride' },
};
export const KIT_IDS = Object.keys(KITS);

// ---------------------------------------------------------------- rhythm machine

// The Omnichord's rhythms (from the library), plus House and Techno. 16th-note steps;
// each drum is a list of step velocities (0 = rest).
const p16 = s => [...s].map(c => ({ X: 1, x: 0.75, o: 0.42 }[c] || 0));
export const RHYTHMS = Object.fromEntries([
  ...OMNI_PATTERNS.map(p => [p.id, { name: p.label, steps: p.steps, kit: 'omni', k: p.kick, s: p.snare, h: p.hihatC, o: p.hihatO, r: p.rim }]),
  ['house', { name: 'House', steps: 16, kit: 'electronic', k: p16('X...X...X...X...'), c: p16('....X.......X...'), o: p16('..x...x...x...x.'), h: p16('o...o...o...o...') }],
  ['techno', { name: 'Techno', steps: 16, kit: 'electronic', k: p16('X...X...X...X...'), h: p16('..X...X...X...X.'), rd: p16('o.o.o.o.o.o.o.o.'), c: p16('....x.......x...') }],
]);
export const RHYTHM_IDS = Object.keys(RHYTHMS);
const ROLES = ['k', 's', 'c', 'h', 'o', 'r', 'rd'];

const rhythm = { on: false, step: 0, next: 0, timer: 0 };
const LOOKAHEAD = 0.12;

function startRhythm() {
  const ctx = engine.ctx;
  if (ctx.state !== 'running') ctx.resume();
  loadKit();
  rhythm.on = true;
  syncRhythm();
  clearInterval(rhythm.timer);
  rhythm.timer = setInterval(tickRhythm, 25);
  tickRhythm();
  ui?.renderRhythm();
}

export function stopRhythm() {
  rhythm.on = false;
  clearInterval(rhythm.timer);
  ui?.renderRhythm();
}

const loadKit = () => { for (const id of new Set(Object.values(KITS[state.omni.kit]))) if (engine.sounds.has(id)) loadSound(id); };

/** Line the steps up with the timeline's beats while it plays (or start straight away). */
function syncRhythm() {
  if (!rhythm.on) return;
  const t = engine.ctx.currentTime + 0.03;
  if (tp.playing) {
    const b = currentBeat(t);
    rhythm.step = Math.ceil(b * 4 - 1e-6);
    rhythm.next = t + (rhythm.step / 4 - b) * beatDur();
  } else {
    rhythm.step = 0;
    rhythm.next = t;
  }
}

function tickRhythm() {
  if (!rhythm.on) return;
  const R = RHYTHMS[state.omni.rhythm];
  const kit = KITS[state.omni.kit];
  const now = engine.ctx.currentTime;
  if (rhythm.next < now - 0.2) syncRhythm(); // fell behind (tab was asleep): skip ahead
  while (rhythm.next < now + LOOKAHEAD) {
    const i = mod(rhythm.step, R.steps);
    if (i % 4 === 0) ui?.beatAt(rhythm.next, i / 4); // the beat lights on the screen
    for (const role of ROLES) {
      const v = R[role]?.[i];
      if (v > 0 && kit[role]) drumHit(kit[role], v, rhythm.next);
    }
    rhythm.step++;
    rhythm.next += beatDur() / 4;
  }
}

// The app's velocity curve isn't linear; the Omnichord's drums are, so undo the curve for them.
const linearVel = v => (v <= 0.12 ? 0.01 : Math.pow((v - 0.12) / 0.88, 2 / 3));

function drumHit(id, vel, when) {
  const s = getSound(id);
  if (!s?.loaded) return;
  const omniKit = s.category === 'omni';
  const v = omniKit ? linearVel(vel) : vel;
  const g = state.omni.drumLevel * (omniKit ? 1 : 0.7);
  startVoice(engine.ctx, omniOut(), s, 60, v, when, { gain: g });
  take({ s: id, n: 60, v: round(v), g: round(g), r: 0.05 }, { at: when, offAt: when + 0.01, drum: true });
}

// ---------------------------------------------------------------- recording

// Notes go into the selected layer like MPK notes. Remember which layer got Omnichord notes,
// so that when the take ends it can get the Omnichord's FX (and a word about the rhythm).
let seq = 0;
const takeInfo = { layer: null, drums: false };
/** Record a note: starts now (or at `at`), ends at `offAt` (or when recordOff(key) is called). */
function take(ev, { at, offAt, key = `o${++seq}`, drum = false } = {}) {
  const rec = tp.rec;
  if (!rec) return;
  const before = rec.events.length;
  recordOn(key, ev, at);
  if (offAt !== undefined) recordOff(key, offAt);
  if (rec.events.length > before) {
    takeInfo.layer = rec.layer;
    if (drum) takeInfo.drums = true;
  }
}

function takeFinished() {
  const layer = takeInfo.layer;
  if (!layer || tp.rec?.layer === layer) return; // still recording into it (overdub moves on per pass)
  const drums = takeInfo.drums;
  takeInfo.layer = null;
  takeInfo.drums = false;
  if (state.omni.fx && !(layer.effects || []).some(e => e.type === 'omnifx')) addLayerEffect(layer, 'omnifx');
  if (drums && rhythm.on) emit('toast', 'The rhythm was recorded into the layer too. Stop the rhythm if you only want to hear it once.');
}

// ---------------------------------------------------------------- FX + output

// Voices → [Omnichord FX] → the Omnichord's bus. Rebuilt when FX is switched, and by Stop
// (which also cuts the echo tails).
let out = null, fxChain = null;
function omniOut() {
  if (!out) buildOut();
  return out;
}
function buildOut() {
  const ctx = engine.ctx;
  const old = { out, fxChain };
  out = ctx.createGain();
  if (state.omni.fx) {
    fxChain = buildChain(ctx, [{ type: 'omnifx', amount: 1 }], state.bpm);
    out.connect(fxChain.input);
    fxChain.output.connect(engine.omniBus);
  } else {
    fxChain = null;
    out.connect(engine.omniBus);
  }
  if (old.out) {
    const at = ctx.currentTime;
    old.out.gain.setTargetAtTime(0, at, 0.02);
    setTimeout(() => { try { old.out.disconnect(); } catch { /* */ } old.fxChain?.dispose(); }, 400);
  }
}

// ---------------------------------------------------------------- chords & strumming

const CUSTOM_CHORD_REL = 0.35;
const OMNI_CHORD_REL = 1.1;  // the Omnichord's chords fade out gently when switched off
const CUSTOM_STRUM_LEN = 1.4; // a custom strum sound rings this long, then fades
const CUSTOM_STRUM_REL = 0.7;
let current = { root: 0, type: 0 }; // the chord the strum plate plays (the last one clicked)
let chordVoices = [];
let chordOn = false; // a chord is sounding (click it again, or another chord, to change)
let chordRel = CUSTOM_CHORD_REL;
const strumVoices = new Map();

function noteEvent(id, s, n, vel, g, r) {
  const ev = { s: id, n, v: vel, g: round(g), r };
  if (!isPitched(s)) ev.p = 1; // a one-shot sample used as an instrument: play it pitched
  return ev;
}

/**
 * Click a chord: it starts and keeps sounding (like omnichord.amplib.app). Clicking it again
 * stops it; clicking another chord switches to that one. The strum plate always plays the
 * last chord clicked, sounding or not.
 */
export function pressChord(root, type) {
  const ctx = engine.ctx;
  if (!ctx) return;
  if (ctx.state !== 'running') ctx.resume();
  const same = current.root === root && current.type === type;
  if (chordOn && same) { releaseChord(); return; }
  releaseChord();
  current = { root, type };
  const id = soundIdFor('chord');
  const s = soundFor(id);
  if (!s) { ui?.renderChord(false); return; } // still rendering/loading: pick the chord for strumming
  chordOn = true;
  ui?.renderChord(true);
  const preset = isPreset(state.omni.chord);
  const g = state.omni.chordLevel * (preset ? 1 : 0.75);
  const vel = preset ? 1 : 0.7;
  chordRel = preset ? OMNI_CHORD_REL : CUSTOM_CHORD_REL;
  const now = ctx.currentTime;
  for (const n of chordNotes(root, type)) {
    const v = startVoice(ctx, omniOut(), s, n, vel, now, { gain: g, pitched: !isPitched(s) });
    if (!v) continue;
    const key = `oc${n}`;
    chordVoices.push({ v, key });
    take(noteEvent(id, s, n, vel, g, chordRel), { key });
  }
}

export function releaseChord() {
  if (!engine.ctx) return;
  const now = engine.ctx.currentTime;
  for (const { v, key } of chordVoices) {
    releaseVoice(v, now, chordRel);
    recordOff(key);
  }
  chordVoices = [];
  chordOn = false;
  ui?.renderChord(false);
}

/** Pluck string i (0 = lowest) of the strum plate. */
export function pluck(i) {
  const ctx = engine.ctx;
  if (!ctx) return;
  if (ctx.state !== 'running') ctx.resume();
  ui?.flashString(i);
  const id = soundIdFor('strum');
  const s = soundFor(id);
  if (!s) return;
  const n = strumNotes(current.root, current.type)[i];
  if (n === undefined) return; // a key from the previous chord (it had more keys)
  const now = ctx.currentTime;
  const prev = strumVoices.get(i);
  if (prev && !prev.ended) killVoice(prev, now);
  const preset = presetOf(state.omni.strum);
  const g = state.omni.strumLevel * (preset ? 1 : 0.9);
  const vel = preset ? 1 : 0.75;
  const v = startVoice(ctx, omniOut(), s, n, vel, now, { gain: g, pitched: !isPitched(s) });
  if (!v) return;
  // the Omnichord's plucks ring out on their own; a custom sound is faded after a while
  const ring = preset ? preset.strum.decay * 6 : CUSTOM_STRUM_LEN;
  if (!preset) releaseVoice(v, now + CUSTOM_STRUM_LEN, CUSTOM_STRUM_REL);
  strumVoices.set(i, v);
  take(noteEvent(id, s, n, vel, g, preset ? 0.05 : CUSTOM_STRUM_REL), { offAt: now + ring });
}

/** Stop button: silence the Omnichord (the voices themselves are cut by silenceAll). */
export function stopOmni() {
  stopRhythm();
  chordVoices = [];
  chordOn = false;
  strumVoices.clear();
  if (out) buildOut(); // cut the echo tails too
  ui?.renderChord(false);
}

const round = x => Math.round(x * 1000) / 1000;

// ---------------------------------------------------------------- settings

/** Clean up saved Omnichord settings (from a project file). */
export function sanitizeOmni(o) {
  const out = { ...OMNI_DEFAULTS };
  // settings saved before the Omnichord had its own voices (no FX switch yet; never released) start fresh
  if (!o || typeof o !== 'object' || typeof o.fx !== 'boolean') return out;
  for (const part of ['chord', 'strum']) {
    if (typeof o[part] === 'string' && (isPreset(o[part]) || engine.sounds.has(o[part]))) out[part] = o[part];
  }
  if (RHYTHM_IDS.includes(o.rhythm)) out.rhythm = o.rhythm;
  if (KIT_IDS.includes(o.kit)) out.kit = o.kit;
  for (const k of ['chordLevel', 'strumLevel', 'drumLevel']) if (Number.isFinite(+o[k])) out[k] = clamp(+o[k], 0, 2);
  if (typeof o.fx === 'boolean') out.fx = o.fx;
  return out;
}

function setOption(k, v) {
  state.omni[k] = v;
  if (k === 'chord' || k === 'strum') loadSound(soundIdFor(k));
  if (k === 'rhythm') {
    state.omni.kit = RHYTHMS[v].kit; // the Omnichord's own drums; house/techno on the electronic kit
    loadKit();
  }
  if (k === 'kit') loadKit();
  if (k === 'fx' && out) buildOut();
  ui?.renderControls();
  emit('change');
}

// ---------------------------------------------------------------- the panel

let ui = null;
// sounds dropped onto the chords / plate this session, so the screen can step back to them
const customs = { chord: null, strum: null };

// The settings screen: one row per setting. ◀ ▶ (or a click, the mouse wheel, or the arrow
// keys once the screen is focused) change the value; volume rows are bars you can drag.
const SCREEN_ROWS = [
  { k: 'chord', label: 'CHORD', hint: 'The sound of the chord buttons. Drop a sound on the chords for Custom.', options: () => voiceOptions('chord') },
  { k: 'strum', label: 'STRUM', hint: 'The sound of the strum plate. Drop a sound on the plate for Custom.', options: () => voiceOptions('strum') },
  { k: 'rhythm', label: 'RHYTHM', hint: 'The drum pattern (start it with the RHYTHM button)', options: () => RHYTHM_IDS.map(id => ({ v: id, t: RHYTHMS[id].name })) },
  { k: 'kit', label: 'KIT', hint: 'The drums the rhythm plays on', options: () => KIT_IDS.map(id => ({ v: id, t: KITS[id].name })) },
  { k: 'tempo', label: 'TEMPO', hint: 'The song tempo (same as BPM at the top)', num: { get: () => state.bpm, set: v => setBpm(v), min: 40, max: 240, fmt: v => `${v} BPM` } },
  { k: 'theme', label: 'THEME', hint: 'How the Omnichord looks', options: () => THEMES, get: () => theme, set: v => setTheme(v) },
];

// Looks (an app preference, not saved in songs).
const THEMES = [
  { v: 'island', t: 'Island' },
  { v: 'blossom', t: 'Blossom' },
  { v: 'starry', t: 'Starry' },
];
const THEME_KEY = 'tunes.omniTheme';
let theme = 'island';
try { const t = localStorage.getItem(THEME_KEY); if (THEMES.some(x => x.v === t)) theme = t; } catch { /* */ }
let themeRoot = null;
function setTheme(v) {
  theme = v;
  try { localStorage.setItem(THEME_KEY, v); } catch { /* */ }
  if (themeRoot) for (const t of THEMES) themeRoot.classList.toggle(`th-${t.v}`, t.v === v);
  ui?.renderScreen();
}
// The volume knobs under the screen.
const KNOBS = [
  { k: 'chordLevel', label: 'CHORDS', name: 'CHORD VOL' },
  { k: 'strumLevel', label: 'STRUM', name: 'STRUM VOL' },
  { k: 'drumLevel', label: 'DRUMS', name: 'DRUM VOL' },
];
const knobAngle = v => -135 + (v / 2) * 270; // 0..2 → -135°..+135° (1 = straight up)

function voiceOptions(part) {
  const list = OMNI_VOICES.map(v => ({ v: v.id, t: v.name }));
  const custom = isPreset(state.omni[part]) ? customs[part] : state.omni[part];
  if (custom && getSound(custom)) list.push({ v: custom, t: `CUSTOM ${getSound(custom).name}` });
  return list;
}

/** Step a setting by dir (+1 / -1). */
function stepRow(row, dir) {
  if (row.num) {
    row.num.set(clamp(row.num.get() + dir, row.num.min, row.num.max));
  } else {
    const opts = row.options();
    const cur = row.get ? row.get() : state.omni[row.k];
    const next = opts[mod(Math.max(0, opts.findIndex(o => o.v === cur)) + dir, opts.length)].v;
    if (row.set) row.set(next); else setOption(row.k, next);
  }
}

let levelSaveTimer = 0;
function setLevel(k, v) {
  state.omni[k] = clamp(v, 0, 2);
  ui?.renderKnobs(k);
  clearTimeout(levelSaveTimer);
  levelSaveTimer = setTimeout(() => emit('change'), 300);
}

export function buildOmnichord(root) {
  themeRoot = root;
  setTheme(theme);
  root.innerHTML = `
    <div class="omni-side">
      <div class="omni-screen" tabindex="0" title="Click a value or its arrows to change it. Scroll over a row, or click here and use the arrow keys.">
        <div class="scr-head">
          <span class="scr-brand">OMNICHORD</span>
          <span class="scr-beats"></span>
        </div>
        <div class="scr-chord"><b></b><span></span></div>
        <div class="scr-rows"></div>
        <div class="scr-foot"></div>
      </div>
      <div class="omni-knobs">
        ${KNOBS.map(n => `<div class="omni-knob" data-k="${n.k}" title="${n.label[0] + n.label.slice(1).toLowerCase()} volume: drag up or down (or scroll). Double-click to reset.">
          <div class="knob-ring"><div class="knob-cap"><i></i></div></div><span>${n.label}</span></div>`).join('')}
      </div>
      <div class="omni-hw">
        <button class="hw-btn omni-rhythm-btn" title="Start or stop the rhythm (it plays at the song's tempo)"><i class="led"></i>RHYTHM</button>
        <button class="hw-toggle omni-fx-switch" role="switch" title="FX: the Omnichord's echo and room">
          <span class="sw-label">FX</span>
          <span class="sw-slot"><span class="sw-lever"></span></span>
          <span class="sw-states"><b>ON</b><b>OFF</b></span>
          <i class="led"></i>
        </button>
      </div>
    </div>
    <div class="omni-grid"></div>
    <div class="omni-plate" title="Strum plate: drag across it to strum the chord">
      <div class="omni-strings"></div>
    </div>`;
  const grid = root.querySelector('.omni-grid');
  const plate = root.querySelector('.omni-plate');
  const strings = root.querySelector('.omni-strings');
  const screen = root.querySelector('.omni-screen');
  const rowsEl = root.querySelector('.scr-rows');
  const foot = root.querySelector('.scr-foot');
  const beatsEl = root.querySelector('.scr-beats');

  // chord buttons
  const buttons = [];
  CHORDS.forEach((c, t) => ROOTS.forEach((r, ri) => {
    const b = document.createElement('button');
    b.className = 'omni-btn';
    b.style.setProperty('--h', String(ri * 30));
    b.textContent = r + c.label;
    b.title = `${r} ${c.name}: click to play, click again to stop`;
    b.dataset.r = ri;
    b.dataset.t = t;
    grid.appendChild(b);
    buttons.push(b);
  }));
  // click on / click off (pointerdown, so it reacts as fast as a key press)
  grid.addEventListener('pointerdown', e => {
    const b = e.target.closest('.omni-btn');
    if (!b || e.button !== 0) return;
    e.preventDefault();
    pressChord(+b.dataset.r, +b.dataset.t);
  });

  // strum plate: one key per note of the current chord, low (bottom) to high (top)
  let stringEls = [];
  const buildKeys = () => {
    const n = strumNotes(current.root, current.type).length;
    if (stringEls.length === n) return;
    strings.innerHTML = '';
    stringEls = [];
    for (let i = n - 1; i >= 0; i--) {
      const s = document.createElement('div');
      s.className = 'omni-string';
      strings.appendChild(s);
      stringEls[i] = s;
    }
  };
  buildKeys();
  let strumPointer = null, lastString = -1;
  const stringAt = e => {
    const r = strings.getBoundingClientRect();
    const n = stringEls.length;
    return clamp(Math.floor((1 - (e.clientY - r.top) / r.height) * n), 0, n - 1);
  };
  plate.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    strumPointer = e.pointerId;
    try { plate.setPointerCapture(e.pointerId); } catch { /* keeps working without capture */ }
    lastString = stringAt(e);
    pluck(lastString);
  });
  plate.addEventListener('pointermove', e => {
    if (e.pointerId !== strumPointer) return;
    const i = stringAt(e);
    if (i === lastString) return;
    const dir = i > lastString ? 1 : -1;
    for (let k = lastString + dir; k !== i + dir; k += dir) pluck(k); // fast swipes still hit every string
    lastString = i;
  });
  const endStrum = e => { if (e.pointerId === strumPointer) strumPointer = null; };
  plate.addEventListener('pointerup', endStrum);
  plate.addEventListener('pointercancel', endStrum);

  // drag a sound from the Sounds panel onto the chords or the strum plate: "Custom"
  for (const [el, k] of [[grid, 'chord'], [plate, 'strum']]) {
    el.addEventListener('dragover', e => {
      if (drag.current?.type !== 'sound') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('drop-hover');
    });
    el.addEventListener('dragleave', e => { if (!el.contains(e.relatedTarget)) el.classList.remove('drop-hover'); });
    el.addEventListener('drop', e => {
      el.classList.remove('drop-hover');
      if (drag.current?.type !== 'sound') return;
      e.preventDefault();
      const s = getSound(drag.current.id);
      if (!s) return;
      customs[k] = s.id;
      setOption(k, s.id);
      ui.flash(`${k === 'chord' ? 'CHORD' : 'STRUM'} = CUSTOM`);
    });
  }

  // ---- the screen
  let selected = 0;
  const rowEls = SCREEN_ROWS.map((row, i) => {
    const el = document.createElement('div');
    el.className = 'scr-row';
    el.title = row.hint;
    el.innerHTML = `<span class="scr-label">${row.label}</span><button class="scr-arrow" data-d="-1" tabindex="-1">◀</button><span class="scr-val"></span><button class="scr-arrow" data-d="1" tabindex="-1">▶</button>`;
    el.addEventListener('pointerenter', () => { selected = i; ui.renderSelection(); });
    el.addEventListener('wheel', e => { e.preventDefault(); stepRow(row, e.deltaY < 0 ? 1 : -1); }, { passive: false });
    for (const a of el.querySelectorAll('.scr-arrow')) a.addEventListener('click', () => stepRow(row, +a.dataset.d));
    el.querySelector('.scr-val').addEventListener('click', () => stepRow(row, 1));
    rowsEl.appendChild(el);
    return el;
  });

  // ---- volume knobs: drag up/down (like the MPK's knobs), scroll, double-click = the Omnichord's balance
  const knobEls = {};
  for (const n of KNOBS) {
    const el = root.querySelector(`.omni-knob[data-k="${n.k}"]`);
    knobEls[n.k] = el;
    const showValue = () => ui.flash(`${n.name} ${'▮'.repeat(Math.round(state.omni[n.k] * 5))}${'▯'.repeat(10 - Math.round(state.omni[n.k] * 5))} ${state.omni[n.k].toFixed(1)}`);
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch { /* */ }
      const y0 = e.clientY, v0 = state.omni[n.k];
      el.classList.add('turning');
      const move = ev => { setLevel(n.k, v0 + (y0 - ev.clientY) / 90); showValue(); };
      const up = () => { el.classList.remove('turning'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      showValue();
    });
    el.addEventListener('wheel', e => { e.preventDefault(); setLevel(n.k, Math.round((state.omni[n.k] + (e.deltaY < 0 ? 0.1 : -0.1)) * 10) / 10); showValue(); }, { passive: false });
    el.addEventListener('dblclick', () => { setLevel(n.k, 1); showValue(); });
  }

  // ---- FX: a flip switch with an LED
  const fxSwitch = root.querySelector('.omni-fx-switch');
  fxSwitch.onclick = () => { setOption('fx', !state.omni.fx); ui.flash(`FX ${state.omni.fx ? 'ON' : 'OFF'}`); };
  // arrow keys while the screen has focus (and keep them away from the keyboard shortcuts)
  screen.addEventListener('keydown', e => {
    const row = SCREEN_ROWS[selected];
    const keys = { ArrowUp: () => { selected = mod(selected - 1, SCREEN_ROWS.length); ui.renderSelection(); },
      ArrowDown: () => { selected = mod(selected + 1, SCREEN_ROWS.length); ui.renderSelection(); },
      ArrowLeft: () => stepRow(row, -1), ArrowRight: () => stepRow(row, 1), Enter: () => stepRow(row, 1) };
    if (!keys[e.key]) return;
    e.preventDefault();
    e.stopPropagation();
    keys[e.key]();
  });

  const rhythmBtn = root.querySelector('.omni-rhythm-btn');
  rhythmBtn.onclick = () => (rhythm.on ? stopRhythm() : startRhythm());

  let flashTimer = 0, beatTimers = [];
  ui = {
    renderControls() { this.renderScreen(); this.renderKnobs(); this.renderRhythm(); },
    renderKnobs(only) {
      for (const n of KNOBS) {
        if (only && only !== n.k) continue;
        knobEls[n.k].querySelector('.knob-cap').style.transform = `rotate(${knobAngle(state.omni[n.k])}deg)`;
        knobEls[n.k].style.setProperty('--fill', `${(state.omni[n.k] / 2) * 270}deg`);
      }
      fxSwitch.classList.toggle('on', !!state.omni.fx);
      fxSwitch.setAttribute('aria-checked', String(!!state.omni.fx));
    },
    renderScreen() {
      SCREEN_ROWS.forEach((row, i) => {
        const el = rowEls[i];
        if (row.num) {
          el.querySelector('.scr-val').textContent = row.num.fmt(row.num.get());
        } else {
          const cur = row.get ? row.get() : state.omni[row.k];
          const o = row.options().find(x => x.v === cur);
          el.querySelector('.scr-val').textContent = (o?.t || '—').toUpperCase();
        }
      });
      this.renderSelection();
    },
    renderSelection() { rowEls.forEach((el, i) => el.classList.toggle('sel', i === selected)); },
    renderRhythm() {
      rhythmBtn.classList.toggle('on', rhythm.on);
      const beats = RHYTHMS[state.omni.rhythm].steps / 4;
      if (beatsEl.children.length !== beats) beatsEl.innerHTML = '<i></i>'.repeat(beats);
      if (!rhythm.on) { beatTimers.forEach(clearTimeout); beatTimers = []; beatsEl.querySelectorAll('i').forEach(d => d.classList.remove('on')); }
      foot.textContent = rhythm.on ? `▶ ${RHYTHMS[state.omni.rhythm].name.toUpperCase()}` : 'RHYTHM OFF';
    },
    /** Light beat n's dot when the audio gets there. */
    beatAt(when, n) {
      const ms = Math.max(0, (when - engine.ctx.currentTime) * 1000);
      beatTimers.push(setTimeout(() => {
        beatTimers.shift();
        if (!rhythm.on) return;
        beatsEl.querySelectorAll('i').forEach((d, j) => d.classList.toggle('on', j === n));
      }, ms));
    },
    flash(text) {
      foot.textContent = text;
      foot.classList.add('flash');
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => { foot.classList.remove('flash'); this.renderRhythm(); }, 1400);
    },
    renderChord(down) {
      buildKeys(); // the key count follows the chord
      for (const b of buttons) {
        const me = +b.dataset.r === current.root && +b.dataset.t === current.type;
        b.classList.toggle('current', me);
        b.classList.toggle('down', me && down);
      }
      screen.querySelector('.scr-chord b').textContent = chordName(current.root, current.type);
      plate.style.setProperty('--ch', String(current.root * 30)); // the keys take the chord's colour
      plate.classList.toggle('on', down);
      screen.querySelector('.scr-chord span').textContent = down ? '● PLAYING' : 'STRUM READY';
      screen.querySelector('.scr-chord').classList.toggle('on', down);
    },
    flashString(i) {
      const el = stringEls[i];
      if (!el) return;
      el.classList.remove('hit');
      void el.offsetWidth; // restart the animation
      el.classList.add('hit');
    },
  };
  ui.renderControls();
  ui.renderChord(false);

  on('library', () => ui.renderControls());
  on('project', () => {
    for (const k of ['chord', 'strum']) if (!isPreset(state.omni[k])) customs[k] = state.omni[k];
    if (rhythm.on) syncRhythm();
    if (out) buildOut();
    ui.renderControls();
  });
  on('transport', syncRhythm);
  on('bpm', () => { syncRhythm(); if (out && state.omni.fx) buildOut(); ui.renderScreen(); });
  on('rec', takeFinished);
}

/** Load (render) the Omnichord's sounds, when its tab is opened. */
export function preloadOmni() {
  for (const part of ['chord', 'strum']) loadSound(soundIdFor(part));
  loadKit();
}

// ---------------------------------------------------------------- instrument tabs

const TAB_KEY = 'tunes.instrument';

// Tabs are in order (MPK mini, Omnichord): moving right slides the old one out to the left
// and the new one in from the right; moving left does the opposite.
const INSTRUMENTS = ['mpk', 'omni'];
const VIEW_ID = { mpk: 'viewMpk', omni: 'viewOmni' };

export function initInstrumentTabs() {
  const dev = document.getElementById('panelInstrument'); // (it may later move to the pop-out window)
  const tabs = dev.querySelectorAll('.inst-tabs [data-inst]');
  const stage = dev.querySelector('.inst-stage');
  const view = id => dev.querySelector(`#${id}`);
  let currentInst = null, finish = null;

  const show = (inst, animate) => {
    if (inst === currentInst) return;
    finish?.(); // a slide still running: jump to its end first
    for (const t of tabs) {
      t.classList.toggle('on', t.dataset.inst === inst);
      t.setAttribute('aria-selected', t.dataset.inst === inst);
    }
    // the MPK's status and Calibrate only matter on the MPK tab
    dev.querySelector('.device-status').classList.toggle('hidden', inst !== 'mpk');
    if (inst === 'omni') preloadOmni();
    try { localStorage.setItem(TAB_KEY, inst); } catch { /* */ }

    const incoming = view(VIEW_ID[inst]);
    const outgoing = currentInst && view(VIEW_ID[currentInst]);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || !outgoing || reduced) {
      for (const k of INSTRUMENTS) view(VIEW_ID[k]).classList.toggle('hidden', k !== inst);
      currentInst = inst;
      return;
    }
    const dir = INSTRUMENTS.indexOf(inst) > INSTRUMENTS.indexOf(currentInst) ? 'left' : 'right'; // where the old one goes
    currentInst = inst;
    incoming.classList.remove('hidden');
    stage.classList.add('sliding');
    outgoing.classList.add('slide-out', `to-${dir}`);
    incoming.classList.add('slide-in', `from-${dir === 'left' ? 'right' : 'left'}`);
    const done = () => {
      clearTimeout(timer);
      incoming.removeEventListener('animationend', onEnd); // a cut-short slide must not fire later
      finish = null;
      stage.classList.remove('sliding');
      outgoing.classList.add('hidden');
      outgoing.classList.remove('slide-out', 'to-left', 'to-right');
      incoming.classList.remove('slide-in', 'from-left', 'from-right');
    };
    const timer = setTimeout(done, 600); // in case animationend never fires
    const onEnd = e => { if (e.target === incoming) done(); }; // its own slide, not a button's animation inside
    incoming.addEventListener('animationend', onEnd);
    finish = done;
  };
  for (const t of tabs) t.onclick = () => show(t.dataset.inst, true);
  let saved = 'mpk';
  try { saved = localStorage.getItem(TAB_KEY) === 'omni' ? 'omni' : 'mpk'; } catch { /* */ }
  show(saved, false);
}
