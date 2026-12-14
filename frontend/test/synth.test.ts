import { describe, expect, it } from "vitest";
import type { Instrument } from "../src/audio/song";
import { createEnvelope, MIN_LOOP_START, pickSample, renderInstrument, type RenderedSample } from "../src/audio/synth";
import { mulberry32 } from "../src/util/math";

const SR = 44100;
const AMP = { attack: 0, decay: 0, sustain: 1, release: 0 };

function inst(over: Partial<Instrument> = {}): Instrument {
  return { layers: [{ wave: "sine" }], amp: AMP, length: 0.5, base: "A4", ...over };
}

function render(i: Instrument, seed = 1): RenderedSample {
  return renderInstrument(i, SR, mulberry32(seed))[0]!;
}

/** Frequency from upward zero crossings, with sub-sample interpolation. */
function frequency(data: Float32Array): number {
  const crossings: number[] = [];
  for (let i = 1; i < data.length; i++) {
    const a = data[i - 1]!;
    const b = data[i]!;
    if (a < 0 && b >= 0) crossings.push(i - 1 + -a / (b - a));
  }
  return ((crossings.length - 1) * SR) / (crossings[crossings.length - 1]! - crossings[0]!);
}

function energy(data: Float32Array, from = 0, to = data.length): number {
  let e = 0;
  for (let i = from; i < to; i++) e += data[i]! * data[i]!;
  return e;
}

function highEnergy(data: Float32Array): number {
  let e = 0;
  for (let i = 1; i < data.length; i++) e += (data[i]! - data[i - 1]!) ** 2;
  return e / energy(data);
}

describe("oscillator pitch", () => {
  const notes: Array<[string, number]> = [["A3", 220], ["A4", 440], ["C5", 523.2511], ["F#3", 184.9972]];
  for (const wave of ["sine", "saw", "square", "triangle"] as const) {
    for (const [name, hz] of notes) {
      it(`${wave} at ${name}`, () => {
        const f = frequency(render(inst({ layers: [{ wave }], base: name })).data);
        expect(Math.abs(f / hz - 1)).toBeLessThan(0.01);
      });
    }
  }

  it("detune and octave change the frequency", () => {
    const base = frequency(render(inst({ layers: [{ wave: "sine", octave: 1 }] })).data);
    expect(base / 880).toBeCloseTo(1, 2);
    const detuned = frequency(render(inst({ layers: [{ wave: "sine", detune: 1200 }] })).data);
    expect(detuned / 880).toBeCloseTo(1, 2);
    const slight = frequency(render(inst({ layers: [{ wave: "sine", detune: 100 }] })).data);
    expect(slight / (440 * 2 ** (1 / 12))).toBeCloseTo(1, 2);
  });

  it("pulse width sets the duty cycle", () => {
    for (const pw of [0.25, 0.5, 0.8]) {
      const { data } = render(inst({ layers: [{ wave: "square", pulseWidth: pw }] }));
      let high = 0;
      for (const s of data) if (s > 0) high++;
      expect(high / data.length).toBeCloseTo(pw, 1);
    }
  });
});

describe("output safety", () => {
  for (const layer of [
    { wave: "sine" }, { wave: "triangle" }, { wave: "saw" }, { wave: "square", pulseWidth: 0.1 },
    { wave: "noise" }, { wave: "noise", pink: true },
  ] as const) {
    it(`${layer.wave}${"pink" in layer ? " pink" : ""} is finite and within 1`, () => {
      const loud = inst({ layers: [layer, { ...layer }, { ...layer }], filter: { type: "lowpass", cutoff: 800, resonance: 20 } });
      for (const i of [inst({ layers: [layer] }), loud]) {
        const { data } = render(i);
        let peak = 0;
        for (const s of data) {
          expect(Number.isNaN(s)).toBe(false);
          peak = Math.max(peak, Math.abs(s));
        }
        expect(peak).toBeLessThanOrEqual(0.98 + 1e-6);
        expect(peak).toBeGreaterThan(0.1);
      }
    });
  }

  it("scales the mix when levels sum above 1", () => {
    const { data } = render(inst({ layers: [{ wave: "sine" }, { wave: "sine" }, { wave: "sine" }] }));
    expect(Math.max(...data)).toBeLessThanOrEqual(1);
    expect(Math.max(...data)).toBeGreaterThan(0.97); // 0.98 after the peak limit
  });

  it("a high-Q filter is scaled to a 0.98 peak instead of clipping", () => {
    const { data } = render(inst({ layers: [{ wave: "saw" }], base: "A2", filter: { type: "lowpass", cutoff: 110, resonance: 20 } }));
    let peak = 0;
    for (const s of data) peak = Math.max(peak, Math.abs(s));
    expect(peak).toBeCloseTo(0.98, 3);
    expect(data.some((s) => Math.abs(s) >= 0.99)).toBe(false);
  });

  it("an instrument below the limit is not rescaled", () => {
    const { data } = render(inst({ gain: 0.5 }));
    expect(Math.max(...data)).toBeCloseTo(0.5, 2);
    const mixed = render(inst({ layers: [{ wave: "sine", level: 0.3 }, { wave: "sine", level: 0.2 }] }));
    expect(Math.max(...mixed.data)).toBeCloseTo(0.5, 2);
  });

  it("applies gain", () => {
    const { data } = render(inst({ gain: 0.25 }));
    expect(Math.max(...data)).toBeCloseTo(0.25, 2);
  });

  it("length is round(length * sampleRate)", () => {
    expect(render(inst({ length: 0.123456 })).data).toHaveLength(Math.round(0.123456 * SR));
  });
});

describe("noise", () => {
  const noise = (pink: boolean, seed: number) => render(inst({ layers: [{ wave: "noise", pink }] }), seed).data;

  it("is seeded", () => {
    expect(noise(false, 5)).toEqual(noise(false, 5));
    expect(noise(false, 5)).not.toEqual(noise(false, 6));
  });

  it("pink has less high-frequency energy than white", () => {
    expect(highEnergy(noise(true, 3))).toBeLessThan(highEnergy(noise(false, 3)) * 0.5);
  });
});

describe("filter", () => {
  const saw = (filter?: Instrument["filter"]) => render(inst({ layers: [{ wave: "saw" }], filter })).data;

  it("lowpass reduces the energy of a saw", () => {
    expect(energy(saw({ type: "lowpass", cutoff: 300 }))).toBeLessThan(energy(saw()) * 0.5);
  });

  it("highpass removes a low sine, bandpass keeps it", () => {
    const sine = (type: "highpass" | "bandpass") =>
      render(inst({ base: "A2", filter: { type, cutoff: type === "highpass" ? 1500 : 110, resonance: 2 } })).data;
    const plain = energy(render(inst({ base: "A2" })).data);
    expect(energy(sine("highpass"))).toBeLessThan(plain * 0.2);
    expect(energy(sine("bandpass"))).toBeGreaterThan(plain * 0.2);
  });

  it("filter envelope sweeps the cutoff", () => {
    const env = { attack: 0, decay: 0.2, sustain: 0, release: 0 };
    const swept = saw({ type: "lowpass", cutoff: 300, envelopeOctaves: 4, envelope: env });
    const fixed = saw({ type: "lowpass", cutoff: 300, envelopeOctaves: 0, envelope: env });
    // Early on the cutoff is raised, later it is back at 300 Hz, where both renders agree in character.
    expect(highEnergy(swept.subarray(0, 4000))).toBeGreaterThan(highEnergy(fixed.subarray(0, 4000)) * 2);
    expect(highEnergy(swept.subarray(20000, 24000))).toBeCloseTo(highEnergy(fixed.subarray(20000, 24000)), 1);
  });
});

describe("amplitude envelope", () => {
  it("one-shots end in silence and follow attack/decay/sustain", () => {
    const { data } = render(inst({ amp: { attack: 0.1, decay: 0.1, sustain: 0.5, release: 0.1 }, length: 1 }));
    const peakIn = (a: number, b: number) => Math.max(...data.subarray(Math.round(a * SR), Math.round(b * SR)).map(Math.abs));
    expect(peakIn(0, 0.01)).toBeLessThan(0.15);
    expect(peakIn(0.09, 0.12)).toBeGreaterThan(0.9);
    expect(peakIn(0.4, 0.8)).toBeCloseTo(0.5, 1);
    expect(peakIn(0.999, 1)).toBeLessThan(0.02);
    expect(Math.abs(data[data.length - 1]!)).toBeLessThan(0.01);
  });

  it("a release longer than the sample is clamped, so the sample is not silent", () => {
    const { data } = render(inst({ amp: { attack: 0.01, decay: 0, sustain: 1, release: 5 }, length: 0.2 }));
    expect(data.every(Number.isFinite)).toBe(true);
    expect(Math.max(...data.map(Math.abs))).toBeGreaterThan(0.5);
    expect(Math.abs(data[data.length - 1]!)).toBeLessThan(1e-3);
  });

  it("release 0 still ends at 0 over a 2 ms tail", () => {
    const { data } = render(inst({ amp: AMP, length: 0.1 }));
    expect(Math.abs(data[data.length - 1]!)).toBeLessThan(1e-3);
    expect(Math.abs(data[data.length - 1]!)).toBeLessThan(Math.abs(data[data.length - 20]!) + 1e-9);
  });

  it("one-shot envelope is monotonic in the release and ends below 1e-3", () => {
    const env = createEnvelope({ attack: 0.05, decay: 0.1, sustain: 0.5, release: 0.3 }, 1, false);
    let prev = Infinity;
    for (let t = 0.7; t < 1; t += 0.001) {
      const e = env.at(t);
      expect(e).toBeLessThanOrEqual(prev + 1e-12);
      prev = e;
    }
    expect(env.at((SR - 1) / SR)).toBeLessThan(1e-3);
    expect(env.at(0.5)).toBeCloseTo(0.5, 6);
  });

  it("a release that starts during the attack starts from the level reached", () => {
    const env = createEnvelope({ attack: 1, decay: 0, sustain: 1, release: 1 }, 1, false);
    expect(env.at(0.5 - 1e-9)).toBeCloseTo(0.5, 3);
    expect(env.at(0.75)).toBeCloseTo(0.25, 3);
  });

  it("looped samples hold the sustain level to the end", () => {
    const { data } = render(inst({
      amp: { attack: 0.01, decay: 0.05, sustain: 0.6, release: 0.3 },
      length: 1,
      loop: { start: 0.3, end: 0.9 },
    }));
    expect(Math.max(...data.subarray(Math.round(0.5 * SR)))).toBeCloseTo(0.6, 1);
  });
});

describe("pitch envelope", () => {
  it("starts high and settles to the note", () => {
    const { data } = render(inst({ pitch: { semitones: 12, time: 0.05 }, length: 1 }));
    const start = frequency(data.subarray(0, 800));
    const end = frequency(data.subarray(SR / 2));
    expect(start).toBeGreaterThan(700);
    expect(end / 440).toBeCloseTo(1, 1);
  });

  it("keeps the waveform continuous while sweeping", () => {
    const { data } = render(inst({ pitch: { semitones: 24, time: 0.02 } }));
    let worst = 0;
    for (let i = 1; i < data.length; i++) worst = Math.max(worst, Math.abs(data[i]! - data[i - 1]!));
    const fMax = 440 * 4;
    expect(worst).toBeLessThanOrEqual(2 * Math.sin((Math.PI * fMax) / SR) * 1.1);
  });

  it("stays finite and in range at C8 swept up 24 semitones", () => {
    for (const wave of ["saw", "square"] as const) {
      const { data } = render(inst({ layers: [{ wave }], base: "C8", pitch: { semitones: 24, time: 0.05 }, length: 0.3 }));
      let peak = 0;
      for (const s of data) {
        expect(Number.isFinite(s)).toBe(true);
        peak = Math.max(peak, Math.abs(s));
      }
      expect(peak).toBeLessThanOrEqual(0.98 + 1e-6);
    }
  });
});

describe("loops", () => {
  const medianDelta = (d: Float32Array, a: number, b: number): number => {
    const deltas: number[] = [];
    for (let i = a + 1; i < b; i++) deltas.push(Math.abs(d[i]! - d[i - 1]!));
    return deltas.sort((x, y) => x - y)[deltas.length >> 1]!;
  };
  const seamOf = (s: RenderedSample): number => {
    const end = Math.round(s.loopEnd! * SR);
    const start = Math.round(s.loopStart! * SR);
    return Math.abs(s.data[end - 1]! - s.data[start]!);
  };

  it("a sine loop has no step at the seam beyond its neighbours", () => {
    const s = render(inst({ layers: [{ wave: "sine", detune: 7 }], length: 1, loop: { start: 0.2, end: 0.8 } }));
    expect(s.loopStart).toBeCloseTo(0.2, 3);
    expect(s.loopEnd).toBeCloseTo(0.8, 3);
    const median = medianDelta(s.data, Math.round(0.2 * SR), Math.round(0.8 * SR));
    expect(seamOf(s)).toBeLessThanOrEqual(median * 3);
  });

  it("the crossfade reduces the seam of a saw against a naive loop", () => {
    // Summed over several loop points, since a single one can land on the saw's own wrap.
    let crossfaded = 0;
    let naive = 0;
    for (let k = 0; k < 8; k++) {
      const loop = { start: 0.2 + k * 0.00137, end: 0.8 + k * 0.00091 };
      const i = inst({ layers: [{ wave: "saw" }, { wave: "saw", detune: 9 }], length: 1, loop });
      crossfaded += seamOf(render(i));
      const plain = render({ ...i, loop: undefined }).data;
      naive += Math.abs(plain[Math.round(loop.end * SR) - 1]! - plain[Math.round(loop.start * SR)]!);
    }
    expect(crossfaded).toBeLessThan(naive);
  });

  it("rejects a loop starting before the minimum, and short loops are fine", () => {
    expect(() => render(inst({ loop: { start: 0, end: 0.1 } }))).toThrow(/loop.*0\.01/);
    expect(() => render(inst({ loop: { start: MIN_LOOP_START / 2, end: 0.1 } }))).toThrow(/loop/);
    expect(() => render(inst({ loop: { start: MIN_LOOP_START, end: 0.1 } }))).not.toThrow();
    expect(() => render(inst({ loop: { start: 0.1, end: 0.101 } }))).not.toThrow();
  });

  it("rejects samples shorter than 0.01 s or longer than 20 s, before allocating them", () => {
    for (const length of [0, 0.005, 20.5, Number.NaN]) expect(() => render(inst({ length }))).toThrow(/length .* must be 0.01..20 s/);
    expect(render(inst({ length: 0.01 })).data).toHaveLength(Math.round(0.01 * SR));
  });

  it("rejects invalid loops", () => {
    for (const loop of [{ start: 0.3, end: 0.3 }, { start: 0.4, end: 0.2 }, { start: 0.1, end: 0.9 }, { start: -0.1, end: 0.2 }]) {
      expect(() => render(inst({ loop }))).toThrow(/loop/);
    }
  });
});

describe("samples", () => {
  it("renders the base note, C4 by default", () => {
    const [s] = renderInstrument({ ...inst(), base: undefined }, SR, mulberry32(1));
    expect(s!.baseNote).toBe(60);
    expect(s!.sampleRate).toBe(SR);
    expect(s!.loopStart).toBeUndefined();
  });

  it("highBase renders a second sample and pickSample takes the nearest", () => {
    const samples = renderInstrument(inst({ base: "C3", highBase: "C5" }), SR, mulberry32(1));
    expect(samples.map((s) => s.baseNote)).toEqual([48, 72]);
    expect(pickSample(samples, 50)).toBe(samples[0]);
    expect(pickSample(samples, 70)).toBe(samples[1]);
    expect(pickSample(samples, 60)).toBe(samples[0]); // tie: first
    expect(() => pickSample([], 60)).toThrow();
  });
});

describe("rendering", () => {
  it("completes for a busy instrument", () => {
    const busy = inst({
      layers: [{ wave: "saw", detune: -6 }, { wave: "saw", detune: 6 }, { wave: "square", pulseWidth: 0.3 }],
      filter: { type: "lowpass", cutoff: 500, envelopeOctaves: 3, envelope: { attack: 0, decay: 0.3, sustain: 0.2, release: 0 } },
      pitch: { semitones: 3, time: 0.02 },
      length: 1,
    });
    const { data } = render(busy);
    expect(data).toHaveLength(SR);
    expect(data.every(Number.isFinite)).toBe(true);
  });
});
