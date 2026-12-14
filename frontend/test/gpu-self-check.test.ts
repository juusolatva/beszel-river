import { describe, expect, it } from "vitest";
import { GpuFreeScan } from "../src/sim/gpu-free-scan";
import { effectiveGpuStep } from "../src/sim/gpu-lifecycle";
import { buildGpuSelfCheck, CHECK_DT, runGpuSelfCheck, verifyGpuSelfCheck, type GpuSelfCheck } from "../src/sim/gpu-self-check";
import { MAX_STREAMS } from "../src/sim/streams";
import { createFakeGl } from "./fake-gl";
import { correctReadback } from "./fixtures/gpu-self-check";

const words = (check: GpuSelfCheck) => ({ f: new Float32Array(check.state), u: new Uint32Array(check.state) });

/** Inclusive prefix count of free slots, as the free scan computes it from the state before a step. */
function freePrefix(identities: Uint32Array, n: number): Uint32Array {
  const prefix = new Uint32Array(n);
  for (let i = 0, free = 0; i < n; i++) prefix[i] = free += identities[i * 4 + 2] === 0 ? 1 : 0;
  return prefix;
}

/** The command slot whose rank range holds `rank`, or -1: unborn when the rank is past what was accepted. */
function commandFor(commands: Uint32Array, rank: number, accepted: number): number {
  if (rank >= accepted) return -1;
  for (let slot = 0; slot < MAX_STREAMS; slot++) {
    if (commands[slot * 4 + 1] === 0) continue;
    if (rank >= commands[slot * 4 + 2] && rank < commands[slot * 4 + 3]) return slot;
  }
  return -1;
}

/** Per-slot identity, age and lifetime, as the reference steps them. */
interface Reference {
  readonly identities: Uint32Array;
  readonly ages: Float32Array;
  readonly life: Float32Array;
}

function initialReference(check: GpuSelfCheck): Reference {
  const { f, u } = words(check);
  const n = check.capacity;
  const ref: Reference = { identities: new Uint32Array(n * 4), ages: new Float32Array(n), life: new Float32Array(n) };
  for (let i = 0; i < n; i++) {
    ref.identities.set(u.subarray(i * 16 + 12, i * 16 + 16), i * 4);
    ref.ages[i] = f[i * 16 + 4];
    ref.life[i] = f[i * 16 + 5];
  }
  return ref;
}

function bear(ref: Reference, commands: Uint32Array, i: number, slot: number): void {
  const id = ref.identities.subarray(i * 4, i * 4 + 4);
  id.set([slot, commands[slot * 4], 1, id[3] + 1]);
  ref.ages[i] = 0;
  ref.life[i] = 5; // the shortest random lifetime: newborns outlive two steps either way
}

/** One step: births into free slots by spawn rank when `births` is set, then ageing and death by age. */
function referenceStep(check: GpuSelfCheck, ref: Reference, births: boolean): void {
  const n = check.capacity, { identities, ages, life } = ref;
  const prefix = freePrefix(identities, n);
  const freeTotal = prefix[n - 1];
  const room = Math.max(0, check.limit - (n - freeTotal));
  const accepted = births ? Math.min(check.commands[MAX_STREAMS * 4 - 1], room, freeTotal) : 0;
  for (let i = 0; i < n; i++) {
    const slot = identities[i * 4 + 2] === 0 ? commandFor(check.commands, prefix[i] - 1, accepted) : -1;
    if (slot >= 0) bear(ref, check.commands, i, slot);
    if (identities[i * 4 + 2] === 0) continue;
    ages[i] = Math.fround(ages[i] + CHECK_DT);
    if (ages[i] > life[i]) identities[i * 4 + 2] = 0;
  }
}

/**
 * The shader's integer rules for two steps, the first with births (simulate.vert `birth()` and the age
 * death), applied in JavaScript to the fixture, so the expectations are checked against the rules rather
 * than restated.
 */
function referenceSteps(check: GpuSelfCheck): { identities: Uint32Array; ages: Float32Array } {
  const ref = initialReference(check);
  referenceStep(check, ref, true);
  referenceStep(check, ref, false);
  return ref;
}

describe("buildGpuSelfCheck", () => {
  it("expects what the shader's integer rules produce, at the page's pool sizes and small ones", () => {
    for (const capacity of [1, 3, 4, 8, 100, 2500, 4000, 5000, 8000, 10000]) {
      const check = buildGpuSelfCheck(capacity);
      const reference = referenceSteps(check);
      expect(Array.from(check.identities), `identities at ${capacity}`).toEqual(Array.from(reference.identities));
      expect(Array.from(check.ages), `ages at ${capacity}`).toEqual(Array.from(reference.ages));
    }
  });

  it("covers births in both streams up to the limit, the unborn above it, and deaths in both steps", () => {
    const check = buildGpuSelfCheck(10000);
    const { u } = words(check);
    const before = (i: number) => u[i * 16 + 14];
    const after = (i: number) => Array.from(check.identities.subarray(i * 4, i * 4 + 4));
    const slots = Array.from({ length: 10000 }, (_, i) => i);
    const free = slots.filter((i) => before(i) === 0);
    const bornSlots = free.filter((i) => after(i)[2] === 1);
    const born = bornSlots.length;
    const firstStream = bornSlots.filter((i) => after(i)[0] === 3).length;
    const deaths = slots.filter((i) => before(i) !== 0 && after(i)[2] === 0).length;
    expect(born).toBe(free.length - 5);
    expect(firstStream).toBeGreaterThan(0);
    expect(firstStream).toBeLessThan(born);
    expect(check.limit).toBe(10000 - 5);
    // More requests than room: the limit turns three away.
    expect(check.commands[MAX_STREAMS * 4 - 1]).toBe(born + 3);
    expect(deaths).toBeGreaterThan(1000);
    // The step is one the simulation accepts and exact in Float32, so every expected age is exact.
    expect(effectiveGpuStep(CHECK_DT)).toBe(CHECK_DT);
  });

  it("puts free slots in every row of the free scan, so a wrong prefix anywhere moves a birth", () => {
    const { gl } = createFakeGl();
    for (const capacity of [100, 8000, 10000]) {
      const check = buildGpuSelfCheck(capacity);
      const { u } = words(check);
      const scan = new GpuFreeScan(gl, capacity);
      for (let row = 0; row < scan.height; row++) {
        let free = 0;
        for (let i = row * scan.width; i < Math.min(capacity, (row + 1) * scan.width); i++) if (u[i * 16 + 14] === 0) free++;
        expect(free, `row ${row} of ${capacity}`).toBeGreaterThan(0);
      }
      scan.dispose();
    }
  });

  it("lays commands out as GpuLifecycle does, with cumulative rank ranges", () => {
    const check = buildGpuSelfCheck(1000);
    const c = check.commands;
    expect(c).toHaveLength(MAX_STREAMS * 4);
    for (let slot = 0; slot < MAX_STREAMS; slot++) {
      expect(c[slot * 4 + 3]).toBeGreaterThanOrEqual(c[slot * 4 + 2]);
      if (slot > 0) expect(c[slot * 4 + 2]).toBe(c[slot * 4 - 1]);
      expect(c[slot * 4 + 1]).toBe(slot === 3 || slot === 9 ? 1 : 0);
    }
    expect(c[3 * 4]).toBe(7);
  });

  it("rejects invalid capacities", () => {
    for (const capacity of [0, -1, 1.5, Number.NaN]) expect(() => buildGpuSelfCheck(capacity)).toThrow("Invalid GPU capacity");
  });
});

describe("verifyGpuSelfCheck", () => {
  const check = buildGpuSelfCheck(200);

  it("accepts a correct readback", () => {
    expect(verifyGpuSelfCheck(check, correctReadback(check))).toBeNull();
  });

  it("names the first slot whose identity differs", () => {
    const result = correctReadback(check);
    // A birth in the wrong slot: slot 3 is free in the fixture and born first.
    new Uint32Array(result)[3 * 16 + 14] = 0;
    expect(verifyGpuSelfCheck(check, result)).toMatch(/^slot 3 identity 3,7,0,6, expected 3,7,1,6$/);
  });

  it("names a wrong or NaN age", () => {
    const result = correctReadback(check);
    new Float32Array(result)[10 * 16 + 4] = Number.NaN;
    expect(verifyGpuSelfCheck(check, result)).toMatch(/^slot 10 age NaN, expected /);
    const zeros = new ArrayBuffer(check.state.byteLength);
    expect(verifyGpuSelfCheck(check, zeros)).toMatch(/^slot 0 identity 0,0,0,0/);
  });

  it("rejects a readback of the wrong size", () => {
    expect(verifyGpuSelfCheck(check, new ArrayBuffer(64))).toMatch(/^read 64 bytes, expected 12800$/);
  });
});

describe("runGpuSelfCheck", () => {
  it("runs the fixture through the target and passes on a correct result", () => {
    const seen: unknown[][] = [];
    runGpuSelfCheck({
      capacity: 50,
      runCheckSteps(check, out) {
        seen.push([check.state.byteLength, check.commands.length, check.limit, check.dt]);
        new Uint8Array(out).set(new Uint8Array(correctReadback(buildGpuSelfCheck(50))));
      },
    });
    expect(seen).toEqual([[50 * 64, MAX_STREAMS * 4, buildGpuSelfCheck(50).limit, CHECK_DT]]);
  });

  it("throws with the mismatch when the driver gets it wrong", () => {
    expect(() => runGpuSelfCheck({ capacity: 50, runCheckSteps() {} })).toThrow(/^GPU self-check failed: slot 0 identity 0,0,0,0, expected 1,2,1,3$/);
  });
});
