/**
 * Instrument synthesis: pure functions on `Float32Array`s (docs/PLAN.md, "Ambient sound"), run once when
 * sound is turned on. No Web Audio API is used, so everything here runs and is tested in Node.
 */
import type { Envelope, Instrument, OscillatorLayer } from "./song";
import { noteNumber } from "./song";
import type { Random } from "../util/math";

export interface RenderedSample {
  data: Float32Array;
  sampleRate: number;
  /** MIDI note it was rendered at. */
  baseNote: number;
  /** Seconds, present for looped instruments. */
  loopStart?: number;
  loopEnd?: number;
}

const DEFAULT_BASE = "C4";
const LN2_12 = Math.LN2 / 12;
/** Filter coefficients are recomputed this often, in samples. */
const FILTER_BLOCK = 32;
/** Longest loop crossfade, seconds. */
const LOOP_FADE_SECONDS = 0.02;
/** Pole of the pink-ish noise low-pass. */
const PINK_POLE = 0.12;
const PINK_NORMALIZE = Math.sqrt((2 - PINK_POLE) / PINK_POLE);

function midiFrequency(note: number): number {
  return 440 * 2 ** ((note - 69) / 12);
}

/** Shortest one-shot release, seconds, so a sample always ends at 0 without a click. */
const MIN_RELEASE = 0.002;
/** Loops must start this late, seconds, so there is audio before them for the crossfade. */
export const MIN_LOOP_START = 0.01;
/** Rendered peaks above this are scaled down to it. */
const PEAK_LIMIT = 0.98;
/** Highest per-sample phase increment, so PolyBLEP's two-sample residual never overlaps itself. */
const MAX_DT = 0.49;

/** An ADSR evaluated by time, with everything that does not change per sample worked out once. */
export interface EnvelopeCurve {
  at(t: number): number;
}

/**
 * Builds the envelope for a sample of `length` seconds. A one-shot releases linearly to 0 at `length` from
 * the level it has reached by then; its release is at least 2 ms and at most half the length, so it
 * never starts before the attack and decay have sounded. A looped envelope never releases.
 */
export function createEnvelope(env: Envelope, length: number, looped: boolean): EnvelopeCurve {
  const { attack, decay, sustain } = env;
  const invAttack = attack > 0 ? 1 / attack : 0;
  const invDecay = decay > 0 ? 1 / decay : 0;
  const level = (t: number): number => {
    if (t < attack) return t * invAttack;
    const sinceDecay = t - attack;
    if (sinceDecay < decay) return 1 + (sustain - 1) * (sinceDecay * invDecay);
    return sustain;
  };
  if (looped) return { at: level };
  const release = Math.min(Math.max(env.release, MIN_RELEASE), length * 0.5);
  const releaseStart = length - release;
  const from = level(releaseStart);
  const invRelease = 1 / release;
  return {
    at: (t) => (t >= releaseStart ? from * Math.max(0, 1 - (t - releaseStart) * invRelease) : level(t)),
  };
}

/** Two-sample PolyBLEP residual for a unit step at phase 0, `dt` = frequency / sample rate. */
function polyBlep(t: number, dt: number): number {
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

/** One oscillator's state; `next` advances it by one sample at the given frequency ratio. */
interface Voice {
  layer: OscillatorLayer;
  /** Base frequency in Hz before the pitch envelope. */
  freq: number;
  level: number;
  phase: number;
  noiseState: number;
}

function oscillate(v: Voice, dt: number, random: Random): number {
  const layer = v.layer;
  const p = v.phase;
  let out: number;
  switch (layer.wave) {
    case "sine":
      out = Math.sin(2 * Math.PI * p);
      break;
    case "triangle":
      out = 4 * Math.abs(p - Math.floor(p + 0.5)) - 1;
      break;
    case "saw":
      out = 2 * p - 1 - polyBlep(p, dt);
      break;
    case "square": {
      const pw = layer.pulseWidth ?? 0.5;
      let q = p - pw;
      if (q < 0) q += 1;
      out = (p < pw ? 1 : -1) + polyBlep(p, dt) - polyBlep(q, dt);
      break;
    }
    default: {
      const white = random() * 2 - 1;
      if (layer.pink) {
        v.noiseState += PINK_POLE * (white - v.noiseState);
        out = v.noiseState * PINK_NORMALIZE;
      } else {
        out = white;
      }
    }
  }
  const next = p + dt;
  v.phase = next >= 1 ? next - 1 : next;
  return out;
}

function createVoices(instrument: Instrument, baseNote: number): Voice[] {
  return instrument.layers.map((layer) => ({
    layer,
    freq: midiFrequency(baseNote + (layer.octave ?? 0) * 12 + (layer.detune ?? 0) / 100),
    level: layer.level ?? 1,
    phase: 0,
    noiseState: 0,
  }));
}

/** Cytomic/TPT state-variable filter; `process` returns the selected response. */
class StateVariableFilter {
  private ic1 = 0;
  private ic2 = 0;
  private k: number;
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;

  constructor(
    private readonly type: "lowpass" | "bandpass" | "highpass",
    resonance: number,
  ) {
    this.k = 1 / resonance;
  }

  setCutoff(cutoff: number, sampleRate: number): void {
    const fc = Math.min(Math.max(cutoff, 5), 0.45 * sampleRate);
    const g = Math.tan((Math.PI * fc) / sampleRate);
    this.a1 = 1 / (1 + g * (g + this.k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }

  reset(): void {
    this.ic1 = 0;
    this.ic2 = 0;
  }

  process(v0: number): number {
    const v3 = v0 - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    if (this.type === "lowpass") return v2;
    if (this.type === "bandpass") return v1;
    return v0 - this.k * v1 - v2;
  }
}

/** Blends the audio before the loop start into the end of the loop, so looping has no click. */
function crossfadeLoop(data: Float32Array, loopStart: number, loopEnd: number, sampleRate: number): void {
  const n = Math.min(Math.round(LOOP_FADE_SECONDS * sampleRate), Math.floor((loopEnd - loopStart) / 4), loopStart);
  if (n <= 0) return;
  for (let j = 0; j < n; j++) {
    // Linear, so the blend never exceeds the sustain level whatever the phase relation of the two parts.
    const w = (j + 1) / n;
    const at = loopEnd - n + j;
    data[at] = (data[at] ?? 0) * (1 - w) + (data[loopStart - n + j] ?? 0) * w;
  }
}

function renderAt(instrument: Instrument, baseName: string, sampleRate: number, random: Random): RenderedSample {
  const length = Math.round(instrument.length * sampleRate);
  const baseNote = noteNumber(baseName);
  const loop = instrument.loop;
  let loopStart = 0;
  let loopEnd = 0;
  if (loop) {
    if (!(loop.start >= MIN_LOOP_START && loop.start < loop.end && loop.end <= instrument.length)) {
      throw new Error(`loop ${loop.start}..${loop.end} must satisfy ${MIN_LOOP_START} <= start < end <= length (${instrument.length})`);
    }
    loopStart = Math.min(length - 1, Math.round(loop.start * sampleRate));
    loopEnd = Math.min(length, Math.round(loop.end * sampleRate));
  }
  const looped = loop !== undefined;

  const voices = createVoices(instrument, baseNote);
  let levelSum = 0;
  for (const v of voices) levelSum += v.level;
  const mixScale = levelSum > 1 ? 1 / levelSum : 1;
  const gain = (instrument.gain ?? 1) * mixScale;

  const pitch = instrument.pitch;
  const pitchDecay = pitch ? Math.exp(-1 / (pitch.time * sampleRate)) : 1;
  let pitchSemis = pitch ? pitch.semitones : 0;

  const spec = instrument.filter;
  const filter = spec ? new StateVariableFilter(spec.type, spec.resonance ?? 0.707) : undefined;
  const filterOctaves = spec?.envelope ? (spec.envelopeOctaves ?? 0) : 0;
  if (spec && filter) filter.setCutoff(spec.cutoff, sampleRate);

  const ampEnv = createEnvelope(instrument.amp, instrument.length, looped);
  const filterEnv = spec?.envelope && filterOctaves !== 0 ? createEnvelope(spec.envelope, instrument.length, looped) : undefined;
  const data = new Float32Array(length);
  const invRate = 1 / sampleRate;
  let peak = 0;
  for (let i = 0; i < length; i++) {
    if (spec && filter && filterEnv && i % FILTER_BLOCK === 0) {
      filter.setCutoff(spec.cutoff * 2 ** (filterOctaves * filterEnv.at(i * invRate)), sampleRate);
    }
    const mul = pitch ? Math.exp(LN2_12 * pitchSemis) : 1;
    if (pitch) pitchSemis *= pitchDecay;
    let mix = 0;
    for (const v of voices) mix += v.level * oscillate(v, Math.min(v.freq * mul * invRate, MAX_DT), random);
    if (filter) mix = filter.process(mix);
    let out = mix * ampEnv.at(i * invRate) * gain;
    if (!Number.isFinite(out)) {
      // A blown-up filter state would otherwise stay NaN for the rest of the sample.
      filter?.reset();
      out = 0;
    }
    data[i] = out;
    const a = out < 0 ? -out : out;
    if (a > peak) peak = a;
  }
  // Only over-limit samples are rescaled, so quiet instruments keep the level their recipe gives them.
  if (peak > PEAK_LIMIT) {
    const scale = PEAK_LIMIT / peak;
    for (let i = 0; i < length; i++) data[i] = data[i]! * scale;
  }
  const sample: RenderedSample = { data, sampleRate, baseNote };
  if (loop) {
    crossfadeLoop(data, loopStart, loopEnd, sampleRate);
    sample.loopStart = loopStart * invRate;
    sample.loopEnd = loopEnd * invRate;
  }
  return sample;
}

/** Renders an instrument: one sample, or two when `highBase` is set (base first). */
export function renderInstrument(instrument: Instrument, sampleRate: number, random: Random): RenderedSample[] {
  const samples = [renderAt(instrument, instrument.base ?? DEFAULT_BASE, sampleRate, random)];
  if (instrument.highBase !== undefined) samples.push(renderAt(instrument, instrument.highBase, sampleRate, random));
  return samples;
}

/** The sample whose base note is nearest to `note`; the first wins a tie. */
export function pickSample(samples: readonly RenderedSample[], note: number): RenderedSample {
  let best = samples[0];
  if (!best) throw new Error("pickSample needs at least one sample");
  for (const s of samples) if (Math.abs(note - s.baseNote) < Math.abs(note - best.baseNote)) best = s;
  return best;
}
