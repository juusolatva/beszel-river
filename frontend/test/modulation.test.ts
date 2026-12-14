import type { Frame, Stream } from "@beszel-river/shared";
import { describe, expect, it } from "vitest";
import { LOOK } from "../src/config";
import { ModulationReader, SOURCE_NAMES, applyBindings, conditionHolds } from "../src/audio/modulation";
import type { Binding, Song, SourceName } from "../src/audio/song";
import { StreamSet, type StreamSlot } from "../src/sim/streams";

function stream(id: string, overrides: Partial<Stream> = {}): Stream {
  return { id, alive: true, width: 0.5, flow: 0.5, density: 0.5, turbulence: 0.5, pulse: 0, heat: 0.5, ...overrides };
}

function frame(...streams: Stream[]): Frame {
  return { v: 1, t: 0, streams };
}

function setOf(...streams: Stream[]): StreamSet {
  const set = new StreamSet(1);
  set.apply(frame(...streams));
  set.update(1 / 60, 1.6);
  return set;
}

function slotAt(set: StreamSet, i: number): StreamSlot {
  return set.slots.filter((s) => s.used)[i];
}

function zeroValues(): Record<SourceName, number> {
  return Object.fromEntries(SOURCE_NAMES.map((n) => [n, 0])) as Record<SourceName, number>;
}

describe("ModulationReader values", () => {
  it("computes weighted means, max pulse and life", () => {
    const set = setOf(stream("a"), stream("b"));
    const [a, b] = [slotAt(set, 0), slotAt(set, 1)];
    a.flow = 1; b.flow = 0.2; a.vitality = 1; b.vitality = 0.5;
    a.density = 0.4; b.density = 0.8; a.turbulence = 0.1; b.turbulence = 0.3; a.heat = 0.9; b.heat = 0.3;
    a.pulse = 0.2; b.pulse = 0.7;
    const wa = a.presence * 1, wb = b.presence * 0.5;
    const { values } = new ModulationReader().read(set, 1.6, 0.1);
    expect(values.flow).toBeCloseTo((wa * 1 + wb * 0.2) / (wa + wb));
    expect(values.density).toBeCloseTo((wa * 0.4 + wb * 0.8) / (wa + wb));
    expect(values.turbulence).toBeCloseTo((wa * 0.1 + wb * 0.3) / (wa + wb));
    expect(values.heat).toBeCloseTo((wa * 0.9 + wb * 0.3) / (wa + wb));
    expect(values.pulse).toBeCloseTo(0.7);
    expect(values.life).toBeCloseTo(Math.min(1, (wa + wb) / 3));
  });

  it("saturates life at three streams", () => {
    const set = setOf(stream("a"), stream("b"), stream("c"), stream("d"));
    for (const s of set.slots) if (s.used) { s.presence = 1; s.vitality = 1; }
    expect(new ModulationReader().read(set, 1.6, 0.1).values.life).toBe(1);
  });

  it("weighs draining and down streams less", () => {
    const set = setOf(stream("a", { flow: 1 }), stream("b", { flow: 0 }));
    set.slots.filter((s) => s.used).forEach((s, i) => { s.flow = 1 - i; s.presence = 1; s.vitality = 1; });
    const reader = new ModulationReader();
    expect(reader.read(set, 1.6, 0.1).values.flow).toBeCloseTo(0.5);
    slotAt(set, 1).presence = 0.1;
    expect(reader.read(set, 1.6, 0.1).values.flow).toBeGreaterThan(0.85);
    slotAt(set, 1).presence = 1;
    slotAt(set, 1).vitality = 0.05;
    expect(reader.read(set, 1.6, 0.1).values.flow).toBeGreaterThan(0.9);
  });

  it("starts at 0 and heat 0.5 with no streams, and holds the last values after", () => {
    const set = new StreamSet(1);
    const reader = new ModulationReader();
    const empty = reader.read(set, 1.6, 0.1);
    expect(empty.values).toMatchObject({ flow: 0, density: 0, heat: 0.5, life: 0, pulse: 0, lane0: 0 });
    expect(empty.streams).toEqual([]);

    const live = setOf(stream("a", { flow: 0.9, heat: 0.2, filaments: [1, 0, 0, 0, 0, 0] }));
    live.slots.find((s) => s.used)!.presence = 1;
    const seen = reader.read(live, 1.6, 0.1).values;
    expect(seen.flow).toBeGreaterThan(0.5);
    live.slots.find((s) => s.used)!.presence = 0;
    const held = reader.read(live, 1.6, 0.1).values;
    expect(held.flow).toBe(seen.flow);
    expect(held.heat).toBe(seen.heat);
    expect(held.lane0).toBe(seen.lane0);
    expect(held.life).toBe(0);
    expect(held.pulse).toBe(0);
    for (const name of SOURCE_NAMES) expect(Number.isNaN(held[name])).toBe(false);
  });

  it("scales lanes by filamentMix", () => {
    const set = setOf(stream("a", { filaments: [1, 0.5, 0, 0, 0, 0.25] }));
    const slot = slotAt(set, 0);
    slot.presence = 1; slot.vitality = 1;
    slot.filaments.set([1, 0.5, 0, 0, 0, 0.25]);
    slot.filamentMix = 1;
    const reader = new ModulationReader();
    const full = reader.read(set, 1.6, 0.1).values;
    expect([full.lane0, full.lane1, full.lane2, full.lane5]).toEqual([1, 0.5, 0, 0.25]);
    slot.filamentMix = 0.5;
    const half = reader.read(set, 1.6, 0.1).values;
    expect(half.lane0).toBeCloseTo(0.5);
    expect(half.lane5).toBeCloseTo(0.125);
    slot.filamentMix = 0;
    expect(reader.read(set, 1.6, 0.1).values.lane0).toBe(0);
  });

  it("eases offline towards the set's flag", () => {
    const set = setOf(stream("a"));
    const reader = new ModulationReader();
    expect(reader.read(set, 1.6, 0.1).values.offline).toBe(0);
    set.offline = true;
    const first = reader.read(set, 1.6, 0.1).values.offline;
    expect(first).toBeCloseTo(1 - Math.exp(-0.1 / LOOK.tau.vitality));
    let last = first;
    for (let i = 0; i < 300; i++) last = reader.read(set, 1.6, 0.1).values.offline;
    expect(last).toBeGreaterThan(0.99);
    set.offline = false;
    expect(reader.read(set, 1.6, 0.1).values.offline).toBeLessThan(last);
  });
});

describe("ModulationReader pulseHit", () => {
  function pulsing(): { set: StreamSet; slot: StreamSlot; reader: ModulationReader } {
    const set = setOf(stream("a"));
    const slot = slotAt(set, 0);
    slot.presence = 1; slot.vitality = 1; slot.pulse = 0;
    const reader = new ModulationReader();
    reader.read(set, 1.6, 0.1);
    return { set, slot, reader };
  }

  it("fires once per rise and re-arms below 0.4", () => {
    const { set, slot, reader } = pulsing();
    const hitsAt = (pulse: number): number => { slot.pulse = pulse; return reader.read(set, 1.6, 0.1).hits.length; };
    expect(hitsAt(0.3)).toBe(0);
    expect(hitsAt(0.6)).toBe(1);
    expect(hitsAt(0.9)).toBe(0);
    // Falls to 0.45 (above the re-arm level) and rises again: no second hit.
    expect(hitsAt(0.45)).toBe(0);
    expect(hitsAt(0.6)).toBe(0);
    expect(hitsAt(0.2)).toBe(0);
    expect(hitsAt(0.7)).toBe(1);
  });

  it("does not fire from exactly 0.5 and needs a strict crossing", () => {
    const { set, slot, reader } = pulsing();
    slot.pulse = 0.5;
    expect(reader.read(set, 1.6, 0.1).hits).toEqual([]);
    slot.pulse = 0.55;
    expect(reader.read(set, 1.6, 0.1).hits).toHaveLength(1);
  });

  it("starts a newly claimed stream armed", () => {
    const set = setOf(stream("a", { pulse: 1 }));
    const slot = slotAt(set, 0);
    slot.presence = 1; slot.vitality = 1;
    const reader = new ModulationReader();
    expect(reader.read(set, 1.6, 0.1).hits).toHaveLength(1);
    expect(reader.read(set, 1.6, 0.1).hits).toHaveLength(0);
    // Release the slot, claim a new stream in it, with pulse already high.
    slot.used = false;
    reader.read(set, 1.6, 0.1);
    slot.used = true;
    slot.claimVersion++;
    slot.pulse = 0.9;
    expect(reader.read(set, 1.6, 0.1).hits).toHaveLength(1);
  });

  it("reports several slots in order with their pans, and skips weightless ones", () => {
    const set = setOf(stream("a"), stream("b"), stream("c"));
    const [a, b, c] = [slotAt(set, 0), slotAt(set, 1), slotAt(set, 2)];
    for (const s of [a, b, c]) { s.presence = 1; s.vitality = 1; s.pulse = 0; }
    a.center = 0.2; b.center = 0.8; c.center = 1.4;
    const reader = new ModulationReader();
    reader.read(set, 1.6, 0.1);
    a.pulse = 0.9; b.pulse = 0.9; c.pulse = 0.9;
    c.vitality = 0;
    const { hits } = reader.read(set, 1.6, 0.1);
    expect(hits).toEqual([(0.2 / 1.6) * 2 - 1, (0.8 / 1.6) * 2 - 1]);
  });
});

describe("ModulationReader streams and pan", () => {
  it("lists live streams with pan and weight, and clamps the pan", () => {
    const set = setOf(stream("a"), stream("b"), stream("gone"));
    const [a, b, gone] = [slotAt(set, 0), slotAt(set, 1), slotAt(set, 2)];
    for (const s of [a, b, gone]) { s.presence = 1; s.vitality = 1; }
    a.center = -1; b.center = 0.8; gone.vitality = 0;
    a.shareWeight = 1; b.shareWeight = 0.5;
    const { streams } = new ModulationReader().read(set, 1.6, 0.1);
    expect(streams).toEqual([{ pan: -1, weight: 1 }, { pan: 0, weight: 0.5 }]);
    b.center = 5;
    expect(new ModulationReader().read(set, 1.6, 0.1).streams[1].pan).toBe(1);
  });

  it("weights a voice by vitality and share only, so presence counts once", () => {
    const set = setOf(stream("a"));
    const a = slotAt(set, 0);
    a.presence = 0.5; a.vitality = 0.8; a.shareWeight = 0.4;
    expect(new ModulationReader().read(set, 1.6, 0.1).streams[0].weight).toBeCloseTo(0.32, 10);
  });
});

function song(bindings: Binding[] = [], extra: Partial<Song> = {}): Song {
  return {
    tempo: 90, stepsPerBeat: 4, beatsPerBar: 4, root: "D", scale: "minor",
    instruments: {}, parts: { pad: { instrument: "x", gain: 0.6, cutoff: 800, send: 0.2 }, bass: { instrument: "x" } },
    phrases: {}, sections: {}, arrangement: [], bindings, ...extra,
  };
}

describe("applyBindings", () => {
  const values = { ...zeroValues(), flow: 0.5, heat: 1 };

  it("uses song defaults without bindings", () => {
    const t = applyBindings(song([], { masterCutoff: 5000, delay: { steps: 3, feedback: 0.4 } }), values);
    expect(t).toEqual({
      tempo: 90, transpose: 0, masterCutoff: 5000, delayFeedback: 0.4,
      parts: { pad: { gain: 0.6, cutoff: 800, send: 0.2, chance: 1 }, bass: { gain: 1, cutoff: 20000, send: 0, chance: 1 } },
    });
    const bare = applyBindings(song(), values);
    expect(bare.masterCutoff).toBe(20000);
    expect(bare.delayFeedback).toBe(0);
  });

  it("keeps tempo within 1..300 BPM and transposition within 24 degrees, whatever a binding asks", () => {
    const tempo = (range: [number, number]) => applyBindings(song([{ source: "flow", target: "tempo", range }]), { ...values, flow: 1 }).tempo;
    expect(tempo([60, 100000])).toBe(300);
    expect(tempo([60, -5])).toBe(1);
    const transpose = (to: number) => applyBindings(song([{ source: "flow", target: "transpose", range: [0, to] }]), { ...values, flow: 1 }).transpose;
    expect(transpose(1e9)).toBe(24);
    expect(transpose(-1e9)).toBe(-24);
    expect(transpose(5)).toBe(5);
  });

  it("applies the three curves", () => {
    const at = (curveName: Binding["curve"]): number =>
      applyBindings(song([{ source: "flow", target: "tempo", range: [60, 120], curve: curveName }]), values).tempo;
    expect(at(undefined)).toBeCloseTo(90);
    expect(at("linear")).toBeCloseTo(90);
    expect(at("smooth")).toBeCloseTo(90);
    expect(applyBindings(song([{ source: "flow", target: "tempo", range: [60, 120], curve: "smooth" }]), { ...values, flow: 0.25 }).tempo)
      .toBeCloseTo(60 + 60 * 0.15625);
    expect(at("exp")).toBeCloseTo(60 * Math.sqrt(2));
  });

  it("falls back to linear for exp with a non-positive end", () => {
    const t = applyBindings(song([{ source: "flow", target: "masterCutoff", range: [0, 1000], curve: "exp" }]), values);
    expect(t.masterCutoff).toBeCloseTo(500);
  });

  it("sets every target kind, later bindings overriding earlier ones", () => {
    const t = applyBindings(song([
      { source: "heat", target: "transpose", range: [0, 2.4] },
      { source: "flow", target: "masterCutoff", range: [1000, 3000] },
      { source: "heat", target: { part: "pad", param: "gain" }, range: [0, 0.3] },
      { source: "heat", target: { part: "pad", param: "cutoff" }, range: [100, 400] },
      { source: "heat", target: { part: "bass", param: "send" }, range: [0, 0.5] },
      { source: "flow", target: { part: "bass", param: "chance" }, range: [0, 0.5] },
      { source: "heat", target: { part: "pad", param: "gain" }, range: [0, 0.9] },
    ]), values);
    expect(t.transpose).toBe(2);
    expect(t.masterCutoff).toBeCloseTo(2000);
    expect(t.parts.pad.gain).toBeCloseTo(0.9);
    expect(t.parts.pad.cutoff).toBeCloseTo(400);
    expect(t.parts.bass.send).toBeCloseTo(0.5);
    expect(t.parts.bass.chance).toBeCloseTo(0.25);
  });

  it("clamps the source and the targets", () => {
    const t = applyBindings(song([
      { source: "heat", target: "delayFeedback", range: [0, 1.2] },
      { source: "heat", target: "tempo", range: [-5, -3] },
      { source: "heat", target: { part: "pad", param: "gain" }, range: [2, 3] },
      { source: "heat", target: { part: "pad", param: "cutoff" }, range: [5, 5] },
      { source: "heat", target: { part: "pad", param: "send" }, range: [-1, -1] },
    ]), { ...values, heat: 7 });
    expect(t.delayFeedback).toBe(0.85);
    expect(t.tempo).toBe(1);
    expect(t.parts.pad.gain).toBe(1);
    expect(t.parts.pad.cutoff).toBe(20);
    expect(t.parts.pad.send).toBe(0);
  });

  it("ignores unknown parts and never produces NaN", () => {
    const t = applyBindings(song([
      { source: "flow", target: { part: "nope", param: "gain" }, range: [0, 1] },
      { source: "flow", target: "tempo", range: [Number.NaN, 1] },
      { source: "flow", target: "transpose", range: [Number.NaN, 1] },
      { source: "flow", target: "masterCutoff", range: [Number.NaN, 1] },
      { source: "flow", target: "delayFeedback", range: [Number.NaN, 1] },
      { source: "flow", target: { part: "pad", param: "gain" }, range: [Number.NaN, 1] },
      { source: "flow", target: { part: "pad", param: "cutoff" }, range: [Number.NaN, 1] },
      { source: "flow", target: { part: "pad", param: "send" }, range: [Number.NaN, 1] },
      { source: "flow", target: { part: "pad", param: "chance" }, range: [Number.NaN, 1] },
    ]), { ...values, flow: Number.NaN });
    expect(t.parts).not.toHaveProperty("nope");
    expect(t.tempo).toBe(90);
    expect(t.transpose).toBe(0);
    expect(t.masterCutoff).toBe(20000);
    expect(t.delayFeedback).toBe(0);
    expect(t.parts.pad).toEqual({ gain: 0.6, cutoff: 800, send: 0.2, chance: 1 });
  });
});

describe("conditionHolds", () => {
  const values = { ...zeroValues(), flow: 0.6 };
  it("is true without a condition", () => expect(conditionHolds(undefined, values)).toBe(true));
  it("compares strictly", () => {
    expect(conditionHolds({ source: "flow", above: 0.5 }, values)).toBe(true);
    expect(conditionHolds({ source: "flow", above: 0.6 }, values)).toBe(false);
    expect(conditionHolds({ source: "flow", below: 0.6 }, values)).toBe(false);
    expect(conditionHolds({ source: "flow", below: 0.7 }, values)).toBe(true);
    expect(conditionHolds({ source: "flow", above: 0.5, below: 0.55 }, values)).toBe(false);
    expect(conditionHolds({ source: "flow", above: 0.5, below: 0.7 }, values)).toBe(true);
    expect(conditionHolds({ source: "flow" }, values)).toBe(true);
  });
});
