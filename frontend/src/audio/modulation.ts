import { LOOK } from "../config";
import { FILAMENTS, type StreamSet, type StreamSlot } from "../sim/streams";
import { clamp, ease, lerp } from "../util/math";
import { MAX_DELAY_FEEDBACK, MAX_TEMPO, MAX_TRANSPOSE, type Binding, type Condition, type Song, type SourceName } from "./song";

/** Every source a song can bind to or test, in the order of `SourceName`. */
export const SOURCE_NAMES: readonly SourceName[] = ["flow", "density", "turbulence", "heat", "pulse", "life", "offline", "lane0", "lane1", "lane2", "lane3", "lane4", "lane5"];

/** The sources a silent read repeats: everything but the live ones. */
const HELD_NAMES = SOURCE_NAMES.filter((name) => name !== "pulse" && name !== "life" && name !== "offline");

/** Total weight below which there are no live streams: means hold and `life` is 0. */
const MIN_WEIGHT = 0.001;
/** A stream's pulse crossing this upwards is a `pulseHit`. */
const HIT_ON = 0.5;
/** A stream re-arms once its pulse has fallen below this, so a ragged fall cannot fire twice. */
const HIT_OFF = 0.4;
/** Streams that make `life` saturate. */
const LIFE_STREAMS = 3;

/** One live stream as the sequencer deals notes to it. */
export interface StreamVoice {
  /** -1..1 from the band centre. */
  pan: number;
  /** Vitality × the stream's spawn share (`shareWeight`, which is the spawn weight without the channel factors and already includes presence, so a pulse does not grab every note). */
  weight: number;
}

export interface Modulation {
  values: Record<SourceName, number>;
  /** Pans of `pulseHit` events since the previous read, in slot order. */
  hits: number[];
  /** Live streams, for "stream" pan dealing. */
  streams: StreamVoice[];
}

function initialValues(): Record<SourceName, number> {
  const values = {} as Record<SourceName, number>;
  for (const name of SOURCE_NAMES) values[name] = 0;
  values.heat = 0.5;
  return values;
}

/** Turns the stream slots into modulation sources, once per scheduler tick. Keeps state: held means, offline easing, hit arming. */
export class ModulationReader {
  private readonly held = initialValues();
  private offline = 0;
  /** Per slot index: the claim the pulse state belongs to, the last pulse, and whether a hit may fire. */
  private readonly claims: number[] = [];
  private readonly pulses: number[] = [];
  private readonly armed: boolean[] = [];

  read(streams: StreamSet, aspect: number, dt: number): Modulation {
    const values = { ...this.held };
    const voices: StreamVoice[] = [];
    const hits: number[] = [];
    const sums = newSums();

    streams.slots.forEach((slot, index) => {
      if (!slot.used) {
        this.claims[index] = 0;
        return;
      }
      const w = slot.presence * slot.vitality;
      const previous = this.trackPulse(slot, index);
      if (w <= MIN_WEIGHT) return;

      const pan = panOf(slot.center, aspect);
      if (this.armed[index] && risesThroughHit(previous, slot.pulse)) {
        hits.push(pan);
        this.armed[index] = false;
      }
      accumulate(sums, slot, w);
      voices.push({ pan, weight: slot.vitality * slot.shareWeight });
    });

    writeSources(values, sums);
    // Held means and lanes are what the next silent read repeats.
    for (const name of HELD_NAMES) this.held[name] = values[name];

    this.offline = ease(this.offline, streams.offline ? 1 : 0, LOOK.tau.vitality, dt);
    values.offline = this.offline;
    for (const name of SOURCE_NAMES) values[name] = clamp(values[name], 0, 1);
    return { values, hits, streams: voices };
  }

  /** Records the slot's pulse for hit detection and returns the previous one; a fresh claim starts armed with a previous pulse of 0. */
  private trackPulse(slot: StreamSlot, index: number): number {
    if (this.claims[index] !== slot.claimVersion) {
      this.claims[index] = slot.claimVersion;
      this.pulses[index] = 0;
      this.armed[index] = true;
    }
    const previous = this.pulses[index];
    this.pulses[index] = slot.pulse;
    if (slot.pulse < HIT_OFF) this.armed[index] = true;
    return previous;
  }
}

/** Weighted sums over the live streams of one read. */
interface Sums {
  total: number;
  flow: number;
  density: number;
  turbulence: number;
  heat: number;
  pulse: number;
  lanes: number[];
}

function newSums(): Sums {
  return { total: 0, flow: 0, density: 0, turbulence: 0, heat: 0, pulse: 0, lanes: new Array<number>(FILAMENTS).fill(0) };
}

/** True when the pulse crosses `HIT_ON` upwards. */
function risesThroughHit(previous: number, pulse: number): boolean {
  return previous <= HIT_ON && pulse > HIT_ON;
}

function accumulate(sums: Sums, slot: StreamSlot, w: number): void {
  sums.total += w;
  sums.flow += w * slot.flow;
  sums.density += w * slot.density;
  sums.turbulence += w * slot.turbulence;
  sums.heat += w * slot.heat;
  sums.pulse = Math.max(sums.pulse, slot.pulse);
  for (let j = 0; j < FILAMENTS; j++) sums.lanes[j] += w * slot.filaments[j] * slot.filamentMix;
}

/** Weighted means with live streams; without them the means stay as held, and `pulse` and `life` drop to 0. */
function writeSources(values: Record<SourceName, number>, sums: Sums): void {
  const { total } = sums;
  // NaN (a NaN presence or vitality) counts as no live streams, so it never reaches the means.
  if (Number.isNaN(total) || total < MIN_WEIGHT) {
    values.pulse = 0;
    values.life = 0;
    return;
  }
  values.flow = sums.flow / total;
  values.density = sums.density / total;
  values.turbulence = sums.turbulence / total;
  values.heat = sums.heat / total;
  for (let j = 0; j < FILAMENTS; j++) values[`lane${j}` as SourceName] = sums.lanes[j] / total;
  values.pulse = sums.pulse;
  values.life = Math.min(1, total / LIFE_STREAMS);
}

/** -1..1 from a band centre in world units. */
function panOf(center: number, aspect: number): number {
  return clamp((center / aspect) * 2 - 1, -1, 1);
}

/** A part's bound parameters. */
export interface PartTargets {
  gain: number;
  cutoff: number;
  send: number;
  chance: number;
}

/** What the sources steer. */
export interface Targets {
  tempo: number;
  transpose: number;
  masterCutoff: number;
  delayFeedback: number;
  parts: Record<string, PartTargets>;
}

function curve(binding: Binding, x: number): number {
  const [lo, hi] = binding.range;
  switch (binding.curve) {
    case "smooth": return lerp(lo, hi, x * x * (3 - 2 * x));
    case "exp": return lo > 0 && hi > 0 ? lo * (hi / lo) ** x : lerp(lo, hi, x);
    default: return lerp(lo, hi, x);
  }
}

/** Non-finite values fall back to the default instead of reaching an audio parameter. */
function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Song defaults, then each binding in order overrides its target; the result is clamped to what the engine accepts. */
export function applyBindings(song: Song, values: Record<SourceName, number>): Targets {
  const targets: Targets = {
    tempo: song.tempo,
    transpose: 0,
    masterCutoff: song.masterCutoff ?? 20000,
    delayFeedback: song.delay?.feedback ?? 0,
    parts: {},
  };
  for (const [name, part] of Object.entries(song.parts)) {
    targets.parts[name] = { gain: part.gain ?? 1, cutoff: part.cutoff ?? 20000, send: part.send ?? 0, chance: 1 };
  }
  for (const binding of song.bindings ?? []) {
    const value = curve(binding, clamp(finite(values[binding.source], 0), 0, 1));
    const target = binding.target;
    if (typeof target === "string") targets[target] = value;
    else if (targets.parts[target.part]) targets.parts[target.part][target.param] = value;
  }
  targets.tempo = clamp(finite(targets.tempo, song.tempo), 1, MAX_TEMPO);
  targets.transpose = clamp(Math.round(finite(targets.transpose, 0)), -MAX_TRANSPOSE, MAX_TRANSPOSE);
  targets.masterCutoff = clamp(finite(targets.masterCutoff, 20000), 20, 20000);
  targets.delayFeedback = clamp(finite(targets.delayFeedback, 0), 0, MAX_DELAY_FEEDBACK);
  for (const [name, part] of Object.entries(targets.parts)) {
    const defaults = song.parts[name];
    part.gain = clamp(finite(part.gain, defaults.gain ?? 1), 0, 1);
    part.cutoff = clamp(finite(part.cutoff, defaults.cutoff ?? 20000), 20, 20000);
    part.send = clamp(finite(part.send, defaults.send ?? 0), 0, 1);
    part.chance = clamp(finite(part.chance, 1), 0, 1);
  }
  return targets;
}

/** True without a condition; `above` and `below` are strict. */
export function conditionHolds(condition: Condition | undefined, values: Record<SourceName, number>): boolean {
  if (!condition) return true;
  const value = values[condition.source];
  // A NaN source fails any bound, as the comparisons do.
  if (Number.isNaN(value)) return condition.above === undefined && condition.below === undefined;
  if (condition.above !== undefined && value <= condition.above) return false;
  return condition.below === undefined || value < condition.below;
}
