import { describe, expect, it, vi } from "vitest";
import { LOOK } from "../src/config";
import { createGpuBackend, GpuBudgetLive, GpuStepClock, MIN_GPU_STEP } from "../src/gpu-backend";
import { effectiveGpuStep } from "../src/sim/gpu-lifecycle";
import { callsTo, createFakeGl, type FakeGlOptions } from "./fake-gl";
import { selfCheckReadback } from "./fixtures/gpu-self-check";

/** A fake context whose driver passes the self-check, with `overrides` on top. */
function healthyGl(overrides: FakeGlOptions["overrides"] = {}) {
  return createFakeGl({ overrides: { getBufferSubData: selfCheckReadback(), ...overrides } });
}

describe("GpuStepClock", () => {
  it("passes ordinary intervals through as Float32 steps", () => {
    const clock = new GpuStepClock();
    expect(clock.take(1 / 60)).toBe(Math.fround(1 / 60));
    expect(clock.take(1 / 144)).toBe(Math.fround(1 / 144));
  });

  it("adds up intervals shorter than 1/256 s and skips the callbacks in between", () => {
    const clock = new GpuStepClock();
    // 480 Hz: every other callback runs one step of two intervals.
    expect(clock.take(1 / 480)).toBe(0);
    expect(clock.take(1 / 480)).toBe(Math.fround(2 / 480));
    expect(clock.interval).toBeCloseTo(2 / 480, 15);
    expect(clock.take(1 / 480)).toBe(0);
    expect(clock.take(1 / 480)).toBe(Math.fround(2 / 480));
    // A jittery callback just short of the floor waits for the next one.
    expect(clock.take(0.0039)).toBe(0);
    expect(clock.take(0.0161)).toBe(Math.fround(0.02));
  });

  it("returns exactly 1/256 s when the intervals reach it", () => {
    const clock = new GpuStepClock();
    expect(clock.take(MIN_GPU_STEP / 2)).toBe(0);
    expect(clock.take(MIN_GPU_STEP / 2)).toBe(MIN_GPU_STEP);
  });

  it("clamps long pauses to maxDt and drops the rest", () => {
    const clock = new GpuStepClock();
    expect(clock.take(20)).toBe(Math.fround(LOOK.maxDt));
    // The budget sees the pause itself, which it ignores, not the clamped step.
    expect(clock.interval).toBe(20);
    expect(clock.take(1 / 60)).toBe(Math.fround(1 / 60));
  });

  it("ignores zero, negative and non-finite intervals", () => {
    const clock = new GpuStepClock();
    for (const interval of [0, -1, Number.NaN, -Infinity]) expect(clock.take(interval)).toBe(0);
    expect(clock.take(1 / 60)).toBe(Math.fround(1 / 60));
  });

  it("only ever returns steps the GPU simulation accepts", () => {
    const clock = new GpuStepClock();
    // Deterministic jitter around 360, 240, 144 and 60 Hz periods, plus occasional long gaps.
    let x = 12345;
    for (let i = 0; i < 20000; i++) {
      x = (x * 1103515245 + 12345) % 2 ** 31;
      const base = [1 / 360, 1 / 240, 1 / 144, 1 / 60][i % 4];
      const interval = i % 997 === 0 ? 0.5 : base * (0.5 + x / 2 ** 31);
      const dt = clock.take(interval);
      expect(effectiveGpuStep(dt)).toBe(dt);
    }
  });
});

describe("createGpuBackend", () => {
  it("prepares the drawer and turns spawning on", () => {
    const { gl, calls } = healthyGl();
    const { particles, drawer, clock, live } = createGpuBackend(gl, 12, 42);
    expect(clock.take(1 / 60)).toBe(Math.fround(1 / 60));
    // No readbacks in steady state; the limit is the pool size, so live <= limit holds.
    expect(particles.countingLive).toBe(false);
    expect(live.live(12)).toBe(12);
    expect(createGpuBackend(gl, 12, 42, true).particles.countingLive).toBe(true);
    expect(particles.spawningEnabled).toBe(true);
    expect(particles.capacity).toBe(12);
    expect(drawer.drawCapacity).toBe(12);
    // Simulation, free scan and drawer programs are all linked before the first frame.
    const linked = callsTo(calls, "linkProgram").length;
    expect(linked).toBeGreaterThanOrEqual(4);
    calls.length = 0;
    drawer.prepare();
    expect(callsTo(calls, "linkProgram")).toEqual([]);
  });

  it("runs the self-check after every program is linked and before spawning, and times it", () => {
    const { gl, calls } = healthyGl();
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(112.5);
    const { particles, checkMs } = createGpuBackend(gl, 300, 42);
    now.mockRestore();
    expect(checkMs).toBe(12.5);
    const read = calls.findIndex(([method]) => method === "getBufferSubData");
    expect(read).toBeGreaterThan(calls.findLastIndex(([method]) => method === "linkProgram"));
    expect((calls[read][3] as Uint8Array).byteLength).toBe(300 * 64);
    expect(callsTo(calls, "getBufferSubData")).toHaveLength(1);
    expect(particles.spawningEnabled).toBe(true);
  });

  it("releases everything and throws when the driver fails the self-check", () => {
    // The fake writes nothing back: every slot reads as dead and zero.
    const { gl, calls } = createFakeGl();
    expect(() => createGpuBackend(gl, 300, 42)).toThrow(/^GPU self-check failed: slot 0 identity 0,0,0,0, expected 1,2,1,3$/);
    expect(callsTo(calls, "deleteProgram").length).toBe(callsTo(calls, "linkProgram").length);
    expect(callsTo(calls, "deleteTransformFeedback")).toHaveLength(1);
  });

  it("releases everything when the drawer cannot be set up", () => {
    let links = 0;
    const { gl, calls } = createFakeGl({ overrides: { linkProgram: () => { links++; }, getProgramParameter: () => links < 4, getProgramInfoLog: () => "drawer link" } });
    expect(() => createGpuBackend(gl, 12, 42)).toThrow(/drawer link/);
    // The simulation's three programs, the drawer's failed one, both state buffers and the feedback object.
    expect(callsTo(calls, "deleteProgram")).toHaveLength(4);
    expect(callsTo(calls, "deleteTransformFeedback")).toHaveLength(1);
    expect(callsTo(calls, "deleteBuffer").length).toBeGreaterThanOrEqual(2);
  });

  it("throws when the simulation itself cannot start", () => {
    const { gl } = createFakeGl({ overrides: { getParameter: () => 0 } });
    expect(() => createGpuBackend(gl, 12, 42)).toThrow("GPU motion unsupported");
  });
});

describe("GpuBudgetLive", () => {
  function stub() {
    return { liveCount: null as number | null, countingLive: false, forgets: 0, forgetLiveCount() { this.forgets++; this.liveCount = null; } };
  }

  it("needs no count until the budget drops the limit", () => {
    const particles = stub();
    const live = new GpuBudgetLive(particles, false);
    expect(particles.countingLive).toBe(false);
    // Proven at most the limit: the limit itself stands in for the unread count.
    expect(live.live(10000)).toBe(10000);
    expect(live.live(11000)).toBe(11000);
  });

  it("counts after a drop until a fresh count is at or below the new limit, then stops", () => {
    const particles = stub();
    const live = new GpuBudgetLive(particles, false);
    particles.liveCount = 9000; // a count from before the drop
    live.dropped();
    expect(particles.countingLive).toBe(true);
    expect(particles.forgets).toBe(1);
    expect(particles.liveCount).toBeNull();
    // Unknown, then still above the new limit: no overload counts.
    expect(live.live(8000)).toBe(Infinity);
    particles.liveCount = 8400;
    expect(live.live(8000)).toBe(Infinity);
    expect(particles.countingLive).toBe(true);
    // At or below it: proven, and readbacks stop.
    particles.liveCount = 7990;
    expect(live.live(8000)).toBe(7990);
    expect(particles.countingLive).toBe(false);
    // It stays proven without counts, also across a rise.
    particles.liveCount = null;
    expect(live.live(8000)).toBe(8000);
    expect(live.live(8800)).toBe(8800);
  });

  it("keeps counting throughout for ?debug, forgetting old counts on a drop", () => {
    const particles = stub();
    const live = new GpuBudgetLive(particles, true);
    expect(particles.countingLive).toBe(true);
    particles.liveCount = 9500;
    expect(live.live(10000)).toBe(9500);
    live.dropped();
    expect(particles.forgets).toBe(1);
    expect(live.live(8000)).toBe(Infinity);
    particles.liveCount = 7000;
    expect(live.live(8000)).toBe(7000);
    expect(particles.countingLive).toBe(true);
  });
});
