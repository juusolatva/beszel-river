// Runs the river page itself, without `?debug`, for a fixed time in one fresh browser, with
// page-run-hook.js installed before the page's scripts, then saves every animation-frame callback and every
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
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { installPageRunHook } from "./page-run-hook.js";

const { values: options } = parseArgs({
  options: {
    browser: { type: "string" },
    url: { type: "string" },
    seconds: { type: "string", default: "600" },
    out: { type: "string" },
    size: { type: "string", default: "1280x800" },
    hz: { type: "string", default: "60" },
    "memory-max": { type: "string" },
    summarize: { type: "string" },
  },
});

/** Intervals longer than this are pauses (the budget's PAUSE), not missed periods, ms. */
const PAUSE_MS = 250;
/** How long the hook gets to show that the page's budget runs before the run is abandoned, ms. */
const HOOK_CHECK_MS = 5000;
/** A run whose page records no callback for this long has stopped, ms. */
const STALL_MS = 10000;
/** Longest wait for one protocol reply; a browser that stops answering fails the run instead of hanging it, ms. */
const REQUEST_TIMEOUT_MS = 60000;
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
  const params = new URL(run.meta.url).searchParams;
  const fallback = raw.warns.some(([, message]) => message.includes("GPU simulation unavailable"));
  // Runs recorded before the hook watched GpuBudgetLive (2026-12-08) carry no `gpu`; their URL decides.
  const gpu = raw.gpu ?? (params.has("gpu") && !fallback);
  const backend = gpu ? "GPU" : fallback ? "CPU (GPU setup failed)" : "CPU";
  // Without ?debug the GPU path reads its live count back only after a drop, and the budget sees the limit.
  const counted = !gpu || params.has("debug");
  const initial = raw.initialLimit ?? null;
  return {
    ...run.meta,
    backend,
    complete: raw.stoppedAtS === undefined || raw.stoppedAtS === null,
    lastCallbackS: raw.ts.length ? Math.round((raw.ts.at(-1) - first) / 100) / 10 : null,
    hooked: raw.hooked,
    hookError: raw.hookError,
    warns: raw.warns.map(([, message]) => message),
    visibilityChanges: raw.visibility.length,
    viewport: `${raw.width}×${raw.height} @ ${raw.dpr}`,
    canvas: raw.canvas,
    renderer: raw.renderer,
    userAgent: raw.userAgent,
    limitChanges: raw.limits.map(([t, limit, live]) => ({ atS: Math.round((t - first) / 100) / 10, limit, live: counted ? live : null })),
    // Without changes the budget kept its first limit from the start.
    settledLimit: last ? last[1] : initial,
    settledAfterS: last ? Math.round((last[0] - first) / 100) / 10 : initial === null ? null : 0,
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
const seconds = Number(options.seconds);
const hz = Number(options.hz);
const usage = "Usage: node page-run.mjs --browser chrome|firefox|swiftshader --url <page> --out <new file.json> [--seconds 600] [--size WxH] [--hz 60] [--memory-max 3G]";
const problem = !["chrome", "firefox", "swiftshader"].includes(browser) || !url || !out
  ? usage
  : !Number.isFinite(seconds) || seconds * 1000 <= HOOK_CHECK_MS
    ? `--seconds must be a number above ${HOOK_CHECK_MS / 1000}`
    : !Number.isFinite(hz) || hz <= 0
      ? "--hz must be a positive number"
      : !/^\d+x\d+$/.test(options.size)
        ? "--size must be WxH, such as 1280x800"
        : existsSync(out)
          ? `${out} exists; choose a new file rather than replace an earlier run`
          : null;
if (problem) {
  console.error(problem);
  process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connect(address) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(address);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error(`cannot connect to ${address}`)), { once: true });
  });
}

/**
 * A request/response client for CDP or BiDi, which both match replies to requests by `id`. Requests fail
 * when the connection closes or the browser does not answer in time, so a crashed browser ends the run.
 */
function client(ws) {
  let next = 0;
  const pending = new Map();
  const settle = (id) => {
    const request = pending.get(id);
    if (!request) return undefined;
    pending.delete(id);
    clearTimeout(request.timer);
    return request;
  };
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = settle(message.id);
    if (!request) return;
    if (message.error || message.type === "error") request.reject(new Error(`${request.method}: ${JSON.stringify(message.error)} ${message.message ?? ""}`));
    else request.resolve(message.result);
  });
  const failAll = (reason) => {
    for (const id of [...pending.keys()]) settle(id).reject(new Error(reason));
  };
  ws.addEventListener("close", () => failAll("the browser closed the debugging connection"));
  ws.addEventListener("error", () => failAll("the debugging connection failed"));
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => settle(id)?.reject(new Error(`${method}: no reply in ${REQUEST_TIMEOUT_MS / 1000} s`)), REQUEST_TIMEOUT_MS);
      pending.set(id, { method, resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        settle(id);
        reject(error);
      }
    });
}

/** The value of a CDP Runtime.evaluate or BiDi script.evaluate result, or an error with the page's exception. */
function value(result) {
  if (result.exceptionDetails) throw new Error(`page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
  return (result.result ?? result).value;
}

const STATE = `JSON.stringify({ present: !!window.__pageRun, hooked: !!window.__pageRun?.hooked, updates: window.__pageRun?.updates ?? 0, callbacks: (window.__pageRun?.n ?? 0) + (window.__pageRun?.overflow ?? 0), error: window.__pageRun?.hookError ?? null })`;

/**
 * Waits out the run, checking the page every few seconds with a small evaluation. Stops at once if the hook
 * is missing, so a bad setup does not cost the whole run, and early if the page stops calling back,
 * returning the seconds into the run when that was noticed (null when it ran throughout); such a run is saved
 * but marked incomplete.
 */
async function waitRun(evaluate) {
  const start = Date.now();
  await sleep(HOOK_CHECK_MS);
  let state = JSON.parse(await evaluate(STATE));
  if (!state.present) throw new Error("the hook did not run: is the URL the river page served by npm run dev:frontend?");
  if (!state.hooked) throw new Error(`the budget hook did not install: ${state.error ?? "import of /src/sim/budget.ts still pending"}`);
  if (!state.updates) throw new Error("the page's budget has not run: is the URL the river page itself?");
  let callbacks = state.callbacks;
  let lastProgress = Date.now();
  while (Date.now() - start < seconds * 1000) {
    await sleep(Math.min(STALL_MS / 2, seconds * 1000 - (Date.now() - start)));
    state = JSON.parse(await evaluate(STATE));
    if (state.callbacks > callbacks) {
      callbacks = state.callbacks;
      lastProgress = Date.now();
    } else if (Date.now() - lastProgress >= STALL_MS) return Math.round((lastProgress - start) / 100) / 10;
  }
  return null;
}

/** Reads the port the browser picked for itself from its fresh profile, so concurrent runs cannot meet. */
async function portFile(path, parse) {
  for (let i = 0; i < 120; i++) {
    try {
      const port = parse(readFileSync(path, "utf8"));
      if (port) return port;
    } catch {
      // Not written yet.
    }
    await sleep(250);
  }
  throw new Error(`the browser did not report its debugging port in ${path}`);
}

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
    overflow: R.overflow, updates: R.updates, initialLimit: R.initialLimit, gpu: R.gpu, limits: R.limits,
    warns: R.warns, visibility: R.visibility, lastLive: R.lastLive, hooked: R.hooked, hookError: R.hookError,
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
  // Port 0: Firefox picks a free port and writes it to the profile.
  const child = launch("firefox", ["--no-remote", "--profile", profile, "--remote-debugging-port", "0", "--kiosk", "about:blank"]);
  let ws;
  try {
    const port = await portFile(join(profile, "WebDriverBiDiServer.json"), (text) => JSON.parse(text).ws_port);
    // The BiDi endpoint can accept a connection before it accepts a session; retry both together.
    let call;
    ({ ws, call } = await retry(async () => {
      const socket = await connect(`ws://127.0.0.1:${port}/session`);
      const send = client(socket);
      try {
        await send("session.new", { capabilities: {} });
      } catch (error) {
        socket.close();
        throw error;
      }
      return { ws: socket, call: send };
    }));
    const { contexts } = await call("browsingContext.getTree", {});
    const context = contexts[0].context;
    await call("script.addPreloadScript", { functionDeclaration: String(installPageRunHook) });
    // "interactive", not "complete": the hook check below catches a page that never finishes loading.
    await call("browsingContext.navigate", { context, url, wait: "interactive" });
    const evaluate = async (expression) => value(await call("script.evaluate", { expression, target: { context }, awaitPromise: false }));
    const stoppedAtS = await waitRun(evaluate);
    const collected = JSON.parse(await evaluate(COLLECT));
    await call("browser.close", {}).catch(() => {});
    return { ...collected, stoppedAtS };
  } finally {
    ws?.close();
    child.kill();
  }
}

async function runChrome(profile, headless) {
  // Port 0: Chrome picks a free port and writes it to the profile.
  const args = [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check"];
  if (headless) args.push("--headless=new", "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", `--window-size=${options.size.replace("x", ",")}`);
  else args.push("--kiosk");
  const child = launch("google-chrome", [...args, "about:blank"]);
  let ws;
  try {
    const port = await portFile(join(profile, "DevToolsActivePort"), (text) => Number.parseInt(text.split("\n")[0], 10));
    const page = await retry(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })).json();
      const target = targets.find((t) => t.type === "page");
      if (!target) throw new Error("no page target yet");
      return target;
    });
    ws = await connect(page.webSocketDebuggerUrl);
    const call = client(ws);
    await call("Page.enable");
    await call("Page.addScriptToEvaluateOnNewDocument", { source: `(${installPageRunHook})();` });
    // A page that cannot load does not reject the command; it reports errorText.
    const { errorText } = await call("Page.navigate", { url });
    if (errorText) throw new Error(`cannot load ${url}: ${errorText}`);
    const evaluate = async (expression) => value(await call("Runtime.evaluate", { expression, returnByValue: true }));
    const stoppedAtS = await waitRun(evaluate);
    const collected = JSON.parse(await evaluate(COLLECT));
    await call("Browser.close").catch(() => {});
    return { ...collected, stoppedAtS };
  } finally {
    ws?.close();
    child.kill();
  }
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
// "wx": never replace an earlier run, even one written since the check at startup.
writeFileSync(out, JSON.stringify(run) + "\n", { flag: "wx" });
const summary = summarize(run);
console.log(JSON.stringify({ ...summary, userAgent: undefined }, null, 2));
if (raw.overflow) console.error(`${raw.overflow} callbacks after the first 250,000 were not recorded`);
if (!summary.complete) {
  console.error(`The page stopped calling back (last callback ${summary.lastCallbackS} s after the first); ${out} holds the partial run, marked incomplete`);
  process.exit(1);
}
