// Runs the river page itself, without `?debug`, for a fixed time in one fresh browser, with
// page-run-hook.js installed before the page's scripts, then saves every animation-frame callback and every
// budget limit change with a summary (GPU production proposal, acceptance runs 3 and 4; README, "Page
// runs"). Needs `npm run dev:frontend`; no dependencies beyond Node 24.
//
//   node frontend/test/page-run.mjs --browser chrome --url 'http://localhost:5173/?demo&seed=7' --seconds 600 --out run.json  # &cpu for the CPU path
//   node frontend/test/page-run.mjs --summarize run.json
//
// --browser chrome       headed Google Chrome in kiosk mode (full screen), driven over CDP
// --browser firefox      headed Firefox in kiosk mode, driven over WebDriver BiDi, timer precision unreduced
// --browser swiftshader  headless Chrome with SwiftShader WebGL; --size WxH sets the window (default 1280x800)
// --browser android      Chrome on the Android phone adb sees (USB or wireless debugging; ANDROID_SERIAL picks one), in a new
//                        tab of its running browser, not a fresh one; the phone reaches a localhost URL through `adb reverse`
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
/** Longest wait for one adb command; a wedged adb server or device connection fails the run instead of hanging it, ms. */
const ADB_TIMEOUT_MS = 30000;
/** Longest wait for a launched browser to report its debugging port, ms. */
const LAUNCH_TIMEOUT_MS = 30000;
const round = (value) => (value === null ? null : Math.round(value * 1000) / 1000);
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
const seconds1 = (ms) => Math.round(ms / 100) / 10;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Median, p95 and p99 of `values`, which it sorts in place. */
function distribution(values) {
  values.sort((a, b) => a - b);
  return { median: round(quantile(values, 0.5)), p95: round(quantile(values, 0.95)), p99: round(quantile(values, 0.99)) };
}

/** Callback work, frame intervals and missed display periods for the callbacks from `fromMs` on. */
function windowFrom(raw, fromMs, hz) {
  // Timestamps only grow, so the window is a tail of the arrays.
  const start = raw.ts.findIndex((t) => t >= fromMs);
  const ts = start < 0 ? [] : raw.ts.slice(start);
  const work = start < 0 ? [] : raw.work.slice(start);
  const gaps = ts.slice(1).map((t, i) => t - ts[i]);
  const intervals = gaps.filter((gap) => gap <= PAUSE_MS);
  return {
    callbacks: work.length,
    workMs: { ...distribution(work), max: round(work.at(-1) ?? null) },
    intervalMs: distribution(intervals),
    // As in the GPU benchmark: each interval spanning n display periods missed n − 1 of them.
    missedPeriods: intervals.reduce((sum, gap) => sum + Math.max(0, Math.round((gap / 1000) * hz) - 1), 0),
    pauses: gaps.length - intervals.length,
  };
}

/** Which simulation the page ran, and whether the budget's live counts are real counts there. */
function backendOf(run) {
  const params = new URL(run.meta.url).searchParams;
  const fallback = run.raw.warns.some(([, message]) => message.includes("GPU simulation unavailable"));
  // Runs recorded before the hook watched GpuBudgetLive (2026-12-08) carry no `gpu`; their URL decides.
  const gpu = run.raw.gpu ?? (params.has("gpu") && !fallback);
  const name = fallback ? "CPU (GPU setup failed)" : "CPU";
  // Without ?debug the GPU path reads its live count back only after a drop, and the budget sees the limit.
  return { backend: gpu ? "GPU" : name, counted: !gpu || params.has("debug") };
}

/** The limit the budget ended with and when it got there; without changes, its first limit from the start. */
function settledOf(raw, first) {
  const last = raw.limits.at(-1);
  if (last) return { settledLimit: last[1], settledAfterS: seconds1(last[0] - first) };
  const initial = raw.initialLimit ?? null;
  return { settledLimit: initial, settledAfterS: initial === null ? null : 0 };
}

function summarize(run) {
  const { raw } = run;
  const first = raw.ts[0] ?? 0;
  const { backend, counted } = backendOf(run);
  return {
    ...run.meta,
    backend,
    complete: raw.stoppedAtS == null,
    lastCallbackS: raw.ts.length ? seconds1(raw.ts.at(-1) - first) : null,
    hooked: raw.hooked,
    hookError: raw.hookError,
    warns: raw.warns.map(([, message]) => message),
    visibilityChanges: raw.visibility.length,
    viewport: `${raw.width}×${raw.height} @ ${raw.dpr}`,
    canvas: raw.canvas,
    renderer: raw.renderer,
    userAgent: raw.userAgent,
    limitChanges: raw.limits.map(([t, limit, live]) => ({ atS: seconds1(t - first), limit, live: counted ? live : null })),
    ...settledOf(raw, first),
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
const USAGE = "Usage: node page-run.mjs --browser chrome|firefox|swiftshader|android --url <page> --out <new file.json> [--seconds 600] [--size WxH] [--hz 60] [--memory-max 3G]";
const CHECKS = [
  [() => !["chrome", "firefox", "swiftshader", "android"].includes(browser) || !url || !out, USAGE],
  [() => !(seconds * 1000 > HOOK_CHECK_MS), `--seconds must be a number above ${HOOK_CHECK_MS / 1000}`],
  [() => !(hz > 0 && Number.isFinite(hz)), "--hz must be a positive number"],
  [() => !/^\d+x\d+$/.test(options.size), "--size must be WxH, such as 1280x800"],
  [() => browser === "android" && options["memory-max"], "--memory-max limits a browser on this machine, not Chrome on a phone"],
  [() => existsSync(out), `${out} exists; choose a new file rather than replace an earlier run`],
];
const problem = CHECKS.find(([failed]) => failed());
if (problem) {
  console.error(problem[1]);
  process.exit(2);
}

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
    pending.delete(id);
    if (request) clearTimeout(request.timer);
    return request;
  };
  const failAll = (reason) => [...pending.keys()].forEach((id) => settle(id).reject(new Error(reason)));
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = settle(message.id);
    const failed = message.error || message.type === "error";
    if (failed) request?.reject(new Error(`${request.method}: ${JSON.stringify(message.error)} ${message.message ?? ""}`));
    else request?.resolve(message.result);
  });
  ws.addEventListener("close", () => failAll("the browser closed the debugging connection"));
  ws.addEventListener("error", () => failAll("the debugging connection failed"));
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => settle(id)?.reject(new Error(`${method}: no reply in ${REQUEST_TIMEOUT_MS / 1000} s`)), REQUEST_TIMEOUT_MS);
      // A request left pending by a failed run must not keep the process alive.
      timer.unref();
      pending.set(id, { method, resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
}

/** The value of a CDP Runtime.evaluate or BiDi script.evaluate result, or an error with the page's exception. */
function value(result) {
  if (result.exceptionDetails) throw new Error(`page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
  return (result.result ?? result).value;
}

const STATE = `JSON.stringify({ present: !!window.__pageRun, hooked: !!window.__pageRun?.hooked, updates: window.__pageRun?.updates ?? 0, callbacks: (window.__pageRun?.n ?? 0) + (window.__pageRun?.overflow ?? 0), error: window.__pageRun?.hookError ?? null })`;

/** Stops the run at once if the hook is missing, so a bad setup does not cost the whole run. */
function assertHooked(state) {
  if (!state.present) throw new Error("the hook did not run: is the URL the river page served by npm run dev:frontend?");
  if (!state.hooked) throw new Error(`the budget hook did not install: ${state.error ?? "import of /src/sim/budget.ts still pending"}`);
  if (!state.updates) throw new Error("the page's budget has not run: is the URL the river page itself?");
}

/**
 * Waits out the run, checking the page every few seconds with a small evaluation. Returns the seconds into
 * the run when the page was seen to have stopped calling back, or null when it ran throughout; such a run is
 * saved but marked incomplete.
 */
async function waitRun(evaluate) {
  const start = Date.now();
  const end = start + seconds * 1000;
  await sleep(HOOK_CHECK_MS);
  let state = JSON.parse(await evaluate(STATE));
  assertHooked(state);
  let lastProgress = Date.now();
  let callbacks = state.callbacks;
  while (Date.now() < end) {
    await sleep(Math.min(STALL_MS / 2, end - Date.now()));
    state = JSON.parse(await evaluate(STATE));
    if (state.callbacks > callbacks) lastProgress = Date.now();
    else if (Date.now() - lastProgress >= STALL_MS) return seconds1(lastProgress - start);
    callbacks = state.callbacks;
  }
  return null;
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

/** Starts the browser with its stderr piped, where it reports the debugging port it picked (port 0). */
function launch(command, args) {
  const memoryMax = options["memory-max"];
  const [file, argv] = memoryMax ? ["systemd-run", ["--user", "--scope", "-q", "-p", `MemoryMax=${memoryMax}`, "-p", "MemorySwapMax=0", command, ...args]] : [command, args];
  return spawn(file, argv, { stdio: ["ignore", "ignore", "pipe"] });
}

/**
 * The debugging port the browser reports on stderr once it listens. Each run's browser picks a free port
 * itself, so concurrent runs cannot attach to each other's browser.
 */
function listeningPort(child, pattern) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("the browser did not report a debugging port")), LAUNCH_TIMEOUT_MS);
    child.once("exit", () => reject(new Error("the browser exited before it reported a debugging port")));
    child.stderr.setEncoding("utf8");
    const read = (chunk) => {
      text += chunk;
      const match = pattern.exec(text);
      if (!match) return;
      clearTimeout(timer);
      // Keep draining stderr so the browser never blocks on a full pipe.
      child.stderr.off("data", read).resume();
      resolve(Number(match[1]));
    };
    child.stderr.on("data", read);
  });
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

/** A BiDi session; the endpoint can accept a connection before it accepts a session, so retry both together. */
function bidiSession(port) {
  return retry(async () => {
    const ws = await connect(`ws://127.0.0.1:${port}/session`);
    const call = client(ws);
    try {
      await call("session.new", { capabilities: {} });
    } catch (error) {
      ws.close();
      throw error;
    }
    return { ws, call };
  });
}

async function runFirefox(profile) {
  writeFileSync(join(profile, "user.js"), FIREFOX_PREFS.map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`).join("\n"));
  const child = launch("firefox", ["--no-remote", "--profile", profile, "--remote-debugging-port", "0", "--kiosk", "about:blank"]);
  let session;
  try {
    session = await bidiSession(await listeningPort(child, /WebDriver BiDi listening on ws:\/\/127\.0\.0\.1:(\d+)/));
    const { call } = session;
    const { contexts } = await call("browsingContext.getTree", {});
    const context = contexts[0].context;
    await call("script.addPreloadScript", { functionDeclaration: String(installPageRunHook) });
    // "interactive", not "complete": the hook check catches a page that never finishes loading.
    await call("browsingContext.navigate", { context, url, wait: "interactive" });
    const evaluate = async (expression) => value(await call("script.evaluate", { expression, target: { context }, awaitPromise: false }));
    const stoppedAtS = await waitRun(evaluate);
    const collected = JSON.parse(await evaluate(COLLECT));
    await call("browser.close", {}).catch(() => {});
    return { ...collected, stoppedAtS };
  } finally {
    session?.ws.close();
    child.kill();
  }
}

/** The CDP endpoint of the browser's first page. */
function pageTarget(port) {
  return retry(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })).json();
    const target = targets.find((t) => t.type === "page");
    if (!target) throw new Error("no page target yet");
    return target.webSocketDebuggerUrl;
  });
}

/**
 * Installs the hook in a CDP page, loads the river page, waits out the run and returns what the hook
 * recorded. Closing the page or browser is the caller's job.
 */
async function runCdpPage(ws) {
  const call = client(ws);
  await call("Page.enable");
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `(${installPageRunHook})();` });
  // A page that cannot load does not reject the command; it reports errorText.
  const { errorText } = await call("Page.navigate", { url });
  if (errorText) throw new Error(`cannot load ${url}: ${errorText}`);
  const evaluate = async (expression) => value(await call("Runtime.evaluate", { expression, returnByValue: true }));
  const stoppedAtS = await waitRun(evaluate);
  const collected = JSON.parse(await evaluate(COLLECT));
  return { call, raw: { ...collected, stoppedAtS } };
}

async function runChrome(profile, headless) {
  const args = [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check"];
  const mode = headless ? ["--headless=new", "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", `--window-size=${options.size.replace("x", ",")}`] : ["--kiosk"];
  const child = launch("google-chrome", [...args, ...mode, "about:blank"]);
  let ws;
  try {
    ws = await connect(await pageTarget(await listeningPort(child, /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)));
    const { call, raw } = await runCdpPage(ws);
    await call("Browser.close").catch(() => {});
    return raw;
  } finally {
    ws?.close();
    child.kill();
  }
}

/** Runs adb and returns its trimmed standard output, or fails with its error message or after ADB_TIMEOUT_MS. */
function adb(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("adb", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`adb ${args.join(" ")}: no reply in ${ADB_TIMEOUT_MS / 1000} s`));
    }, ADB_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`cannot run adb: ${error.message}`));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`adb ${args.join(" ")}: ${stderr.trim() || `exit status ${code}`}`));
    });
  });
}

/**
 * Makes the phone's localhost:`port` reach the same port here, keeping a forwarding that already does. Fails
 * rather than replace one that leads elsewhere. Returns the cleanup, which removes only a forwarding it added.
 */
async function reversePort(port) {
  const spec = `tcp:${port}`;
  // `adb reverse --list` prints "<transport> <phone side> <this side>" per forwarding.
  const existing = (await adb(["reverse", "--list"])).split("\n").map((line) => line.trim().split(/\s+/)).find((fields) => fields[1] === spec);
  if (existing) {
    if (existing[2] !== spec) throw new Error(`the phone's ${spec} already forwards to ${existing[2]} here; remove it (adb reverse --remove ${spec}) or serve the page on another port`);
    return async () => {};
  }
  await adb(["reverse", spec, spec]);
  return () => adb(["reverse", "--remove", spec]).catch((error) => console.error(`could not remove the phone's forwarding: ${error.message}`));
}

/** The local port of a new forwarding to the phone's Chrome DevTools socket; tcp:0 lets adb pick a free one. */
async function forwardDevtools() {
  const reply = await adb(["forward", "tcp:0", "localabstract:chrome_devtools_remote"]);
  // adb prints the port it picked on a line of its own; anything else means the forwarding cannot be used.
  const port = Number(/^(\d+)$/m.exec(reply)?.[1]);
  if (!(port > 0)) throw new Error(`adb forward reported no port: ${JSON.stringify(reply)}`);
  return port;
}

/**
 * Runs the page in a new tab of the phone's running Chrome. Not a fresh browser: its profile and other tabs
 * stay, so it refuses to start while a page of the same origin is open there (another run, or a leftover).
 * Chrome must be open on an unlocked screen, and the screen must stay on for the whole run. The tab and the
 * forwardings are removed afterwards, also when the run fails or is stopped with Ctrl-C or SIGTERM.
 */
async function runAndroid() {
  const page = new URL(url);
  let unreverse = async () => {};
  let local;
  let browserWs;
  let browserCall;
  let ws;
  let targetId;
  // closeTarget's success flag is deprecated, and Android Chrome closes a tab after answering, so a closed tab
  // is one the browser stops listing within a few seconds.
  const tabListed = async () => {
    const { targetInfos } = await browserCall("Target.getTargets").catch(() => ({ targetInfos: [] }));
    return targetInfos.some((info) => info.targetId === targetId);
  };
  const closeTab = async () => {
    for (let attempt = 0; targetId && browserCall && attempt < 2; attempt++) {
      await browserCall("Target.closeTarget", { targetId }).catch(() => {});
      for (let check = 0; check < 15 && (await tabListed()); check++) await sleep(200);
      if (!(await tabListed())) targetId = null;
    }
    if (targetId) console.error(`could not close the run's tab on the phone (${page.origin}); close it by hand`);
  };
  let cleaning;
  const cleanup = () =>
    (cleaning ??= (async () => {
      ws?.close();
      await closeTab();
      browserWs?.close();
      if (local) await adb(["forward", "--remove", `tcp:${local}`]).catch((error) => console.error(`could not remove the DevTools forwarding: ${error.message}`));
      await unreverse();
    })());
  const onSignal = (signal) => cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    // The phone's own localhost is the phone; reverse forwarding sends it to the Vite server here.
    if (["localhost", "127.0.0.1"].includes(page.hostname)) unreverse = await reversePort(page.port || (page.protocol === "https:" ? "443" : "80"));
    local = await forwardDevtools();
    browserWs = await retry(() => connect(`ws://127.0.0.1:${local}/devtools/browser`), 10);
    browserCall = client(browserWs);
    const { targetInfos } = await browserCall("Target.getTargets");
    const open = targetInfos.filter((info) => info.type === "page" && URL.canParse(info.url) && new URL(info.url).origin === page.origin);
    if (open.length) throw new Error(`${open.length} tab(s) of ${page.origin} already open in Chrome on the phone; close them first`);
    // Android Chrome answers /json/new with "Could not create new page"; the browser target can open a tab.
    ({ targetId } = await browserCall("Target.createTarget", { url: "about:blank" }));
    await browserCall("Target.activateTarget", { targetId }).catch(() => {});
    ws = await connect(`ws://127.0.0.1:${local}/devtools/page/${targetId}`);
    return (await runCdpPage(ws)).raw;
  } finally {
    // Handlers stay until cleanup ends, so a signal during it waits for the same cleanup instead of cutting it short.
    await cleanup();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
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

const startedAt = new Date().toISOString();
let raw;
if (browser === "android") {
  raw = await runAndroid();
} else {
  const profile = mkdtempSync(join(tmpdir(), `page-run-${browser}-`));
  try {
    raw = browser === "firefox" ? await runFirefox(profile) : await runChrome(profile, browser === "swiftshader");
  } finally {
    // Let the browser exit before its profile goes.
    await sleep(2000);
    rmSync(profile, { recursive: true, force: true });
  }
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
