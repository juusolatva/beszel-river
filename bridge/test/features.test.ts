import { describe, expect, it } from "vitest";
import { Baseline, clamp01, computeFeatures, coreProfile, FILAMENTS, logRatio, MAX_READINGS, percentile, sampleFromInfo, sampleFromStats, SortedWindow } from "../src/pipeline/features.js";

const MB = 1024 * 1024;

describe("sampleFromStats", () => {
  it("reads current fields", () => {
    const s = sampleFromStats({ cpu: 40, cpum: 90, mp: 55, b: [1000, 3000], bm: [5000, 9000], dio: [10, 20], la: [2, 1, 1], t: { a: 45, b: 61 }, cpus: [30, 50] });
    expect(s).toEqual({ cpu: 40, cpuPeak: 90, mem: 55, tx: 1000, rx: 3000, txPeak: 5000, rxPeak: 9000, diskRead: 10, diskWrite: 20, load1: 2, tempMax: 61, cores: [30, 50] });
  });

  it("has no cores without per-core usage", () => {
    expect(sampleFromStats({ cpu: 10 }).cores).toBeNull();
    expect(sampleFromStats({ cpu: 10, cpus: [] }).cores).toBeNull();
  });

  it("falls back to the older MB/s fields and to averages for missing peaks", () => {
    const s = sampleFromStats({ cpu: 10, ns: 1, nr: 2, dr: 0.5, dw: 0.25 });
    expect(s.tx).toBe(MB);
    expect(s.rx).toBe(2 * MB);
    expect(s.diskRead).toBe(0.5 * MB);
    expect(s.diskWrite).toBe(0.25 * MB);
    expect(s.cpuPeak).toBe(10);
    expect(s.txPeak).toBe(MB);
    expect(s.tempMax).toBeNull();
  });

  it("ignores temperature sensors reporting 0", () => {
    expect(sampleFromStats({ t: { a: 0, b: 0 } }).tempMax).toBeNull();
    expect(sampleFromStats({ t: { a: 0, b: 42 } }).tempMax).toBe(42);
  });

  it("reads at most MAX_READINGS sensors", () => {
    const t = Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [`s${i}`, 20 + (i % 50)]));
    t[`s${MAX_READINGS - 1}`] = 98;
    t[`s${MAX_READINGS}`] = 99;
    expect(sampleFromStats({ t }).tempMax).toBe(98);
  });

  it("reads at most MAX_READINGS cores", () => {
    const cpus = Array.from({ length: MAX_READINGS + 1 }, (_, i) => i);
    expect(sampleFromStats({ cpus }).cores).toEqual(cpus.slice(0, MAX_READINGS));
    expect(sampleFromStats({ cpus: cpus.slice(1) }).cores).toEqual(cpus.slice(1));
  });

  it.each(['{"length":1}', '"abc"', "5", "null"])("treats per-core usage that is not an array as missing: %s", (cpus) => {
    const sample = sampleFromStats(JSON.parse(`{"cpus":${cpus}}`));
    expect(sample.cores).toBeNull();
    expect(coreProfile(sample.cores)).toBeNull();
  });
});

describe("coreProfile", () => {
  it("is null without cores", () => {
    expect(coreProfile(null)).toBeNull();
    expect(coreProfile([])).toBeNull();
  });

  it("resamples any core count to the same number of ascending values from idlest to busiest", () => {
    for (const cores of [[90, 10], [5, 60, 20, 80], Array.from({ length: 32 }, (_, i) => (i * 37) % 101)]) {
      const profile = coreProfile(cores) as number[];
      expect(profile).toHaveLength(FILAMENTS);
      expect(profile[0]).toBe(Math.min(...cores) / 100);
      expect(profile[FILAMENTS - 1]).toBe(Math.max(...cores) / 100);
      expect([...profile].sort((a, b) => a - b)).toEqual(profile);
    }
  });

  it("interpolates between neighbouring cores", () => {
    expect(coreProfile([0, 100])).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(coreProfile([40])).toEqual(Array(FILAMENTS).fill(0.4));
  });

  it("clamps out-of-range readings", () => {
    // -5, 46, 97, 148, 199, 250 before clamping.
    expect(coreProfile([-5, 250])).toEqual([0, 0.46, 0.97, 1, 1, 1]);
  });
});

describe("sampleFromInfo", () => {
  it("splits total bandwidth evenly", () => {
    const s = sampleFromInfo({ cpu: 12, mp: 30, bb: 4000, la: [0.5], dt: 50 });
    expect([s.tx, s.rx, s.load1, s.tempMax]).toEqual([2000, 2000, 0.5, 50]);
    expect(sampleFromInfo({ dt: 0 }).tempMax).toBeNull();
  });
});

describe("logRatio", () => {
  it("is 1 at the reference and compresses below it", () => {
    expect(logRatio(1000, 1000)).toBe(1);
    expect(logRatio(100, 1000)).toBeCloseTo(0.52, 2);
    expect(logRatio(10, 1000)).toBeCloseTo(0.15, 2);
    expect(logRatio(0, 1000)).toBe(0);
    expect(logRatio(1e9, 1000)).toBe(1);
  });
});

describe("Baseline", () => {
  it("uses the 95th percentile with a floor", () => {
    const b = new Baseline();
    expect(b.netReference()).toBe(64 * 1024);
    for (let i = 1; i <= 100; i++) b.add(sampleFromStats({ b: [i * MB, 0] }));
    expect(b.netReference()).toBe(96 * MB);
  });

  it("keeps only the most recent window", () => {
    const b = new Baseline(3);
    for (const n of [100, 100, 1, 1, 1]) b.add(sampleFromStats({ b: [n * MB, 0] }));
    expect(b.netReference()).toBe(MB);
  });

  it("percentile handles empty input", () => {
    expect(percentile([], 0.95)).toBe(0);
  });
});

describe("SortedWindow", () => {
  /** Deterministic values with many duplicates, so equal copies are removed and inserted too. */
  function* values(seed: number, n: number): Generator<number> {
    let x = seed;
    for (let i = 0; i < n; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      yield (x % 50) * 1024 + (i % 7 === 0 ? 0.5 : 0);
    }
  }

  it("matches sorting a copy of the last values, through wraparound and duplicates", () => {
    // Every push for small windows; the full 24 h window at sampled pushes, since the reference sorts.
    for (const [size, every] of [[1, 1], [2, 1], [7, 1], [64, 1], [1440, 97]]) {
      const window = new SortedWindow(size);
      const recent: number[] = [];
      let n = 0;
      for (const v of values(size, size * 3 + 5)) {
        window.push(v);
        recent.push(v);
        if (recent.length > size) recent.shift();
        if (++n % every !== 0) continue;
        expect(window).toHaveLength(recent.length);
        for (const p of [0, 0.5, 0.95, 1]) expect(window.percentile(p)).toBe(percentile(recent, p));
      }
    }
  });

  it("is empty at first and counts non-finite values as 0", () => {
    const window = new SortedWindow(3);
    expect(window.percentile(0.95)).toBe(0);
    window.push(Number.NaN);
    window.push(Infinity);
    window.push(5);
    expect([window.percentile(0), window.percentile(0.5), window.percentile(1)]).toEqual([0, 0, 5]);
  });

  it("keeps a baseline finite when a record's rates overflow", () => {
    const b = new Baseline(4);
    // 1e999 parses as Infinity; huge finite rates also sum to it.
    b.add(sampleFromStats(JSON.parse('{"b": [1e999, 0]}')));
    b.add(sampleFromStats({ b: [1.5e308, 1.5e308] }));
    expect(b.netReference()).toBe(64 * 1024);
  });

    it("clamps fractions outside 0..1 and NaN instead of reading past the window", () => {
    const window = new SortedWindow(4);
    for (const v of [3, 1, 4, 2]) window.push(v);
    expect([window.percentile(-1), window.percentile(Number.NaN), window.percentile(2)]).toEqual([1, 1, 4]);
    expect([percentile([3, 1, 4, 2], -1), percentile([3, 1, 4, 2], Number.NaN), percentile([3, 1, 4, 2], 2)]).toEqual([1, 1, 4]);
  });

    it("rejects sizes that are not positive integers", () => {
    for (const size of [0, -1, 1.5, Number.NaN]) expect(() => new SortedWindow(size)).toThrow("positive integer");
  });
});

describe("computeFeatures", () => {
  const baseline = new Baseline();

  it("scales to 0..1", () => {
    const f = computeFeatures(sampleFromStats({ cpu: 50, mp: 25, la: [4], t: { x: 60 } }), baseline, 8, null);
    expect(f.cpu).toBe(0.5);
    expect(f.mem).toBe(0.25);
    expect(f.load).toBe(0.5);
    expect(f.temp).toBe(0.5);
    expect(f.netChange).toBe(0);
    for (const value of Object.values(f)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it("treats idle traffic as direction-neutral", () => {
    expect(computeFeatures(sampleFromStats({ b: [10, 10] }), baseline, 1, null).txShare).toBe(0.5);
    expect(computeFeatures(sampleFromStats({ b: [30000, 10000] }), baseline, 1, null).txShare).toBe(0.75);
  });

  it("measures change against the previous sample", () => {
    const second = computeFeatures(sampleFromStats({ b: [64 * 1024, 0] }), baseline, 1, sampleFromStats({ b: [0, 0] }));
    expect(second.netChange).toBe(1);
    const disk = computeFeatures(sampleFromStats({ dio: [0, 0] }), baseline, 1, sampleFromStats({ dio: [128 * 1024, 0] }));
    expect(disk.diskChange).toBe(0.5);
  });

  it("keeps an idle host's trickle from reading as change", () => {
    const f = computeFeatures(sampleFromStats({ b: [4096, 0], dio: [16384, 0] }), baseline, 1, sampleFromStats({ b: [1024, 0], dio: [0, 0] }));
    expect(f.netChange).toBeLessThan(0.05);
    expect(f.diskChange).toBeLessThan(0.07);
  });

  it("reports bursts from CPU and network peaks", () => {
    expect(computeFeatures(sampleFromStats({ cpu: 20, cpum: 70 }), baseline, 1, null).burst).toBe(1);
    expect(computeFeatures(sampleFromStats({ cpu: 20, cpum: 20 }), baseline, 1, null).burst).toBe(0);
  });

  it("reports rises since the previous sample as bursts, since 1m records carry no peaks", () => {
    expect(computeFeatures(sampleFromStats({ cpu: 45 }), baseline, 1, sampleFromStats({ cpu: 20 })).burst).toBe(0.5);
    expect(computeFeatures(sampleFromStats({ cpu: 20 }), baseline, 1, sampleFromStats({ cpu: 45 })).burst).toBe(0);
    expect(computeFeatures(sampleFromStats({ b: [32 * 1024, 0] }), baseline, 1, sampleFromStats({ b: [0, 0] })).burst).toBe(0.5);
  });
});

describe("clamp01", () => {
  it("clamps to 0..1 and treats NaN as 0", () => {
    expect([-0.5, 0.25, 1.5, Number.NaN, Infinity, -Infinity].map(clamp01)).toEqual([0, 0.25, 1, 0, 1, 0]);
  });
});
