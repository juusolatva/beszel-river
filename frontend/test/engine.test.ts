import { describe, expect, it } from "vitest";
import { MAX_VOICES, SoundEngine } from "../src/audio/engine";
import type { Modulation } from "../src/audio/modulation";
import { SOURCE_NAMES } from "../src/audio/modulation";
import { MAX_DELAY_FEEDBACK, type Song, type SongNote, type SourceName } from "../src/audio/song";
import type { RenderedSample } from "../src/audio/synth";
import { mulberry32 } from "../src/util/math";
import { asContext, FakeBiquad, FakeCompressor, FakeContext, FakeDelay, FakeGain, FakePanner, FakeSource } from "./fake-audio";

function mod(values: Partial<Record<SourceName, number>> = {}): Modulation {
  const all = Object.fromEntries(SOURCE_NAMES.map((name) => [name, 0])) as Record<SourceName, number>;
  return { values: { ...all, ...values }, hits: [], streams: [] };
}

/** 120 BPM, 2 steps per beat: a step is 0.25 s. */
function song(notes: SongNote[], over: Partial<Song> = {}, padNotes: SongNote[] = []): Song {
  return {
    tempo: 120,
    stepsPerBeat: 2,
    beatsPerBar: 2,
    root: "C",
    scale: "major",
    instruments: {
      blip: { layers: [{ wave: "sine" }], amp: { attack: 0, decay: 0, sustain: 1, release: 0.1 }, length: 0.5 },
      pad: { layers: [{ wave: "sine" }], amp: { attack: 0, decay: 0, sustain: 1, release: 0.3 }, length: 1, loop: { start: 0.2, end: 0.8 } },
    },
    parts: { lead: { instrument: "blip", gain: 0.9, cutoff: 5000, send: 0.2 }, pad: { instrument: "pad" } },
    phrases: { p: { steps: 4, notes }, q: { steps: 4, notes: padNotes } },
    sections: { s: { bars: 1, parts: { lead: "p", pad: "q" } } },
    arrangement: [{ section: "s" }],
    delay: { steps: 3, feedback: 0.4, cutoff: 3000 },
    masterCutoff: 9000,
    ...over,
  };
}

const rendered = (sampleRate = 44100): Map<string, RenderedSample[]> =>
  new Map([
    ["blip", [{ data: new Float32Array(22050), sampleRate, baseNote: 60 }]],
    ["pad", [{ data: new Float32Array(44100), sampleRate, baseNote: 60, loopStart: 0.2, loopEnd: 0.8 }]],
  ]);

function build(notes: SongNote[], over: Partial<Song> = {}, padNotes: SongNote[] = []) {
  const ctx = new FakeContext();
  const s = song(notes, over, padNotes);
  const engine = new SoundEngine(asContext(ctx), s, rendered(), mulberry32(1));
  return { ctx, engine, song: s };
}

const note = (at: number, pitch: string, extra: Partial<SongNote> = {}): SongNote => ({ at, length: 1, pitch, ...extra });

describe("SoundEngine graph", () => {
  it("builds part buses, the delay loop and the master chain", () => {
    const { ctx } = build([]);
    const filters = ctx.all<FakeBiquad>("biquad");
    // master, delay tone, lead, pad
    expect(filters).toHaveLength(4);
    const [master, tone] = filters;
    expect(master!.frequency.value).toBe(9000);
    expect(tone!.frequency.value).toBe(3000);
    const limiter = ctx.all<FakeCompressor>("compressor")[0]!;
    expect(limiter.ratio.value).toBeGreaterThan(10);
    expect(master!.connections).toEqual([limiter]);
    const volume = limiter.connections[0] as FakeGain;
    expect(volume.gain.value).toBe(0);
    expect(volume.connections).toEqual([ctx.destination]);

    const delay = ctx.all<FakeDelay>("delay")[0]!;
    expect(delay.delayTime.value).toBeCloseTo(0.75);
    // 3 steps at the song's tempo; the slowest tempo is the song's, so that is also the maximum
    expect(delay.maxDelayTime).toBeCloseTo(0.75);
    expect(delay.connections).toEqual([master, tone]);
    const feedback = tone!.connections[0] as FakeGain;
    expect(feedback.gain.value).toBe(0.4);
    expect(feedback.connections).toEqual([delay]);

    const [lead, pad] = [filters[2]!, filters[3]!];
    expect(lead.frequency.value).toBe(5000);
    expect(pad.frequency.value).toBe(20000);
    expect(lead.connections).toEqual([master]);
    // bus gain -> bus filter; send -> delay
    const gains = ctx.all<FakeGain>("gain");
    const leadGain = gains.find((g) => g.connections[0] === lead)!;
    expect(leadGain.gain.value).toBe(0.9);
    expect(gains.filter((g) => g.connections[0] === delay)).toHaveLength(3);
  });

  it("makes each rendered sample an AudioBuffer once", () => {
    const { ctx } = build([note(0, "C4")]);
    expect(ctx.buffers).toHaveLength(2);
    expect(ctx.buffers[0]!.duration).toBeCloseTo(0.5);
    expect(ctx.buffers[0]!.channel).toHaveLength(22050);
  });

  it("throws for an instrument without samples", () => {
    const samples = rendered();
    samples.delete("pad");
    expect(() => new SoundEngine(asContext(new FakeContext()), song([]), samples, mulberry32(1))).toThrow(/pad/);
    samples.set("pad", []);
    expect(() => new SoundEngine(asContext(new FakeContext()), song([]), samples, mulberry32(1))).toThrow(/pad/);
  });

  it("clamps the delay feedback, in the song and in a binding", () => {
    const { ctx, engine } = build([], {
      delay: { steps: 2, feedback: 3 },
      bindings: [{ source: "flow", target: "delayFeedback", range: [0, 5] }],
    });
    const feedback = ctx.all<FakeGain>("gain").find((g) => g.connections[0] === ctx.all<FakeDelay>("delay")[0])!;
    expect(feedback.gain.value).toBe(MAX_DELAY_FEEDBACK);
    engine.start(0);
    engine.update(mod({ flow: 1 }), 0.1, 0);
    expect(feedback.gain.of("setTargetAtTime")[0]![0]).toBe(MAX_DELAY_FEEDBACK);
  });

  it("sizes the delay for the slowest tempo a binding allows and follows the tempo", () => {
    const { ctx, engine } = build([], { bindings: [{ source: "flow", target: "tempo", range: [60, 240] }] });
    const delay = ctx.all<FakeDelay>("delay")[0]!;
    // 3 steps at 60 BPM, 2 steps per beat: 1.5 s
    expect(delay.maxDelayTime).toBeCloseTo(1.5);
    engine.start(0);
    engine.update(mod({ flow: 1 }), 0.1, 0);
    // at 240 BPM a step is 0.125 s
    const call = delay.delayTime.of("setTargetAtTime")[0]!;
    expect(call[0]).toBeCloseTo(0.375);
    expect(call[2]).toBeCloseTo(0.125);
  });

  it("has no delay, and no sends, without a delay in the song", () => {
    const { ctx, engine } = build([note(0, "C4", { send: 0.5 })], { delay: undefined });
    expect(ctx.all("delay")).toHaveLength(0);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    // source, gain, panner only
    expect(ctx.sources[0]!.connections).toHaveLength(1);
    expect(ctx.all<FakeGain>("gain").filter((g) => g.gain.value === 0.5)).toHaveLength(0);
  });
});

describe("SoundEngine scheduling", () => {
  it("schedules ahead by the horizon, each note once", () => {
    const { ctx, engine } = build([note(0, "C4"), note(1, "C4"), note(2, "C4")]);
    engine.start(1);
    engine.update(mod(), 0.2, 1);
    expect(ctx.sources.map((s) => s.startedAt)).toEqual([1]);
    // the same window again: nothing new
    engine.update(mod(), 0.2, 1);
    expect(ctx.sources).toHaveLength(1);
    engine.update(mod(), 0.2, 1.1);
    expect(ctx.sources.map((s) => s.startedAt)).toEqual([1, 1.25]);
    // a bar is four steps; the phrase starts over at 2
    engine.update(mod(), 1, 1.2);
    expect(ctx.sources.map((s) => s.startedAt)).toEqual([1, 1.25, 1.5, 2]);
    expect(engine.nextTime).toBeCloseTo(2.25);
  });

  it("uses the context clock by default", () => {
    const { ctx, engine } = build([note(0, "C4")]);
    ctx.currentTime = 5;
    engine.start(5.1);
    engine.update(mod(), 0.3);
    expect(ctx.sources.map((s) => s.startedAt)).toEqual([5.1]);
  });

  it("plays each note at its own playback rate from the nearest sample", () => {
    const { ctx, engine } = build([note(0, "C4"), note(1, "C5"), note(2, "F#3")]);
    engine.start(0);
    engine.update(mod(), 1, 0);
    const rates = ctx.sources.map((s) => s.playbackRate.of("setValueAtTime")[0]);
    expect(rates[0]).toEqual([1, 0]);
    expect(rates[1]![0]).toBeCloseTo(2);
    expect(rates[2]![0]).toBeCloseTo(2 ** (-6 / 12));
    expect(ctx.sources[0]!.buffer).toBe(ctx.buffers[0]);
  });

  it("clamps notes to MIDI 0..127, so the playback rate stays finite", () => {
    const { ctx, engine } = build([note(0, "C4")]);
    engine.start(0);
    // Straight through play(): a note far out of range, as a transposed degree could give.
    const play = (engine as unknown as { play(e: object): void }).play.bind(engine);
    for (const midi of [400, -50]) {
      play({ time: 0, part: "lead", instrument: "blip", note: midi, velocity: 0.5, duration: 0.1, send: 0, pan: 0 });
    }
    const rates = ctx.sources.map((s) => s.playbackRate.of("setValueAtTime")[0]![0]!);
    expect(rates[0]).toBeCloseTo(2 ** ((127 - 60) / 12));
    expect(rates[1]).toBeCloseTo(2 ** ((0 - 60) / 12));
    expect(rates.every(Number.isFinite)).toBe(true);
  });

  it("drops a note that is not a number instead of throwing", () => {
    const { ctx, engine } = build([]);
    const play = (engine as unknown as { play(e: object): void }).play.bind(engine);
    expect(() => play({ time: 0, part: "lead", instrument: "blip", note: Number.NaN, velocity: 0.5, duration: 0.1, send: 0, pan: 0 })).not.toThrow();
    expect(ctx.sources).toHaveLength(0);
  });

  it("routes a note through gain and pan to its bus, and to the delay when it sends", () => {
    const { ctx, engine } = build([note(0, "C4", { velocity: 0.5, pan: -0.5, send: 0.4 })]);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    const source = ctx.sources[0]!;
    const gain = source.connections[0] as FakeGain;
    expect(gain.gain.calls).toEqual([
      { method: "setValueAtTime", args: [0, 0] },
      { method: "linearRampToValueAtTime", args: [0.5, 0.005] },
    ]);
    const panner = gain.connections[0] as FakePanner;
    expect(panner.pan.value).toBe(-0.5);
    expect(panner.connections).toHaveLength(2);
    const send = panner.connections[1] as FakeGain;
    expect(send.gain.value).toBe(0.4);
  });

  it("stops a one-shot when its sample has ended", () => {
    const { ctx, engine } = build([note(0, "C4"), note(1, "C5")]);
    engine.start(2);
    engine.update(mod(), 1, 2);
    const [normal, high] = ctx.sources;
    expect(normal!.stoppedAt).toBeCloseTo(2 + 0.5 + 0.02);
    expect(high!.stoppedAt).toBeCloseTo(2.25 + 0.25 + 0.02);
    expect(normal!.loop).toBe(false);
  });

  it("loops a pad, releases it after its note and stops after five release times", () => {
    const { ctx, engine } = build([], {}, [{ at: 0, length: 3, pitch: "C4", velocity: 0.7 }]);
    engine.start(1);
    engine.update(mod(), 0.1, 1);
    const source = ctx.sources[0]!;
    expect(source.loop).toBe(true);
    expect(source.loopStart).toBe(0.2);
    expect(source.loopEnd).toBe(0.8);
    const gain = source.connections[0] as FakeGain;
    // 3 steps of 0.25 s, then a release of 0.3 s as a time constant of a third of it
    expect(gain.gain.of("setTargetAtTime")).toEqual([[0, 1.75, 0.1]].map((c) => [c[0], c[1], expect.closeTo(0.3 / 3)]));
    expect(source.stoppedAt).toBeCloseTo(1.75 + 0.3 * 5);
  });

  it("releases a note shorter than the fade-in after the fade-in", () => {
    const { ctx, engine } = build([], {}, [{ at: 0, length: 0.01, pitch: "C4" }]);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    const gain = ctx.sources[0]!.connections[0] as FakeGain;
    expect(gain.gain.of("setTargetAtTime")[0]![1]).toBeCloseTo(0.01);
  });

  it("ramps the playback rate for a glide, and stops the one-shot at the slower end", () => {
    const { ctx, engine } = build([note(0, "C4"), note(2, "C5", { glide: 1 })]);
    engine.start(0);
    engine.update(mod(), 1, 0);
    const glided = ctx.sources[1]!;
    expect(glided.playbackRate.of("setValueAtTime")[0]).toEqual([1, 0.5]);
    expect(glided.playbackRate.of("linearRampToValueAtTime")[0]![0]).toBeCloseTo(2);
    expect(glided.playbackRate.of("linearRampToValueAtTime")[0]![1]).toBeCloseTo(0.75);
    // starts at rate 1, so the sample is 0.5 s long at its slowest
    expect(glided.stoppedAt).toBeCloseTo(0.5 + 0.5 + 0.02);
  });

  it("clamps velocity and pan", () => {
    const { ctx, engine } = build([note(0, "C4", { velocity: 3, pan: 4 })]);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    const gain = ctx.sources[0]!.connections[0] as FakeGain;
    expect(gain.gain.of("linearRampToValueAtTime")[0]![0]).toBe(1);
    expect((gain.connections[0] as FakePanner).pan.value).toBe(1);
  });

  it("resyncs without catching up, keeping its place", () => {
    const { ctx, engine } = build([note(0, "C4"), note(1, "C4")]);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    engine.resync(100);
    expect(engine.nextTime).toBe(100);
    engine.update(mod(), 0.1, 100);
    // the second step of the bar, not a burst of the steps in between
    expect(ctx.sources.map((s) => s.startedAt)).toEqual([0, 100]);
  });
});

describe("SoundEngine bound parameters", () => {
  const bound = { bindings: [{ source: "flow" as const, target: { part: "lead", param: "gain" as const }, range: [0.2, 0.6] as [number, number] }, { source: "heat" as const, target: "masterCutoff" as const, range: [1000, 5000] as [number, number] }] };

  it("glides part gain and cutoffs over one step, only when they change", () => {
    const { ctx, engine } = build([], bound);
    const lead = ctx.all<FakeGain>("gain").find((g) => g.gain.value === 0.9)!;
    const master = ctx.all<FakeBiquad>("biquad")[0]!;
    engine.start(0);
    engine.update(mod({ flow: 1 }), 0.1, 3);
    expect(lead.gain.of("setTargetAtTime")).toEqual([[0.6, 3, 0.25]]);
    expect(master.frequency.of("setTargetAtTime")).toEqual([[1000, 3, 0.25]]);
    engine.update(mod({ flow: 1 }), 0.1, 3.1);
    expect(lead.gain.calls).toHaveLength(1);
    engine.update(mod({ flow: 0.5, heat: 1 }), 0.1, 3.2);
    expect(lead.gain.of("setTargetAtTime")[1]![0]).toBeCloseTo(0.4);
    expect(master.frequency.of("setTargetAtTime")[1]![0]).toBe(5000);
  });

  it("glides the part's send bus with its gain, so a faded part stops echoing", () => {
    const { ctx, engine } = build([], bound);
    const delay = ctx.all<FakeDelay>("delay")[0]!;
    const sendBuses = ctx.all<FakeGain>("gain").filter((g) => g.connections[0] === delay && g.gain.value !== 0.4);
    const leadSend = sendBuses.find((g) => g.gain.value === 0.9)!;
    expect(leadSend).toBeDefined();
    const leadBus = ctx.all<FakeGain>("gain").find((g) => g.gain.value === 0.9)!;
    engine.start(0);
    engine.update(mod({ flow: 1 }), 0.1, 3);
    expect(leadSend.gain.of("setTargetAtTime")).toEqual([[0.6, 3, 0.25]]);
    expect(leadSend.gain.of("setTargetAtTime")).toEqual(leadBus.gain.of("setTargetAtTime"));
  });

  it("glides the volume over about 50 ms", () => {
    const { ctx, engine } = build([]);
    ctx.currentTime = 2;
    engine.setVolume(0.36);
    const volume = ctx.all<FakeCompressor>("compressor")[0]!.connections[0] as FakeGain;
    expect(volume.gain.of("setTargetAtTime")).toEqual([[0.36, 2, 0.05]]);
  });
});

describe("SoundEngine voices", () => {
  const many = (count: number): SongNote[] => Array.from({ length: count }, () => ({ at: 0, length: 4, pitch: "C4" }));

  it("keeps at most the voice cap sounding: the oldest fades over 10 ms and stops", () => {
    const { ctx, engine } = build([], {}, many(MAX_VOICES + 1));
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    expect(ctx.sources).toHaveLength(MAX_VOICES + 1);
    const first = ctx.sources[0]!;
    const fade = (first.connections[0] as FakeGain).gain.of("setTargetAtTime");
    // its own release comes later (the last call is the scheduled release); the steal fades from the new note's time
    expect(fade.some((call) => call[1] === 0 && call[0] === 0 && call[2] < 0.01)).toBe(true);
    // Its own later automation is cancelled from the steal on, so the fade is not interrupted.
    expect((first.connections[0] as FakeGain).gain.of("cancelScheduledValues")).toEqual([[0]]);
    expect(first.stoppedAt).toBeCloseTo(0.01);
    expect(ctx.sources.slice(1).every((s) => (s.stoppedAt ?? 0) > 1)).toBe(true);
  });

  it("holds the stolen voice's level where the browser can, instead of dropping its fade-in", () => {
    const held: number[] = [];
    const ctx = new FakeContext();
    const original = ctx.createGain.bind(ctx);
    ctx.createGain = () => {
      const gain = original();
      (gain.gain as unknown as { cancelAndHoldAtTime(t: number): void }).cancelAndHoldAtTime = (t: number) => void held.push(t);
      return gain;
    };
    const engine = new SoundEngine(asContext(ctx), song([], {}, many(MAX_VOICES + 1)), rendered(), mulberry32(1));
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    expect(held).toEqual([0]);
    expect(ctx.all<FakeGain>("gain").every((g) => g.gain.of("cancelScheduledValues").length === 0)).toBe(true);
  });

  it("never lengthens a stolen voice's own stop", () => {
    // 58.25 BPM at 2 steps per beat: a step is 0.515 s. The 32 one-shots end at 0.52, 5 ms after the 33rd
    // note starts, so the 10 ms steal fade (0.525) must not postpone their stop.
    const notes = [...Array.from({ length: MAX_VOICES }, () => note(0, "C4")), note(1, "C4")];
    const { ctx, engine } = build(notes, { tempo: 58.25 }, []);
    engine.start(0);
    engine.update(mod(), 0.6, 0);
    expect(ctx.sources).toHaveLength(MAX_VOICES + 1);
    expect(ctx.sources[0]!.stoppedAt).toBeCloseTo(0.52);
    expect(ctx.sources[0]!.stops.at(-1)).toBeLessThanOrEqual(0.52 + 1e-9);
  });

  it("does not count voices that have ended by the note's start", () => {
    const { ctx, engine } = build([note(0, "C4"), note(1, "C4")], {}, []);
    engine.start(0);
    // 31 more at time 0 would be needed to hit the cap: no steal with two short notes
    engine.update(mod(), 2, 0);
    expect(ctx.sources.every((s) => s.stops.length === 1)).toBe(true);
  });

  it("frees voices that ended before a new burst", () => {
    const { ctx, engine } = build(many(MAX_VOICES).map((n, i) => ({ ...n, at: i < MAX_VOICES ? 0 : 1 })), {}, []);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    // 32 one-shots at 0, all over by 0.52; the next bar's notes (the phrase repeats) start at 1
    engine.update(mod(), 1.5, 0.1);
    expect(ctx.sources).toHaveLength(MAX_VOICES * 2);
    expect(ctx.sources.every((s) => s.stops.length === 1)).toBe(true);
  });

  it("removes a voice and its nodes when its source ends", () => {
    const { ctx, engine } = build([note(0, "C4", { send: 0.3 })]);
    engine.start(0);
    engine.update(mod(), 0.1, 0);
    const source = ctx.sources[0]!;
    const gain = source.connections[0] as FakeGain;
    const panner = gain.connections[0] as FakePanner;
    source.end();
    expect(source.disconnects).toBe(1);
    expect(gain.disconnects).toBe(1);
    expect(panner.disconnects).toBe(1);
    expect(source.onended).toBeNull();
  });

  it("stops every source and takes the graph down on dispose", () => {
    const { ctx, engine } = build([note(0, "C4"), note(1, "C4")], {}, [{ at: 0, length: 3, pitch: "C4" }]);
    engine.start(0);
    engine.update(mod(), 1, 0);
    engine.dispose();
    for (const source of ctx.sources) {
      expect(source.stops.at(-1)).toBeUndefined();
      expect(source.disconnects).toBeGreaterThan(0);
    }
    const everyNodeDisconnected = ctx.nodes.filter((n) => n.kind !== "source").every((n) => n.disconnects > 0);
    expect(everyNodeDisconnected).toBe(true);
    expect(ctx.nodes.some((n) => n instanceof FakeSource && n.onended)).toBe(false);
  });
});
