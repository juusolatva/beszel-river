import { SoundEngine } from "../src/audio/engine";
import { SOURCE_NAMES, type Modulation } from "../src/audio/modulation";
import type { SourceName } from "../src/audio/song";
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

/** Renders the placeholder song for 20 s through the real engine on an offline context, with steady modulation and an optional hit. */
async function render(volume: number, hitAt?: number): Promise<Float32Array[]> {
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
  const buffer = await ctx.startRendering();
  engine.dispose();
  return [buffer.getChannelData(0), buffer.getChannelData(1)];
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

  return { rms: base.rms, peak: base.peak, hitGain: loud / quiet, halfRatio: ratio };
}
