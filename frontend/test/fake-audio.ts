/**
 * A stand-in for the Web Audio API that records what the sound code builds: nodes and their connections,
 * every AudioParam call, start and stop times. Tests drive `currentTime` and `state` themselves. It checks
 * the engine's orchestration, not how anything sounds (`audio.browser.ts` does that with a real context).
 */

export interface ParamCall {
  method: "setValueAtTime" | "setTargetAtTime" | "linearRampToValueAtTime" | "cancelScheduledValues";
  args: number[];
}

export class FakeParam {
  calls: ParamCall[] = [];
  constructor(public value = 0) {}
  setValueAtTime(value: number, time: number): this {
    this.calls.push({ method: "setValueAtTime", args: [value, time] });
    return this;
  }
  setTargetAtTime(value: number, time: number, constant: number): this {
    this.calls.push({ method: "setTargetAtTime", args: [value, time, constant] });
    return this;
  }
  linearRampToValueAtTime(value: number, time: number): this {
    this.calls.push({ method: "linearRampToValueAtTime", args: [value, time] });
    return this;
  }
  cancelScheduledValues(time: number): this {
    this.calls.push({ method: "cancelScheduledValues", args: [time] });
    return this;
  }
  /** Calls of one method, in order. */
  of(method: ParamCall["method"]): number[][] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }
}

export class FakeNode {
  connections: FakeNode[] = [];
  disconnects = 0;
  constructor(readonly kind: string) {}
  connect(node: FakeNode): FakeNode {
    this.connections.push(node);
    return node;
  }
  disconnect(): void {
    this.disconnects++;
    this.connections = [];
  }
}

export class FakeGain extends FakeNode {
  gain = new FakeParam(1);
  constructor() {
    super("gain");
  }
}

export class FakeBiquad extends FakeNode {
  type = "lowpass";
  frequency = new FakeParam(350);
  constructor() {
    super("biquad");
  }
}

export class FakeDelay extends FakeNode {
  delayTime = new FakeParam(0);
  constructor(readonly maxDelayTime: number) {
    super("delay");
  }
}

export class FakeCompressor extends FakeNode {
  threshold = new FakeParam();
  knee = new FakeParam();
  ratio = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
  constructor() {
    super("compressor");
  }
}

export class FakePanner extends FakeNode {
  pan = new FakeParam();
  constructor() {
    super("panner");
  }
}

export class FakeBuffer {
  channel: Float32Array = new Float32Array(0);
  constructor(readonly length: number, readonly sampleRate: number) {}
  get duration(): number {
    return this.length / this.sampleRate;
  }
  copyToChannel(data: Float32Array, channel: number): void {
    if (channel !== 0) throw new Error("only channel 0");
    this.channel = data;
  }
}

export class FakeSource extends FakeNode {
  buffer: FakeBuffer | null = null;
  playbackRate = new FakeParam(1);
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  onended: (() => void) | null = null;
  startedAt: number | undefined;
  /** Every stop() call, in order: a later one replaces the earlier. */
  stops: (number | undefined)[] = [];
  constructor() {
    super("source");
  }
  start(time: number): void {
    this.startedAt = time;
  }
  stop(time?: number): void {
    this.stops.push(time);
  }
  get stoppedAt(): number | undefined {
    return this.stops.at(-1);
  }
  /** The browser's `ended` event. */
  end(): void {
    this.onended?.();
  }
}

export class FakeContext {
  currentTime = 0;
  sampleRate = 44100;
  state: "suspended" | "running" | "closed" = "running";
  readonly destination = new FakeNode("destination");
  nodes: FakeNode[] = [];
  buffers: FakeBuffer[] = [];
  resumes = 0;
  suspends = 0;
  closes = 0;
  /** What a resume() leaves the state as, "reject" to make it fail, or "pending" to leave its promise unsettled. */
  resumeOutcome: "running" | "suspended" | "reject" | "pending" = "running";

  private add<T extends FakeNode>(node: T): T {
    this.nodes.push(node);
    return node;
  }
  createGain(): FakeGain {
    return this.add(new FakeGain());
  }
  createBiquadFilter(): FakeBiquad {
    return this.add(new FakeBiquad());
  }
  createDelay(max: number): FakeDelay {
    return this.add(new FakeDelay(max));
  }
  createDynamicsCompressor(): FakeCompressor {
    return this.add(new FakeCompressor());
  }
  createStereoPanner(): FakePanner {
    return this.add(new FakePanner());
  }
  createBufferSource(): FakeSource {
    return this.add(new FakeSource());
  }
  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    if (channels !== 1) throw new Error("mono only");
    const buffer = new FakeBuffer(length, sampleRate);
    this.buffers.push(buffer);
    return buffer;
  }
  private stateListeners = new Set<() => void>();
  addEventListener(type: string, listener: () => void): void {
    if (type === "statechange") this.stateListeners.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    if (type === "statechange") this.stateListeners.delete(listener);
  }
  /** Changes the state as the browser would, firing `statechange` when it differs. */
  setState(state: FakeContext["state"]): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of [...this.stateListeners]) listener();
  }
  get stateListenerCount(): number {
    return this.stateListeners.size;
  }
  async resume(): Promise<void> {
    this.resumes++;
    if (this.resumeOutcome === "reject") throw new Error("resume refused");
    if (this.resumeOutcome === "pending") return new Promise<void>(() => undefined);
    this.setState(this.resumeOutcome);
  }
  async suspend(): Promise<void> {
    this.suspends++;
    this.setState("suspended");
  }
  async close(): Promise<void> {
    this.closes++;
    this.setState("closed");
  }

  /** Every node of a kind, in creation order. */
  all<T extends FakeNode>(kind: string): T[] {
    return this.nodes.filter((node) => node.kind === kind) as T[];
  }
  get sources(): FakeSource[] {
    return this.all<FakeSource>("source");
  }
}

/** A `BaseAudioContext` for the code under test. */
export function asContext(ctx: FakeContext): BaseAudioContext {
  return ctx as unknown as BaseAudioContext;
}
