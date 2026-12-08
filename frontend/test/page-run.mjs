// Runs the river page itself, without `?debug`, for a fixed time in one fresh browser, with
// page-run-hook.js injected before the page's scripts, then saves every animation-frame callback and every
// budget limit change with a summary (GPU production proposal, acceptance runs 3 and 4; README, "Page
// runs"). Needs `npm run dev:frontend`; no dependencies beyond Node 24.
//
//   node frontend/test/page-run.mjs --browser chrome --url 'http://localhost:5173/?demo&seed=7&gpu' --seconds 600 --out run.json
//   node frontend/test/page-run.mjs --summarize run.json
//
// --browser chrome       headed Google Chrome in kiosk mode (full screen), driven over CDP
// --browser firefox      headed Firefox in kiosk mode, driven over WebDriver BiDi, timer precision unreduced
// --browser swiftshader  headless Chrome with SwiftShader WebGL; --size WxH sets the window (default 1280x800)
// --hz N                 display refresh rate for counting missed periods (default 60)
// --memory-max SIZE      run the browser in a systemd-run --user scope with this MemoryMax (e.g. 3G)
// --cdp-port, --bidi-port  debugging ports (9333, 9334); they must be free
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    browser: { type: "string" },
    url: { type: "string" },
    seconds: { type: "string", default: "600" },
    out: { type: "string" },
    size: { type: "string", default: "1280x800" },
    hz: { type: "string", default: "60" },
    "memory-max": { type: "string" },
    "cdp-port": { type: "string", default: "9333" },
    "bidi-port": { type: "string", default: "9334" },
    summarize: { type: "string" },
  },
});

/** Intervals longer than this are pauses (the budget's PAUSE), not missed periods, ms. */
const PAUSE_MS = 250;
const round = (value) => (value === null ? null : Math.round(value * 1000) / 1000);
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);

/** Callback work, frame intervals and missed display periods for the callbacks from `fromMs` on. */
function windowFrom(raw, fromMs, hz) {
  const work = [];
  const intervals = [];
  let missed = 0;
  let pauses = 0;
  for (let i = 0; i < raw.ts.length; i++) {
    if (raw.ts[i] < fromMs) continue;
    work.push(raw.work[i]);
    if (i === 0 || raw.ts[i - 1] < fromMs) continue;
    const interval = raw.ts[i] - raw.ts[i - 1];
    if (interval > PAUSE_MS) pauses++;
    else {
      intervals.push(interval);
      // As in the GPU benchmark: each interval spanning n display periods missed n − 1 of them.
      missed += Math.max(0, Math.round((interval / 1000) * hz) - 1);
    }
  }
  work.sort((a, b) => a - b);
  intervals.sort((a, b) => a - b);
  return {
    callbacks: work.length,
    workMs: { median: round(quantile(work, 0.5)), p95: round(quantile(work, 0.95)), p99: round(quantile(work, 0.99)), max: round(work.at(-1) ?? null) },
    intervalMs: { median: round(quantile(intervals, 0.5)), p95: round(quantile(intervals, 0.95)), p99: round(quantile(intervals, 0.99)) },
    missedPeriods: missed,
    pauses,
  };
}

function summarize(run) {
  const { raw } = run;
  const first = raw.ts[0] ?? 0;
  const last = raw.limits.at(-1);
  const fallback = raw.warns.some(([, message]) => message.includes("GPU simulation unavailable"));
  const params = new URL(run.meta.url).searchParams;
  const backend = fallback ? "CPU (GPU setup failed)" : params.has("gpu") ? "GPU" : "CPU";
  // Without ?debug the GPU path reads its live count back only after a drop, and the budget sees the limit.
  const counted = backend !== "GPU" || params.has("debug");
  return {
    ...run.meta,
    backend,
    hooked: raw.hooked,
    hookError: raw.hookError,
    warns: raw.warns.map(([, message]) => message),
    visibilityChanges: raw.visibility.length,
    viewport: `${raw.width}×${raw.height} @ ${raw.dpr}`,
    canvas: raw.canvas,
    renderer: raw.renderer,
    userAgent: raw.userAgent,
    limitChanges: raw.limits.map(([t, limit, live]) => ({ atS: Math.round((t - first) / 100) / 10, limit, live: counted ? live : null })),
    settledLimit: last ? last[1] : null,
    settledAfterS: last ? Math.round((last[0] - first) / 100) / 10 : null,
    lastLive: counted ? raw.lastLive : null,
    overflow: raw.overflow ?? 0,
    whole: windowFrom(raw, first, run.meta.hz),
    afterFirstMinute: windowFrom(raw, first + 60000, run.meta.hz),
  };
}

if (options.summarize) {
  const run = JSON.parse(readFileSync(options.summarize, "utf8"));
  console.log(JSON.stringify(summarize(run), null, 2));
  process.exit(0);
}

const { browser, url, out } = options;
if (!["chrome", "firefox", "swiftshader"].includes(browser) || !url || !out) {
  console.error("Usage: node page-run.mjs --browser chrome|firefox|swiftshader --url <page> --out <file.json> [--seconds 600] [--size WxH] [--hz 60] [--memory-max 3G]");
  process.exit(2);
}
const seconds = Number(options.seconds);
const hz = Number(options.hz);
const hook = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "page-run-hook.js"), "utf8");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connect(address) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(address);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error(`cannot connect to ${address}`)), { once: true });
  });
}

/** A request/response client for CDP or BiDi, which both match replies to requests by `id`. */
function client(ws) {
  let next = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error || message.type === "error") request.reject(new Error(`${request.method}: ${JSON.stringify(message.error)} ${message.message ?? ""}`));
    else request.resolve(message.result);
  });
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { method, resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
}

/** Fails if something already listens on the port, which the run would otherwise connect to and measure. */
async function assertPortFree(port) {
  const inUse = await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
  if (inUse) throw new Error(`port ${port} is in use; close the browser left there or pick another port`);
}

/** The value of a CDP Runtime.evaluate or BiDi script.evaluate result, or an error with the page's exception. */
function value(result) {
  if (result.exceptionDetails) throw new Error(`page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
  return (result.result ?? result).value;
}

/** Waits a few seconds, then stops early if the hook is missing, so a bad setup does not cost the whole run. */
async function checkHook(evaluate) {
  await sleep(5000);
  const state = JSON.parse(await evaluate(HOOK_STATE));
  if (!state.present) throw new Error("the hook did not run: is the URL the river page served by npm run dev:frontend?");
  if (!state.hooked) throw new Error(`the budget hook did not install: ${state.error ?? "import of /src/sim/budget.ts still pending after 5 s"}`);
  if (!state.updates) throw new Error("the page's budget has not run in 5 s: is the URL the river page itself?");
  await sleep(Math.max(0, seconds * 1000 - 5000));
}

async function retry(attempt, tries = 60) {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (error) {
      if (i >= tries) throw error;
      await sleep(500);
    }
  }
}

const HOOK_STATE = `JSON.stringify({ present: !!window.__pageRun, hooked: !!window.__pageRun?.hooked, updates: window.__pageRun?.updates ?? 0, error: window.__pageRun?.hookError ?? null })`;

const COLLECT = `JSON.stringify((() => {
  const R = window.__pageRun;
  const canvas = document.querySelector("#river");
  let renderer;
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  } catch (error) {
    renderer = String(error);
  }
  return {
    ts: Array.from(R.ts.subarray(0, R.n), (v) => Math.round(v * 1000) / 1000),
    work: Array.from(R.work.subarray(0, R.n), (v) => Math.round(v * 1000) / 1000),
    overflow: R.overflow, updates: R.updates, limits: R.limits, warns: R.warns, visibility: R.visibility, lastLive: R.lastLive, hooked: R.hooked, hookError: R.hookError,
    width: innerWidth, height: innerHeight, dpr: devicePixelRatio, canvas: [canvas?.width, canvas?.height],
    renderer, userAgent: navigator.userAgent,
  };
})())`;

function launch(command, args) {
  const capped = options["memory-max"] ? ["systemd-run", ["--user", "--scope", "-q", "-p", `MemoryMax=${options["memory-max"]}`, "-p", "MemorySwapMax=0", command, ...args]] : [command, args];
  return spawn(capped[0], capped[1], { stdio: "ignore" });
}

const FIREFOX_PREFS = [
  // performance.now() is otherwise rounded to 1 ms; unreduced it is 20 µs.
  ["privacy.reduceTimerPrecision", false],
  ["browser.shell.checkDefaultBrowser", false],
  ["browser.aboutwelcome.enabled", false],
  ["browser.startup.homepage_override.mstone", "ignore"],
  ["browser.sessionstore.resume_from_crash", false],
  ["datareporting.policy.dataSubmissionEnabled", false],
  ["toolkit.telemetry.reportingPolicy.firstRun", false],
  ["app.update.auto", false],
];

async function runFirefox(profile) {
  writeFileSync(join(profile, "user.js"), FIREFOX_PREFS.map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`).join("\n"));
  await assertPortFree(options["bidi-port"]);
  const child = launch("firefox", ["--no-remote", "--profile", profile, "--remote-debugging-port", options["bidi-port"], "--kiosk", "about:blank"]);
  try {
    // The BiDi endpoint can accept a connection before it accepts a session; retry both together.
    const { ws, call } = await retry(async () => {
      const ws = await connect(`ws://127.0.0.1:${options["bidi-port"]}/session`);
      const call = client(ws);
      try {
        await call("session.new", { capabilities: {} });
      } catch (error) {
        ws.close();
        throw error;
      }
      return { ws, call };
    });
    const { contexts } = await call("browsingContext.getTree", {});
    const context = contexts[0].context;
    await call("script.addPreloadScript", { functionDeclaration: `() => { ${hook} }` });
    await call("browsingContext.navigate", { context, url, wait: "complete" });
    const evaluate = async (expression) => value(await call("script.evaluate", { expression, target: { context }, awaitPromise: false }));
    await checkHook(evaluate);
    const collected = await evaluate(COLLECT);
    await call("browser.close", {}).catch(() => {});
    ws.close();
    return JSON.parse(collected);
  } finally {
    child.kill();
  }
}

async function runChrome(profile, headless) {
  const port = options["cdp-port"];
  const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check"];
  if (headless) args.push("--headless=new", "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", `--window-size=${options.size.replace("x", ",")}`);
  else args.push("--kiosk");
  await assertPortFree(port);
  const child = launch("google-chrome", [...args, "about:blank"]);
  try {
    const page = await retry(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const target = targets.find((t) => t.type === "page");
      if (!target) throw new Error("no page target yet");
      return target;
    });
    const ws = await connect(page.webSocketDebuggerUrl);
    const call = client(ws);
    await call("Page.enable");
    await call("Page.addScriptToEvaluateOnNewDocument", { source: hook });
    // A page that cannot load does not reject the command; it reports errorText.
    const { errorText } = await call("Page.navigate", { url });
    if (errorText) throw new Error(`cannot load ${url}: ${errorText}`);
    const evaluate = async (expression) => value(await call("Runtime.evaluate", { expression, returnByValue: true }));
    await checkHook(evaluate);
    const collected = await evaluate(COLLECT);
    await call("Browser.close").catch(() => {});
    ws.close();
    return JSON.parse(collected);
  } finally {
    child.kill();
  }
}

const profile = mkdtempSync(join(tmpdir(), `page-run-${browser}-`));
const startedAt = new Date().toISOString();
let raw;
try {
  raw = browser === "firefox" ? await runFirefox(profile) : await runChrome(profile, browser === "swiftshader");
} finally {
  // Let the browser exit before its profile goes.
  await sleep(2000);
  rmSync(profile, { recursive: true, force: true });
}
const run = { meta: { browser, url, seconds, size: browser === "swiftshader" ? options.size : null, hz, startedAt }, raw };
writeFileSync(out, JSON.stringify(run) + "\n");
const summary = summarize(run);
console.log(JSON.stringify({ ...summary, userAgent: undefined }, null, 2));
if (raw.overflow) console.error(`${raw.overflow} callbacks after the first 250,000 were not recorded`);
