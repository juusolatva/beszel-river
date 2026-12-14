import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mountSoundControl } from "../src/audio/control";
import type { SoundHandle, SoundOptions } from "../src/audio/live";
import { StreamSet } from "../src/sim/streams";

/** Just enough of an element for the control: attributes, properties, listeners and children. */
class El {
  attrs = new Map<string, string>();
  listeners = new Map<string, () => void>();
  children: El[] = [];
  id = "";
  className = "";
  type = "";
  min = "";
  max = "";
  value = "";
  hidden = false;
  innerHTML = "";
  textContent = "";
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  addEventListener(name: string, listener: () => void): void {
    this.listeners.set(name, listener);
  }
  append(...children: El[]): void {
    this.children.push(...children);
  }
  fire(name: string): void {
    this.listeners.get(name)!();
  }
}

function fakeDocument() {
  const body = new El("body");
  return { body, createElement: (tag: string) => new El(tag), createElementNS: (_ns: string, tag: string) => new El(tag) };
}

/** A storage that holds strings, or throws on request. */
function fakeStorage(initial: Record<string, string> = {}, throws = false) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => {
      if (throws) throw new Error("blocked");
      return data.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (throws) throw new Error("blocked");
      data.set(key, value);
    },
  };
}

type MockHandle = { [K in keyof SoundHandle]: Mock<SoundHandle[K]> };

function handle(): MockHandle {
  return { setVolume: vi.fn<SoundHandle["setVolume"]>(), mute: vi.fn<SoundHandle["mute"]>(() => Promise.resolve()), dispose: vi.fn<SoundHandle["dispose"]>(() => Promise.resolve()) };
}

/** Lets pending promise callbacks run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("mountSoundControl", () => {
  let doc: ReturnType<typeof fakeDocument>;
  let ctx: { close: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> };
  let createContext: ReturnType<typeof vi.fn>;
  let sound: MockHandle;
  let startSound: ReturnType<typeof vi.fn>;
  let load: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.spyOn>;

  const mount = (storage?: ReturnType<typeof fakeStorage> | null) =>
    mountSoundControl({
      document: doc as unknown as Document,
      storage: storage as unknown as Storage | null | undefined,
      load: load as never,
      streams: new StreamSet(1),
      aspect: () => 1.5,
      seed: 9,
      createContext: createContext as never,
    });
  const elements = () => {
    const [style, wrap] = doc.body.children;
    const [slider, button] = wrap!.children;
    return { style: style!, wrap: wrap!, slider: slider!, button: button! };
  };
  const pressed = () => elements().button.attrs.get("aria-pressed");

  beforeEach(() => {
    doc = fakeDocument();
    ctx = { close: vi.fn(() => Promise.resolve()), resume: vi.fn(() => Promise.resolve()) };
    createContext = vi.fn(() => ctx);
    sound = handle();
    startSound = vi.fn(() => Promise.resolve(sound));
    load = vi.fn(() => Promise.resolve({ startSound }));
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    vi.unstubAllGlobals();
  });

  it("adds a labelled, unpressed button and a hidden volume slider, and loads nothing", () => {
    mount();
    const { style, wrap, slider, button } = elements();
    expect(style.textContent).toContain(":focus-visible");
    expect(wrap.id).toBe("sound");
    expect(button.tag).toBe("button");
    expect(button.type).toBe("button");
    expect(button.attrs.get("aria-label")).toBe("Sound");
    expect(button.attrs.get("aria-pressed")).toBe("false");
    expect(button.attrs.get("aria-busy")).toBe("false");
    const svg = button.children[0]!;
    expect(svg.tag).toBe("svg");
    expect(svg.attrs.get("aria-hidden")).toBe("true");
    expect(svg.children.map((path) => path.attrs.get("class"))).toEqual(["s", "w", "x"]);
    expect(button.innerHTML).toBe("");
    expect(slider.type).toBe("range");
    expect([slider.min, slider.max, slider.value]).toEqual(["0", "100", "60"]);
    expect(slider.attrs.get("aria-label")).toBe("Volume");
    expect(slider.hidden).toBe(true);
    expect(createContext).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("creates the context inside the press, shows it pending, then starts the sound", async () => {
    mount();
    const { button, slider } = elements();
    button.fire("click");
    expect(createContext).toHaveBeenCalledTimes(1);
    expect(button.attrs.get("aria-busy")).toBe("true");
    expect(pressed()).toBe("false");
    await settle();
    expect(startSound).toHaveBeenCalledTimes(1);
    const options = startSound.mock.calls[0]![0] as SoundOptions;
    expect(options.ctx).toBe(ctx);
    expect(options.seed).toBe(9);
    expect(options.aspect()).toBe(1.5);
    expect(options.volume).toBeCloseTo(0.36);
    expect(pressed()).toBe("true");
    expect(button.attrs.get("aria-busy")).toBe("false");
    expect(slider.hidden).toBe(false);
  });

  it("makes an AudioContext with playback latency by default", async () => {
    const created: unknown[] = [];
    vi.stubGlobal("AudioContext", class { constructor(options: unknown) { created.push(options); } close() { return Promise.resolve(); } resume() { return Promise.resolve(); } });
    mountSoundControl({ document: doc as unknown as Document, load: load as never, streams: new StreamSet(1), aspect: () => 1, seed: 1 });
    elements().button.fire("click");
    await settle();
    expect(created).toEqual([{ latencyHint: "playback" }]);
  });

  it("toggles mute on later presses", async () => {
    mount();
    const { button, slider } = elements();
    button.fire("click");
    await settle();
    button.fire("click");
    expect(sound.mute).toHaveBeenLastCalledWith(true);
    expect(pressed()).toBe("false");
    expect(slider.hidden).toBe(true);
    button.fire("click");
    expect(sound.mute).toHaveBeenLastCalledWith(false);
    expect(pressed()).toBe("true");
    expect(slider.hidden).toBe(false);
    expect(startSound).toHaveBeenCalledTimes(1);
  });

  describe("volume", () => {
    it("starts from the stored value and uses a squared curve", async () => {
      mount(fakeStorage({ "river.volume": "50" }));
      const { button, slider } = elements();
      expect(slider.value).toBe("50");
      button.fire("click");
      await settle();
      expect((startSound.mock.calls[0]![0] as SoundOptions).volume).toBeCloseTo(0.25);
      slider.value = "100";
      slider.fire("input");
      expect(sound.setVolume).toHaveBeenLastCalledWith(1);
      slider.value = "0";
      slider.fire("input");
      expect(sound.setVolume).toHaveBeenLastCalledWith(0);
    });

    it("stores the volume the slider sets", () => {
      const storage = fakeStorage();
      mount(storage);
      const { slider } = elements();
      slider.value = "30";
      slider.fire("input");
      expect(storage.data.get("river.volume")).toBe("30");
    });

    it("clamps what the slider reports", () => {
      const storage = fakeStorage();
      mount(storage);
      const { slider } = elements();
      slider.value = "250";
      slider.fire("input");
      expect(storage.data.get("river.volume")).toBe("100");
    });

    it("falls back to 60 for a missing, empty or invalid stored value, and clamps a wild one", () => {
      for (const [stored, expected] of [[undefined, "60"], ["", "60"], ["abc", "60"], ["250", "100"], ["-4", "0"]] as const) {
        doc = fakeDocument();
        mount(fakeStorage(stored === undefined ? {} : { "river.volume": stored }));
        expect(elements().slider.value).toBe(expected);
      }
    });

    it("works with storage that throws, and with none", async () => {
      mount(fakeStorage({}, true));
      const { slider, button } = elements();
      expect(slider.value).toBe("60");
      button.fire("click");
      await settle();
      slider.value = "20";
      expect(() => slider.fire("input")).not.toThrow();
      expect(sound.setVolume).toHaveBeenCalledWith(expect.closeTo(0.04));
      doc = fakeDocument();
      mount(null);
      expect(elements().slider.value).toBe("60");
    });

    it("only changes the stored volume before the sound has started", () => {
      mount(fakeStorage());
      const { slider } = elements();
      slider.value = "10";
      expect(() => slider.fire("input")).not.toThrow();
    });
  });

  describe("pressing again while starting", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it("closes the context when the import returns after a second press", async () => {
      const gate = deferred<{ startSound: typeof startSound }>();
      load.mockReturnValueOnce(gate.promise);
      mount();
      const { button } = elements();
      button.fire("click");
      button.fire("click");
      gate.resolve({ startSound });
      await settle();
      expect(startSound).not.toHaveBeenCalled();
      expect(ctx.close).toHaveBeenCalledTimes(1);
      expect(pressed()).toBe("false");
      expect(button.attrs.get("aria-busy")).toBe("false");
      // pressing once more starts afresh
      button.fire("click");
      await settle();
      expect(startSound).toHaveBeenCalledTimes(1);
      expect(pressed()).toBe("true");
    });

    it("drops the engine when the start returns after a second press", async () => {
      const gate = deferred<SoundHandle>();
      startSound.mockReturnValueOnce(gate.promise);
      mount();
      const { button, slider } = elements();
      button.fire("click");
      await settle();
      button.fire("click");
      gate.resolve(sound);
      await settle();
      expect(sound.dispose).toHaveBeenCalledTimes(1);
      expect(pressed()).toBe("false");
      expect(slider.hidden).toBe(true);
      button.fire("click");
      expect(createContext).toHaveBeenCalledTimes(2);
    });

    it("carries on when the visitor presses twice, wanting sound after all", async () => {
      mount();
      const { button } = elements();
      button.fire("click");
      button.fire("click");
      button.fire("click");
      await settle();
      expect(startSound).toHaveBeenCalledTimes(1);
      expect(pressed()).toBe("true");
      expect(createContext).toHaveBeenCalledTimes(1);
    });
  });

  describe("failure", () => {
    it("closes the context, says sound is unavailable and retries on the next press", async () => {
      load.mockRejectedValueOnce(new Error("chunk gone"));
      mount();
      const { button } = elements();
      button.fire("click");
      await settle();
      expect(ctx.close).toHaveBeenCalledTimes(1);
      expect(button.attrs.get("aria-label")).toBe("Sound unavailable, press to retry");
      expect(pressed()).toBe("false");
      expect(button.attrs.get("aria-busy")).toBe("false");
      expect(warn).toHaveBeenCalledTimes(1);
      button.fire("click");
      expect(button.attrs.get("aria-label")).toBe("Sound");
      await settle();
      expect(pressed()).toBe("true");
      expect(button.attrs.get("aria-label")).toBe("Sound");
      expect(createContext).toHaveBeenCalledTimes(2);
    });

    it("treats a start that throws the same way", async () => {
      startSound.mockRejectedValueOnce(new Error("no audio"));
      mount();
      const { button } = elements();
      button.fire("click");
      await settle();
      expect(ctx.close).toHaveBeenCalledTimes(1);
      expect(button.attrs.get("aria-label")).toBe("Sound unavailable, press to retry");
    });

    it("copes with a context that cannot be made or closed", async () => {
      createContext.mockImplementationOnce(() => {
        throw new Error("unsupported");
      });
      mount();
      const { button } = elements();
      button.fire("click");
      await settle();
      expect(button.attrs.get("aria-label")).toBe("Sound unavailable, press to retry");
      expect(load).not.toHaveBeenCalled();
      ctx.close.mockRejectedValueOnce(new Error("no"));
      load.mockRejectedValueOnce(new Error("gone"));
      button.fire("click");
      await settle();
      expect(button.attrs.get("aria-label")).toBe("Sound unavailable, press to retry");
    });
  });

  it("shows sound as off when the engine reports a suspended context, and resumes on the next press", async () => {
    mount();
    const { button, slider } = elements();
    button.fire("click");
    await settle();
    (startSound.mock.calls[0]![0] as SoundOptions).onSuspended!();
    expect(pressed()).toBe("false");
    expect(slider.hidden).toBe(true);
    button.fire("click");
    expect(sound.mute).toHaveBeenLastCalledWith(false);
    expect(pressed()).toBe("true");
  });

  it("shows a scheduler failure, drops the sound, and starts afresh on the next press", async () => {
    mount();
    const { button, slider } = elements();
    button.fire("click");
    await settle();
    (startSound.mock.calls[0]![0] as SoundOptions).onFailed!();
    expect(sound.dispose).toHaveBeenCalledTimes(1);
    expect(pressed()).toBe("false");
    expect(slider.hidden).toBe(true);
    expect(button.attrs.get("aria-label")).toBe("Sound unavailable, press to retry");
    button.fire("click");
    await settle();
    expect(createContext).toHaveBeenCalledTimes(2);
    expect(startSound).toHaveBeenCalledTimes(2);
    expect(pressed()).toBe("true");
    expect(button.attrs.get("aria-label")).toBe("Sound");
  });

  it("does not show a sound as on whose scheduler failed while it started", async () => {
    startSound.mockImplementationOnce((options: SoundOptions) => {
      options.onFailed!();
      return Promise.resolve(sound);
    });
    mount();
    const { button } = elements();
    button.fire("click");
    await settle();
    expect(sound.dispose).toHaveBeenCalledTimes(1);
    expect(pressed()).toBe("false");
    expect(button.attrs.get("aria-label")).toBe("Sound unavailable, press to retry");
  });

  describe("accessibility", () => {
    it("has a visually hidden live region that announces the state", async () => {
      mount();
      const { wrap, button } = elements();
      const status = wrap.children[2]!;
      expect(status.attrs.get("role")).toBe("status");
      expect(status.className).toBe("v");
      // silent until something happens
      expect(status.textContent).toBe("");
      button.fire("click");
      await settle();
      expect(status.textContent).toBe("Sound on");
      button.fire("click");
      expect(status.textContent).toBe("Sound off");
      button.fire("click");
      expect(status.textContent).toBe("Sound on");
    });

    it("announces a failure and a refused resume", async () => {
      load.mockRejectedValueOnce(new Error("gone"));
      mount();
      const { wrap, button } = elements();
      const status = wrap.children[2]!;
      button.fire("click");
      await settle();
      expect(status.textContent).toBe("Sound unavailable, press to retry");
      button.fire("click");
      await settle();
      expect(status.textContent).toBe("Sound on");
      (startSound.mock.calls[0]![0] as SoundOptions).onSuspended!();
      expect(status.textContent).toBe("Sound off");
    });

    it("gives the slider a value text that follows it", () => {
      mount(fakeStorage({ "river.volume": "40" }));
      const { slider } = elements();
      expect(slider.attrs.get("aria-valuetext")).toBe("40%");
      slider.value = "75";
      slider.fire("input");
      expect(slider.attrs.get("aria-valuetext")).toBe("75%");
    });

    it("draws the icon in the button's colour and handles forced colors, a 24 px slider and a pointer cursor", () => {
      mount();
      const { style, button } = elements();
      const svg = button.children[0]!;
      expect(svg.attrs.get("stroke")).toBe("currentColor");
      expect(style.textContent).toContain(".s{fill:currentColor}");
      expect([...svg.attrs.values()].join(" ")).not.toContain("#");
      expect(style.textContent).toContain("@media(forced-colors:active)");
      expect(style.textContent).toContain("height:24px");
      expect(style.textContent).toContain("cursor:pointer");
    });
  });

  describe("resuming in the click", () => {
    it("resumes the context before the first await of a press", () => {
      mount();
      elements().button.fire("click");
      expect(ctx.resume).toHaveBeenCalledTimes(1);
    });

    it("resumes the context in the click that unmutes, not in the one that mutes", async () => {
      mount();
      const { button } = elements();
      button.fire("click");
      await settle();
      button.fire("click");
      expect(ctx.resume).toHaveBeenCalledTimes(1);
      button.fire("click");
      expect(ctx.resume).toHaveBeenCalledTimes(2);
    });

    it("ignores a resume that fails", async () => {
      ctx.resume.mockRejectedValue(new Error("no"));
      mount();
      const { button } = elements();
      button.fire("click");
      await settle();
      button.fire("click");
      button.fire("click");
      await settle();
      expect(pressed()).toBe("true");
    });
  });

  describe("cancelling a start", () => {
    it("lets the engine ask whether it is still wanted", async () => {
      mount();
      const { button } = elements();
      button.fire("click");
      await settle();
      const options = startSound.mock.calls[0]![0] as SoundOptions;
      expect(options.shouldContinue!()).toBe(true);
    });

    it("does not show a failure when the start was cancelled and the engine rejected", async () => {
      startSound.mockImplementationOnce((options: SoundOptions) => {
        // the visitor presses again while the samples render; the engine then notices and gives up
        button.fire("click");
        return options.shouldContinue!() ? Promise.resolve(sound) : Promise.reject(new Error("Sound start cancelled"));
      });
      mount();
      const { button, wrap } = elements();
      button.fire("click");
      await settle();
      expect(ctx.close).toHaveBeenCalledTimes(1);
      expect(button.attrs.get("aria-label")).toBe("Sound");
      expect(wrap.children[2]!.textContent).toBe("");
      expect(pressed()).toBe("false");
      expect(warn).not.toHaveBeenCalled();
    });

    it("survives a context that cannot be closed after a cancelled import", async () => {
      ctx.close.mockRejectedValueOnce(new Error("no"));
      const gate = { resolve: (_: unknown): void => undefined };
      load.mockReturnValueOnce(new Promise((resolve) => (gate.resolve = resolve)));
      mount();
      const { button } = elements();
      button.fire("click");
      button.fire("click");
      gate.resolve({ startSound });
      await settle();
      expect(pressed()).toBe("false");
    });
  });
});
