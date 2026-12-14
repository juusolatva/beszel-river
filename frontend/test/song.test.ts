import { describe, expect, it } from "vitest";
import { noteNumber, pitchNumber, scaleSteps, validateSong } from "../src/audio/song";
import type { Song } from "../src/audio/song";
import { placeholder } from "../src/audio/songs/placeholder";

function baseSong(): Song {
  return {
    tempo: 100,
    stepsPerBeat: 4,
    beatsPerBar: 4,
    root: "D",
    scale: "major",
    instruments: {
      pl: { layers: [{ wave: "sine" }], amp: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.1 }, length: 1 },
    },
    parts: { lead: { instrument: "pl" } },
    phrases: { a: { steps: 8, notes: [{ at: 0, length: 2, pitch: "C4" }] } },
    sections: { s: { bars: 1, parts: { lead: "a" } } },
    arrangement: [{ section: "s" }],
  };
}

function errorsOf(change: (song: Song) => void): string[] {
  const song = baseSong();
  change(song);
  return validateSong(song);
}

describe("noteNumber", () => {
  it("names MIDI notes", () => {
    expect(noteNumber("C4")).toBe(60);
    expect(noteNumber("A4")).toBe(69);
    expect(noteNumber("F#3")).toBe(54);
    expect(noteNumber("Bb2")).toBe(46);
    expect(noteNumber("C-1")).toBe(0);
    expect(noteNumber("Cb4")).toBe(59);
  });

  it("throws on bad names", () => {
    for (const bad of ["", "H4", "C", "c4", "C##4", "4C", "C4 "]) expect(() => noteNumber(bad)).toThrow(Error);
  });
});

describe("scaleSteps", () => {
  it("returns the named scales and passes number lists through", () => {
    expect(scaleSteps("major")).toEqual([0, 2, 4, 5, 7, 9, 11]);
    expect(scaleSteps("minorPentatonic")).toEqual([0, 3, 5, 7, 10]);
    const custom = [0, 1, 6];
    expect(scaleSteps(custom)).toBe(custom);
  });

  it("starts every named scale at 0 and ascends", () => {
    for (const name of ["major", "minor", "dorian", "phrygian", "lydian", "mixolydian", "pentatonic", "minorPentatonic"] as const) {
      const steps = scaleSteps(name);
      expect(steps[0]).toBe(0);
      expect(steps.every((s, i) => i === 0 || s > steps[i - 1]!)).toBe(true);
    }
  });
});

describe("pitchNumber", () => {
  const song = baseSong();

  it("places degrees in the key", () => {
    expect(pitchNumber(song, { degree: 1, octave: 4 }, 0)).toBe(62);
    expect(pitchNumber(song, { degree: 3, octave: 4 }, 0)).toBe(66);
    expect(pitchNumber(song, { degree: 7, octave: 3 }, 0)).toBe(61);
  });

  it("wraps degrees past the scale into the next octave", () => {
    expect(pitchNumber(song, { degree: 8, octave: 4 }, 0)).toBe(74);
    expect(pitchNumber(song, { degree: 10, octave: 4 }, 0)).toBe(78);
    expect(pitchNumber(song, { degree: 15, octave: 4 }, 0)).toBe(86);
  });

  it("transposes in scale degrees, also below the root", () => {
    expect(pitchNumber(song, { degree: 1, octave: 4 }, 2)).toBe(66);
    expect(pitchNumber(song, { degree: 1, octave: 4 }, -1)).toBe(61);
    expect(pitchNumber(song, { degree: 1, octave: 4 }, -8)).toBe(49);
    expect(pitchNumber(song, { degree: 6, octave: 4 }, 3)).toBe(pitchNumber(song, { degree: 9, octave: 4 }, 0));
  });

  it("adds shift after the scale and leaves names absolute", () => {
    expect(pitchNumber(song, { degree: 1, octave: 4, shift: 1 }, 0)).toBe(63);
    expect(pitchNumber(song, "E3", 5)).toBe(52);
  });

  it("uses the scale's own length", () => {
    const penta = { ...song, scale: "pentatonic" as const };
    expect(pitchNumber(penta, { degree: 6, octave: 4 }, 0)).toBe(74);
  });
});

describe("validateSong", () => {
  it("accepts a plain song and the placeholder", () => {
    expect(validateSong(baseSong())).toEqual([]);
    expect(validateSong(placeholder)).toEqual([]);
  });

  it("checks the header", () => {
    expect(errorsOf((s) => { s.tempo = 0; })).toEqual(["tempo must be a positive number"]);
    expect(errorsOf((s) => { s.stepsPerBeat = Infinity; })[0]).toMatch(/stepsPerBeat/);
    expect(errorsOf((s) => { s.beatsPerBar = -1; })[0]).toMatch(/beatsPerBar/);
    expect(errorsOf((s) => { s.root = "D4"; })[0]).toMatch(/^root: /);
    expect(errorsOf((s) => { s.root = "H"; })[0]).toMatch(/^root: /);
  });

  it("checks the scale", () => {
    expect(errorsOf((s) => { s.scale = "blues" as never; })[0]).toMatch(/unknown scale "blues"/);
    expect(errorsOf((s) => { s.scale = [0, 3, 3]; })[0]).toMatch(/^scale/);
    expect(errorsOf((s) => { s.scale = [1, 3]; })[0]).toMatch(/^scale/);
    expect(errorsOf((s) => { s.scale = [0, 12]; })[0]).toMatch(/^scale/);
    expect(errorsOf((s) => { s.scale = []; })[0]).toMatch(/^scale/);
    expect(errorsOf((s) => { s.scale = [0, 2, 7]; })).toEqual([]);
  });

  it("checks instruments", () => {
    const inst = (s: Song) => s.instruments.pl!;
    expect(errorsOf((s) => { inst(s).layers = []; })).toEqual(['instrument "pl": needs at least one layer']);
    expect(errorsOf((s) => { inst(s).layers = [{ wave: "tri" as never }]; })[0]).toMatch(/layer 0: unknown wave "tri"/);
    expect(errorsOf((s) => { inst(s).layers = [{ wave: "sine", level: 2, pulseWidth: 1, octave: 0.5, detune: NaN }]; })).toHaveLength(4);
    expect(errorsOf((s) => { inst(s).length = 0; })[0]).toMatch(/length must be 0.01..20 s/);
    expect(errorsOf((s) => { inst(s).length = 0.001; })[0]).toMatch(/length must be 0.01..20 s/);
    expect(errorsOf((s) => { inst(s).length = 21; })[0]).toMatch(/length must be 0.01..20 s/);
    expect(errorsOf((s) => { inst(s).loop = { start: 0.5, end: 0.5 }; })[0]).toMatch(/loop/);
    expect(errorsOf((s) => { inst(s).loop = { start: 0.2, end: 1.5 }; })[0]).toMatch(/loop/);
    expect(errorsOf((s) => { inst(s).loop = { start: 0.2, end: 0.8 }; })).toEqual([]);
    expect(errorsOf((s) => { inst(s).base = "X1"; })[0]).toMatch(/base: bad note name "X1"/);
    expect(errorsOf((s) => { inst(s).highBase = "C"; })[0]).toMatch(/highBase/);
    expect(errorsOf((s) => { inst(s).gain = 1.5; })[0]).toMatch(/gain/);
    expect(errorsOf((s) => { inst(s).amp.sustain = 2; inst(s).amp.attack = -1; })).toHaveLength(2);
    expect(errorsOf((s) => { inst(s).pitch = { semitones: 3, time: 0 }; })[0]).toMatch(/pitch/);
    expect(
      errorsOf((s) => {
        inst(s).filter = {
          type: "notch" as never,
          cutoff: 0,
          resonance: 30,
          envelopeOctaves: NaN,
          envelope: { attack: 0, decay: 0, sustain: 3, release: 0 },
        };
      }),
    ).toHaveLength(5);
  });

  it("checks parts", () => {
    expect(errorsOf((s) => { s.parts.lead!.instrument = "plk"; })).toEqual(['part "lead": unknown instrument "plk"']);
    expect(errorsOf((s) => { s.parts.lead!.gain = 2; s.parts.lead!.send = -1; s.parts.lead!.cutoff = 0; })).toHaveLength(3);
    expect(errorsOf((s) => { s.parts.lead!.pan = 2; })[0]).toMatch(/pan/);
    expect(errorsOf((s) => { s.parts.lead!.pan = "stream"; })).toEqual([]);
    expect(errorsOf((s) => { s.parts.lead!.trigger = "other" as never; })[0]).toMatch(/trigger/);
  });

  it("checks notes and names where they are", () => {
    const note = (s: Song) => s.phrases.a!.notes[0]!;
    expect(errorsOf((s) => { note(s).instrument = "plk"; })).toEqual(['phrase "a" note 0: unknown instrument "plk"']);
    expect(errorsOf((s) => { s.phrases.a!.notes.push({ at: 8, length: 1, pitch: "C4" }); })).toEqual(['phrase "a" note 1: at 8 is outside 0..7']);
    expect(errorsOf((s) => { note(s).at = -1; })[0]).toMatch(/note 0: at/);
    expect(errorsOf((s) => { note(s).length = 0; })[0]).toMatch(/length/);
    expect(errorsOf((s) => { note(s).pitch = "Q9"; })[0]).toMatch(/note 0: bad note name "Q9"/);
    expect(errorsOf((s) => { note(s).pitch = { degree: 0, octave: 3 }; })[0]).toMatch(/degree/);
    expect(errorsOf((s) => { note(s).pitch = { degree: 1.5, octave: 3 }; })[0]).toMatch(/degree/);
    expect(errorsOf((s) => { note(s).pitch = { degree: 1, octave: 3.5, shift: NaN }; })).toHaveLength(2);
    expect(errorsOf((s) => { note(s).velocity = 1.1; note(s).chance = -0.1; note(s).send = 2; })).toHaveLength(3);
    expect(errorsOf((s) => { note(s).pan = -2; })[0]).toMatch(/pan/);
    expect(errorsOf((s) => { note(s).glide = -1; })[0]).toMatch(/glide/);
    expect(errorsOf((s) => { note(s).when = { source: "wind" as never, above: NaN }; })).toHaveLength(2);
    expect(errorsOf((s) => { s.phrases.a!.steps = 0; })[0]).toMatch(/phrase "a": steps/);
    expect(errorsOf((s) => { s.phrases.a!.steps = 2.5; })[0]).toMatch(/phrase "a": steps/);
  });

  it("checks sections and the arrangement", () => {
    expect(errorsOf((s) => { s.sections.s!.parts = { nope: "a" }; })).toEqual(['section "s": unknown part "nope"']);
    expect(errorsOf((s) => { s.sections.s!.parts = { lead: "zz" }; })).toEqual(['section "s" part "lead": unknown phrase "zz"']);
    expect(errorsOf((s) => { s.sections.s!.bars = 0; })[0]).toMatch(/bars/);
    expect(errorsOf((s) => { s.arrangement = []; })).toEqual(["arrangement: must not be empty"]);
    expect(errorsOf((s) => { s.arrangement = [{ section: "x" }]; })).toEqual(['arrangement entry 0: unknown section "x"']);
    expect(errorsOf((s) => { s.arrangement = [{ section: "s" }, { choose: [{ section: "s" }, { section: "y", weight: -1 }] }]; })).toEqual([
      'arrangement entry 1 choice 1: unknown section "y"',
      "arrangement entry 1 choice 1: weight must be >= 0",
    ]);
    expect(errorsOf((s) => { s.arrangement = [{ choose: [] }]; })[0]).toMatch(/choose must not be empty/);
    expect(errorsOf((s) => { s.arrangement = [{ section: "s", when: { source: "flow", below: Infinity } }]; })[0]).toMatch(/condition below/);
    expect(errorsOf((s) => { s.loopFrom = 1; })[0]).toMatch(/^loopFrom/);
    expect(errorsOf((s) => { s.loopFrom = 0; })).toEqual([]);
  });

  it("checks bindings, delay and master cutoff", () => {
    const bind = (b: NonNullable<Song["bindings"]>[number]) => (s: Song) => { s.bindings = [b]; };
    expect(errorsOf(bind({ source: "flow", target: "tempo", range: [60, 90] }))).toEqual([]);
    expect(errorsOf(bind({ source: "wind" as never, target: "tempo", range: [60, 90] }))[0]).toMatch(/binding 0: unknown source/);
    expect(errorsOf(bind({ source: "flow", target: { part: "x", param: "gain" }, range: [0, 1] }))[0]).toMatch(/unknown part "x"/);
    expect(errorsOf(bind({ source: "flow", target: { part: "lead", param: "pitch" as never }, range: [0, 1] }))[0]).toMatch(/parameter/);
    expect(errorsOf(bind({ source: "flow", target: "volume" as never, range: [0, 1] }))[0]).toMatch(/unknown target/);
    expect(errorsOf(bind({ source: "flow", target: "tempo", range: [NaN, 1] }))[0]).toMatch(/range/);
    expect(errorsOf(bind({ source: "flow", target: "tempo", range: [0, 1], curve: "exp" }))[0]).toMatch(/exp range/);
    expect(errorsOf(bind({ source: "flow", target: "tempo", range: [1, 2], curve: "wavy" as never }))[0]).toMatch(/curve/);
    expect(errorsOf((s) => { s.delay = { steps: 0, feedback: 0.3 }; })[0]).toMatch(/^delay/);
    expect(errorsOf((s) => { s.delay = { steps: 3, feedback: 0.3, cutoff: 2000 }; })).toEqual([]);
    expect(errorsOf((s) => { s.masterCutoff = 0; })[0]).toMatch(/masterCutoff/);
  });
});

describe("validateSong loop start and note.at", () => {
  it("rejects loops starting before 0.01 s, naming the instrument", () => {
    const errors = errorsOf((s) => { s.instruments.pl!.loop = { start: 0, end: 0.5 }; });
    expect(errors.some((e) => e.includes('"pl"') && e.includes("0.01"))).toBe(true);
    expect(errorsOf((s) => { s.instruments.pl!.loop = { start: 0.005, end: 0.5 }; }).length).toBeGreaterThan(0);
    expect(errorsOf((s) => {
      s.instruments.pl!.amp = { attack: 0.005, decay: 0.005, sustain: 0.5, release: 0.1 };
      s.instruments.pl!.loop = { start: 0.01, end: 0.5 };
    })).toEqual([]);
  });

  it("rejects loops that start before the amp, filter or pitch envelope settles", () => {
    const loopAt = (start: number) => (s: Song) => { s.instruments.pl!.loop = { start, end: 0.9 }; };
    // amp attack + decay is 0.11 s
    expect(errorsOf(loopAt(0.1))).toContain('instrument "pl": loop start must be >= 0.11 s, after its envelopes reach sustain');
    expect(errorsOf(loopAt(0.11))).toEqual([]);
    const withFilter = (s: Song) => {
      loopAt(0.3)(s);
      s.instruments.pl!.filter = { type: "lowpass", cutoff: 500, envelopeOctaves: 1, envelope: { attack: 0.2, decay: 0.2, sustain: 0.5, release: 0.1 } };
    };
    expect(errorsOf(withFilter).some((e) => e.includes(">= 0.4 s"))).toBe(true);
    // a filter envelope with no depth does not move the cutoff
    expect(errorsOf((s) => { withFilter(s); s.instruments.pl!.filter!.envelopeOctaves = 0; })).toEqual([]);
    expect(errorsOf((s) => { loopAt(0.3)(s); s.instruments.pl!.pitch = { semitones: 5, time: 0.1 }; }).some((e) => e.includes(">= 0.5 s"))).toBe(true);
  });

  it("caps the tempo, the grid and the total length of the samples", () => {
    expect(errorsOf((s) => { s.tempo = 301; })).toEqual(["tempo must be at most 300"]);
    expect(errorsOf((s) => { s.tempo = 300; })).toEqual([]);
    expect(errorsOf((s) => { s.stepsPerBeat = 17; })).toEqual(["stepsPerBeat must be at most 16"]);
    const many = (s: Song) => {
      for (let i = 0; i < 7; i++) s.instruments[`i${i}`] = { layers: [{ wave: "sine" }], amp: s.instruments.pl!.amp, length: 18 };
    };
    expect(errorsOf(many)).toEqual(["instruments: 127 s of samples in all, more than 120 s"]);
    // a highBase instrument counts twice
    expect(errorsOf((s) => { s.instruments.pl!.length = 20; s.instruments.pl!.highBase = "C6"; for (let i = 0; i < 5; i++) s.instruments[`i${i}`] = { layers: [{ wave: "sine" }], amp: s.instruments.pl!.amp, length: 17 }; })).toEqual(["instruments: 125 s of samples in all, more than 120 s"]);
  });

  it("keeps pitches within MIDI 0..127", () => {
    expect(errorsOf((s) => { s.phrases.a!.notes[0]!.pitch = "G9"; })).toEqual([]);
    expect(errorsOf((s) => { s.phrases.a!.notes[0]!.pitch = "G#9"; })[0]).toMatch(/outside MIDI 0..127/);
    expect(errorsOf((s) => { s.phrases.a!.notes[0]!.pitch = { degree: 1, octave: 10 }; })[0]).toMatch(/octave must be an integer -1..9/);
    expect(errorsOf((s) => { s.phrases.a!.notes[0]!.pitch = { degree: 1, octave: -2 }; })[0]).toMatch(/octave must be an integer -1..9/);
    expect(errorsOf((s) => { s.phrases.a!.notes[0]!.pitch = { degree: 1, octave: 4, shift: 13 }; })[0]).toMatch(/shift must be -12..12/);
  });

  it("rejects a fractional note.at", () => {
    const errors = errorsOf((s) => { s.phrases.a!.notes[0]!.at = 1.5; });
    expect(errors.some((e) => e.includes("whole step"))).toBe(true);
  });
});
