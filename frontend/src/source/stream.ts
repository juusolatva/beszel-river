import type { Frame, FrameEvent, Stream } from "@beszel-river/shared";
import { FILAMENTS, MAX_STREAMS } from "../sim/streams";
import { clamp } from "../util/math";
import type { FrameSource } from "./source";

const EVENTS: readonly FrameEvent[] = ["snapshot", "update"];
const CHANNELS = ["width", "flow", "density", "turbulence", "pulse", "heat"] as const;

/** Reconnect delays after the connection fails for good, ms. */
const RETRY_MIN = 5_000;
const RETRY_MAX = 60_000;

export interface StreamOptions {
  url: string;
  /** Called once if the first connection fails before any frame arrives (dev falls back to the demo). */
  onUnavailable?: () => void;
  /** Called when the connection opens (true) or fails (false); closing it while hidden reports nothing. */
  onStatus?: (connected: boolean) => void;
}

/**
 * Frames from the bridge's `GET /stream`. The connection is closed while the tab is hidden; showing the
 * tab reconnects, and the snapshot event restores the full state.
 */
export class StreamSource implements FrameSource {
  private onFrame: ((frame: Frame) => void) | undefined;
  private events: EventSource | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = RETRY_MIN;
  private received = false;

  constructor(private readonly options: StreamOptions) {}

  start(onFrame: (frame: Frame) => void): void {
    this.onFrame = onFrame;
    document.addEventListener("visibilitychange", this.onVisibility);
    addEventListener("online", this.onOnline);
    if (!document.hidden) this.open();
  }

  stop(): void {
    document.removeEventListener("visibilitychange", this.onVisibility);
    removeEventListener("online", this.onOnline);
    this.close();
    this.onFrame = undefined;
  }

  private open(): void {
    if (this.events) return;
    const events = new EventSource(this.options.url);
    for (const name of EVENTS) events.addEventListener(name, this.onMessage);
    events.addEventListener("open", this.onOpen);
    events.addEventListener("error", this.onError);
    this.events = events;
  }

  private close(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.events?.close();
    this.events = undefined;
  }

  private readonly onMessage = (event: MessageEvent<string>): void => {
    const frame = parseFrame(event.data);
    if (!frame) return;
    this.received = true;
    this.retryDelay = RETRY_MIN;
    this.onFrame?.(frame);
  };

  private readonly onOpen = (): void => this.options.onStatus?.(true);

  private readonly onError = (): void => {
    // While CONNECTING the browser retries by itself (`retry: 5000`). An HTTP error such as nginx's 502
    // while the bridge restarts closes the source for good, so reconnect with backoff.
    const closed = this.events?.readyState === EventSource.CLOSED;
    if (closed && this.handOver()) return;
    this.options.onStatus?.(false);
    if (closed) this.retryLater();
  };

  /** Hands over to `onUnavailable` when the connection failed before any frame; true when it did. */
  private handOver(): boolean {
    const onUnavailable = this.options.onUnavailable;
    if (this.received || !onUnavailable) return false;
    // Handing over for good: stop listening, so showing the tab again does not reconnect alongside.
    this.stop();
    onUnavailable();
    return true;
  }

  private retryLater(): void {
    this.close();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!document.hidden) this.open();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX);
  }

  /** Back online: reconnect now instead of waiting out the backoff, which can be up to a minute. */
  private readonly onOnline = (): void => {
    if (this.events || document.hidden) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = RETRY_MIN;
    this.open();
  };

  private readonly onVisibility = (): void => {
    if (document.hidden) this.close();
    else this.open();
  };
}

/**
 * Accepts only version 1 frames; channels are clamped so a bad value cannot break the simulation,
 * `filaments` is kept only with the expected length, and streams past `MAX_STREAMS` are left out: streams
 * in a frame never drain, so no more than that many could ever be shown.
 */
export function parseFrame(data: string): Frame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isFrameShape(raw)) return null;
  const streams: Stream[] = [];
  for (const s of raw.streams) {
    if (streams.length === MAX_STREAMS) break;
    const stream = parseStream(s);
    if (stream) streams.push(stream);
  }
  return { v: 1, t: raw.t, streams };
}

/** One stream entry with its channels clamped, or null without a string `id`. */
function parseStream(s: unknown): Stream | null {
  if (!isObject(s) || typeof s.id !== "string") return null;
  const stream: Stream = { id: s.id, alive: s.alive === true, width: 0.5, flow: 0, density: 0, turbulence: 0, pulse: 0, heat: 0.5 };
  for (const channel of CHANNELS) {
    const value = s[channel];
    if (isFiniteNumber(value)) stream[channel] = clamp(value, 0, 1);
  }
  const filaments = parseFilaments(s.filaments);
  if (filaments) stream.filaments = filaments;
  return stream;
}

/** `FILAMENTS` finite numbers, clamped; undefined for anything else. */
function parseFilaments(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length !== FILAMENTS) return undefined;
  return value.every(isFiniteNumber) ? value.map((f) => clamp(f, 0, 1)) : undefined;
}

/** A version 1 frame's envelope; its streams are checked one by one. */
function isFrameShape(value: unknown): value is { v: 1; t: number; streams: unknown[] } {
  return isObject(value) && value.v === 1 && typeof value.t === "number" && Array.isArray(value.streams);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
