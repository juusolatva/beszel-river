import { SoundEngine } from "../src/audio/engine";
import { SOURCE_NAMES, type Modulation } from "../src/audio/modulation";
import type { Song, SourceName } from "../src/audio/song";
import { placeholder } from "../src/audio/songs/placeholder";
import { renderInstrument, type RenderedSample } from "../src/audio/synth";
import { mulberry32 } from "../src/util/math";

const SAMPLE_RATE = 44100;
const SECONDS = 20;
/** The placeholder's `groove` section, which has the pulse-triggered part, plays from 6.7 s to 20 s at mid flow. */
const HIT_AT = 10;
const WINDOW: [number, number] = [10.2, 13];

function assert(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}

function modulation(hits: number[]): Modulation {
  const values = Object.fromEntries(SOURCE_NAMES.map((name) => [name, 0.5])) as Record<SourceName, number>;
  return { values, hits, streams: [{ pan: -0.6, weight: 1 }, { pan: 0.6, weight: 1 }] };
}

/** Renders the placeholder song for 20 s through the real engine on an offline context, with steady modulation, an optional hit and an optional mute. */
async function render(volume: number, hitAt?: number, muteAt?: number): Promise<Float32Array[]> {
  const ctx = new OfflineAudioContext(2, SECONDS * SAMPLE_RATE, SAMPLE_RATE);
  const random = mulberry32(3);
  const samples = new Map<string, RenderedSample[]>();
  for (const [name, instrument] of Object.entries(placeholder.instruments)) samples.set(name, renderInstrument(instrument, SAMPLE_RATE, random));
  const engine = new SoundEngine(ctx, placeholder, samples, mulberry32(4));
  engine.setVolume(volume);
  engine.start(0);
  // The live loop's cadence: a tick every 100 ms scheduling 0.3 s ahead, with the clock passed in because an
  // offline context's own does not advance while the graph is being built.
  let hitSent = hitAt === undefined;
  for (let tick = 0; tick * 0.1 < SECONDS; tick++) {
    const now = tick * 0.1;
    const hits = !hitSent && now >= hitAt! ? [0.3] : [];
    if (hits.length) hitSent = true;
    engine.update(modulation(hits), 0.3, now);
  }
  // Muted mid-song, as the button does: the volume glides to zero from the context's own clock at that point.
  if (muteAt !== undefined) {
    void ctx.suspend(muteAt).then(() => {
      engine.setVolume(0);
      return ctx.resume();
    });
  }
  const buffer = await ctx.startRendering();
  engine.dispose();
  return [buffer.getChannelData(0), buffer.getChannelData(1)];
}

/** One quiet sine part playing `count` notes at once, 0.4 s into the render, and nothing else. */
function chord(count: number): Song {
  return {
    tempo: 120,
    stepsPerBeat: 2,
    beatsPerBar: 4,
    root: "C",
    scale: "major",
    instruments: { tone: { layers: [{ wave: "sine" }], amp: { attack: 0.02, decay: 0, sustain: 1, release: 0.05 }, length: 1 } },
    parts: { all: { instrument: "tone" } },
    phrases: { p: { steps: 8, notes: Array.from({ length: count }, (_, i) => ({ at: 0, length: 4, pitch: "C4", velocity: 0.02, pan: i % 2 ? 0.2 : -0.2 })) } },
    sections: { s: { bars: 1, parts: { all: "p" } } },
    arrangement: [{ section: "s" }],
  };
}

/**
 * Largest second difference over a render of `count` simultaneous notes: tiny for smooth sines (their
 * curvature), about the size of the jump for a click, so a voice cut off at full level stands out.
 */
async function largestCurvature(count: number): Promise<number> {
  const song = chord(count);
  const ctx = new OfflineAudioContext(1, SAMPLE_RATE, SAMPLE_RATE);
  const samples = new Map([["tone", renderInstrument(song.instruments.tone!, SAMPLE_RATE, mulberry32(5))]]);
  const engine = new SoundEngine(ctx, song, samples, mulberry32(6));
  engine.setVolume(1);
  engine.start(0.4);
  engine.update(modulation([]), 0.3, 0.2);
  const data = (await ctx.startRendering()).getChannelData(0);
  engine.dispose();
  let step = 0;
  for (let i = 2; i < data.length; i++) step = Math.max(step, Math.abs(data[i]! - 2 * data[i - 1]! + data[i - 2]!));
  return step;
}

function energy(channels: Float32Array[], from: number, to: number): number {
  let sum = 0;
  for (const channel of channels) for (let i = Math.floor(from * SAMPLE_RATE); i < Math.floor(to * SAMPLE_RATE); i++) sum += channel[i]! * channel[i]!;
  return sum / (channels.length * (to - from) * SAMPLE_RATE);
}

function stats(channels: Float32Array[]): { rms: number; peak: number; nan: boolean } {
  let peak = 0;
  let nan = false;
  for (const channel of channels) {
    for (const value of channel) {
      if (Number.isNaN(value)) nan = true;
      else peak = Math.max(peak, Math.abs(value));
    }
  }
  return { rms: Math.sqrt(energy(channels, 0, SECONDS)), peak, nan };
}

/**
 * Real-audio checks of the sound engine (docs/PLAN.md, "Ambient sound"): the placeholder song, rendered
 * offline through the real Web Audio nodes, is audible, finite and below full scale; a pulse hit adds
 * sound; the volume scales it and zero silences it.
 */
export async function runAudioBrowserChecks(): Promise<Record<string, number>> {
  const full = await render(1);
  const withHit = await render(1, HIT_AT);
  const half = await render(0.5);
  const silent = await render(0);
  const muted = await render(1, undefined, 5);

  const base = stats(full);
  assert(!base.nan, "the render has NaN samples");
  assert(base.rms > 0.005, `the render is nearly silent: rms ${base.rms}`);
  assert(base.peak < 1, `the render clips: peak ${base.peak}`);
  const left = energy([full[0]!], 0, SECONDS);
  const right = energy([full[1]!], 0, SECONDS);
  assert(left > 0 && right > 0 && Math.abs(Math.log(left / right)) < 1.5, `the channels are lopsided: ${left} vs ${right}`);

  const quiet = energy(full, ...WINDOW);
  const loud = energy(withHit, ...WINDOW);
  assert(loud > quiet * 1.05, `a pulse hit adds under 5% energy after ${HIT_AT} s: ${loud} vs ${quiet}`);
  // Before the hit the two renders are the same (same seeds, no random draw by a trigger note).
  const before = energy(full, 0, HIT_AT);
  const beforeHit = energy(withHit, 0, HIT_AT);
  assert(Math.abs(beforeHit - before) <= before * 1e-6, `the hit changed the sound before it: ${beforeHit} vs ${before}`);

  const ratio = stats(half).rms / base.rms;
  // The volume follows the compressor, so it is linear; the first 50 ms glide from silence is the only difference.
  assert(Math.abs(ratio - 0.5) < 0.02, `volume 0.5 gives ${ratio} of the level, not 0.5`);
  const mute = stats(silent);
  assert(mute.peak === 0 && !mute.nan, `volume 0 is not silent: peak ${mute.peak}`);
  // A mute while playing: sound before it, near silence once the 50 ms glide has run its course.
  const beforeMute = energy(muted, 4, 5);
  const afterMute = energy(muted, 5.5, SECONDS);
  assert(beforeMute > 0 && afterMute < beforeMute * 1e-6, `muting while playing leaves sound: ${afterMute} after vs ${beforeMute} before`);

  // Stealing: 8 notes over the voice cap fade out rather than step, so the largest curvature stays that of the
  // cap's worth of notes (within the limiter's bend).
  const capped = await largestCurvature(32);
  const stolen = await largestCurvature(40);
  assert(stolen <= capped * 1.5, `voices stolen at the cap click: curvature ${stolen} vs ${capped} without stealing`);

  return { rms: base.rms, peak: base.peak, hitGain: loud / quiet, halfRatio: ratio, muteRatio: afterMute / beforeMute, stealCurvature: stolen / capped };
}
