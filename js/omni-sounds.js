// The Omnichord's own sounds, made with @amplib/sound-synthesis (vendor/amplib, Apache-2.0):
// the library behind omnichord.amplib.app. Five FM voices (each with a chord half and a strum
// half) and the synth drum kit used by its rhythms.
//
// Each sound is rendered once, offline, into the app's normal sample format the first time
// it's needed. From then on it plays, records, takes layer effects and exports exactly like
// any other sound in BafoonsTunes.
import { FMVoice, DrumSynth, PATTERNS } from '../vendor/amplib/sound-synthesis.js';
import { engine } from './engine.js';

// The voice presets: the same settings omnichord.amplib.app uses, so it sounds the same.
// Two-operator FM: `ratio` = modulator pitch / carrier pitch (whole = harmonic, .5 = bell-like),
// `index` = brightness. strum: a pluck (peak level, decay time). chord: a held tone (level, attack).
export const OMNI_VOICES = [
  {
    id: 'harp', name: 'Harp',
    strum: { carrier: 'sine', modulator: 'sine', ratio: 2, index: 1.6, peak: 0.34, decay: 0.42 },
    chord: { carrier: 'sine', modulator: 'sine', ratio: 1, index: 0.7, level: 0.09, attack: 0.09 },
  },
  {
    id: 'organ', name: 'Organ',
    strum: { carrier: 'sine', modulator: 'sine', ratio: 2, index: 0.4, peak: 0.3, decay: 0.6 },
    chord: { carrier: 'triangle', modulator: 'sine', ratio: 2, index: 0.25, level: 0.085, attack: 0.04 },
  },
  {
    id: 'vibes', name: 'Vibes',
    strum: { carrier: 'sine', modulator: 'sine', ratio: 3.5, index: 1.1, peak: 0.3, decay: 0.95 },
    chord: { carrier: 'sine', modulator: 'sine', ratio: 3.5, index: 0.45, level: 0.07, attack: 0.12 },
  },
  {
    id: 'guitar', name: 'Guitar',
    strum: { carrier: 'sawtooth', modulator: 'sine', ratio: 1, index: 2.2, peak: 0.4, decay: 0.28 },
    chord: { carrier: 'sawtooth', modulator: 'sine', ratio: 1, index: 1.1, level: 0.1, attack: 0.06 },
  },
  {
    id: 'strings', name: 'Strings',
    strum: { carrier: 'sawtooth', modulator: 'sine', ratio: 1, index: 0.8, peak: 0.45, decay: 0.8 },
    chord: { carrier: 'sawtooth', modulator: 'sine', ratio: 1, index: 0.55, level: 0.13, attack: 0.35 },
  },
];
export const OMNI_VOICE_IDS = OMNI_VOICES.map(v => v.id);
export const voiceSoundId = (part, voice) => `omni-${part}-${voice}`; // part: 'chord' | 'strum'

// How the parts sit together (the Omnichord's mix): strum about 6 dB under the chord, drums
// under both. OUT brings the whole instrument up to the level of the app's other sounds.
// (strum a touch under the site's 0.5: a full swipe stacks 12 plucks and we have no hard limiter)
export const MIX = { chord: 1.4, strum: 0.4, drums: 0.55 / 0.7 };
const OUT = 1;

// The rhythms, straight from the library (the Omnichord's own patterns), in the Omnichord's order.
export const OMNI_PATTERNS = ['rock', 'march', 'bossanova', 'waltz', 'slow-rock', 'cha-cha', 'samba', 'ballad']
  .map(id => ({ id, ...PATTERNS[id] }));

const DRUMS = [
  { id: 'omni-kick', name: 'Omnichord Kick', hit: 'kick', len: 0.38 },
  { id: 'omni-snare', name: 'Omnichord Snare', hit: 'snare', len: 0.15 },
  { id: 'omni-hat-closed', name: 'Omnichord Closed Hat', hit: 'hihatClosed', len: 0.08 },
  { id: 'omni-hat-open', name: 'Omnichord Open Hat', hit: 'hihatOpen', len: 0.33 },
  { id: 'omni-rim', name: 'Omnichord Rim', hit: 'rim', len: 0.05 },
];

const freq = midi => 440 * Math.pow(2, (midi - 69) / 12);

/** A sustained chord note: the attack, then a loop of whole waveform cycles. */
function renderChordNote(p) {
  return async zone => {
    const sr = engine.ctx.sampleRate;
    const f = freq(zone.midi);
    // ratio 3.5 repeats every 2 carrier cycles; whole-number ratios every cycle
    const period = (Number.isInteger(p.ratio) ? 1 : 2) / f;
    const settled = 0.01 + p.attack * 8;
    const loopLen = Math.max(1, Math.round(0.5 / period)) * period;
    const oc = new OfflineAudioContext(1, Math.ceil((settled + loopLen + 0.05) * sr), sr);
    const v = new FMVoice({ audioContext: oc, destination: oc.destination, ratio: p.ratio, index: p.index, carrierType: p.carrier, modulatorType: p.modulator });
    v.carrier.frequency.value = f;
    v.modulator.frequency.value = f * p.ratio;
    v.modGain.gain.value = p.index * f * p.ratio;
    v.setGain(p.level, p.attack); // fades up like a held Omnichord chord
    const buf = await oc.startRendering();
    zone.loopStart = settled;
    zone.loopEnd = settled + loopLen;
    return buf;
  };
}

/** A plucked strum-plate string. */
function renderStrumNote(p) {
  return async zone => {
    const sr = engine.ctx.sampleRate;
    const len = Math.min(6, 0.05 + p.decay * 7); // down to about -60 dB
    const oc = new OfflineAudioContext(1, Math.ceil(len * sr), sr);
    const v = new FMVoice({ audioContext: oc, destination: oc.destination, ratio: p.ratio, index: p.index, carrierType: p.carrier, modulatorType: p.modulator });
    v.pluck(freq(zone.midi), { peak: p.peak, ampDecayTau: p.decay, attackTau: 0.002 });
    return fadeTail(await oc.startRendering());
  };
}

function renderDrum(d) {
  return async () => {
    const sr = engine.ctx.sampleRate;
    const oc = new OfflineAudioContext(1, Math.ceil(d.len * sr), sr);
    const kit = new DrumSynth({ audioContext: oc, destination: oc.destination });
    kit[d.hit](0, 1);
    return fadeTail(await oc.startRendering());
  };
}

function fadeTail(buf, seconds = 0.01) {
  const d = buf.getChannelData(0);
  const n = Math.min(d.length, Math.floor(seconds * buf.sampleRate));
  for (let i = 0; i < n; i++) d[d.length - 1 - i] *= i / n;
  return buf;
}

/** Add the Omnichord's sounds to the engine (hidden from the Sounds panel). */
export function registerOmniSounds() {
  // one recording every 6 semitones, so a note is never stretched more than 3 semitones
  const zonesFrom = (lo, hi, render) => {
    const zones = [];
    for (let m = lo; m <= hi; m += 6) zones.push({ midi: m, buffer: null, render });
    return zones;
  };
  for (const v of OMNI_VOICES) {
    engine.sounds.set(voiceSoundId('chord', v.id), {
      id: voiceSoundId('chord', v.id), name: `Omnichord ${v.name}`, type: 'pitched', category: 'omni', hidden: true,
      color: '#b197fc', zones: zonesFrom(36, 84, renderChordNote(v.chord)), norm: 1, raw: true, gain: MIX.chord * OUT,
      loaded: false,
    });
    engine.sounds.set(voiceSoundId('strum', v.id), {
      id: voiceSoundId('strum', v.id), name: `Omnichord ${v.name} strum`, type: 'pitched', category: 'omni', hidden: true,
      color: '#b197fc', zones: zonesFrom(36, 102, renderStrumNote(v.strum)), norm: 1, raw: true, gain: MIX.strum * OUT,
      loaded: false,
    });
  }
  for (const d of DRUMS) {
    engine.sounds.set(d.id, {
      id: d.id, name: d.name, type: 'oneshot', category: 'omni', hidden: true, color: '#b197fc',
      zones: [{ midi: 60, buffer: null, render: renderDrum(d) }], norm: 1, raw: true, gain: MIX.drums * OUT, loaded: false,
    });
  }
}
