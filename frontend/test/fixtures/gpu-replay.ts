import type { Frame } from "@beszel-river/shared";
import { LOOK } from "../../src/config";
import { GpuParticleDrawer } from "../../src/render/gpu-particle-drawer";
import { GpuParticles } from "../../src/sim/gpu-particles";
import { FlowField } from "../../src/sim/noise";
import { ParticleSystem } from "../../src/sim/particles";
import { MAX_STREAMS, StreamSet } from "../../src/sim/streams";
import { mulberry32 } from "../../src/util/math";

export const CPU_REFERENCE = "a90be9077096e35749f3b3409193db31ca51635a";
export const REPLAY_CAPACITY = 10000;
export const REPLAY_SEED = 42;
export const REPLAY_SCENARIOS = ["dense", "empty", "draining", "drained", "rotation"] as const;
export type ReplayScenario = (typeof REPLAY_SCENARIOS)[number];

// Built once, outside callback timing. Only synthetic public channel values are used.
export const replayFrames: Frame[] = [1, 4, 32, 32, 0].map((count, stage) => ({
  v: 1, t: [0, 5000, 10000, 40000, 70000][stage],
  streams: Array.from({ length: count }, (_, i) => ({
    id: `replay-${stage === 3 ? "replacement" : "original"}-${i}`,
    alive: true, width: [0.25, 0.5, 0.75, 1][i % 4],
    flow: stage >= 2 ? 0 : 0.5, density: 1, turbulence: 0.7,
    pulse: stage === 1 ? 1 : 0, heat: 0.5,
    ...(stage % 2 === 1 ? { filaments: [0.1, 0.2, 0.9, 0.3, 0.2, 0.1] } : {}),
  })),
}));

/** Per scenario, [until, frame] pairs: the frame for steps starting before `until` s; the last applies after. */
const FRAME_SCHEDULES: Record<ReplayScenario, readonly (readonly [until: number, frame: number])[]> = {
  dense: [[Infinity, 2]],
  empty: [[Infinity, 4]],
  draining: [[30, 2], [Infinity, 4]],
  drained: [[30, 2], [Infinity, 4]],
  rotation: [[5, 0], [10, 1], [40, 2], [70, 3], [Infinity, 4]],
};

/**
 * Frame for a step starting at `seconds` of simulation time, so runs at different cadences see the
 * same streams at the same simulated moment. Frame indices are recorded, so validation never
 * reschedules from its own clock.
 */
export function replayFrameIndex(scenario: ReplayScenario, seconds: number): number {
  if (!Object.hasOwn(FRAME_SCHEDULES, scenario)) throw new Error(`Unknown replay scenario ${String(scenario)}`);
  const schedule = FRAME_SCHEDULES[scenario];
  // Indexed rather than for...of: this runs in every timed callback.
  for (let k = 0; k < schedule.length - 1; k++) if (seconds < schedule[k][0]) return schedule[k][1];
  return schedule[schedule.length - 1][1];
}

/** One callback's inputs as `ReplayTrace.append` records them; the harness reuses one object per run. */
export interface ReplayStep {
  interval: number;
  frame: number;
  width: number;
  height: number;
  pixelRatio: number;
  motion: number;
  offline: boolean;
  limit: number;
  intensity: number;
  measured: boolean;
}

/** Whether a trace dimension fits its Uint32Array column. */
function isTraceDimension(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

/** Full effective inputs, including warmup; arrays never grow inside a callback. */
export class ReplayTrace {
  length = 0;
  valid = true;
  readonly interval: Float64Array;
  readonly dt: Float32Array;
  readonly frame: Uint8Array;
  readonly width: Uint32Array;
  readonly height: Uint32Array;
  readonly pixelRatio: Float64Array;
  readonly motion: Float64Array;
  readonly offline: Uint8Array;
  readonly limit: Uint32Array;
  readonly intensity: Float64Array;
  readonly measured: Uint8Array;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 0) throw new Error("Trace capacity must be a nonnegative integer");
    this.interval = new Float64Array(capacity);
    this.dt = new Float32Array(capacity);
    this.frame = new Uint8Array(capacity);
    this.width = new Uint32Array(capacity);
    this.height = new Uint32Array(capacity);
    this.pixelRatio = new Float64Array(capacity);
    this.motion = new Float64Array(capacity);
    this.offline = new Uint8Array(capacity);
    this.limit = new Uint32Array(capacity);
    this.intensity = new Float64Array(capacity);
    this.measured = new Uint8Array(capacity);
  }

  append(step: Readonly<ReplayStep>): void {
    if (this.length === this.capacity) this.invalid("Replay trace overflow: run invalid");
    if (!isTraceDimension(step.width) || !isTraceDimension(step.height)) this.invalid("Trace dimensions must be positive uint32 integers");
    const i = this.length++;
    this.interval[i] = step.interval;
    // Canonicalize the effective step once; both backends consume this same Float32 value.
    this.dt[i] = Math.min(Math.max(0, step.interval), LOOK.maxDt);
    this.frame[i] = step.frame;
    this.width[i] = step.width;
    this.height[i] = step.height;
    this.pixelRatio[i] = step.pixelRatio;
    this.motion[i] = step.motion;
    this.offline[i] = Number(step.offline);
    this.limit[i] = step.limit;
    this.intensity[i] = step.intensity;
    this.measured[i] = Number(step.measured);
  }

  private invalid(message: string): never {
    this.valid = false;
    throw new Error(message);
  }
}

/** One budget decision: the limit and brightness for steps starting at or after `time` (simulation s). */
export interface BudgetDecision { time: number; limit: number; intensity: number }

/** A CPU-discovered schedule, tied to the workload it was discovered on. */
export interface RecordedSchedule { runId: string; scenario: ReplayScenario; motion: number; decisions: BudgetDecision[] }

function isScheduleLimit(limit: number): boolean {
  return Number.isInteger(limit) && limit > 0 && limit <= REPLAY_CAPACITY;
}

function isScheduleIntensity(intensity: number): boolean {
  return intensity > 0 && Number.isFinite(intensity);
}

/**
 * Preallocated budget decisions in simulation time; entry 0 is the initial state at time 0. Records
 * a CPU adaptive discovery without allocating inside callbacks, and holds a schedule to replay.
 */
export class BudgetSchedule {
  length = 0;
  valid = true;
  readonly time: Float64Array;
  readonly limit: Uint32Array;
  readonly intensity: Float64Array;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new Error("Schedule capacity must be a positive integer");
    this.time = new Float64Array(capacity);
    this.limit = new Uint32Array(capacity);
    this.intensity = new Float64Array(capacity);
  }

  /** Checked, preallocated copy of saved decisions, made before timing. */
  static from(decisions: readonly BudgetDecision[]): BudgetSchedule {
    if (!decisions.length) throw new Error("Schedule needs an initial decision");
    const schedule = new BudgetSchedule(decisions.length);
    for (const { time, limit, intensity } of decisions) schedule.record(time, limit, intensity);
    return schedule;
  }

  record(time: number, limit: number, intensity: number): void {
    if (this.length === this.capacity) this.invalid("Budget schedule overflow: run invalid");
    const decision = isScheduleLimit(limit) && isScheduleIntensity(intensity);
    if (!decision || !this.isNextTime(time)) this.invalid("Schedule decisions need nondecreasing times from 0, limits within the pool and positive intensity");
    const i = this.length++;
    this.time[i] = time;
    this.limit[i] = limit;
    this.intensity[i] = intensity;
  }

  /** The first decision is at time 0; later ones never go back in time. */
  private isNextTime(time: number): boolean {
    if (!Number.isFinite(time)) return false;
    return this.length === 0 ? time === 0 : time >= this.time[this.length - 1];
  }

  private invalid(message: string): never {
    this.valid = false;
    throw new Error(message);
  }

  decisions(): BudgetDecision[] {
    return Array.from({ length: this.length }, (_, i) => ({ time: this.time[i], limit: this.limit[i], intensity: this.intensity[i] }));
  }
}

/**
 * Applies a schedule at its simulation-time boundaries: a decision recorded at time t, after the
 * discovery step ending there, applies to every step starting at or after t, whatever the cadence.
 */
export class ScheduleCursor {
  limit: number;
  intensity: number;
  /** Decisions applied so far, including the initial one. */
  applied = 1;

  constructor(private readonly schedule: BudgetSchedule) {
    if (!schedule.valid || !schedule.length) throw new Error("Cannot replay an invalid schedule");
    this.limit = schedule.limit[0];
    this.intensity = schedule.intensity[0];
  }

  /** Moves to the decision in force for a step starting at `time` (simulation s). */
  advance(time: number): void {
    const { schedule } = this;
    while (this.applied < schedule.length && schedule.time[this.applied] <= time) {
      this.limit = schedule.limit[this.applied];
      this.intensity = schedule.intensity[this.applied++];
    }
  }
}

/** Whether callback `i` applies a limit or intensity other than `previous` (any, at the start). */
function changesDecision(previous: BudgetDecision | undefined, trace: ReplayTrace, i: number): boolean {
  return !previous || previous.limit !== trace.limit[i] || previous.intensity !== trace.intensity[i];
}

/** The decisions a run applied, from its trace: each change with its callback and step start time. */
export function effectiveDecisions(trace: ReplayTrace) {
  const decisions: (BudgetDecision & { callback: number })[] = [];
  let time = 0;
  for (let i = 0; i < trace.length; i++) {
    if (changesDecision(decisions.at(-1), trace, i)) decisions.push({ callback: i, time, limit: trace.limit[i], intensity: trace.intensity[i] });
    time += trace.dt[i];
  }
  return decisions;
}

/** CPU reference adapter; rendering and validation use the same effective schedule. */
export class CpuReplay {
  readonly streams: StreamSet;
  readonly field = new FlowField(mulberry32(REPLAY_SEED));
  readonly particles = new ParticleSystem(REPLAY_CAPACITY, mulberry32(REPLAY_SEED + 1));
  private frame = -1;
  private time = 0;

  constructor(private readonly motion = 1) {
    this.streams = new StreamSet(motion);
  }

  step(trace: ReplayTrace, i: number): number {
    if (trace.motion[i] !== this.motion) throw new Error("Motion changes require a new replay run");
    // A malformed trace fails here rather than skipping or mis-stepping a callback.
    if (!replayableStep(trace.dt[i])) throw new Error(`Unreplayable step ${trace.dt[i]} at callback ${i}: trace invalid`);
    const frame = trace.frame[i];
    if (frame !== this.frame) {
      this.streams.apply(replayFrames[frame]);
      this.frame = frame;
    }
    this.streams.offline = trace.offline[i] !== 0;
    this.particles.limit = trace.limit[i];
    this.particles.intensityScale = trace.intensity[i];
    const dt = trace.dt[i];
    if (dt <= 0) return this.particles.count;
    const aspect = trace.width[i] / trace.height[i];
    this.time += dt;
    this.streams.update(dt, aspect);
    this.field.update(this.time, aspect);
    this.particles.spawn(dt, this.streams);
    return this.particles.step(dt, this.streams, this.field, aspect);
  }
}

/** Smallest positive effective step the GPU prototype accepts (`effectiveGpuStep`). */
export const MIN_GPU_STEP = 1 / 256;

/** Steps both backends can replay: zero, or 1/256 s through Float32(maxDt), as `effectiveGpuStep` accepts. */
export function replayableStep(dt: number): boolean {
  return dt === 0 || (dt >= MIN_GPU_STEP && dt <= Math.fround(LOOK.maxDt));
}

/**
 * GPU prototype adapter for the same trace. It spawns on the GPU and never reports a live count;
 * counts come only from untimed readbacks (`validateGpuTrace`).
 */
export class GpuReplay {
  readonly streams: StreamSet;
  readonly field = new FlowField(mulberry32(REPLAY_SEED));
  readonly particles: GpuParticles;
  readonly drawer: GpuParticleDrawer;
  /** Brightness factor for this callback's draw, from the trace. */
  intensity = 1;
  private frame = -1;
  private time = 0;

  constructor(gl: WebGL2RenderingContext, private readonly motion = 1) {
    this.particles = new GpuParticles(gl, REPLAY_CAPACITY, REPLAY_SEED + 1);
    this.particles.spawningEnabled = true;
    this.streams = new StreamSet(motion, this.particles.lifecycle.canRelease);
    // Creates nothing until `prepare()` or its first draw; the harness prepares it before timing.
    this.drawer = new GpuParticleDrawer(gl, this.particles);
  }

  step(trace: ReplayTrace, i: number): void {
    if (trace.motion[i] !== this.motion) throw new Error("Motion changes require a new replay run");
    // A malformed trace fails here rather than skipping or mis-stepping a callback.
    if (!replayableStep(trace.dt[i])) throw new Error(`Unreplayable step ${trace.dt[i]} at callback ${i}: trace invalid`);
    const frame = trace.frame[i];
    if (frame !== this.frame) {
      this.streams.apply(replayFrames[frame]);
      this.frame = frame;
    }
    this.streams.offline = trace.offline[i] !== 0;
    this.particles.limit = trace.limit[i];
    this.intensity = trace.intensity[i];
    const dt = trace.dt[i];
    if (dt <= 0) return;
    const aspect = trace.width[i] / trace.height[i];
    this.time += dt;
    // The release clock advances before the streams, so a draining slot is judged in simulation time.
    this.particles.lifecycle.advanceTime(dt);
    this.streams.update(dt, aspect);
    this.field.update(this.time, aspect);
    this.particles.step(dt, this.streams, this.field, aspect);
  }

  dispose(): void {
    this.drawer.dispose();
    this.particles.dispose();
  }
}

/** Test-only synchronous readback of the whole state buffer; never inside a timed run. */
export function readGpuState(gl: WebGL2RenderingContext, particles: GpuParticles, out: ArrayBuffer): void {
  if (out.byteLength !== particles.capacity * 64) throw new Error("State readback size mismatch");
  gl.bindBuffer(gl.ARRAY_BUFFER, particles.stateBuffer);
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(out));
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

/** Exact post-step counts; weights are reported separately for simulation and callback time. */
export function summarizeOccupancy(trace: ReplayTrace, counts: Uint32Array) {
  let min = Infinity, max = 0, simWeight = 0, wallWeight = 0, simSum = 0, wallSum = 0;
  for (let i = 0; i < trace.length; i++) {
    if (!trace.measured[i]) continue;
    min = Math.min(min, counts[i]);
    max = Math.max(max, counts[i]);
    simWeight += trace.dt[i];
    wallWeight += trace.interval[i];
    simSum += trace.dt[i] * counts[i];
    wallSum += trace.interval[i] * counts[i];
  }
  return { min: min === Infinity ? 0 : min, max, simulationMean: simWeight ? simSum / simWeight : 0, wallMean: wallWeight ? wallSum / wallWeight : 0 };
}

/** Stream IDs of the replay frames; per-slot identities index into this, 0 = unused. */
export const replayIds = ["", ...new Set(replayFrames.flatMap((frame) => frame.streams.map((stream) => stream.id)))];
const replayIdIndices = new Map(replayIds.map((id, i) => [id, i]));

/** Total, per-slot and per-slot identity counts of a validation replay, one row per callback. */
class ReplayCounts {
  readonly counts: Uint32Array;
  readonly perSlot: Uint32Array;
  readonly perSlotIdentity: Uint16Array;

  constructor(length: number) {
    this.counts = new Uint32Array(length);
    this.perSlot = new Uint32Array(length * MAX_STREAMS);
    this.perSlotIdentity = new Uint16Array(length * MAX_STREAMS);
  }

  /** Callback `i`'s live total, each slot's count from `slotCount` and the ID each slot holds. */
  record(i: number, total: number, streams: StreamSet, slotCount: (slot: number) => number): void {
    this.counts[i] = total;
    for (let slot = 0; slot < MAX_STREAMS; slot++) {
      this.perSlot[i * MAX_STREAMS + slot] = slotCount(slot);
      this.perSlotIdentity[i * MAX_STREAMS + slot] = replayIdIndices.get(streams.slots[slot].id)!;
    }
  }

  result(trace: ReplayTrace) {
    const { counts, perSlot, perSlotIdentity } = this;
    return { counts, perSlot, ids: replayIds, perSlotIdentity, occupancy: summarizeOccupancy(trace, counts) };
  }
}

/** Untimed replay records total and per-slot exact counts without influencing timed work. */
export function validateCpuTrace(trace: ReplayTrace) {
  if (!trace.valid) throw new Error("Cannot validate an invalid trace");
  const cpu = new CpuReplay(trace.length ? trace.motion[0] : 1);
  const recorded = new ReplayCounts(trace.length);
  const slotCount = (slot: number) => cpu.streams.slots[slot].particles;
  for (let i = 0; i < trace.length; i++) recorded.record(i, cpu.step(trace, i), cpu.streams, slotCount);
  return { cpu, ...recorded.result(trace) };
}

/**
 * Live particles in a state readback, counted per stream slot into `slotCounts`. Fails on the sticky
 * spawn-counter overflow marker and on a live particle whose generation differs from its slot's.
 */
function countGpuState(state: ArrayBuffer, commands: Uint32Array, slotCounts: Uint32Array, callback: number): number {
  const words = new Uint32Array(state), floats = new Float32Array(state);
  slotCounts.fill(0);
  let total = 0;
  for (let p = 0; p < REPLAY_CAPACITY; p++) {
    const o = p * 16;
    if (floats[o + 10] !== 0) throw new Error(`Spawn counter overflow marker at particle ${p}, callback ${callback}: run invalid`);
    if (!words[o + 14]) continue;
    const slot = words[o + 12];
    if (slot >= MAX_STREAMS || words[o + 13] !== commands[slot * 4]) throw new Error(`Stale stream generation at particle ${p}, callback ${callback}: run invalid`);
    slotCounts[slot]++;
    total++;
  }
  return total;
}

/**
 * Untimed GPU replay of a trace with a full readback after every positive step: exact total and
 * per-slot counts from the active flags and stream slots. Fails on a live particle whose generation
 * differs from its slot's, and on the sticky spawn-counter overflow marker. Returns the final state.
 */
export function validateGpuTrace(gl: WebGL2RenderingContext, trace: ReplayTrace) {
  if (!trace.valid) throw new Error("Cannot validate an invalid trace");
  const gpu = new GpuReplay(gl, trace.length ? trace.motion[0] : 1);
  const recorded = new ReplayCounts(trace.length);
  const state = new ArrayBuffer(REPLAY_CAPACITY * 64);
  // A zero step changes nothing, so its counts are the previous step's.
  const slotCounts = new Uint32Array(MAX_STREAMS);
  const slotCount = (slot: number) => slotCounts[slot];
  let total = 0;
  try {
    for (let i = 0; i < trace.length; i++) {
      gpu.step(trace, i);
      if (trace.dt[i] > 0) {
        readGpuState(gl, gpu.particles, state);
        total = countGpuState(state, gpu.particles.lifecycle.commands, slotCounts, i);
      }
      recorded.record(i, total, gpu.streams, slotCount);
    }
    readGpuState(gl, gpu.particles, state);
  } finally {
    gpu.dispose();
  }
  const { occupancy, ...series } = recorded.result(trace);
  return { ...series, finalState: state, occupancy };
}

/** Compare two final states: identity words exactly, and the largest float difference. */
export function compareGpuStates(a: ArrayBuffer, b: ArrayBuffer): { identityMatches: boolean; maxFloatDifference: number } {
  const aw = new Uint32Array(a), bw = new Uint32Array(b), af = new Float32Array(a), bf = new Float32Array(b);
  let identityMatches = aw.length === bw.length, maxFloatDifference = 0;
  for (let i = 0; identityMatches && i < aw.length; i++) {
    if (i % 16 >= 12) identityMatches = aw[i] === bw[i];
    else maxFloatDifference = Math.max(maxFloatDifference, Math.abs(af[i] - bf[i]));
  }
  return { identityMatches, maxFloatDifference };
}

/**
 * Simulation-time-weighted means over fixed five-second windows of the measured callbacks, total and
 * per slot, with the replay frames each window covers so dense, draining and rotation phases are
 * never averaged together. A callback's post-step count holds over its whole step, so a step crossing
 * a boundary is split between both windows. A trailing partial window is left out.
 */
export function fiveSecondWindows(trace: ReplayTrace, counts: Uint32Array, perSlot: Uint32Array) {
  const windows = new WindowSplitter(trace, counts, perSlot);
  for (let i = 0; i < trace.length; i++) if (trace.measured[i] && trace.dt[i] > 0) windows.add(i);
  return windows.closed;
}

/** A closed five-second window: simulation-time-weighted mean total and per-slot counts. */
export interface OccupancyWindow { start: number; frames: number[]; total: number; perSlot: number[] }

/** Accumulates `fiveSecondWindows`' current window, closing it at each five-second boundary. */
class WindowSplitter {
  readonly closed: OccupancyWindow[] = [];
  private time = 0;
  private end = 5;
  private weight = 0;
  private total = 0;
  private slots = new Array<number>(MAX_STREAMS).fill(0);
  private frames = new Set<number>();

  constructor(private readonly trace: ReplayTrace, private readonly counts: Uint32Array, private readonly perSlot: Uint32Array) {}

  /** Callback `i`'s step at its post-step counts, split across any boundary it crosses. */
  add(i: number): void {
    let remaining = this.trace.dt[i];
    while (remaining > 0) {
      const part = Math.min(remaining, this.end - this.time);
      this.accumulate(i, part);
      this.time += part;
      remaining -= part;
      // Close at the boundary, tolerating rounding in the summed steps.
      if (this.end - this.time > 1e-9) continue;
      this.close();
      if (remaining <= 1e-9) remaining = 0;
    }
  }

  /** `part` s of callback `i`'s step, weighted by its counts. */
  private accumulate(i: number, part: number): void {
    this.weight += part;
    this.total += part * this.counts[i];
    for (let slot = 0; slot < MAX_STREAMS; slot++) this.slots[slot] += part * this.perSlot[i * MAX_STREAMS + slot];
    this.frames.add(this.trace.frame[i]);
  }

  private close(): void {
    const { weight } = this;
    this.closed.push({ start: this.end - 5, frames: [...this.frames].sort((a, b) => a - b), total: this.total / weight, perSlot: this.slots.map((v) => v / weight) });
    this.time = this.end;
    this.end += 5;
    this.weight = this.total = 0;
    this.slots = new Array<number>(MAX_STREAMS).fill(0);
    this.frames = new Set();
  }
}

/** The performance-run parity bound for a window's CPU mean: `max(5 particles, 5%)` (decided 2026-11-16). */
export function parityBound(cpuMean: number): number {
  return Math.max(5, 0.05 * cpuMean);
}

/** One aligned window of the parity gate. */
export interface ParityWindow {
  start: number; frames: number[]; cpu: number; gpu: number; bound: number; pass: boolean; streamsOutsideBound: number;
  worstStream: { slot: number; cpu: number; gpu: number; bound: number; withinBound: boolean } | null;
}

/** The total and per-slot counts a validation replay recorded per callback. */
export interface ReplayCountSeries { counts: Uint32Array; perSlot: Uint32Array }

/** `drained` passes only with no live particle in either replay at any measured callback. */
function drainedParity(trace: ReplayTrace, cpu: ReplayCountSeries, gpu: ReplayCountSeries) {
  let nonzero = 0;
  for (let i = 0; i < trace.length; i++) if (trace.measured[i] && (cpu.counts[i] || gpu.counts[i])) nonzero++;
  return { rule: "zero live particles in both replays throughout the measurement", gated: true, passed: nonzero === 0, nonzeroCallbacks: nonzero, windows: [] as ParityWindow[] };
}

/** One aligned window of the gate, from the CPU replay's window and the GPU replay's. */
function parityWindow(cpu: OccupancyWindow, gpu: OccupancyWindow): ParityWindow {
  const bound = parityBound(cpu.total);
  const { worstSlot, worstRatio, streamsOutsideBound } = streamDifferences(cpu.perSlot, gpu.perSlot);
  return { start: cpu.start, frames: cpu.frames, cpu: cpu.total, gpu: gpu.total, bound,
    pass: Math.abs(cpu.total - gpu.total) <= bound, streamsOutsideBound,
    worstStream: worstSlot < 0 ? null : { slot: worstSlot, cpu: cpu.perSlot[worstSlot], gpu: gpu.perSlot[worstSlot],
      bound: parityBound(cpu.perSlot[worstSlot]), withinBound: worstRatio <= 1 } };
}

/**
 * Streams outside their bound, and the one furthest outside it. Streams are ranked by difference
 * relative to their own bound, so a small stream outside its 5-particle floor is not hidden by a
 * larger absolute difference inside a wide bound.
 */
function streamDifferences(cpu: readonly number[], gpu: readonly number[]) {
  let worstSlot = -1, worstRatio = 0, streamsOutsideBound = 0;
  for (let slot = 0; slot < MAX_STREAMS; slot++) {
    const ratio = Math.abs(cpu[slot] - gpu[slot]) / parityBound(cpu[slot]);
    if (ratio > 1) streamsOutsideBound++;
    if (ratio > worstRatio) { worstRatio = ratio; worstSlot = slot; }
  }
  return { worstSlot, worstRatio, streamsOutsideBound };
}

/**
 * Occupancy parity between a trace's untimed CPU and GPU replays, decided on 2026-11-16: in every
 * aligned five-second window of a steady scenario (`dense` at any limit, `empty`), the total
 * simulation-time mean live count must differ by no more than `max(5 particles, 5% of the CPU
 * mean)`. Per-stream differences are reported, not gated: how many streams exceed the same bound,
 * and the stream furthest outside it relative to its bound. Draining and rotation phases are not
 * gated (their curves are reported), and `drained` requires zero live particles in both replays
 * throughout the measurement. A failed gate makes the performance comparison inconclusive;
 * `passed: null` means the scenario is not gated or no complete window was measured.
 */
export function occupancyParity(trace: ReplayTrace, scenario: ReplayScenario, cpu: ReplayCountSeries, gpu: ReplayCountSeries) {
  const rule = "total mean live count per aligned 5 s window within max(5 particles, 5% of the CPU mean); per-stream reported, not gated";
  if (scenario === "drained") return drainedParity(trace, cpu, gpu);
  const gpuWindows = fiveSecondWindows(trace, gpu.counts, gpu.perSlot);
  const windows = fiveSecondWindows(trace, cpu.counts, cpu.perSlot).map((window, k) => parityWindow(window, gpuWindows[k]));
  const gated = scenario === "dense" || scenario === "empty";
  return { rule: gated ? rule : `${rule}; ${scenario} phases are reported, not gated`, gated,
    // A measurement shorter than one window decides nothing.
    passed: gated && windows.length ? windows.every((window) => window.pass) : null, windows };
}
