import { LOOK } from "../config";
import { DRAIN_PRESENCE, MAX_STREAMS, MIN_SHARE, type StreamReleasePolicy, type StreamSet, type StreamSlot } from "./streams";

/**
 * Seconds after a particle's last possible birth by which it has died: the longest life plus the
 * largest step, which also covers accumulated Float32 age error (see `GpuLifecycle.advanceTime`).
 */
export const GPU_DRAIN_SECONDS = LOOK.lifeRange[1] + Math.fround(LOOK.maxDt);

/** Supported schedule keeps accumulated Float32 age error below one birth step. */
export function effectiveGpuStep(dt: number): number {
  dt = Math.fround(dt);
  if (!isSupportedStep(dt)) throw new Error("Unsupported GPU step: expected zero or 1/256 through Float32(maxDt) seconds");
  return dt;
}

/** Zero or 1/256 through Float32(maxDt); NaN and infinities fail both comparisons. */
function isSupportedStep(dt: number): boolean {
  return dt === 0 || (dt >= 1 / 256 && dt <= Math.fround(LOOK.maxDt));
}

/** Whether `slot` may spawn this step: a stream in the frame, or one still draining in. */
function spawns(slot: StreamSlot): boolean {
  return slot.used && (slot.inFrame || slot.presence >= DRAIN_PRESENCE);
}

/** Request accounting and conservative ownership proof; never estimates live GPU counts. */
export class GpuLifecycle {
  readonly commands = new Uint32Array(MAX_STREAMS * 4);
  private readonly generations = new Uint32Array(MAX_STREAMS);
  private readonly carry = new Float64Array(MAX_STREAMS);
  private readonly lastPossibleSpawn = new Float64Array(MAX_STREAMS);
  private readonly claims = new Float64Array(MAX_STREAMS);
  private readonly ids: string[] = new Array(MAX_STREAMS).fill("");
  private time = 0;

  readonly canRelease: StreamReleasePolicy = (slot, index) =>
    this.ids[index] !== "" && this.owns(slot, index) && this.time > this.lastPossibleSpawn[index] + GPU_DRAIN_SECONDS;

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new Error("Invalid GPU capacity");
  }

  /** Advance before StreamSet.update; wall time never releases particle ownership. */
  advanceTime(dt: number): void {
    dt = effectiveGpuStep(dt);
    // At the first deadline crossing (<14.2 s since last eligible spawn), at most
    // 3636 age additions lose <=2^-21 s each. Clock additions below 2^31 lose
    // <=2^-23 s each. Their sum is <1/256, the birth step already in particle age.
    // maxDt covers the current callback, whose motion has not run at release time.
    if (this.time + dt >= 2 ** 31) throw new Error("GPU clock overflow");
    this.time += dt;
  }

  /** Consume whole requests even if GPU-local capacity later rejects them. */
  prepare(dt: number, streams: StreamSet, limit: number): void {
    if (!this.acceptsLimit(limit)) throw new Error("Invalid GPU limit");
    dt = effectiveGpuStep(dt);
    if (dt === 0) return;
    const rate = spawnRate(streams, limit);
    let total = 0;
    for (let i = 0; i < MAX_STREAMS; i++) {
      const slot = streams.slots[i];
      this.synchronizeClaim(slot, i);
      total = this.writeCommand(slot, i, total, this.requestCount(slot, i, rate, dt));
    }
  }

  /** Whether `limit` is a particle limit this pool accepts: a whole number from 0 to its capacity. */
  acceptsLimit(limit: number): boolean {
    return Number.isInteger(limit) && limit >= 0 && limit <= this.capacity;
  }

  /** Writes slot `index`'s command, its `count` requests following the `start` before it; returns the new total. */
  private writeCommand(slot: StreamSlot, index: number, start: number, count: number): number {
    const o = index * 4;
    const end = start + count;
    if (!Number.isSafeInteger(end) || end > 0xffffffff) throw new Error("GPU request overflow");
    this.commands[o] = this.generations[index];
    this.commands[o + 1] = slot.used ? 1 : 0;
    this.commands[o + 2] = start;
    this.commands[o + 3] = end;
    return end;
  }

  /** Whether this slot's claim is the one already recorded, so its generation stays. */
  private owns(slot: StreamSlot, index: number): boolean {
    return this.ids[index] === slot.id && this.claims[index] === slot.claimVersion;
  }

  private synchronizeClaim(slot: StreamSlot, index: number): void {
    if (!slot.used || this.owns(slot, index)) return;
    if (this.generations[index] === 0xffffffff) throw new Error("GPU generation overflow");
    this.generations[index]++;
    this.ids[index] = slot.id;
    this.claims[index] = slot.claimVersion;
    this.carry[index] = 0;
    this.lastPossibleSpawn[index] = this.time;
  }

  private requestCount(slot: StreamSlot, index: number, rate: number, dt: number): number {
    if (!spawns(slot)) return 0;
    this.lastPossibleSpawn[index] = this.time;
    this.carry[index] += rate * slot.spawnWeight * dt;
    const n = Math.floor(this.carry[index]);
    this.carry[index] -= n;
    return n;
  }
}

/** Requests per second per unit of spawn weight that renew `limit` particles every `turnoverSeconds`. */
function spawnRate(streams: StreamSet, limit: number): number {
  let share = 0;
  for (const s of streams.slots) if (s.used) share += s.shareWeight;
  return share > 0 ? limit / LOOK.turnoverSeconds / Math.max(share, MIN_SHARE) : 0;
}
