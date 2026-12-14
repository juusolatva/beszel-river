import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { HORIZON, startSound, TICK_MS, type SoundHandle, type SoundOptions } from "../src/audio/live";
import { SoundEngine } from "../src/audio/engine";
import { ModulationReader } from "../src/audio/modulation";
import { StreamSet } from "../src/sim/streams";
import { FakeCompressor, FakeContext, FakeGain } from "./fake-audio";

type Listener = () => void;

/** The page's `document` as `startSound` uses it. */
function fakeDocument() {
  const listeners = new Set<Listener>();
  const doc = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (name: string, listener: Listener) => {
      expect(name).toBe("visibilitychange");
      listeners.add(listener);
    },
    removeEventListener: (name: string, listener: Listener) => {
      expect(name).toBe("visibilitychange");
      listeners.delete(listener);
    },
    listeners,
    set(state: DocumentVisibilityState) {
      doc.visibilityState = state;
      for (const listener of [...listeners]) listener();
    },
  };
  return doc;
}

describe("startSound", () => {
  let ctx: FakeContext;
  let doc: ReturnType<typeof fakeDocument>;
  let onSuspended: Mock<() => void>;
  let onFailed: Mock<() => void>;
  let reads: ReturnType<typeof vi.spyOn>;
  let handle: SoundHandle;

  const volumeGain = (): FakeGain => ctx.all<FakeCompressor>("compressor")[0]!.connections[0] as FakeGain;
  const volumeTargets = (): number[] => volumeGain().gain.of("setTargetAtTime").map((call) => call[0]!);

  /** Starts the sound; the instruments render one per timer turn, so the fake timers are run along. */
  async function begin(extra: Partial<SoundOptions> = {}): Promise<SoundHandle> {
    let done = false;
    const started = startSound({ ctx: ctx as unknown as AudioContext, streams: new StreamSet(1), aspect: () => 1.6, seed: 7, volume: 0.5, onSuspended, onFailed, document: doc as never, ...extra }).finally(() => (done = true));
    // Swallowed here so a rejection is the caller's, not an unhandled one.
    started.catch(() => undefined);
    for (let i = 0; i < 50 && !done; i++) await vi.advanceTimersByTimeAsync(1);
    return started;
  }

  async function start(volume = 0.5): Promise<SoundHandle> {
    handle = await begin({ volume });
    return handle;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    ctx = new FakeContext();
    doc = fakeDocument();
    onSuspended = vi.fn<() => void>();
    onFailed = vi.fn<() => void>();
    reads = vi.spyOn(ModulationReader.prototype, "read");
  });

  afterEach(() => {
    reads.mockRestore();
    vi.useRealTimers();
  });

  it("starts the sequence shortly after now, with the volume, and schedules at once", async () => {
    ctx.currentTime = 2;
    await start(0.25);
    expect(volumeTargets()).toEqual([0.25]);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(ctx.sources.length).toBeGreaterThan(0);
    expect(Math.min(...ctx.sources.map((s) => s.startedAt!))).toBeCloseTo(2.1);
    // only within the horizon
    expect(Math.max(...ctx.sources.map((s) => s.startedAt!))).toBeLessThan(2 + HORIZON + 0.1 + 0.001);
    // renders the song's samples once: some instruments have a second base
    expect(ctx.buffers.length).toBeGreaterThanOrEqual(6);
  });

  it("reads the modulation and schedules about every 100 ms", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(TICK_MS * 3 + 10);
    expect(reads).toHaveBeenCalledTimes(4);
    const [, aspect, dt] = reads.mock.calls[3]!;
    expect(aspect).toBe(1.6);
    expect(dt).toBeCloseTo(0.1, 1);
  });

  it("caps a long frame gap at half a second", async () => {
    await start();
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(performance.now() + 60_000);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    now.mockRestore();
    expect(reads.mock.calls.at(-1)![2]).toBe(0.5);
  });

  it("does not schedule while the context is not running", async () => {
    await start();
    ctx.state = "suspended";
    await vi.advanceTimersByTimeAsync(TICK_MS * 5);
    expect(reads).toHaveBeenCalledTimes(1);
    // the timer is not re-armed while suspended: it is idle until a resume restarts it
    expect(vi.getTimerCount()).toBe(0);
    ctx.state = "running";
    await vi.advanceTimersByTimeAsync(TICK_MS * 5);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("restarts the loop when the browser or system resumes the context by itself", async () => {
    await start();
    ctx.setState("suspended");
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    const idle = reads.mock.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    ctx.setState("running");
    expect(reads).toHaveBeenCalledTimes(idle + 1);
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    expect(reads).toHaveBeenCalledTimes(idle + 3);
  });

  it("stays idle when the context runs again while muted", async () => {
    const sound = await start();
    void sound.mute(true);
    await vi.advanceTimersByTimeAsync(300);
    const idle = reads.mock.calls.length;
    ctx.setState("running");
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    expect(reads).toHaveBeenCalledTimes(idle);
  });

  it("restarts the loop, resynced, after a resume", async () => {
    const sound = await start();
    void sound.mute(true);
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    const idle = reads.mock.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    ctx.currentTime = 300;
    const before = ctx.sources.length;
    await sound.mute(false);
    expect(reads).toHaveBeenCalledTimes(idle + 1);
    for (let i = 0; i < 40; i++) {
      ctx.currentTime += TICK_MS / 1000;
      await vi.advanceTimersByTimeAsync(TICK_MS);
    }
    const added = ctx.sources.slice(before);
    expect(added.length).toBeGreaterThan(0);
    expect(Math.min(...added.map((s) => s.startedAt!))).toBeGreaterThanOrEqual(300);
    expect(reads.mock.calls.length).toBeGreaterThanOrEqual(idle + 2);
  });

  it("continues from now after the clock ran past the sequence, without a burst", async () => {
    await start();
    const before = ctx.sources.length;
    ctx.currentTime = 600;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    const added = ctx.sources.slice(before);
    // Catching up on 600 s of steps would add hundreds of notes in the past.
    expect(added.length).toBeLessThan(20);
    expect(Math.min(...added.map((s) => s.startedAt!))).toBeGreaterThanOrEqual(600.1);
    expect(Math.max(...added.map((s) => s.startedAt!))).toBeLessThan(600 + HORIZON + 0.001);
  });

  it("does not resync while the sequence is ahead of the clock", async () => {
    await start();
    ctx.currentTime = 0.05;
    const before = ctx.sources.length;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    const added = ctx.sources.slice(before);
    expect(added.every((s) => s.startedAt! < 0.05 + HORIZON + 0.001)).toBe(true);
    expect(added.every((s) => s.startedAt! >= 0.1)).toBe(true);
  });

  describe("muting", () => {
    it("ramps to zero and then suspends", async () => {
      const sound = await start(0.5);
      const done = sound.mute(true);
      expect(volumeTargets().at(-1)).toBe(0);
      expect(ctx.suspends).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      await done;
      expect(ctx.suspends).toBe(1);
    });

    it("resumes inside the call, then ramps back up", async () => {
      const sound = await start(0.5);
      void sound.mute(true);
      await vi.advanceTimersByTimeAsync(200);
      ctx.state = "suspended";
      const resumed = ctx.resumes;
      const done = sound.mute(false);
      // before any await: still inside the click handler
      expect(ctx.resumes).toBe(resumed + 1);
      await done;
      expect(volumeTargets().at(-1)).toBe(0.5);
      expect(onSuspended).not.toHaveBeenCalled();
    });

    it("does not suspend if unmuted during the ramp", async () => {
      const sound = await start();
      void sound.mute(true);
      await vi.advanceTimersByTimeAsync(50);
      await sound.mute(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(ctx.suspends).toBe(0);
      expect(volumeTargets().at(-1)).toBe(0.5);
    });

    it("keeps the volume set while muted for the unmute", async () => {
      const sound = await start(0.5);
      void sound.mute(true);
      await vi.advanceTimersByTimeAsync(200);
      const glides = volumeTargets().length;
      sound.setVolume(0.9);
      expect(volumeTargets()).toHaveLength(glides);
      await sound.mute(false);
      expect(volumeTargets().at(-1)).toBe(0.9);
    });

    it("glides the volume when audible", async () => {
      const sound = await start(0.5);
      sound.setVolume(0.2);
      expect(volumeTargets()).toEqual([0.5, 0.2]);
    });
  });

  describe("tab visibility", () => {
    it("ramps down and suspends when hidden, and resumes when shown", async () => {
      await start(0.5);
      doc.set("hidden");
      expect(volumeTargets().at(-1)).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(ctx.suspends).toBe(1);
      ctx.state = "suspended";
      const resumed = ctx.resumes;
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.resumes).toBe(resumed + 1);
      expect(volumeTargets().at(-1)).toBe(0.5);
      expect(onSuspended).not.toHaveBeenCalled();
    });

    it("calls onSuspended when the browser refuses to resume", async () => {
      await start();
      doc.set("hidden");
      await vi.advanceTimersByTimeAsync(200);
      ctx.resumeOutcome = "reject";
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(onSuspended).toHaveBeenCalledTimes(1);
    });

    it("after a refused resume, stays off until unmuted, even when the tab is shown again", async () => {
      const sound = await start();
      doc.set("hidden");
      await vi.advanceTimersByTimeAsync(200);
      ctx.resumeOutcome = "reject";
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(onSuspended).toHaveBeenCalledTimes(1);
      ctx.resumeOutcome = "running";
      const resumed = ctx.resumes;
      doc.set("hidden");
      await vi.advanceTimersByTimeAsync(200);
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.resumes).toBe(resumed);
      await sound.mute(false);
      expect(ctx.resumes).toBe(resumed + 1);
      expect(ctx.state).toBe("running");
    });

    it("calls onSuspended when the resume leaves the context suspended", async () => {
      await start();
      doc.set("hidden");
      await vi.advanceTimersByTimeAsync(200);
      ctx.resumeOutcome = "suspended";
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(onSuspended).toHaveBeenCalledTimes(1);
    });

    it("stays quiet when shown while muted", async () => {
      const sound = await start();
      void sound.mute(true);
      await vi.advanceTimersByTimeAsync(200);
      doc.set("hidden");
      const resumed = ctx.resumes;
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(200);
      expect(ctx.resumes).toBe(resumed);
      expect(ctx.suspends).toBe(2);
    });

    it("does not suspend if shown again during the ramp", async () => {
      await start();
      doc.set("hidden");
      await vi.advanceTimersByTimeAsync(40);
      doc.set("visible");
      await vi.advanceTimersByTimeAsync(300);
      expect(ctx.suspends).toBe(0);
    });

    it("starts quiet in a hidden tab", async () => {
      doc.visibilityState = "hidden";
      await start();
      await vi.advanceTimersByTimeAsync(200);
      expect(ctx.suspends).toBe(1);
    });

    it("ignores a suspend that fails", async () => {
      await start();
      ctx.suspend = () => Promise.reject(new Error("no"));
      doc.set("hidden");
      await vi.advanceTimersByTimeAsync(200);
      expect(onSuspended).not.toHaveBeenCalled();
    });
  });

  describe("dispose", () => {
    it("stops the timer and the listener, takes the engine down and closes the context", async () => {
      const sound = await start();
      expect(doc.listeners.size).toBe(1);
      await sound.dispose();
      expect(ctx.closes).toBe(1);
      expect(doc.listeners.size).toBe(0);
      expect(ctx.stateListenerCount).toBe(0);
      expect(ctx.sources.every((s) => s.disconnects > 0)).toBe(true);
      const count = reads.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1000);
      expect(reads).toHaveBeenCalledTimes(count);
    });

    it("cancels a pending suspend", async () => {
      const sound = await start();
      doc.set("hidden");
      await sound.dispose();
      await vi.advanceTimersByTimeAsync(300);
      expect(ctx.suspends).toBe(0);
    });

    it("survives a close that fails", async () => {
      const sound = await start();
      ctx.close = () => Promise.reject(new Error("no"));
      await expect(sound.dispose()).resolves.toBeUndefined();
    });
  });

  it("logs once and stops the loop if a tick throws, leaving the context open", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sound = await start();
    reads.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await vi.advanceTimersByTimeAsync(TICK_MS * 5);
    expect(error).toHaveBeenCalledTimes(1);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(ctx.closes).toBe(0);
    // a resume does not restart a loop that broke
    void sound.mute(true);
    await vi.advanceTimersByTimeAsync(200);
    await sound.mute(false);
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    expect(reads).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  describe("resume that does not complete", () => {
    it("reports a resume still pending after a second, and does not schedule", async () => {
      ctx.state = "suspended";
      ctx.resumeOutcome = "pending";
      let done = false;
      const started = begin().then((sound) => ((done = true), sound));
      await vi.advanceTimersByTimeAsync(900);
      expect(done).toBe(false);
      expect(onSuspended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await started;
      expect(onSuspended).toHaveBeenCalledTimes(1);
      expect(reads).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("calls onSuspended when the resume is refused on start, and starts on the next resume", async () => {
      ctx.state = "suspended";
      ctx.resumeOutcome = "suspended";
      const sound = await begin();
      expect(onSuspended).toHaveBeenCalledTimes(1);
      expect(reads).not.toHaveBeenCalled();
      ctx.resumeOutcome = "running";
      await sound.mute(false);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(volumeTargets().at(-1)).toBe(0.5);
    });
  });

  describe("start", () => {
    it("renders the instruments in separate turns", async () => {
      let done = false;
      const started = startSound({ ctx: ctx as unknown as AudioContext, streams: new StreamSet(1), aspect: () => 1, seed: 1, volume: 1, document: doc as never }).then(() => (done = true));
      await Promise.resolve();
      expect(ctx.sources).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(false);
      for (let i = 0; i < 20 && !done; i++) await vi.advanceTimersByTimeAsync(1);
      await started;
      expect(done).toBe(true);
    });

    it("stops rendering when it is no longer wanted", async () => {
      let wanted = true;
      const shouldContinue = vi.fn(() => wanted);
      const started = begin({ shouldContinue });
      const failure = expect(started).rejects.toThrow(/cancelled/);
      await vi.advanceTimersByTimeAsync(1);
      wanted = false;
      await vi.advanceTimersByTimeAsync(5);
      await failure;
      // not all six instruments were rendered, and no engine was built
      expect(ctx.buffers).toHaveLength(0);
      expect(doc.listeners.size).toBe(0);
    });

    it("cancels at the end of the rendering too", async () => {
      let calls = 0;
      const started = begin({ shouldContinue: () => ++calls <= 6 });
      await expect(started).rejects.toThrow(/cancelled/);
    });

    it("cleans everything up and rethrows if the start fails after the listener is set", async () => {
      const failing = vi.spyOn(FakeContext.prototype, "resume");
      const start = vi.spyOn(SoundEngine.prototype, "start").mockImplementation(() => {
        throw new Error("no clock");
      });
      await expect(begin()).rejects.toThrow("no clock");
      expect(doc.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(ctx.nodes.filter((n) => n.kind !== "source").every((n) => n.disconnects > 0)).toBe(true);
      expect(failing).not.toHaveBeenCalled();
      start.mockRestore();
      failing.mockRestore();
    });
  });

  it("uses the global document by default", async () => {
    const add = vi.fn();
    vi.stubGlobal("document", { addEventListener: add, removeEventListener: vi.fn(), visibilityState: "visible" });
    try {
      await begin({ document: undefined });
      expect(add).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
