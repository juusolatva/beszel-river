/**
 * Instrument synthesis: pure functions on `Float32Array`s (docs/PLAN.md, "Ambient sound"), run once when
 * sound is turned on. No Web Audio API is used, so everything here runs and is tested in Node.
 */
import type { Envelope, FilterSpec, Instrument, OscillatorLayer, PitchEnvelope } from "./song";
import { MAX_SAMPLE_SECONDS, MIN_LOOP_START, MIN_SAMPLE_SECONDS, noteNumber } from "./song";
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
/** Loops must start this late, seconds, so there is audio before them for the crossfade (defined with the song format). */
export { MIN_LOOP_START };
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

function squareWave(layer: OscillatorLayer, p: number, dt: number): number {
  const pw = layer.pulseWidth ?? 0.5;
  let q = p - pw;
  if (q < 0) q += 1;
  return (p < pw ? 1 : -1) + polyBlep(p, dt) - polyBlep(q, dt);
}

function noiseWave(v: Voice, random: Random): number {
  const white = random() * 2 - 1;
  if (!v.layer.pink) return white;
  v.noiseState += PINK_POLE * (white - v.noiseState);
  return v.noiseState * PINK_NORMALIZE;
}

function waveAt(v: Voice, p: number, dt: number, random: Random): number {
  switch (v.layer.wave) {
    case "sine":
      return Math.sin(2 * Math.PI * p);
    case "triangle":
      return 4 * Math.abs(p - Math.floor(p + 0.5)) - 1;
    case "saw":
      return 2 * p - 1 - polyBlep(p, dt);
    case "square":
      return squareWave(v.layer, p, dt);
    default:
      return noiseWave(v, random);
  }
}

function oscillate(v: Voice, dt: number, random: Random): number {
  const p = v.phase;
  const out = waveAt(v, p, dt, random);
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
  private readonly k: number;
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

function isValidLoop(loop: { start: number; end: number }, length: number): boolean {
  const startsLateEnough = loop.start >= MIN_LOOP_START;
  return startsLateEnough && loop.start < loop.end && loop.end <= length;
}

/** Validates the loop and converts it to sample indices; `undefined` for a one-shot. */
function loopRegion(instrument: Instrument, length: number, sampleRate: number): { start: number; end: number } | undefined {
  const loop = instrument.loop;
  if (!loop) return undefined;
  if (!isValidLoop(loop, instrument.length)) {
    throw new Error(`loop ${loop.start}..${loop.end} must satisfy ${MIN_LOOP_START} <= start < end <= length (${instrument.length})`);
  }
  return {
    start: Math.min(length - 1, Math.round(loop.start * sampleRate)),
    end: Math.min(length, Math.round(loop.end * sampleRate)),
  };
}

/** The voices' combined gain: the instrument's own, scaled down when the layer levels sum above 1. */
function outputGain(instrument: Instrument, voices: readonly Voice[]): number {
  let levelSum = 0;
  for (const v of voices) levelSum += v.level;
  const mixScale = levelSum > 1 ? 1 / levelSum : 1;
  return (instrument.gain ?? 1) * mixScale;
}

/** The pitch envelope's frequency ratio per sample; 1 throughout when the instrument has none. */
class PitchGlide {
  private semis: number;
  private readonly decay: number;

  constructor(
    private readonly pitch: PitchEnvelope | undefined,
    sampleRate: number,
  ) {
    this.decay = pitch ? Math.exp(-1 / (pitch.time * sampleRate)) : 1;
    this.semis = pitch ? pitch.semitones : 0;
  }

  next(): number {
    if (!this.pitch) return 1;
    const mul = Math.exp(LN2_12 * this.semis);
    this.semis *= this.decay;
    return mul;
  }
}

/** The instrument's filter and, if its envelope moves the cutoff, the envelope that does it. */
class FilterStage {
  private readonly filter: StateVariableFilter;
  private readonly env: EnvelopeCurve | undefined;
  private readonly octaves: number;

  constructor(
    private readonly spec: FilterSpec,
    private readonly sampleRate: number,
    length: number,
    looped: boolean,
  ) {
    this.filter = new StateVariableFilter(spec.type, spec.resonance ?? 0.707);
    this.octaves = spec.envelope ? (spec.envelopeOctaves ?? 0) : 0;
    this.filter.setCutoff(spec.cutoff, sampleRate);
    this.env = spec.envelope && this.octaves !== 0 ? createEnvelope(spec.envelope, length, looped) : undefined;
  }

  /** Moves the cutoff along the envelope; the coefficients are only recomputed every `FILTER_BLOCK` samples. */
  update(i: number, invRate: number): void {
    if (this.env && i % FILTER_BLOCK === 0) {
      this.filter.setCutoff(this.spec.cutoff * 2 ** (this.octaves * this.env.at(i * invRate)), this.sampleRate);
    }
  }

  process(mix: number): number {
    return this.filter.process(mix);
  }

  reset(): void {
    this.filter.reset();
  }
}

/** Sums the voices for one sample; `mul` is the pitch ratio. */
function mixVoices(voices: readonly Voice[], mul: number, invRate: number, random: Random): number {
  let mix = 0;
  for (const v of voices) mix += v.level * oscillate(v, Math.min(v.freq * mul * invRate, MAX_DT), random);
  return mix;
}

/** Everything `fillSamples` reads, worked out once per rendered sample. */
interface RenderPlan {
  voices: readonly Voice[];
  gain: number;
  ampEnv: EnvelopeCurve;
  glide: PitchGlide;
  stage: FilterStage | undefined;
  sampleRate: number;
  random: Random;
}

/** Fills `data` with the mixed, filtered and enveloped voices; returns the largest absolute sample. */
function fillSamples(data: Float32Array, plan: RenderPlan): number {
  const { voices, gain, ampEnv, glide, stage, sampleRate, random } = plan;
  const invRate = 1 / sampleRate;
  let peak = 0;
  for (let i = 0; i < data.length; i++) {
    stage?.update(i, invRate);
    let mix = mixVoices(voices, glide.next(), invRate, random);
    if (stage) mix = stage.process(mix);
    let out = mix * ampEnv.at(i * invRate) * gain;
    if (!Number.isFinite(out)) {
      // A blown-up filter state would otherwise stay NaN for the rest of the sample.
      stage?.reset();
      out = 0;
    }
    data[i] = out;
    const a = out < 0 ? -out : out;
    if (a > peak) peak = a;
  }
  return peak;
}

/** Only over-limit samples are rescaled, so quiet instruments keep the level their recipe gives them. */
function limitPeak(data: Float32Array, peak: number): void {
  if (peak <= PEAK_LIMIT) return;
  const scale = PEAK_LIMIT / peak;
  for (let i = 0; i < data.length; i++) data[i] = data[i]! * scale;
}

function renderAt(instrument: Instrument, baseName: string, sampleRate: number, random: Random): RenderedSample {
  const validLength = instrument.length >= MIN_SAMPLE_SECONDS && instrument.length <= MAX_SAMPLE_SECONDS;
  if (!validLength) {
    throw new Error(`length ${instrument.length} s must be ${MIN_SAMPLE_SECONDS}..${MAX_SAMPLE_SECONDS} s`);
  }
  const length = Math.round(instrument.length * sampleRate);
  const baseNote = noteNumber(baseName);
  const loop = loopRegion(instrument, length, sampleRate);
  const looped = loop !== undefined;
  const voices = createVoices(instrument, baseNote);
  const stage = instrument.filter ? new FilterStage(instrument.filter, sampleRate, instrument.length, looped) : undefined;
  const ampEnv = createEnvelope(instrument.amp, instrument.length, looped);
  const data = new Float32Array(length);
  const glide = new PitchGlide(instrument.pitch, sampleRate);
  const peak = fillSamples(data, { voices, gain: outputGain(instrument, voices), ampEnv, glide, stage, sampleRate, random });
  limitPeak(data, peak);
  const sample: RenderedSample = { data, sampleRate, baseNote };
  if (loop) {
    crossfadeLoop(data, loop.start, loop.end, sampleRate);
    sample.loopStart = loop.start * (1 / sampleRate);
    sample.loopEnd = loop.end * (1 / sampleRate);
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
