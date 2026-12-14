import { GPU_STATE_STRIDE_BYTES } from "./gpu-layout";
import { MAX_STREAMS } from "./streams";

/**
 * Startup check for silent driver faults in the GPU simulation's integer work (GPU production proposal,
 * decision 1). Before the river starts, the production shaders run two steps on a known state that covers
 * every slot of the pool, and one readback compares what only exact arithmetic decides: which slots are
 * alive, their stream, generation and birth counter, and their age. That exercises transform feedback in
 * both directions with linear ageing, the `R32UI` flag and prefix passes at full scan width, spawn ranks
 * split between two streams and capped by the limit, and deaths by age. Positions and the random parts of
 * a birth go through `cos()` and `log()`, whose precision differs between drivers, so they are not
 * compared: the check catches gross faults, not drift in motion.
 */

const WORDS = GPU_STATE_STRIDE_BYTES / 4;
/** The fixture's step: exact in Float32, and within what `effectiveGpuStep` accepts. */
export const CHECK_DT = 1 / 16;
/** Lifetime of every preloaded particle, s; ages near it are exact sums of `CHECK_DT` halves. */
const LIFE = 2;
const OLD_AGE = 1;
/** Stream slot and generation of the preloaded live particles, which no command mentions. */
const OLD_STREAM = 1;
const OLD_GENERATION = 2;
/** Births per slot so far, in identity.w, for preloaded particles and free slots. */
const OLD_BIRTHS = 3;
const FREE_BIRTHS = 5;
/** The two streams that request births, and the generation their commands carry. */
const BIRTH_STREAMS = [3, 9] as const;
const GENERATION = 7;
/** Free slots the limit leaves unborn, the highest ranks, so the room computation matters. */
const UNBORN = 5;
/** Requests beyond the room, which the limit must turn away. */
const EXTRA_REQUESTS = 3;

/** What a slot starts as: free, alive throughout, or dying by age in the first or the second step. */
type Kind = "free" | "live" | "diesFirst" | "diesSecond";

function kindOf(slot: number): Kind {
  // Free slots in every row of the scan; deaths at other periods, so every combination of neighbours occurs.
  if (slot % 7 === 3) return "free";
  if (slot % 11 === 5) return "diesFirst";
  if (slot % 13 === 8) return "diesSecond";
  return "live";
}

/** What `GpuParticles.runCheckSteps` runs: the known state, and the commands and limit for the first step. */
export interface GpuSelfCheckInput {
  /** One interleaved state record per slot (`gpu-layout.ts`). */
  readonly state: ArrayBuffer;
  /** Birth requests for the first step, laid out as `GpuLifecycle.commands`. */
  readonly commands: Uint32Array;
  readonly limit: number;
  /** Length of both steps, s. */
  readonly dt: number;
}

/** The check's input and the identities and ages to expect after both steps. */
export interface GpuSelfCheck extends GpuSelfCheckInput {
  readonly capacity: number;
  /** Per slot after both steps: identity (stream, generation, alive, births), four words each. */
  readonly identities: Uint32Array;
  /** Per slot after both steps: age, s. */
  readonly ages: Float32Array;
}

/** The arrays a slot's initial record and expected outcome are written to. */
interface Fixture {
  readonly f: Float32Array;
  readonly u: Uint32Array;
  readonly identities: Uint32Array;
  readonly ages: Float32Array;
}

/** Starting age of a preloaded particle: far from its lifetime, or close enough to die in step one or two. */
const START_AGE: Readonly<Record<Exclude<Kind, "free">, number>> = {
  live: OLD_AGE,
  diesFirst: LIFE - CHECK_DT / 2,
  diesSecond: LIFE - CHECK_DT * 1.5,
};

function countFree(capacity: number): number {
  let free = 0;
  for (let i = 0; i < capacity; i++) if (kindOf(i) === "free") free++;
  return free;
}

/** Commands for `requests` births, the first `split` in the first birth stream, with cumulative rank ranges. */
function birthCommands(requests: number, split: number): Uint32Array {
  const counts = new Map<number, number>([[BIRTH_STREAMS[0], split], [BIRTH_STREAMS[1], requests - split]]);
  const commands = new Uint32Array(MAX_STREAMS * 4);
  for (let slot = 0, total = 0; slot < MAX_STREAMS; slot++) {
    const count = counts.get(slot);
    commands.set(count === undefined ? [0, 0, total, total] : [GENERATION, 1, total, total + count], slot * 4);
    total += count ?? 0;
  }
  return commands;
}

/** The stream a free slot of spawn rank `rank` is born into, or null when the limit leaves it unborn. */
function birthStream(rank: number, births: number, split: number): number | null {
  if (rank >= births) return null;
  return rank < split ? BIRTH_STREAMS[0] : BIRTH_STREAMS[1];
}

function writeFreeSlot(x: Fixture, i: number, stream: number | null): void {
  x.u.set([0, 0, 0, FREE_BIRTHS], i * WORDS + 12);
  x.identities.set(stream === null ? [0, 0, 0, FREE_BIRTHS] : [stream, GENERATION, 1, FREE_BIRTHS + 1], i * 4);
  x.ages[i] = stream === null ? 0 : 2 * CHECK_DT;
}

function writePreloadedSlot(x: Fixture, i: number, kind: Exclude<Kind, "free">): void {
  const o = i * WORDS, survives = kind === "live";
  x.f.set([START_AGE[kind], LIFE, 0, 1], o + 4);
  x.u.set([OLD_STREAM, OLD_GENERATION, 1, OLD_BIRTHS], o + 12);
  x.identities.set([OLD_STREAM, OLD_GENERATION, survives ? 1 : 0, OLD_BIRTHS], i * 4);
  // A dying particle stores the age that killed it and keeps it once dead.
  x.ages[i] = survives ? OLD_AGE + 2 * CHECK_DT : LIFE + CHECK_DT / 2;
}

/** Builds the check for a pool of `capacity` slots. */
export function buildGpuSelfCheck(capacity: number): GpuSelfCheck {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new Error("Invalid GPU capacity");
  const state = new ArrayBuffer(capacity * GPU_STATE_STRIDE_BYTES);
  const x: Fixture = {
    f: new Float32Array(state),
    u: new Uint32Array(state),
    identities: new Uint32Array(capacity * 4),
    ages: new Float32Array(capacity),
  };
  // Live before the step is every slot that is not free, including the ones dying in it: a slot that dies
  // during a step was active in its scan, so it is not free until the next one.
  const free = countFree(capacity);
  const births = Math.max(0, free - UNBORN);
  const limit = capacity - free + births;
  const requests = births + EXTRA_REQUESTS;
  const split = Math.floor(requests / 2);
  let rank = 0;
  for (let i = 0; i < capacity; i++) {
    const o = i * WORDS, kind = kindOf(i);
    // Inside the bounds at aspect 1; zero stream data gives no motion, so nothing leaves them.
    x.f.set([0.5, 0.5, 0, 0], o);
    x.f[o + 8] = 1;
    if (kind === "free") writeFreeSlot(x, i, birthStream(rank++, births, split));
    else writePreloadedSlot(x, i, kind);
  }
  const { identities, ages } = x;
  return { capacity, state, commands: birthCommands(requests, split), limit, dt: CHECK_DT, identities, ages };
}

/** The first slot whose identity or age differs from the check's expectation, described, or null. */
export function verifyGpuSelfCheck(check: GpuSelfCheck, result: ArrayBuffer): string | null {
  if (result.byteLength !== check.state.byteLength) return `read ${result.byteLength} bytes, expected ${check.state.byteLength}`;
  const f = new Float32Array(result), u = new Uint32Array(result);
  for (let i = 0; i < check.capacity; i++) {
    const o = i * WORDS, e = i * 4;
    for (let j = 0; j < 4; j++) {
      if (u[o + 12 + j] !== check.identities[e + j]) {
        return `slot ${i} identity ${Array.from(u.subarray(o + 12, o + 16)).join(",")}, expected ${Array.from(check.identities.subarray(e, e + 4)).join(",")}`;
      }
    }
    // Object.is also tells NaN apart; every expected age is exact in Float32.
    if (!Object.is(f[o + 4], check.ages[i])) return `slot ${i} age ${f[o + 4]}, expected ${check.ages[i]}`;
  }
  return null;
}

/** What the startup check needs from `GpuParticles`. */
export interface GpuSelfCheckTarget {
  readonly capacity: number;
  runCheckSteps(check: GpuSelfCheckInput, out: ArrayBuffer): void;
}

/** Runs the check on a simulation before its first step; throws describing the first mismatch. */
export function runGpuSelfCheck(particles: GpuSelfCheckTarget): void {
  const check = buildGpuSelfCheck(particles.capacity);
  const out = new ArrayBuffer(check.state.byteLength);
  particles.runCheckSteps(check, out);
  const mismatch = verifyGpuSelfCheck(check, out);
  if (mismatch) throw new Error(`GPU self-check failed: ${mismatch}`);
}
