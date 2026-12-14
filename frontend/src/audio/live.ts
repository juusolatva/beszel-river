import type { StreamSet } from "../sim/streams";
import { mulberry32, type Random } from "../util/math";
import { SoundEngine } from "./engine";
import { ModulationReader } from "./modulation";
import { placeholder } from "./songs/placeholder";
import type { Instrument, Song } from "./song";
import { renderInstrument, type RenderedSample } from "./synth";

/** Scheduler tick, ms: the modulation is read and notes are scheduled this often (docs/PLAN.md, "Scheduler"). */
export const TICK_MS = 100;
/** How far past the tick the notes are scheduled, seconds: outlasts the tick and a main-thread hitch. */
export const HORIZON = 0.3;
/** Lead-in before the first step and after a gap, seconds. */
const LEAD_IN = 0.1;
/** A ramp to silence is given this long (ms) before the context is suspended; the engine's volume gliding settles in about 50 ms. */
const RAMP_MS = 150;
/** How long a resume may stay pending before the context counts as refused (the browser wants a gesture), ms. */
const RESUME_WAIT_MS = 1000;

/** What `startSound` needs from the page. */
export interface SoundOptions {
  ctx: AudioContext;
  streams: StreamSet;
  aspect: () => number;
  /** Seeds the instruments' noise and the sequencer's chances. */
  seed: number;
  /** Linear gain, 0..1. */
  volume: number;
  /** Called when the context stays suspended after a resume (the browser wants a new gesture). */
  onSuspended?: () => void;
  /** Called once when the scheduler stops on an error; the sound is then silent until started again. */
  onFailed?: () => void;
  /** Asked between instruments while the samples are rendered; false cancels the start (it then rejects). */
  shouldContinue?: () => boolean;
  /** For the visibility events; defaults to the page's. */
  document?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
}

/** What the control keeps of a started sound. */
export interface SoundHandle {
  setVolume(gain: number): void;
  /** Ramps to silence and suspends the context; unmuting resumes it (call it from a click handler) and ramps back. */
  mute(muted: boolean): Promise<void>;
  /** Stops the loop, takes the graph down and closes the context. */
  dispose(): Promise<void>;
}

/** Lets the main thread draw and handle input between the instruments' synthesis (about 80 ms in all). */
const yieldToMain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Renders the song's instruments one per turn of the event loop, so the page keeps drawing meanwhile. In
 * order, one at a time on purpose: each turn should hold the main thread for one instrument only.
 */
async function renderSamples(song: Song, sampleRate: number, random: Random, shouldContinue: () => boolean): Promise<Map<string, RenderedSample[]>> {
  const samples = new Map<string, RenderedSample[]>();
  const renderOne = async ([name, instrument]: [string, Instrument]): Promise<void> => {
    if (!shouldContinue()) throw new Error("Sound start cancelled");
    samples.set(name, renderInstrument(instrument, sampleRate, random));
    await yieldToMain();
  };
  await Object.entries(song.instruments).reduce((previous, entry) => previous.then(() => renderOne(entry)), Promise.resolve());
  if (!shouldContinue()) throw new Error("Sound start cancelled");
  return samples;
}

/** Renders the placeholder song's instruments, builds the engine and starts the scheduler loop. */
export async function startSound(options: SoundOptions): Promise<SoundHandle> {
  const { ctx, streams, aspect, onSuspended, onFailed } = options;
  const doc = options.document ?? document;
  const song = placeholder;
  const random = mulberry32(options.seed);
  // Not kept in a variable: the engine copies the samples into buffers, and nothing here needs them after.
  const engine = new SoundEngine(ctx, song, await renderSamples(song, ctx.sampleRate, random, options.shouldContinue ?? (() => true)), mulberry32(options.seed + 1));
  const reader = new ModulationReader();
  let volume = options.volume;
  let muted = false;
  let disposed = false;
  // Set when a tick threw: the loop stays stopped, as another tick would likely throw the same.
  let broken = false;
  // Bumped by every change of what should be audible, so a slow ramp or resume that was overtaken stops.
  let generation = 0;
  let last = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const running = (): boolean => !disposed && !broken;

  // The timer is re-armed only while the context runs: suspended (muted, hidden or refused), the clock stands
  // still and nothing needs scheduling, so the page is not woken every 100 ms for nothing. `ensureRunning`
  // restarts the loop after a resume.
  const tick = (): void => {
    timer = undefined;
    try {
      const now = performance.now();
      const dt = Math.min((now - last) / 1000, 0.5);
      last = now;
      if (ctx.state !== "running") return;
      // After a stall or a suspension the clock has run past the sequence: continue from now, not in a burst.
      if (engine.nextTime < ctx.currentTime) engine.resync(ctx.currentTime + LEAD_IN);
      engine.update(reader.read(streams, aspect(), dt), HORIZON);
    } catch (error) {
      broken = true;
      console.error("Sound scheduler stopped", error);
      onFailed?.();
      return;
    }
    if (!disposed) timer = setTimeout(tick, TICK_MS);
  };
  const arm = (): void => {
    if (timer === undefined && running()) tick();
  };

  // Resumes the context and waits at most `RESUME_WAIT_MS` for it to run: a refusal may never settle.
  const ensureRunning = async (run: number): Promise<void> => {
    let wait: ReturnType<typeof setTimeout> | undefined;
    // `resume()` is called before the first await, so inside a click handler it still counts as the gesture.
    await Promise.race([ctx.resume().catch(() => undefined), new Promise((resolve) => (wait = setTimeout(resolve, RESUME_WAIT_MS)))]);
    clearTimeout(wait);
    if (run !== generation) return;
    if (ctx.state !== "running") {
      // Treated as muted here too, so showing the tab again does not resume it behind a button that shows
      // sound off; only a press (`mute(false)`) restarts it.
      muted = true;
      return onSuspended?.();
    }
    engine.setVolume(volume);
    arm();
  };

  const audible = (): boolean => !muted && doc.visibilityState !== "hidden";
  const sync = async (): Promise<void> => {
    const run = ++generation;
    if (audible()) await ensureRunning(run);
    else {
      engine.setVolume(0);
      await new Promise((resolve) => setTimeout(resolve, RAMP_MS));
      if (run === generation) await ctx.suspend().catch(() => undefined);
    }
  };
  const onVisibility = (): void => void sync();
  // The browser or the system can suspend and resume the context by itself (another app taking the audio
  // device, a phone call); the loop then restarts when it runs again.
  const onState = (): void => {
    if (ctx.state === "running" && audible()) arm();
  };
  const teardown = (): void => {
    disposed = true;
    generation++;
    clearTimeout(timer);
    doc.removeEventListener("visibilitychange", onVisibility);
    ctx.removeEventListener("statechange", onState);
    engine.dispose();
  };

  doc.addEventListener("visibilitychange", onVisibility);
  ctx.addEventListener("statechange", onState);
  try {
    engine.start(ctx.currentTime + LEAD_IN);
    // A tab that is already hidden goes quiet at once, in the background; a visible one is awaited so a
    // refused resume is reported before the control shows the sound as on.
    if (audible()) await sync();
    else void sync();
  } catch (error) {
    teardown();
    throw error;
  }

  return {
    setVolume(gain) {
      volume = gain;
      if (audible()) engine.setVolume(gain);
    },
    mute(value) {
      muted = value;
      return sync();
    },
    async dispose() {
      teardown();
      await ctx.close().catch(() => undefined);
    },
  };
}
