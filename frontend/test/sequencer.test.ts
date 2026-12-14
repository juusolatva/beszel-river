import { describe, expect, it } from "vitest";
import { mulberry32 } from "../src/util/math";
import type { Modulation, Targets } from "../src/audio/modulation";
import { Sequencer } from "../src/audio/sequencer";
import type { NoteEvent } from "../src/audio/sequencer";
import type { SourceName, Song, SongNote } from "../src/audio/song";
import { validateSong } from "../src/audio/song";
import { placeholder } from "../src/audio/songs/placeholder";

const SOURCES: SourceName[] = ["flow", "density", "turbulence", "heat", "pulse", "life", "offline", "lane0", "lane1", "lane2", "lane3", "lane4", "lane5"];

function mod(values: Partial<Record<SourceName, number>> = {}, extra: Partial<Modulation> = {}): Modulation {
  const all = Object.fromEntries(SOURCES.map((s) => [s, 0])) as Record<SourceName, number>;
  return { values: { ...all, ...values }, hits: [], streams: [], ...extra };
}

function targets(song: Song, extra: Partial<Targets> = {}): Targets {
  return {
    tempo: song.tempo,
    transpose: 0,
    masterCutoff: 20000,
    delayFeedback: 0.3,
    parts: Object.fromEntries(Object.keys(song.parts).map((p) => [p, { gain: 1, cutoff: 20000, send: song.parts[p]!.send ?? 0, chance: 1 }])),
    ...extra,
  };
}

/** 120 BPM, 2 steps per beat: a step is 0.25 s; 2 beats per bar: a bar is 4 steps. */
function song(notes: SongNote[], over: Partial<Song> = {}): Song {
  return {
    tempo: 120,
    stepsPerBeat: 2,
    beatsPerBar: 2,
    root: "C",
    scale: "major",
    instruments: { a: { layers: [{ wave: "sine" }], amp: { attack: 0, decay: 0, sustain: 1, release: 0.1 }, length: 1 }, b: { layers: [{ wave: "saw" }], amp: { attack: 0, decay: 0, sustain: 1, release: 0.1 }, length: 1 } },
    parts: { lead: { instrument: "a", send: 0.2 } },
    phrases: { p: { steps: 4, notes } },
    sections: { s: { bars: 1, parts: { lead: "p" } } },
    arrangement: [{ section: "s" }],
    ...over,
  };
}

function run(sq: Sequencer, until: number, m: Modulation, t: Targets): NoteEvent[] {
  const out: NoteEvent[] = [];
  sq.scheduleUntil(until, m, t, (e) => out.push(e));
  return out;
}

describe("Sequencer basics", () => {
  it("throws without start", () => {
    const s = song([]);
    expect(() => new Sequencer(s, mulberry32(1)).scheduleUntil(1, mod(), targets(s), () => {})).toThrow(/start/);
  });

  it("emits an exact event list", () => {
    const s = song([
      { at: 0, length: 2, pitch: "C4" },
      { at: 2, length: 1, pitch: { degree: 3, octave: 4 }, velocity: 0.5, send: 0.9, pan: -0.4, instrument: "b" },
      { at: 6, length: 1, pitch: "C4" },
    ]);
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(10);
    const events = run(sq, 11, mod(), targets(s));
    expect(events).toEqual([
      { time: 10, part: "lead", instrument: "a", note: 60, velocity: 0.8, duration: 0.5, send: 0.2, pan: 0 },
      { time: 10.5, part: "lead", instrument: "b", note: 64, velocity: 0.5, duration: 0.25, send: 0.9, pan: -0.4 },
    ]);
    expect(sq.nextTime).toBe(11);
    expect(sq.section).toBe("s");
    expect(sq.entry).toBe(0);
  });

  it("keeps the arrangement position when start is called again", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }], {
      phrases: { p: { steps: 4, notes: [{ at: 0, length: 1, pitch: "C4" }] }, q: { steps: 4, notes: [{ at: 0, length: 1, pitch: "E4" }] } },
      sections: { s: { bars: 1, parts: { lead: "p" } }, t: { bars: 1, parts: { lead: "q" } } },
      arrangement: [{ section: "s" }, { section: "t" }],
    });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 1.1, mod(), targets(s)).map((e) => e.note)).toEqual([60, 64]);
    expect(sq.section).toBe("t");
    // Three steps of "t" are left; a restart would have played its note at 100 again.
    sq.start(100);
    const events = run(sq, 101, mod(), targets(s));
    expect(events.map((e) => [e.time, e.note])).toEqual([[100.75, 60]]);
  });

  it("applies a tempo change from the next unscheduled step without repeating or skipping one", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }, { at: 1, length: 1, pitch: "D4" }, { at: 2, length: 1, pitch: "E4" }, { at: 3, length: 1, pitch: "F4" }]);
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const first = run(sq, 0.6, mod(), targets(s));
    const second = run(sq, 1.6, mod(), targets(s, { tempo: 60 }));
    expect(first.map((e) => e.time)).toEqual([0, 0.25, 0.5]);
    expect(second.map((e) => e.time)).toEqual([0.75, 1.25]);
    expect([...first, ...second].map((e) => e.note)).toEqual([60, 62, 64, 65, 60]);
  });

  it("does not include the step at `until`", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }]);
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 1, mod(), targets(s))).toHaveLength(1);
    expect(sq.nextTime).toBe(1);
    expect(run(sq, 1, mod(), targets(s))).toHaveLength(0);
    expect(run(sq, 1.001, mod(), targets(s))).toHaveLength(1);
  });

  it("repeats a short phrase within a longer section and cuts a long one", () => {
    const s = song([{ at: 1, length: 1, pitch: "C4" }, { at: 3, length: 1, pitch: "D4" }], {
      phrases: { p: { steps: 2, notes: [{ at: 1, length: 1, pitch: "C4" }, { at: 2, length: 1, pitch: "D4" }] } },
      sections: { s: { bars: 2, parts: { lead: "p" } } },
    });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const times = run(sq, 2, mod(), targets(s)).map((e) => e.time);
    expect(times).toEqual([0.25, 0.75, 1.25, 1.75]);
  });

  it("emits each step once however the calls are split", () => {
    const s = song(
      [
        { at: 0, length: 1, pitch: "C4", chance: 0.5 },
        { at: 1, length: 1, pitch: "E4", chance: 0.5 },
        { at: 3, length: 1, pitch: "G4" },
      ],
      { arrangement: [{ section: "s" }, { choose: [{ section: "s" }, { section: "s", weight: 2 }] }] },
    );
    const t = targets(s);
    const whole = new Sequencer(s, mulberry32(7));
    whole.start(0);
    const expected = run(whole, 20, mod(), t);
    const split = new Sequencer(s, mulberry32(7));
    split.start(0);
    const rng = mulberry32(99);
    const got: NoteEvent[] = [];
    for (let until = 0; until < 20; until += rng() * 1.3) split.scheduleUntil(until, mod(), t, (e) => got.push(e));
    split.scheduleUntil(20, mod(), t, (e) => got.push(e));
    expect(got).toEqual(expected);
    expect(got.length).toBeGreaterThan(10);
    expect(got.map((e) => e.time)).toEqual([...got.map((e) => e.time)].sort((a, b) => a - b));
  });

  it("applies a tempo change from the next unscheduled step", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }, { at: 1, length: 1, pitch: "C4" }, { at: 2, length: 1, pitch: "C4" }, { at: 3, length: 1, pitch: "C4" }]);
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const first = run(sq, 0.5, mod(), targets(s));
    expect(first.map((e) => e.time)).toEqual([0, 0.25]);
    const second = run(sq, 1.6, mod(), targets(s, { tempo: 60 }));
    expect(second.map((e) => e.time)).toEqual([0.5, 1, 1.5]);
    expect(second[0]!.duration).toBe(0.5);
    expect(sq.nextTime).toBe(2);
  });

  it("rejects a tempo that cannot be scheduled", () => {
    const s = song([]);
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(() => run(sq, 1, mod(), targets(s, { tempo: 0 }))).toThrow(/tempo/);
  });
});

describe("conditions and chance", () => {
  it("plays notes only while their `when` holds, with strict comparisons", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4", when: { source: "flow", above: 0.5, below: 0.9 } }]);
    const play = (flow: number) => {
      const sq = new Sequencer(s, mulberry32(1));
      sq.start(0);
      return run(sq, 0.1, mod({ flow }), targets(s)).length;
    };
    expect(play(0.5)).toBe(0);
    expect(play(0.6)).toBe(1);
    expect(play(0.9)).toBe(0);
  });

  it("multiplies note chance by the part's bound chance", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4", chance: 0.5 }], { sections: { s: { bars: 400, parts: { lead: "p" } } } });
    const count = (partChance: number) => {
      const sq = new Sequencer(s, mulberry32(3));
      sq.start(0);
      const t = targets(s);
      t.parts.lead!.chance = partChance;
      return run(sq, 400, mod(), t).length;
    };
    const total = 400;
    expect(count(1)).toBeGreaterThan(total * 0.35);
    expect(count(1)).toBeLessThan(total * 0.65);
    expect(count(0.2)).toBeLessThan(total * 0.2);
    expect(count(0)).toBe(0);
  });

  it("plays always at chance 1 without using the random", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }]);
    const sq = new Sequencer(s, () => { throw new Error("random used"); });
    sq.start(0);
    expect(run(sq, 1, mod(), targets(s))).toHaveLength(1);
  });

  it("applies transpose to degrees but not names", () => {
    const s = song([{ at: 0, length: 1, pitch: { degree: 1, octave: 4 } }, { at: 0, length: 1, pitch: "C4" }]);
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 0.1, mod(), targets(s, { transpose: 2 })).map((e) => e.note)).toEqual([64, 60]);
  });
});

describe("arrangement", () => {
  const two = (over: Partial<Song>) =>
    song([{ at: 0, length: 1, pitch: "C4" }], {
      phrases: { p: { steps: 4, notes: [{ at: 0, length: 1, pitch: "C4" }] }, q: { steps: 4, notes: [{ at: 0, length: 1, pitch: "D4" }] }, r: { steps: 4, notes: [{ at: 0, length: 1, pitch: "E4" }] } },
      sections: { A: { bars: 1, parts: { lead: "p" } }, B: { bars: 1, parts: { lead: "q" } }, C: { bars: 2, parts: { lead: "r" } } },
      ...over,
    });
  const names = (sq: Sequencer, until: number, m: Modulation, s: Song) => run(sq, until, m, targets(s)).map((e) => e.note);

  it("plays entries in order, then loops from loopFrom", () => {
    const s = two({ arrangement: [{ section: "A" }, { section: "B" }, { section: "C" }], loopFrom: 1 });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(names(sq, 6, mod(), s)).toEqual([60, 62, 64, 64, 62, 64]);
    expect(sq.entry).toBe(2);
    expect(sq.section).toBe("C");
  });

  it("loops from 0 by default", () => {
    const s = two({ arrangement: [{ section: "A" }, { section: "B" }] });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(names(sq, 4, mod(), s)).toEqual([60, 62, 60, 62]);
  });

  it("picks by weight among choices", () => {
    const s = two({ arrangement: [{ choose: [{ section: "A", weight: 1 }, { section: "B", weight: 3 }] }] });
    const sq = new Sequencer(s, mulberry32(5));
    sq.start(0);
    const notes = names(sq, 400, mod(), s);
    const b = notes.filter((n) => n === 62).length;
    expect(notes).toHaveLength(400);
    expect(b).toBeGreaterThan(250);
    expect(b).toBeLessThan(350);
  });

  it("leaves out choices whose condition fails, and skips entries with none left", () => {
    const s = two({
      arrangement: [
        { choose: [{ section: "A", when: { source: "flow", above: 0.5 } }, { section: "B" }] },
        { section: "C", when: { source: "life", above: 0.5 } },
        { section: "A" },
      ],
    });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    // flow low: B; C is skipped (life low); A.
    expect(names(sq, 2, mod(), s)).toEqual([62, 60]);
    // flow high: A may play first; life high: C plays, then A.
    const hi = new Sequencer(s, mulberry32(2));
    hi.start(0);
    const notes = names(hi, 3.1, mod({ life: 1, flow: 1 }), s);
    expect([60, 62]).toContain(notes[0]);
    expect(notes.slice(1)).toEqual([64, 64, 60]);
  });

  it("ignores zero-weight choices", () => {
    const s = two({ arrangement: [{ choose: [{ section: "A", weight: 0 }, { section: "B", weight: 0 }] }, { section: "C" }] });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(names(sq, 2, mod(), s)).toEqual([64, 64]);
  });

  it("plays a bar of silence and retries when nothing can play", () => {
    const s = two({ arrangement: [{ section: "A", when: { source: "flow", above: 0.5 } }] });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(names(sq, 3.9, mod({ flow: 0 }), s)).toEqual([]);
    expect(sq.section).toBe("");
    expect(sq.nextTime).toBe(4);
    // The condition now holds: the next bar after the silent one plays.
    const later = names(sq, 5, mod({ flow: 1 }), s);
    expect(later).toEqual([60]);
    expect(sq.section).toBe("A");
  });
});

describe("trigger parts", () => {
  const trig = (): Song =>
    song([{ at: 0, length: 1, pitch: "C4" }], {
      parts: { lead: { instrument: "a" }, drops: { instrument: "b", trigger: "pulseHit", pan: 0.9 } },
      phrases: {
        p: { steps: 4, notes: [{ at: 0, length: 1, pitch: "C4" }] },
        d: { steps: 4, notes: [{ at: 3, length: 2, pitch: "C5" }, { at: 3, length: 2, pitch: "D5" }, { at: 3, length: 2, pitch: "E5" }] },
      },
      sections: { s: { bars: 1, parts: { lead: "p", drops: "d" } }, quiet: { bars: 1, parts: { lead: "p" } } },
    });

  it("plays hits at the first unscheduled step, in note order, with the hit's pan", () => {
    const s = trig();
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const events = run(sq, 0.3, mod({}, { hits: [-0.5, 0.25, 0.75, 1] }), targets(s));
    const drops = events.filter((e) => e.part === "drops");
    expect(drops.map((e) => [e.time, e.note, e.pan, e.instrument])).toEqual([
      [0, 72, -0.5, "b"],
      [0, 74, 0.25, "b"],
      [0, 76, 0.75, "b"],
      [0, 72, 1, "b"],
    ]);
    expect(drops[0]!.duration).toBe(0.5);
    // Nothing of the trigger part plays by its own `at`.
    expect(run(sq, 1, mod(), targets(s)).filter((e) => e.part === "drops")).toEqual([]);
  });

  it("drops hits that arrive in a silent bar instead of playing them later", () => {
    const s: Song = { ...trig(), arrangement: [{ section: "s", when: { source: "life", above: 0.5 } }] };
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 0.1, mod({}, { hits: [0.5] }), targets(s))).toEqual([]);
    expect(sq.section).toBe("");
    const later = run(sq, 3, mod({ life: 1 }), targets(s));
    expect(later.filter((e) => e.part === "drops")).toEqual([]);
  });

  it("queues hits when no step is scheduled and plays them later, capped at 8", () => {
    const s = trig();
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(1);
    const m = mod({}, { hits: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6] });
    expect(run(sq, 0.5, m, targets(s))).toEqual([]);
    expect(run(sq, 0.5, mod({}, { hits: [0.7, 0.8, 0.9, 1] }), targets(s))).toEqual([]);
    const drops = run(sq, 1.1, mod(), targets(s)).filter((e) => e.part === "drops");
    expect(drops.map((e) => e.pan)).toEqual([0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);
    expect(drops.every((e) => e.time === 1)).toBe(true);
  });

  it("drops hits when the section has no phrase for the part", () => {
    const s = trig();
    s.arrangement = [{ section: "quiet" }, { section: "s" }];
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const quiet = run(sq, 0.2, mod({}, { hits: [0.5] }), targets(s));
    expect(quiet.filter((e) => e.part === "drops")).toEqual([]);
    const later = run(sq, 1.5, mod(), targets(s));
    expect(later.filter((e) => e.part === "drops")).toEqual([]);
  });

  it("ignores a trigger part whose phrase has no notes", () => {
    const s = trig();
    s.phrases.d!.notes = [];
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 0.2, mod({}, { hits: [0.5] }), targets(s)).filter((e) => e.part === "drops")).toEqual([]);
  });
});

describe("stream pan and glide", () => {
  it("deals stream notes in proportion to weights", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }, { at: 1, length: 1, pitch: "C4" }, { at: 2, length: 1, pitch: "C4" }, { at: 3, length: 1, pitch: "C4" }], {
      parts: { lead: { instrument: "a", pan: "stream" } },
      sections: { s: { bars: 10, parts: { lead: "p" } } },
    });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const streams = [{ pan: -0.8, weight: 3 }, { pan: 0, weight: 1 }, { pan: 0.8, weight: 0.5 }];
    const events = run(sq, 10, mod({}, { streams }), targets(s));
    expect(events).toHaveLength(40);
    const count = (pan: number) => events.filter((e) => e.pan === pan).length;
    expect(count(-0.8)).toBe(27);
    expect(count(0)).toBe(9);
    expect(count(0.8)).toBe(4);
    // Not all of one stream's notes in a row.
    expect(events.slice(0, 4).map((e) => e.pan)).not.toEqual([-0.8, -0.8, -0.8, -0.8]);
  });

  it("pans to the centre without streams or weight, and honours a note's own pan", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }, { at: 1, length: 1, pitch: "C4", pan: 0.6 }], { parts: { lead: { instrument: "a", pan: "stream" } } });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 0.6, mod(), targets(s)).map((e) => e.pan)).toEqual([0, 0.6]);
    const zero = new Sequencer(s, mulberry32(1));
    zero.start(0);
    expect(run(zero, 0.1, mod({}, { streams: [{ pan: 0.5, weight: 0 }] }), targets(s)).map((e) => e.pan)).toEqual([0]);
  });

  it("restarts the dealing when the stream count changes", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }], { parts: { lead: { instrument: "a", pan: "stream" } }, phrases: { p: { steps: 1, notes: [{ at: 0, length: 1, pitch: "C4" }] } } });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const one = run(sq, 0.2, mod({}, { streams: [{ pan: 0.1, weight: 1 }] }), targets(s));
    const two = run(sq, 0.45, mod({}, { streams: [{ pan: -0.3, weight: 1 }, { pan: 0.3, weight: 1 }] }), targets(s));
    expect(one[0]!.pan).toBe(0.1);
    expect(two[0]!.pan).toBe(-0.3);
  });

  it("glides from the part's previous note", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }, { at: 1, length: 1, pitch: "E4", glide: 2 }, { at: 2, length: 1, pitch: "G4", glide: 1 }], {
      sections: { s: { bars: 2, parts: { lead: "p" } } },
    });
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    const events = run(sq, 2, mod(), targets(s));
    expect(events[0]!.glideFrom).toBeUndefined();
    expect(events[1]).toMatchObject({ note: 64, glideFrom: 60, glideTime: 0.5 });
    expect(events[2]).toMatchObject({ note: 67, glideFrom: 64, glideTime: 0.25 });
    // The first note of the second bar follows the last: no glide requested there.
    expect(events[3]!.glideFrom).toBeUndefined();
  });

  it("uses the bound send when the note sets none", () => {
    const s = song([{ at: 0, length: 1, pitch: "C4" }]);
    const t = targets(s);
    t.parts.lead!.send = 0.7;
    const sq = new Sequencer(s, mulberry32(1));
    sq.start(0);
    expect(run(sq, 0.1, mod(), t)[0]!.send).toBe(0.7);
  });
});

describe("placeholder song", () => {
  it("is valid and plays through its whole arrangement", () => {
    expect(validateSong(placeholder)).toEqual([]);
    const sq = new Sequencer(placeholder, mulberry32(42));
    sq.start(0);
    const events: NoteEvent[] = [];
    const t = targets(placeholder);
    for (let until = 1; until <= 120; until++) {
      const m = mod({ flow: 0.7, life: 1 }, { hits: [0.2], streams: [{ pan: -0.5, weight: 1 }, { pan: 0.5, weight: 1 }] });
      sq.scheduleUntil(until, m, t, (e) => events.push(e));
    }
    expect(events.length).toBeGreaterThan(50);
    expect(new Set(events.map((e) => e.part))).toEqual(new Set(["pad", "bass", "arp", "drops", "air"]));
    for (const e of events) expect(placeholder.instruments[e.instrument]).toBeDefined();
  });
});
