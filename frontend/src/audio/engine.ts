import { clamp, type Random } from "../util/math";
import { applyBindings, type Modulation, type Targets } from "./modulation";
import { Sequencer, type NoteEvent } from "./sequencer";
import { MAX_DELAY_FEEDBACK, type Song } from "./song";
import type { RenderedSample } from "./synth";

/** Most voices sounding at once; past that the oldest fades out (docs/PLAN.md, "Engine"). */
export const MAX_VOICES = 32;
/** Fade-in at every note's start, seconds, so a sample that starts off zero does not click. */
const FADE_IN = 0.005;
/** Fade of a voice that makes room for a newer one, seconds. */
const STEAL_FADE = 0.01;
/** Margin after a sample's computed end before it is stopped, seconds. */
const STOP_MARGIN = 0.02;
/** Volume and bound-parameter glides, seconds (time constants). */
const VOLUME_TAU = 0.05;
/** Longest delay a `DelayNode` is asked for, seconds. */
const MAX_DELAY_SECONDS = 20;

interface Voice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  nodes: AudioNode[];
  start: number;
  stop: number;
}

/** A rendered sample as the engine keeps it: the `AudioBuffer` holds the data, so no `Float32Array` copy stays. */
interface Loaded {
  buffer: AudioBuffer;
  baseNote: number;
  loopStart?: number;
  loopEnd?: number;
}

interface PartBus {
  gain: GainNode;
  filter: BiquadFilterNode;
  /** Gathers the part's note sends on the way to the delay; follows the bus gain so a faded part stops echoing. */
  send: GainNode;
}

/** The sample whose base note is nearest to `note`; the first wins a tie (as `pickSample` does for rendered ones). */
function pickLoaded(samples: readonly Loaded[], note: number): Loaded {
  let best = samples[0]!;
  for (const s of samples) if (Math.abs(note - s.baseNote) < Math.abs(note - best.baseNote)) best = s;
  return best;
}

/**
 * The song's sound on a Web Audio graph: part buses, a feedback delay, a master chain and one
 * `AudioBufferSourceNode` per note. It does no work of its own between `update` calls; the live loop (or an
 * offline render) calls `update` to move the bound parameters and schedule notes ahead.
 */
export class SoundEngine {
  private readonly sequencer: Sequencer;
  private readonly loaded = new Map<string, Loaded[]>();
  private readonly parts = new Map<string, PartBus>();
  private readonly master: BiquadFilterNode;
  private readonly volume: GainNode;
  private readonly delay?: { node: DelayNode; feedback: GainNode; max: number };
  private readonly voices = new Set<Voice>();
  /** The last value sent to each glided parameter, so an unchanged one adds no automation event. */
  private readonly lastValue = new Map<AudioParam, number>();
  private readonly nodes: AudioNode[] = [];

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly song: Song,
    samples: ReadonlyMap<string, readonly RenderedSample[]>,
    random: Random,
  ) {
    this.sequencer = new Sequencer(song, random);
    for (const name of Object.keys(song.instruments)) {
      const rendered = samples.get(name);
      if (!rendered?.length) throw new Error(`no rendered samples for instrument "${name}"`);
      this.loaded.set(name, rendered.map((sample) => this.toLoaded(sample)));
    }

    // Master: low-pass, a limiter-like compressor, then the volume. Silent until `setVolume`.
    this.master = this.track(ctx.createBiquadFilter());
    this.master.type = "lowpass";
    this.master.frequency.value = song.masterCutoff ?? 20000;
    const limiter = this.track(ctx.createDynamicsCompressor());
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    this.volume = this.track(ctx.createGain());
    this.volume.gain.value = 0;
    this.master.connect(limiter);
    limiter.connect(this.volume);
    this.volume.connect(ctx.destination);

    if (song.delay) this.delay = this.buildDelay(song.delay);

    for (const [name, part] of Object.entries(song.parts)) {
      const gain = this.track(ctx.createGain());
      gain.gain.value = part.gain ?? 1;
      const filter = this.track(ctx.createBiquadFilter());
      filter.type = "lowpass";
      filter.frequency.value = part.cutoff ?? 20000;
      // The notes carry their own send level (the part's bound send is folded in by the sequencer); this
      // node gathers them and takes the part's gain too, so a part faded out through its binding stops echoing.
      const send = this.track(ctx.createGain());
      send.gain.value = part.gain ?? 1;
      gain.connect(filter);
      filter.connect(this.master);
      if (this.delay) send.connect(this.delay.node);
      this.parts.set(name, { gain, filter, send });
    }
  }

  private track<T extends AudioNode>(node: T): T {
    this.nodes.push(node);
    return node;
  }

  private toLoaded(sample: RenderedSample): Loaded {
    const buffer = this.ctx.createBuffer(1, sample.data.length, sample.sampleRate);
    buffer.copyToChannel(sample.data as Float32Array<ArrayBuffer>, 0);
    return { buffer, baseNote: sample.baseNote, loopStart: sample.loopStart, loopEnd: sample.loopEnd };
  }

  private buildDelay(spec: NonNullable<Song["delay"]>): { node: DelayNode; feedback: GainNode; max: number } {
    // Sized for the slowest tempo any binding can ask for, as the delay's time follows the tempo.
    let slowest = this.song.tempo;
    for (const binding of this.song.bindings ?? []) {
      if (binding.target === "tempo") slowest = Math.min(slowest, binding.range[0], binding.range[1]);
    }
    const max = clamp((spec.steps * 60) / (Math.max(1, slowest) * this.song.stepsPerBeat), 0.01, MAX_DELAY_SECONDS);
    const node = this.track(this.ctx.createDelay(max));
    node.delayTime.value = Math.min(max, (spec.steps * 60) / (this.song.tempo * this.song.stepsPerBeat));
    const tone = this.track(this.ctx.createBiquadFilter());
    tone.type = "lowpass";
    tone.frequency.value = spec.cutoff ?? 20000;
    const feedback = this.track(this.ctx.createGain());
    feedback.gain.value = clamp(spec.feedback, 0, MAX_DELAY_FEEDBACK);
    node.connect(this.master);
    node.connect(tone);
    tone.connect(feedback);
    feedback.connect(node);
    return { node, feedback, max };
  }

  /** The first step plays at `when` (context clock, seconds). */
  start(when: number): void {
    this.sequencer.start(when);
  }

  /**
   * Starts the sequence over at `time` without catching up on the steps in between, keeping its place in
   * the arrangement. For after a suspended context has let the clock run on.
   */
  resync(time: number): void {
    this.sequencer.start(time);
  }

  /** Time of the next unscheduled step. */
  get nextTime(): number {
    return this.sequencer.nextTime;
  }

  /**
   * Moves the bound parameters to what `mod` asks for, then schedules every note up to `horizon` seconds after
   * `now`. `now` is the context's clock; an offline render passes its own, as the context's does not advance
   * while notes are scheduled.
   */
  update(mod: Modulation, horizon: number, now: number = this.ctx.currentTime): void {
    const targets = applyBindings(this.song, mod.values);
    this.glideTo(targets, now);
    this.sequencer.scheduleUntil(now + horizon, mod, targets, (event) => this.play(event));
  }

  private glideTo(targets: Targets, now: number): void {
    const step = 60 / (targets.tempo * this.song.stepsPerBeat);
    for (const [name, bus] of this.parts) {
      const bound = targets.parts[name]!;
      this.glide(bus.gain.gain, bound.gain, now, step);
      this.glide(bus.send.gain, bound.gain, now, step);
      this.glide(bus.filter.frequency, bound.cutoff, now, step);
    }
    this.glide(this.master.frequency, targets.masterCutoff, now, step);
    if (this.delay && this.song.delay) {
      this.glide(this.delay.feedback.gain, clamp(targets.delayFeedback, 0, MAX_DELAY_FEEDBACK), now, step);
      this.glide(this.delay.node.delayTime, Math.min(this.delay.max, this.song.delay.steps * step), now, step);
    }
  }

  private glide(param: AudioParam, value: number, now: number, timeConstant: number): void {
    if (this.lastValue.get(param) === value) return;
    this.lastValue.set(param, value);
    param.setTargetAtTime(value, now, timeConstant);
  }

  /** Volume as a linear gain, reached over about 50 ms. */
  setVolume(gain: number): void {
    this.volume.gain.setTargetAtTime(gain, this.ctx.currentTime, VOLUME_TAU);
  }

  private play(event: NoteEvent): void {
    const bus = this.parts.get(event.part)!;
    const instrument = this.song.instruments[event.instrument]!;
    const sample = pickLoaded(this.loaded.get(event.instrument)!, event.note);
    const { ctx } = this;
    const time = event.time;
    // A note the song cannot mean (NaN from bad data) is dropped rather than stopping the scheduler.
    if (!Number.isFinite(event.note)) return;
    this.makeRoom(time);

    const source = ctx.createBufferSource();
    source.buffer = sample.buffer;
    const { rate, glideFrom } = setRate(source.playbackRate, event, sample.baseNote);

    const gain = ctx.createGain();
    const peak = clamp(event.velocity, 0, 1);
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(peak, time + FADE_IN);

    const stop = isLooped(sample)
      ? loopUntilRelease({ source, gain }, sample, time + Math.max(event.duration, FADE_IN * 2), instrument.amp.release)
      : // The slowest rate of a glide plays the longest.
        time + sample.buffer.duration / Math.min(rate, glideFrom ?? rate) + STOP_MARGIN;

    const panner = ctx.createStereoPanner();
    panner.pan.value = clamp(event.pan, -1, 1);
    source.connect(gain);
    gain.connect(panner);
    panner.connect(bus.gain);
    const nodes: AudioNode[] = [source, gain, panner];
    if (this.delay && event.send > 0) nodes.push(this.connectSend(panner, bus.send, event.send));

    const voice: Voice = { source, gain, nodes, start: time, stop };
    source.onended = () => this.release(voice);
    this.voices.add(voice);
    source.start(time);
    source.stop(stop);
  }

  /** A voice's own send to its part's send bus, at `level`. */
  private connectSend(panner: AudioNode, partSend: AudioNode, level: number): AudioNode {
    const send = this.ctx.createGain();
    send.gain.value = clamp(level, 0, 1);
    panner.connect(send);
    send.connect(partSend);
    return send;
  }

  /** Before a note starts at `time`: if `MAX_VOICES` are still sounding then, the oldest fades out and stops. */
  private makeRoom(time: number): void {
    let sounding = 0;
    let oldest: Voice | undefined;
    for (const voice of this.voices) {
      if (voice.stop <= time) continue;
      sounding++;
      oldest ??= voice;
    }
    if (sounding < MAX_VOICES || !oldest) return;
    // Never later than its own stop: stopping again replaces the earlier time, which could lengthen a voice.
    const end = Math.min(time + STEAL_FADE, oldest.stop);
    // An exponential approach starts from wherever the envelope has got to (`cancelAndHoldAtTime` is not in
    // Firefox); five time constants leave under 1 % of the level at the stop.
    // Later automation (the fade-in ramp, a looped voice's release) would interrupt the fade, so it goes.
    holdFrom(oldest.gain.gain, time);
    oldest.gain.gain.setTargetAtTime(0, time, STEAL_FADE / 5);
    // Calling stop() again is allowed and replaces the earlier time; a stolen looped voice would otherwise loop on.
    oldest.source.stop(end);
    oldest.stop = end;
    this.voices.delete(oldest);
  }

  private release(voice: Voice): void {
    this.voices.delete(voice);
    voice.source.onended = null;
    for (const node of voice.nodes) node.disconnect();
  }

  /** Stops every voice and takes the graph apart. The engine is not used afterwards. */
  dispose(): void {
    // Deleting the current entry while iterating a Set is safe.
    for (const voice of this.voices) {
      voice.source.stop();
      this.release(voice);
    }
    for (const node of this.nodes) node.disconnect();
    for (const bus of this.parts.values()) bus.send.disconnect();
    this.lastValue.clear();
  }
}

/** A loaded sample with a loop region. */
type LoopedSample = Loaded & { loopStart: number; loopEnd: number };

function isLooped(sample: Loaded): sample is LoopedSample {
  return sample.loopStart !== undefined && sample.loopEnd !== undefined;
}

/** Loops the sample until `releaseAt`, then fades it over `release` seconds; returns when it can stop. */
function loopUntilRelease({ source, gain }: { source: AudioBufferSourceNode; gain: GainNode }, sample: LoopedSample, releaseAt: number, release: number): number {
  source.loop = true;
  source.loopStart = sample.loopStart;
  source.loopEnd = sample.loopEnd;
  const fade = Math.max(0.001, release);
  gain.gain.setTargetAtTime(0, releaseAt, fade / 3);
  return releaseAt + fade * 5;
}

/**
 * Cancels a param's automation from `time` on, keeping the value it has then where the browser can
 * (`cancelAndHoldAtTime`; not in Firefox). Elsewhere a ramp in progress is dropped, which can step the
 * value back to the ramp's start: for a voice's 5 ms fade-in, a step down to silence.
 */
function holdFrom(param: AudioParam, time: number): void {
  if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(time);
  else param.cancelScheduledValues(time);
}

/**
 * Sets a voice's playback rate for its note, gliding from the previous note when it asks to; returns the
 * rate and the glide's starting rate. MIDI 0..127 keeps the rate finite and positive, whatever
 * transposition does to a note.
 */
function setRate(param: AudioParam, event: NoteEvent, baseNote: number): { rate: number; glideFrom?: number } {
  const ratio = (note: number): number => 2 ** ((clamp(note, 0, 127) - baseNote) / 12);
  const rate = ratio(event.note);
  const glides = event.glideFrom !== undefined && event.glideTime !== undefined && event.glideTime > 0;
  const glideFrom = glides ? ratio(event.glideFrom!) : undefined;
  param.setValueAtTime(glideFrom ?? rate, event.time);
  if (glideFrom !== undefined) param.linearRampToValueAtTime(rate, event.time + event.glideTime!);
  return { rate, glideFrom };
}
