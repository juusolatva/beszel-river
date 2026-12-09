import { LOOK } from "../src/config";
import { Renderer } from "../src/render/renderer";
import { ParticleBudget } from "../src/sim/budget";
import { createSubmissionCounter } from "./fixtures/gpu-gl";
import { GpuTimer } from "./fixtures/gpu-timer";
import { REPLAY_LIMITS, type ReplayLimit } from "./fixtures/run-sequence";
import { BudgetSchedule, compareGpuStates, occupancyParity, CpuReplay, CPU_REFERENCE, effectiveDecisions, fiveSecondWindows, GpuReplay, readGpuState,
  REPLAY_CAPACITY, REPLAY_SCENARIOS, REPLAY_SEED, ReplayTrace, replayableStep, replayIds, replayFrameIndex, ScheduleCursor, validateCpuTrace,
  validateGpuTrace, type RecordedSchedule, type ReplayScenario, type ReplayStep } from "./fixtures/gpu-replay";

interface BenchmarkOptions {
  backend?: "cpu" | "gpu";
  scenario?: ReplayScenario;
  limit?: ReplayLimit;
  warmupSeconds?: number;
  /**
   * Simulated seconds that must have passed before measuring starts, besides `warmupSeconds` of wall
   * time: callbacks longer than `LOOK.maxDt` fall behind wall time, so a schedule replay on a slow
   * device would otherwise measure before its changes have played out (default 0).
   */
  settleSeconds?: number;
  measureSeconds?: number;
  traceCapacity?: number;
  motion?: number;
  refreshHz: number;
  conditions: string;
  /** Also replay the trace through the other backend, untimed (default true). */
  crossValidate?: boolean;
  /**
   * "adaptive" records a CPU adaptive discovery: the unmodified `ParticleBudget` sets the limit from
   * the exact CPU live count, callback work and intervals. CPU only; not a paired performance result.
   */
  budget?: "fixed" | "adaptive";
  /** Replay a discovery's schedule at its simulation times with no budget (CPU-schedule replay), on either backend. */
  schedule?: RecordedSchedule;
  /** Room for decisions an adaptive discovery records (default 1024). */
  scheduleCapacity?: number;
  /** GPU execution time from EXT_disjoint_timer_query_webgl2 where supported (default true); false discloses an opt-out. */
  gpuTiming?: boolean;
}

/**
 * The slots the CPU path steps and draws per callback: every slot through `ParticleSystem.drawCount`, dead
 * ones included, so an emptying pool still visits the holes below its highest live particle and an empty
 * one visits none. `summedParticleDrawCapacity` holds the measured total.
 */
const CPU_SLOTS = "drawCount (highest live slot + 1)";
/**
 * The slots the GPU path steps and draws per callback: every slot below `GpuParticles.activeSlots`, which
 * falls to the limit (or to zero without births) a drain deadline after it drops. Before 2026-11-25 this
 * was always the full capacity.
 */
const GPU_SLOTS = "activeSlots (horizon: at most capacity)";
/** Wall seconds past the warmup after which a run that has not simulated `settleSeconds` fails. */
const SETTLE_TIMEOUT = 300;
const BUDGET_LABELS = { fixed: "fixed limit", adaptive: "CPU adaptive discovery (not a paired performance result)", schedule: "CPU-schedule replay" };

const usedCanvases = new WeakSet<HTMLCanvasElement>();

/** Options with their defaults, and how the run's limit is set. */
interface BenchmarkConfig {
  backend: "cpu" | "gpu";
  scenario: ReplayScenario;
  motion: number;
  limit: number;
  warmupSeconds: number;
  measureSeconds: number;
  settleSeconds: number;
  traceCapacity: number;
  refreshHz: number;
  conditions: string;
  crossValidate: boolean;
  gpuTiming: boolean;
  budget: "fixed" | "adaptive";
  schedule: RecordedSchedule | undefined;
  scheduleCapacity: number;
  /** Where the limit comes from: the fixed `limit`, an adaptive discovery, or a replayed schedule. */
  mode: "fixed" | "adaptive" | "schedule";
}

function withDefaults(options: BenchmarkOptions): BenchmarkConfig {
  const { backend = "cpu", schedule, budget = "fixed", scheduleCapacity = 1024, refreshHz, conditions, crossValidate = true, gpuTiming = true } = options;
  const { scenario = schedule?.scenario ?? "dense", motion = schedule?.motion ?? 1, limit = 10000 } = options;
  const { warmupSeconds = scenario === "drained" ? 60 : 30, measureSeconds = 60, traceCapacity = 120000, settleSeconds = 0 } = options;
  return { backend, scenario, motion, limit, warmupSeconds, measureSeconds, settleSeconds, traceCapacity, refreshHz, conditions, crossValidate, gpuTiming,
    budget, schedule, scheduleCapacity, mode: schedule ? "schedule" : budget };
}

/** A saved schedule arrives as JSON: null or a non-object must not quietly become a fixed-limit run. */
function isRecordedSchedule(schedule: unknown): boolean {
  if (typeof schedule !== "object" || schedule === null) return false;
  const { decisions, runId } = schedule as Partial<RecordedSchedule>;
  return Array.isArray(decisions) && typeof runId === "string";
}

const isFiniteAtLeast = (value: number, min: number) => Number.isFinite(value) && value >= min;

/** Option rules in the order they are checked; the first one broken names the error. */
const OPTION_RULES: readonly [broken: (config: BenchmarkConfig, options: BenchmarkOptions) => boolean, message: string][] = [
  [(c) => c.backend !== "cpu" && c.backend !== "gpu", "Backend must be cpu or gpu"],
  [(c) => c.budget !== "fixed" && c.budget !== "adaptive", "Budget must be fixed or adaptive"],
  // GPU runs leave `countingLive` off and replay a CPU schedule, so readbacks never enter the timing.
  [(c) => c.budget === "adaptive" && c.backend !== "cpu", "Adaptive discovery runs on the CPU only; replay its schedule on the GPU"],
  [(_c, o) => o.schedule !== undefined && !isRecordedSchedule(o.schedule), "A schedule must be a recorded discovery schedule"],
  [(c) => !REPLAY_SCENARIOS.includes(c.scenario), `Scenario must be one of ${REPLAY_SCENARIOS.join(", ")}`],
  [(c, o) => c.budget === "adaptive" && o.limit !== undefined, "Adaptive discovery starts from the full pool; omit limit"],
  [(c) => !!c.schedule && c.budget === "adaptive", "A schedule replay recalculates no budget"],
  [(c, o) => !!c.schedule && o.limit !== undefined, "A schedule replay takes its limits from the schedule"],
  [(c) => !!c.schedule && (c.scenario !== c.schedule.scenario || c.motion !== c.schedule.motion), "Replay a schedule on the scenario and motion it was discovered with"],
  [(c) => !Number.isInteger(c.scheduleCapacity) || c.scheduleCapacity <= 0, "Schedule capacity must be a positive integer"],
  [(c) => !(c.refreshHz > 0) || !Number.isFinite(c.refreshHz) || !c.conditions.trim(), "Record refresh rate and power/thermal/load conditions"],
  [(c) => !isFiniteAtLeast(c.warmupSeconds, 0) || !Number.isFinite(c.measureSeconds) || c.measureSeconds <= 0, "Invalid measurement duration"],
  [(c) => !isFiniteAtLeast(c.settleSeconds, 0), "Invalid settle time"],
  [(c) => !Number.isInteger(c.traceCapacity) || c.traceCapacity <= 0, "Trace capacity must be a positive integer"],
  [(c) => !(REPLAY_LIMITS as readonly number[]).includes(c.limit) || !(c.motion >= 0 && c.motion <= 1), "Invalid replay limit or motion"],
];

function checkedConfig(options: BenchmarkOptions): BenchmarkConfig {
  const config = withDefaults(options);
  for (const [broken, message] of OPTION_RULES) if (broken(config, options)) throw new Error(message);
  return config;
}

function distribution(values: Float64Array, length: number) {
  if (!length) throw new Error("No measured callbacks");
  const sorted = values.slice(0, length).sort();
  return { median: sorted[Math.floor(length * 0.5)], p95: sorted[Math.floor(length * 0.95)], p99: sorted[Math.floor(length * 0.99)] };
}

/**
 * GPU execution time per timed callback, split into simulation and rendering. Samples are a subset
 * of the measured callbacks with a positive step (zero-dt callbacks submit no GPU work): ring-full skips, disjoint discards and results lost at the end are counted.
 */
function gpuTimeSummary(timer: GpuTimer, measuredSteps: number) {
  const { samples } = timer;
  const total = new Float64Array(samples);
  for (let k = 0; k < samples; k++) total[k] = timer.simulationMs[k] + timer.renderMs[k];
  return {
    source: "EXT_disjoint_timer_query_webgl2 TIME_ELAPSED_EXT",
    covers: "simulation: uploads, flag and prefix-scan passes, transform feedback over both state buffers' full capacity; render: instance upload or full-capacity draw, trail passes, present",
    measuredSteps, samples, skippedRingFull: timer.skipped, discardedDisjoint: timer.discarded, lostAtEnd: timer.inFlight,
    simulationMs: samples ? distribution(timer.simulationMs, samples) : null,
    renderMs: samples ? distribution(timer.renderMs, samples) : null,
    totalMs: samples ? distribution(total, samples) : null,
    callbacks: timer.callback.slice(0, samples),
  };
}

/**
 * Run the untimed GPU validation replay, or say why the GPU could not provide one. GL errors raised
 * during it belong to it, not to the timed run, whose errors are checked before validation.
 */
function gpuValidation(gl: WebGL2RenderingContext, trace: ReplayTrace) {
  try {
    const result = validateGpuTrace(gl, trace);
    const error = gl.getError();
    if (error !== gl.NO_ERROR) throw new Error(`WebGL error ${error} during GPU validation`);
    return result;
  } catch (error) {
    return { unavailable: String(error) };
  }
}

/** The benchmark page's canvas, if no benchmark has used it since the page loaded. */
function freshCanvas(): HTMLCanvasElement {
  const canvas = document.querySelector<HTMLCanvasElement>("#river");
  if (!canvas) throw new Error("WebGL2 unavailable");
  if (usedCanvases.has(canvas)) throw new Error("Reload the benchmark page before each run to reset GL resources");
  return canvas;
}

const CONTEXT_OPTIONS: WebGLContextAttributes = { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" };

/** The benchmark canvas's context, from a page that has not run a benchmark since it loaded. */
function openCanvas(): { canvas: HTMLCanvasElement; gl: WebGL2RenderingContext } {
  const canvas = freshCanvas();
  const gl = canvas.getContext("webgl2", CONTEXT_OPTIONS);
  if (!gl) throw new Error("WebGL2 unavailable");
  if (document.hidden) throw new Error("Benchmark must start in a visible tab");
  usedCanvases.add(canvas);
  return { canvas, gl };
}

/** The timed backend, set up completely before timing; the GPU's failure fails the run, with no fallback. */
function createBackend(gl: WebGL2RenderingContext, renderer: Renderer, config: BenchmarkConfig): { cpu: CpuReplay | null; gpu: GpuReplay | null } {
  if (config.backend === "cpu") {
    const cpu = new CpuReplay(config.motion);
    // As the page does before its first frame, so no measured callback links the particle program.
    renderer.prepareParticles();
    return { cpu, gpu: null };
  }
  let gpu: GpuReplay | null = null;
  try {
    gpu = new GpuReplay(gl, config.motion);
    // All drawer setup happens here, so its shader fails before timing and no measured callback sets anything up.
    gpu.drawer.prepare();
    return { cpu: null, gpu };
  } catch (error) {
    gpu?.dispose();
    // Unsupported limits, failed allocation or a shader that does not compile: no fallback.
    throw new Error(`GPU backend failed: ${String(error)}: run invalid`);
  }
}

/** Per measured callback, in milliseconds. */
interface CallbackSamples { work: Float64Array; simulation: Float64Array; submission: Float64Array; intervals: Float64Array }

/** Where the limit comes from and the run's recordings, allocated before any GL resource. */
interface RunPlan {
  config: BenchmarkConfig;
  trace: ReplayTrace;
  cursor: ScheduleCursor | null;
  budget: ParticleBudget | null;
  discovered: BudgetSchedule | null;
  samples: CallbackSamples;
}

function planRun(config: BenchmarkConfig): RunPlan {
  // Checked and preallocated first, so a malformed saved schedule fails before the page or any GPU resource is used.
  const cursor = config.schedule ? new ScheduleCursor(BudgetSchedule.from(config.schedule.decisions)) : null;
  // Everything that needs no GL is allocated before any GL resource, so a failure here leaks none.
  const trace = new ReplayTrace(config.traceCapacity);
  const budget = config.mode === "adaptive" ? new ParticleBudget(REPLAY_CAPACITY, false) : null;
  const discovered = budget ? new BudgetSchedule(config.scheduleCapacity) : null;
  if (budget) discovered!.record(0, budget.limit, budget.intensityScale);
  const length = config.traceCapacity;
  const samples = { work: new Float64Array(length), simulation: new Float64Array(length), submission: new Float64Array(length), intervals: new Float64Array(length) };
  return { config, trace, cursor, budget, discovered, samples };
}

type SubmissionCounters = ReturnType<typeof createSubmissionCounter>["counters"];

/** What a timed run drives: the plan, the canvas and the backend's GL objects. */
interface TimedRunSetup extends RunPlan {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  counters: SubmissionCounters;
  renderer: Renderer;
  cpu: CpuReplay | null;
  gpu: GpuReplay | null;
  gpuTimer: GpuTimer | null;
}

/**
 * The timed callbacks' state. `callback` does everything one animation callback times, in the order
 * the harness has always timed it; allocations all happen in the constructor.
 */
class TimedRun {
  measured = 0;
  measuredSteps = 0;
  missedPeriods = 0;
  totalUploads = 0;
  totalTextureUploads = 0;
  totalDraws = 0;
  totalDrawCapacity = 0;
  width = 0;
  height = 0;
  targetFormat = "unknown";
  /** Whether the callback in progress is measured; `finish` records its work. */
  private measuring = false;
  private readonly drained: boolean;
  // The spans of the step in progress, in milliseconds, and the budget's work input in seconds.
  private simulationMs = 0;
  private submissionMs = 0;
  private workSeconds = 0;
  // In force for the next step; a budget change made after a callback's render applies to the following one, as in main.ts.
  private stepLimit: number;
  private stepIntensity: number;
  // Simulation time at the start of the next step, the sum of the trace's effective steps: it picks
  // the scenario's frame and the schedule's decision, so slow, clamped callbacks shift neither.
  private simulationTime = 0;
  // Wall seconds at which measuring started, once both the warmup and the settle time have passed.
  private measureFrom: number | undefined;
  private settleWait = false;
  private last: number | undefined;
  private start: number | undefined;
  /** The trace row being appended, reused by every callback. */
  private readonly input: ReplayStep;

  constructor(private readonly run: TimedRunSetup) {
    const { cursor, budget, config: { motion } } = run;
    this.stepLimit = cursor ? cursor.limit : budget ? budget.limit : run.config.limit;
    this.stepIntensity = cursor ? cursor.intensity : budget ? budget.intensityScale : 1;
    this.input = { interval: 0, frame: 0, width: 0, height: 0, pixelRatio: 1, motion, offline: false, limit: 0, intensity: 1, measured: false };
    this.drained = run.config.scenario === "drained";
  }

  /** One timed callback, up to the request for the next one; false once the measurement is complete. */
  callback(now: number): boolean {
    this.start ??= now;
    const seconds = (now - this.start) / 1000;
    this.advanceWindow(seconds);
    if (this.measureFrom !== undefined && seconds >= this.measureFrom + this.run.config.measureSeconds) return false;
    const interval = this.last === undefined ? 0 : (now - this.last) / 1000;
    this.last = now;
    const pixelRatio = this.resize();
    this.measuring = this.measureFrom !== undefined;
    const i = this.appendStep(interval, pixelRatio);
    this.timeStep(i, interval, pixelRatio);
    return true;
  }

  /** Records the callback's work once the next callback has been requested, as it always has been. */
  finish(begin: number): void {
    if (this.measuring) this.run.samples.work[this.measured - 1] = performance.now() - begin;
  }

  /** Starts measuring once the warmup and settle time have passed; fails a run that never settles. */
  private advanceWindow(seconds: number): void {
    const { warmupSeconds, settleSeconds } = this.run.config;
    if (this.measureFrom !== undefined || seconds < warmupSeconds) return;
    // Without a settle wait the window starts at the warmup's end, exactly as before settling existed.
    if (this.simulationTime >= settleSeconds) this.measureFrom = this.settleWait ? seconds : warmupSeconds;
    else if (seconds >= warmupSeconds + SETTLE_TIMEOUT) throw new Error(`Simulation reached only ${this.simulationTime.toFixed(1)} of ${settleSeconds} s to settle: run invalid`);
    else this.settleWait = true;
  }

  /** Follows the canvas size; layout reads and resize work belong to callback work. */
  private resize(): number {
    const { canvas } = this.run;
    const pixelRatio = Math.min(devicePixelRatio || 1, LOOK.devicePixelRatioCap);
    const nextWidth = Math.max(1, Math.round(canvas.clientWidth * pixelRatio));
    const nextHeight = Math.max(1, Math.round(canvas.clientHeight * pixelRatio));
    if (nextWidth !== this.width || nextHeight !== this.height) this.setSize(nextWidth, nextHeight);
    return pixelRatio;
  }

  private setSize(width: number, height: number): void {
    const { canvas, gl, renderer, counters } = this.run;
    this.width = canvas.width = width;
    this.height = canvas.height = height;
    renderer.resize(width, height);
    if (!counters.lastFramebuffer) throw new Error("No render framebuffer: run invalid");
    gl.bindFramebuffer(gl.FRAMEBUFFER, counters.lastFramebuffer);
    this.targetFormat = gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE) === gl.FLOAT ? "RGBA16F" : "RGBA8";
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Appends this callback's inputs to the trace; returns its index. */
  private appendStep(interval: number, pixelRatio: number): number {
    const { cursor, trace, config } = this.run;
    if (cursor) {
      cursor.advance(this.simulationTime);
      this.stepLimit = cursor.limit;
      this.stepIntensity = cursor.intensity;
    }
    const input = this.input;
    input.interval = interval;
    input.frame = replayFrameIndex(config.scenario, this.simulationTime);
    input.width = this.width;
    input.height = this.height;
    input.pixelRatio = pixelRatio;
    input.limit = this.stepLimit;
    input.intensity = this.stepIntensity;
    input.measured = this.measuring;
    trace.append(input);
    const i = trace.length - 1;
    // Both backends must be able to replay every trace; the GPU rejects tiny positive steps.
    if (!replayableStep(trace.dt[i])) {
      trace.valid = false;
      throw new Error("Callback interval below 1/256 s: run invalid (GPU step contract)");
    }
    return i;
  }

  /** Simulates and renders step `i`, timing both spans, then lets the budget see them. */
  private timeStep(i: number, interval: number, pixelRatio: number): void {
    const { counters, gpuTimer } = this.run;
    const dt = this.run.trace.dt[i];
    counters.uploadedBytes = counters.textureUploadBytes = counters.drawCalls = counters.particleDrawCapacity = 0;
    // Polling and query calls belong to callback work, outside the simulation and submission spans.
    gpuTimer?.poll();
    const measuredStep = this.measuring && dt > 0;
    this.timeSpans(i, dt, pixelRatio, measuredStep && this.beginGpuTiming(i));
    if (measuredStep) this.measuredSteps++;
    this.simulationTime += dt;
    if (dt > 0) this.updateBudget(interval, this.workSeconds);
    if (this.measuring) this.record(interval);
  }

  /** Starts timing a measured step's GPU work, if timer queries are available and have room. */
  private beginGpuTiming(i: number): boolean {
    const { gpuTimer } = this.run;
    return gpuTimer !== null && gpuTimer.beginSimulation(i);
  }

  /**
   * The simulation and submission spans of step `i`, kept in `simulationMs`, `submissionMs` and `workSeconds`. With
   * `timing`, the GPU timer's query switch sits between them, so neither span (nor the budget's
   * input) includes query calls.
   */
  private timeSpans(i: number, dt: number, pixelRatio: number, timing: boolean): void {
    const simBegin = performance.now();
    this.simulate(i);
    const simEnd = performance.now();
    if (timing) this.run.gpuTimer!.beginRender();
    const renderBegin = performance.now();
    if (dt > 0) this.render(dt, pixelRatio);
    const end = performance.now();
    if (timing) this.run.gpuTimer!.endRender();
    this.simulationMs = simEnd - simBegin;
    this.submissionMs = end - renderBegin;
    // Summed in this order since the harness began, so the budget sees bit-identical input.
    this.workSeconds = (simEnd - simBegin + end - renderBegin) / 1000;
  }

  private simulate(i: number): void {
    const { cpu, gpu, trace } = this.run;
    if (!cpu) {
      gpu!.step(trace, i);
      return;
    }
    if (cpu.step(trace, i) !== 0 && this.mustBeEmpty()) throw new Error("Drained measurement still has live particles: run invalid");
  }

  /** A measured `drained` step must leave no live particle. */
  private mustBeEmpty(): boolean {
    return this.drained && this.measuring;
  }

  private render(dt: number, pixelRatio: number): void {
    const { cpu, gpu, renderer } = this.run;
    if (cpu) renderer.render(cpu.particles, cpu.streams.chroma, pixelRatio, dt, this.width / this.height);
    else renderer.renderGpu(gpu!.drawer, dt, this.width / this.height, pixelRatio, gpu!.particles.globalHue, gpu!.intensity);
  }

  /** Only exact CPU counts reach the budget; it sees simulation and render submission, as in main.ts. */
  private updateBudget(interval: number, workSeconds: number): void {
    const { budget, cpu, discovered } = this.run;
    if (!budget?.update(interval, cpu!.particles.count, workSeconds)) return;
    this.stepLimit = budget.limit;
    this.stepIntensity = budget.intensityScale;
    discovered!.record(this.simulationTime, this.stepLimit, this.stepIntensity);
  }

  private record(interval: number): void {
    const { counters, config, samples } = this.run;
    samples.simulation[this.measured] = this.simulationMs;
    samples.submission[this.measured] = this.submissionMs;
    samples.intervals[this.measured++] = interval * 1000;
    this.missedPeriods += Math.max(0, Math.round(interval * config.refreshHz) - 1);
    this.totalUploads += counters.uploadedBytes;
    this.totalTextureUploads += counters.textureUploadBytes;
    this.totalDraws += counters.drawCalls;
    this.totalDrawCapacity += counters.particleDrawCapacity;
  }
}

/**
 * Drives `run` from animation callbacks until its measurement completes. A hidden tab or a lost
 * context fails it; a failed run's GPU resources are released by the caller.
 */
function animate(run: TimedRun, canvas: HTMLCanvasElement): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let raf = 0, stopped = false;
    const cleanup = () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", visibility);
      canvas.removeEventListener("webglcontextlost", lost);
      stopped = true;
    };
    const fail = (message: string) => { cleanup(); reject(new Error(message)); };
    const visibility = () => { if (document.hidden) fail("Hidden tab: run invalid"); };
    const lost = () => fail("WebGL context lost: run invalid");
    document.addEventListener("visibilitychange", visibility);
    canvas.addEventListener("webglcontextlost", lost);
    const frame = (now: number) => {
      if (stopped) return;
      const begin = performance.now();
      try {
        if (!run.callback(now)) { cleanup(); resolve(); return; }
        raf = requestAnimationFrame(frame);
        run.finish(begin);
      } catch (error) { cleanup(); reject(error); }
    };
    raf = requestAnimationFrame(frame);
  });
}

/** Collects GPU timer results still in flight, untimed and before any readback; a few frames normally suffice. */
async function collectInFlight(timer: GpuTimer, gl: WebGL2RenderingContext): Promise<void> {
  for (let wait = 0; wait < 60 && timer.inFlight && !gl.isContextLost(); wait++) {
    await new Promise((resolve) => setTimeout(resolve, 16));
    timer.poll();
  }
}

/** Runs the timed callbacks, then collects GPU timer results still in flight, untimed. */
async function timeRun(run: TimedRun, setup: TimedRunSetup): Promise<void> {
  const { gl, gpu, gpuTimer } = setup;
  try {
    await animate(run, setup.canvas);
    if (gpuTimer) await collectInFlight(gpuTimer, gl);
  } catch (error) {
    gpu?.dispose();
    throw error;
  } finally {
    gpuTimer?.dispose();
  }
}

type CpuCheck = ReturnType<typeof validateCpuTrace>;
type GpuCheck = ReturnType<typeof gpuValidation>;

/** The timed CPU run's final state must equal its untimed replay's, bit for bit. */
function cpuFinalState(cpu: CpuReplay, check: CpuCheck): { matches: boolean; maxFloatDifference?: number } {
  const replayed = check.cpu;
  const matches = cpu.particles.count === replayed.particles.count
    && cpu.particles.instances.every((value, k) => Object.is(value, replayed.particles.instances[k]))
    && cpu.streams.slots.every((slot, k) => slot.id === replayed.streams.slots[k].id && slot.particles === replayed.streams.slots[k].particles);
  if (!matches) throw new Error("Final CPU replay state mismatch: occupancy invalid");
  return { matches };
}

/** The run's own GPU replay, which it cannot be validated without. */
function availableGpuCheck(check: GpuCheck | null): Exclude<GpuCheck, { unavailable: string }> {
  if (!check || "unavailable" in check) throw new Error(`GPU validation failed: ${check?.unavailable}: run invalid`);
  return check;
}

/** Whether a replay counted a live particle after any measured callback. */
function liveWhileMeasured(trace: ReplayTrace, counts: Uint32Array): boolean {
  return counts.some((n, k) => trace.measured[k] && n !== 0);
}

/** The timed GPU run's identity words must equal its untimed replay's; float differences are reported. */
function gpuFinalState(timedState: ArrayBuffer, result: GpuCheck | null, trace: ReplayTrace, scenario: ReplayScenario): { matches: boolean; maxFloatDifference?: number } {
  const check = availableGpuCheck(result);
  const compared = compareGpuStates(timedState, check.finalState);
  if (!compared.identityMatches) throw new Error("Final GPU active/slot/generation state differs from its validation replay: occupancy invalid");
  if (scenario === "drained" && liveWhileMeasured(trace, check.counts)) throw new Error("Drained measurement still has live particles: run invalid");
  return { matches: compared.identityMatches, maxFloatDifference: compared.maxFloatDifference };
}

/**
 * No performance warmup overlaps validation, and no readback happened while timing. The timed run's
 * final state is checked against an untimed replay of its own backend; the other backend replays the
 * same trace for cross-backend occupancy (`crossValidate: false` keeps only the run's own).
 */
function validateRun(setup: TimedRunSetup) {
  const { gl, gpu, cpu, trace, config } = setup;
  const timedGpuState = gpu ? readTimedState(gl, gpu) : null;
  if (gl.getError() !== gl.NO_ERROR) throw new Error("WebGL error: run invalid");
  const { cpuCheck, gpuCheck } = replayTrace(setup);
  const finalState = cpu ? cpuFinalState(cpu, cpuCheck!) : gpuFinalState(timedGpuState!, gpuCheck, trace, config.scenario);
  return { cpuCheck, gpuCheck, finalState };
}

/** Untimed replays of the trace: the run's own backend always, the other one with `crossValidate`. */
function replayTrace({ gl, cpu, gpu, trace, config }: TimedRunSetup) {
  const cpuCheck = cpu || config.crossValidate ? validateCpuTrace(trace) : null;
  const gpuCheck = gpu || config.crossValidate ? gpuValidation(gl, trace) : null;
  if (gl.isContextLost()) throw new Error("WebGL context lost during validation: run invalid");
  return { cpuCheck, gpuCheck };
}

/** The timed GPU run's final state, read back after timing; the GPU replay is released either way. */
function readTimedState(gl: WebGL2RenderingContext, gpu: GpuReplay): ArrayBuffer {
  const state = new ArrayBuffer(REPLAY_CAPACITY * 64);
  try {
    readGpuState(gl, gpu.particles, state);
  } finally {
    gpu.dispose();
  }
  return state;
}

/** Occupancy of one validation replay as the result reports it. */
function occupancyReport(trace: ReplayTrace, check: { counts: Uint32Array; perSlot: Uint32Array; perSlotIdentity: Uint16Array; occupancy: CpuCheck["occupancy"] }) {
  return {
    occupancy: check.occupancy, counts: check.counts, perSlot: check.perSlot, perSlotIdentity: check.perSlotIdentity,
    windows: fiveSecondWindows(trace, check.counts, check.perSlot),
  };
}

/** The decided cross-backend gate, or why this run has none; a failure makes its performance comparison inconclusive. */
function parityReport(trace: ReplayTrace, scenario: ReplayScenario, cpuCheck: CpuCheck | null, gpuCheck: GpuCheck | null) {
  if (!cpuCheck || !gpuCheck) return { unavailable: "crossValidate: false" };
  if ("unavailable" in gpuCheck) return { unavailable: `GPU replay unavailable: ${gpuCheck.unavailable}` };
  return occupancyParity(trace, scenario, cpuCheck, gpuCheck);
}

function validationReport(setup: TimedRunSetup, { cpuCheck, gpuCheck, finalState }: ReturnType<typeof validateRun>) {
  const { trace, config } = setup;
  const unavailable = { unavailable: "crossValidate: false" };
  return { source: `untimed ${config.backend.toUpperCase()} replay of this trace`, finalStateMatches: finalState.matches,
    finalStateMaxFloatDifference: finalState.maxFloatDifference, ids: replayIds,
    cpu: cpuCheck === null ? unavailable : occupancyReport(trace, cpuCheck),
    gpu: gpuCheck === null ? unavailable : "unavailable" in gpuCheck ? gpuCheck : occupancyReport(trace, gpuCheck),
    /** The decided cross-backend gate; a failure makes this run's performance comparison inconclusive. */
    parity: parityReport(trace, config.scenario, cpuCheck, gpuCheck) };
}

function timingReport(run: TimedRun, { config, samples }: RunPlan, gpuTimer: GpuTimer | null, timer: GpuTimer | string) {
  const slots = config.backend === "gpu" ? GPU_SLOTS : CPU_SLOTS;
  const { measured } = run;
  return { callbacks: measured, callbackMs: distribution(samples.work, measured), simulationMs: distribution(samples.simulation, measured),
    submissionMs: distribution(samples.submission, measured), intervalMs: distribution(samples.intervals, measured), missedPeriods: run.missedPeriods,
    uploadedBytes: run.totalUploads, textureUploadBytes: run.totalTextureUploads, drawCalls: run.totalDraws, summedParticleDrawCapacity: run.totalDrawCapacity,
    simulatedSlotsPerPositiveStep: slots, drawCapacity: slots,
    gpuTime: gpuTimer ? gpuTimeSummary(gpuTimer, run.measuredSteps) : timer as string };
}

/**
 * Separate local harness, never imported by the public page. `backend` is fixed for the whole run:
 * a GPU failure fails the run rather than switching to the CPU, and a CPU restart is a new run.
 */
export async function runGpuBenchmark(options: BenchmarkOptions) {
  const config = checkedConfig(options);
  const plan = planRun(config);
  const { canvas, gl } = openCanvas();
  const runId = crypto.randomUUID();
  const debug = gl.getExtension("WEBGL_debug_renderer_info");
  const rendererName = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);

  // Instrument submission rather than GPU execution; method wrappers are cached on first use.
  const { gl: countedGl, counters } = createSubmissionCounter(gl);
  const renderer = new Renderer(countedGl, REPLAY_CAPACITY);
  const { cpu, gpu } = createBackend(countedGl, renderer, config);
  const timer = createTimer(gl, config, gpu);
  const gpuTimer = typeof timer === "string" ? null : timer;
  const setup: TimedRunSetup = { ...plan, canvas, gl, counters, renderer, cpu, gpu, gpuTimer };
  const run = new TimedRun(setup);
  // A failed run releases the GPU replay's resources; the page still needs a reload before the next run.
  await timeRun(run, setup);
  const validation = validationReport(setup, validateRun(setup));
  const { trace } = plan;
  return {
    runId,
    metadata: metadataReport(config, run, trace, { renderer: rendererName, gpuTiming: typeof timer === "string" ? timer : "enabled" }),
    timing: timingReport(run, plan, gpuTimer, timer),
    validation,
    trace,
    /** Limit and intensity changes this run applied, per callback; validation replayed exactly these. */
    decisions: effectiveDecisions(trace),
    ...scheduleReport(plan, runId),
    acceptance: "Correctness harness: timing from one backend, exact occupancy from untimed replays of the same trace through both. Paired target-device runs and the parity decision are Task 6.",
  };
}

/** GPU timer queries on the raw context, so they never count as submitted uploads or draws; or why there are none. */
function createTimer(gl: WebGL2RenderingContext, config: BenchmarkConfig, gpu: GpuReplay | null): GpuTimer | string {
  try {
    return GpuTimer.create(gl, config.gpuTiming, config.traceCapacity);
  } catch (error) {
    gpu?.dispose();
    throw new Error(`GPU timer queries failed: ${String(error)}: run invalid`);
  }
}

function metadataReport(config: BenchmarkConfig, run: TimedRun, trace: ReplayTrace, device: { renderer: unknown; gpuTiming: string }) {
  const { backend, scenario, motion, mode, schedule, refreshHz, conditions, warmupSeconds, measureSeconds, settleSeconds } = config;
  return { cpuReference: CPU_REFERENCE, effectiveStep: "Float32(clamp(interval, 0, LOOK.maxDt))", backend, scenario, seed: REPLAY_SEED, capacity: REPLAY_CAPACITY,
    budget: BUDGET_LABELS[mode], limit: mode === "fixed" ? config.limit : "scheduled" as const, scheduleSource: schedule?.runId,
    gpuTiming: device.gpuTiming, motion, refreshHz, conditions, userAgent: navigator.userAgent, renderer: device.renderer, targetFormat: run.targetFormat,
    width: run.width, height: run.height, pixelRatio: trace.pixelRatio[trace.length - 1], warmupSeconds, measureSeconds, settleSeconds };
}

function scheduleReport({ config, discovered, cursor }: RunPlan, runId: string) {
  const { scenario, motion, schedule } = config;
  return {
    /** An adaptive discovery's schedule, to pass back as `schedule` for CPU-schedule replays on both backends. */
    schedule: discovered ? { runId, scenario, motion, decisions: discovered.decisions() } satisfies RecordedSchedule : undefined,
    /** Of a replayed schedule: decisions this run reached; later ones lay beyond its simulated time. */
    scheduleApplied: cursor ? { applied: cursor.applied, total: schedule!.decisions.length } : undefined,
  };
}
