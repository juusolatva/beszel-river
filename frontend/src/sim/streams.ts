import type { Frame, Stream } from "@beszel-river/shared";
import { LOOK } from "../config";
import { clamp, ease, fract, hashString, lerp } from "../util/math";

/** Slot count; particles store their slot index in a byte. Extra streams are ignored. */
export const MAX_STREAMS = 32;
/** Filament count in the message format. */
export const FILAMENTS = 6;
/** Share of a fully present stream of width 0; bands and spawn shares grow from it with width. */
export const MIN_SHARE = 0.6;
/** Below this presence a removed stream spawns nothing and its slot may be released. */
export const DRAIN_PRESENCE = 0.01;
/** A removed stream's births taper smoothly to zero from this presence down to `DRAIN_PRESENCE`. */
export const DRAIN_TAPER_PRESENCE = 0.05;
/** Backend-specific proof that a draining slot has no remaining owners. */
export type StreamReleasePolicy = (slot: StreamSlot, index: number) => boolean;
const cpuCanRelease: StreamReleasePolicy = slot => slot.particles === 0;
/** Heights covered by the cached centre lines; `centerAt` falls back to the sine outside them. */
export const CENTER_MIN_Y = -0.02;
export const CENTER_MAX_Y = 1.08;
/** Samples per cached centre line; slot `i`'s line starts at `i * CENTER_SAMPLES` in `StreamSet.centers`. */
export const CENTER_SAMPLES = 64;
/** Samples per unit of height. */
export const CENTER_SCALE = (CENTER_SAMPLES - 1) / (CENTER_MAX_Y - CENTER_MIN_Y);

/** Centre of filament lane `j`, in band half-widths from the centre line. */
export function laneCenter(j: number): number {
  return (((j + 0.5) / FILAMENTS) * 2 - 1) * LOOK.filamentSpan;
}

/** One stream's eased state, layout and the motion parameters derived from them. */
export class StreamSlot {
  /** Changes on every fresh claim, including a released ID returning between GPU steps. */
  claimVersion = 0;
  used = false;
  id = "";
  /** Present in the latest frame; otherwise the stream is draining. */
  inFrame = false;
  order = 0;
  latest: Stream | null = null;

  // Eased channels.
  width = 0;
  flow = 0;
  density = 0;
  turbulence = 0;
  pulse = 0;
  heat = 0;
  /** 1 while the host reports, eases to 0 when it stops. */
  vitality = 0;
  /** 1 while in the frame, eases to 0 after removal. */
  presence = 0;
  /** Eased per-lane activity. */
  readonly filaments = new Float32Array(FILAMENTS);
  /** Share of spawns that follow the lanes: 1 with filaments, easing to 0 without. */
  filamentMix = 0;
  /** Cumulative spawn weight per lane, for `pickLane`. */
  readonly laneWeights = new Float32Array(FILAMENTS);

  // Layout, world units.
  center = 0;
  half = 0;
  centerTarget = 0;
  halfTarget = 0;
  snapLayout = false;

  hueOffset = 0;
  phase = 0;
  /** Braid swing angle, rad; advances with `braidSpeed`, slower with reduced motion. */
  braidAngle = 0;
  particles = 0;
  spawnCarry = 0;

  // Derived in `StreamSet.update`.
  speed = 0;
  turbulenceAmp = 0;
  /** Relative spawn rate; `shareWeight` is the same without the channel factors, used to normalize. */
  spawnWeight = 0;
  shareWeight = 0;
  brightness = 0;
  chroma = 0;
  streakSeconds = 0;

  /** `centers` is this slot's view into `StreamSet.centers`; standalone slots get their own. */
  constructor(private readonly centers = new Float64Array(CENTER_SAMPLES)) {}

  /** Lane index for a uniform random number `u` in [0, 1), weighted by lane activity. */
  pickLane(u: number): number {
    const target = u * this.laneWeights[FILAMENTS - 1];
    for (let j = 0; j < FILAMENTS - 1; j++) if (target < this.laneWeights[j]) return j;
    return FILAMENTS - 1;
  }

  /** Centre line of the band at height `y`; it swings sideways so neighbouring streams braid. */
  centerAt(y: number): number {
    if (y < CENTER_MIN_Y || y > CENTER_MAX_Y) {
      return this.center + this.half * LOOK.braid * Math.sin(2 * Math.PI * (y * LOOK.braidWaves + this.phase) + this.braidAngle);
    }
    const position = (y - CENTER_MIN_Y) * CENTER_SCALE;
    const i = Math.min(Math.floor(position), CENTER_SAMPLES - 2);
    return this.centers[i] + (this.centers[i + 1] - this.centers[i]) * (position - i);
  }

  /** Copies the cached centre line into caller-owned texture storage. */
  writeCenters(out: Float32Array, offset: number): void {
    for (let i = 0; i < CENTER_SAMPLES; i++) out[offset + i] = this.centers[i];
  }

  /** Rebuilds after easing/layout, replacing per-particle sine evaluations with interpolation. */
  rebuildCenters(): void {
    for (let i = 0; i < CENTER_SAMPLES; i++) {
      const y = CENTER_MIN_Y + i / CENTER_SCALE;
      this.centers[i] = this.center + this.half * LOOK.braid * Math.sin(2 * Math.PI * (y * LOOK.braidWaves + this.phase) + this.braidAngle);
    }
  }
}

export class StreamSet {
  /**
   * Every slot's cached centre line, `CENTER_SAMPLES` per slot in slot order. `ParticleSystem.step`
   * interpolates it inline: one array and no call per particle, which Firefox runs much faster.
   */
  readonly centers = new Float64Array(MAX_STREAMS * CENTER_SAMPLES);
  /** Every slot's eased chroma by slot index, for the renderer's per-stream uniform. */
  readonly chroma = new Float32Array(MAX_STREAMS);
  readonly slots: StreamSlot[] = Array.from({ length: MAX_STREAMS },
    (_, i) => new StreamSlot(this.centers.subarray(i * CENTER_SAMPLES, (i + 1) * CENTER_SAMPLES)));
  /** Scratch list for `layout`. */
  private readonly ordered: StreamSlot[] = [...this.slots];
  private readonly byId = new Map<string, StreamSlot>();
  private started = false;
  /** Latest frame awaiting slots while removed streams drain (including daily ID rotation). */
  private pending: Frame | null = null;
  /** No live connection for a while: every stream thins out and greys as if its host were down. */
  offline = false;

  constructor(private readonly motion: number, private readonly canRelease: StreamReleasePolicy = cpuCanRelease) {}

  apply(frame: Frame): void {
    this.pending = null;
    for (const slot of this.slots) slot.inFrame = false;
    frame.streams.forEach((stream, order) => {
      let slot = this.byId.get(stream.id);
      if (!slot) {
        slot = this.slots.find((s) => !s.used);
        if (!slot) {
          this.pending = frame;
          return;
        }
        this.claim(slot, stream);
      }
      slot.inFrame = true;
      slot.order = order;
      slot.latest = stream;
    });
    this.started = true;
  }

  update(dt: number, aspect: number): void {
    this.layout(aspect);
    let released = false;
    for (let index = 0; index < MAX_STREAMS; index++) {
      const slot = this.slots[index];
      if (!slot.used || !slot.latest) continue;
      this.easeChannels(slot, slot.latest, dt);
      this.easeLanes(slot, slot.latest.filaments, dt);
      this.easeLayout(slot, dt);
      this.derive(slot);
      this.chroma[index] = slot.chroma;
      slot.rebuildCenters();
      if (this.drained(slot, index)) {
        this.release(slot);
        released = true;
      }
    }
    // Retry only when capacity changes; an idle bridge need not send another frame.
    if (released && this.pending) this.apply(this.pending);
  }

  /** Whether a removed stream has faded below `DRAIN_PRESENCE` and the release policy lets its slot go. */
  private drained(slot: StreamSlot, index: number): boolean {
    return !slot.inFrame && slot.presence < DRAIN_PRESENCE && this.canRelease(slot, index);
  }

  private easeChannels(slot: StreamSlot, s: Stream, dt: number): void {
    const { tau } = LOOK;
    slot.width = ease(slot.width, s.width, tau.width, dt);
    slot.flow = ease(slot.flow, s.flow, tau.flow, dt);
    slot.density = ease(slot.density, s.density, tau.density, dt);
    slot.turbulence = ease(slot.turbulence, s.turbulence, tau.turbulence, dt);
    slot.heat = ease(slot.heat, s.heat, tau.heat, dt);
    // Reduced motion (motion < 1) softens and weakens pulse flashes and slows the braid.
    slot.pulse = ease(slot.pulse, s.pulse, s.pulse > slot.pulse ? tau.pulseRise / this.motion : tau.pulseFall, dt);
    slot.vitality = ease(slot.vitality, s.alive && !this.offline ? 1 : 0, tau.vitality, dt);
    slot.braidAngle = (slot.braidAngle + dt * LOOK.braidSpeed * this.motion) % (2 * Math.PI);
    slot.presence = ease(slot.presence, slot.inFrame ? 1 : 0, tau.presence, dt);
    slot.hueOffset = fract(slot.hueOffset + (slot.heat - 0.5) * 2 * LOOK.hueDriftMax * dt);
  }

  /** Eases lane activity towards `filaments` (or holds it without them) and rebuilds the lane weights. */
  private easeLanes(slot: StreamSlot, filaments: readonly number[] | undefined, dt: number): void {
    const { tau } = LOOK;
    slot.filamentMix = ease(slot.filamentMix, filaments ? 1 : 0, tau.filamentMix, dt);
    // Lanes near the edges get less, so the spawn profile keeps the band's soft shape.
    let laneTotal = 0;
    for (let j = 0; j < FILAMENTS; j++) {
      if (filaments) slot.filaments[j] = ease(slot.filaments[j], filaments[j], tau.filaments, dt);
      const c = laneCenter(j) / LOOK.spawnSpread;
      laneTotal += Math.exp(-0.5 * c * c) * (LOOK.filamentFloor + slot.filaments[j]);
      slot.laneWeights[j] = laneTotal;
    }
  }

  /** Moves the band towards its `layout` target; a newly claimed stream starts there. */
  private easeLayout(slot: StreamSlot, dt: number): void {
    if (slot.snapLayout) {
      slot.center = slot.centerTarget;
      slot.half = slot.halfTarget;
      slot.snapLayout = false;
    } else {
      slot.center = ease(slot.center, slot.centerTarget, LOOK.tau.layout, dt);
      slot.half = ease(slot.half, slot.halfTarget, LOOK.tau.layout, dt);
    }
  }

  /** Motion parameters from the eased channels. */
  private derive(slot: StreamSlot): void {
    const v = slot.vitality;
    slot.speed = LOOK.baseSpeed * lerp(LOOK.speedRange[0], LOOK.speedRange[1], slot.flow) * lerp(0.5, 1, v) * this.motion;
    slot.turbulenceAmp = lerp(LOOK.turbulenceRange[0], LOOK.turbulenceRange[1], slot.turbulence) * this.motion;
    slot.shareWeight = (MIN_SHARE + 0.8 * slot.width) * slot.presence;
    const pulse = slot.pulse * this.motion * this.motion;
    // A removed stream stops spawning at DRAIN_PRESENCE, so its last particles can be proven gone
    // without counting them (the GPU prototype's release rule); the taper avoids an abrupt end.
    slot.spawnWeight = slot.shareWeight * lerp(0.25, 1, slot.density) * (1 + 2 * pulse) * lerp(0.2, 1, v) * drainTaper(slot);
    slot.brightness = (1 + 1.2 * pulse) * lerp(0.3, 1, v) * lerp(0.3, 1, slot.presence);
    slot.chroma = LOOK.chroma * lerp(0.1, 1, v);
    slot.streakSeconds = lerp(LOOK.streakRange[0], LOOK.streakRange[1], slot.flow);
  }

  private claim(slot: StreamSlot, stream: Stream): void {
    slot.claimVersion++;
    slot.used = true;
    slot.id = stream.id;
    this.byId.set(stream.id, slot);
    slot.width = stream.width;
    slot.flow = stream.flow;
    slot.density = stream.density;
    slot.turbulence = stream.turbulence;
    slot.heat = stream.heat;
    slot.pulse = stream.pulse;
    slot.vitality = stream.alive ? 1 : 0;
    slot.filaments.fill(0);
    if (stream.filaments) slot.filaments.set(stream.filaments);
    slot.filamentMix = stream.filaments ? 1 : 0;
    // Streams in the first frame appear at once; later ones fade in.
    slot.presence = this.started ? 0 : 1;
    slot.snapLayout = true;
    slot.hueOffset = hashString(stream.id);
    slot.phase = hashString(`${stream.id}:phase`);
    slot.particles = 0;
    slot.spawnCarry = 0;
    // Pending frames can claim a released slot at the end of update, before the next layout pass.
    slot.rebuildCenters();
  }

  private release(slot: StreamSlot): void {
    this.byId.delete(slot.id);
    slot.used = false;
    slot.latest = null;
  }

  /**
   * Bands in frame order, widths proportional to `width`; draining streams keep their last place.
   * Runs every frame, so it sorts into the preallocated `ordered` instead of building arrays.
   */
  private layout(aspect: number): void {
    const { ordered } = this;
    let count = 0;
    let total = 0;
    for (let s = 0; s < MAX_STREAMS; s++) {
      const slot = this.slots[s];
      if (!inLayout(slot)) continue;
      let i = count++;
      for (; i > 0 && ordered[i - 1].order > slot.order; i--) ordered[i] = ordered[i - 1];
      ordered[i] = slot;
      total += bandWeight(slot);
    }
    const span = aspect * (1 - 2 * LOOK.bandMargin);
    let cumulative = 0;
    for (let i = 0; i < count; i++) {
      const slot = ordered[i];
      const w = bandWeight(slot);
      slot.centerTarget = aspect * LOOK.bandMargin + ((cumulative + w / 2) / total) * span;
      slot.halfTarget = ((w / total) * span) / 2;
      cumulative += w;
    }
  }
}

/** Whether `slot` takes part in the layout: a stream in the current frame. */
function inLayout(slot: StreamSlot): boolean {
  return slot.used && slot.inFrame && slot.latest !== null;
}

/** A band's share of the width, before normalizing. */
function bandWeight(slot: StreamSlot): number {
  return MIN_SHARE + 0.8 * (slot.latest?.width ?? 0);
}

/** 1 for streams in the frame; for removed ones a smoothstep from 1 at DRAIN_TAPER_PRESENCE to 0 at DRAIN_PRESENCE. */
function drainTaper(slot: StreamSlot): number {
  if (slot.inFrame) return 1;
  const t = clamp((slot.presence - DRAIN_PRESENCE) / (DRAIN_TAPER_PRESENCE - DRAIN_PRESENCE), 0, 1);
  return t * t * (3 - 2 * t);
}
