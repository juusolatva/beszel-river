import type { StreamSet } from "../sim/streams";
import type { SoundHandle } from "./live";

/** What `mountSoundControl` needs from the page; everything but the document is injectable for tests. */
export interface SoundControlOptions {
  document: Document;
  /** Keeps the volume; null or a storage that throws means it is not kept. */
  storage?: Storage | null;
  /** Loads the engine; only called after the first press. */
  load: () => Promise<typeof import("./live")>;
  streams: StreamSet;
  aspect: () => number;
  seed: number;
  /** For tests; defaults to a new `AudioContext` with `latencyHint: "playback"`. */
  createContext?: () => AudioContext;
}

const VOLUME_KEY = "river.volume";
const DEFAULT_VOLUME = 60;
const LABEL = "Sound";
const FAILED_LABEL = "Sound unavailable, press to retry";
// The icon is one SVG for both states (the pressed one shows the waves, the other the cross), drawn in the
// button's colour so forced-colors mode can recolour it. `.v` is the visually hidden live region.
const CSS =
  "#sound{position:fixed;right:12px;bottom:12px;display:flex;align-items:center;gap:8px;color:#bbb}" +
  "#sound button{width:40px;height:40px;padding:0;border:0;border-radius:50%;background:0;color:inherit;opacity:.6;cursor:pointer}" +
  "#sound button:hover,#sound [aria-pressed=true]{opacity:1}" +
  "#sound button:focus-visible{outline:2px solid #ddd;outline-offset:2px}" +
  "#sound input{width:90px;height:24px;accent-color:#bbb;cursor:pointer}" +
  "[aria-pressed=true] .x,[aria-pressed=false] .w{display:none}" +
  ".v{position:absolute;width:1px;height:1px;clip-path:inset(50%)}" +
  "@media(forced-colors:active){#sound button{opacity:1;background:ButtonFace}}";
const ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
  '<path d="M4 9v6h4l5 4V5L8 9z" fill="currentColor"/><path class="w" d="M16 9a4 4 0 010 6M18.5 6.5a8 8 0 010 11"/><path class="x" d="M17 9l5 6M22 9l-5 6"/></svg>';

const ignore = (): void => undefined;

/**
 * The speaker button and volume slider (docs/PLAN.md, "Controls"). Nothing is loaded and no `AudioContext`
 * exists until the first press; this module imports no engine code, only types.
 */
export function mountSoundControl(options: SoundControlOptions): void {
  const { document: doc, storage, load } = options;
  const wrap = doc.createElement("div");
  const style = doc.createElement("style");
  const button = doc.createElement("button");
  const slider = doc.createElement("input");
  const status = doc.createElement("div");
  status.className = "v";
  status.setAttribute("role", "status");
  wrap.id = "sound";
  style.textContent = CSS;
  button.type = "button";
  button.innerHTML = ICON;
  slider.type = "range";
  slider.min = "0";
  slider.max = "100";
  slider.setAttribute("aria-label", "Volume");
  slider.hidden = true;
  let volume = DEFAULT_VOLUME;
  try {
    const stored = storage?.getItem(VOLUME_KEY);
    const parsed = stored == null || stored === "" ? Number.NaN : Number(stored);
    if (Number.isFinite(parsed)) volume = Math.min(100, Math.max(0, parsed));
  } catch {
    // Storage can be blocked; the volume then lasts for the visit.
  }
  slider.value = String(volume);
  slider.setAttribute("aria-valuetext", `${volume}%`);
  const gain = (): number => (volume / 100) ** 2;

  let ctx: AudioContext | undefined;
  let handle: SoundHandle | undefined;
  let pending = false;
  let wanted = false;
  let muted = false;
  let failed = false;
  let started = false;

  const render = (): void => {
    const on = started && !muted;
    button.setAttribute("aria-pressed", String(on));
    button.setAttribute("aria-label", failed ? FAILED_LABEL : LABEL);
    button.setAttribute("aria-busy", String(pending));
    slider.hidden = !on;
    // Only a change is spoken: setting the same text again would not be announced anyway, and an unstarted
    // control stays silent.
    const message = failed ? FAILED_LABEL : started ? (on ? "Sound on" : "Sound off") : "";
    if (status.textContent !== message) status.textContent = message;
  };

  const start = (): void => {
    failed = false;
    wanted = true;
    pending = true;
    render();
    void (async () => {
      try {
        // Created and resumed before the first await, inside the click handler, so the autoplay policy allows it.
        ctx = options.createContext ? options.createContext() : new AudioContext({ latencyHint: "playback" });
        void ctx.resume().catch(ignore);
        const live = await load();
        if (!wanted) return void ctx.close().catch(ignore);
        muted = false;
        const sound = await live.startSound({
          ctx,
          streams: options.streams,
          aspect: options.aspect,
          seed: options.seed,
          volume: gain(),
          // A press that cancels while the samples render stops the work.
          shouldContinue: () => wanted,
          // The browser refused to resume without a gesture: show sound as off; the next press resumes.
          onSuspended: () => {
            muted = true;
            render();
          },
        });
        if (!wanted) return void sound.dispose();
        handle = sound;
        started = true;
      } catch (error) {
        // A start the visitor cancelled is not a failure; only one still wanted is.
        if (wanted) console.warn("Sound could not start", error);
        void ctx?.close().catch(ignore);
        failed = wanted;
      } finally {
        pending = false;
        render();
      }
    })();
  };

  button.addEventListener("click", () => {
    if (pending) wanted = !wanted;
    else if (!started) start();
    else {
      muted = !muted;
      // Resumed here as well as in `mute`, synchronously, so the click still counts as the gesture.
      if (!muted) void ctx?.resume().catch(ignore);
      void handle!.mute(muted);
    }
    render();
  });
  slider.addEventListener("input", () => {
    volume = Math.min(100, Math.max(0, Number(slider.value)));
    slider.setAttribute("aria-valuetext", `${volume}%`);
    try {
      storage?.setItem(VOLUME_KEY, String(volume));
    } catch {
      // Not kept.
    }
    if (started) handle!.setVolume(gain());
  });

  render();
  wrap.append(slider, button, status);
  doc.body.append(style, wrap);
}
