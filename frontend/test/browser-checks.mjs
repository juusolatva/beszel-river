// Runs the real-shader browser checks (README, "Browser checks") in headless Chrome, each in a fresh tab,
// against a Vite dev server it starts itself, and exits non-zero if any fails. CI runs it with SwiftShader,
// which checks correctness, not performance. No dependencies beyond Node 24 and Google Chrome.
//
//   node frontend/test/browser-checks.mjs                      # every check, SwiftShader
//   node frontend/test/browser-checks.mjs --only self-check    # one check (repeatable)
//   node frontend/test/browser-checks.mjs --gpu                # the machine's GPU instead (ANGLE on OpenGL)
//
// --chrome PATH      the Chrome binary (default google-chrome)
// --out FILE         also write every check's result and duration as JSON
// --timeout-scale N  multiply every check's time limit (default 1), for slow machines
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    only: { type: "string", multiple: true },
    gpu: { type: "boolean", default: false },
    chrome: { type: "string", default: "google-chrome" },
    out: { type: "string" },
    "timeout-scale": { type: "string", default: "1" },
  },
});

/**
 * Every check: the module and export it calls, a time limit on SwiftShader with room for a slow CI runner,
 * and, for checks that report instead of throwing, the condition their result must meet.
 */
const CHECKS = [
  { name: "renderer", module: "/test/renderer.browser.ts", call: "runRendererBrowserChecks()", seconds: 300 },
  { name: "gpu-draw", module: "/test/renderer.browser.ts", call: "runGpuDrawBrowserChecks()", seconds: 300 },
  { name: "motion", module: "/test/gpu-particles.browser.ts", call: "runGpuMotionBrowserChecks()", seconds: 300 },
  { name: "allocation", module: "/test/gpu-allocation.browser.ts", call: "runGpuAllocationBrowserChecks()", seconds: 300 },
  // Readback delivery is a timing property: 8 frames is the bound measured on hardware (3-6); software
  // rendering only has to show that every readback arrives.
  { name: "live-count", module: "/test/gpu-live-count.browser.ts", call: `runGpuLiveCountBrowserChecks(${options.gpu ? "" : "{ maxDeliveryFrames: 30 }"})`, seconds: 300 },
  // The occupancy gate decided on 2026-11-16 (docs/PLAN.md): the total live count in every five-second
  // window within max(5 particles, 5 %) of the CPU reference. Per-stream windows (`parityPassed`, the fixed
  // per-stream bound Task 3 failed) are reported, not gated.
  { name: "lifecycle", module: "/test/gpu-lifecycle.browser.ts", call: "runGpuLifecycleBrowserChecks()", seconds: 900,
    pass: "result.windows.some((w) => w.slot < 0) && result.windows.filter((w) => w.slot < 0).every((w) => w.pass)" },
  { name: "replay-lifecycle", module: "/test/gpu-replay-lifecycle.browser.ts", call: "runGpuReplayLifecycleChecks()", seconds: 900 },
  { name: "self-check", module: "/test/gpu-self-check.browser.ts", call: "runGpuSelfCheckBrowserChecks()", seconds: 300 },
  // The sound engine on an offline Web Audio context: audible, finite, below full scale, steered by a pulse
  // hit and by the volume. No GPU needed; it renders 20 s of audio four times.
  { name: "audio", module: "/test/audio.browser.ts", call: "runAudioBrowserChecks()", seconds: 300 },
];
/** Result fields left out of the printed summary: per-window and per-step detail. */
const BULKY = new Set(["windows", "transitions", "rotationCurve", "failedWindows", "results", "rng", "lastBirth"]);
const LAUNCH_TIMEOUT_MS = 30000;
/** Node's timers take at most this many ms; a longer check limit would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Vite start attempts, each on a newly chosen port, in case another process takes one first. */
const VITE_ATTEMPTS = 3;
const SERVER_TIMEOUT_MS = 60000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frontend = dirname(dirname(fileURLToPath(import.meta.url)));

const unknown = (options.only ?? []).filter((name) => !CHECKS.some((check) => check.name === name));
const scale = Number(options["timeout-scale"]);
const longest = Math.max(...CHECKS.map((check) => check.seconds)) * 1000;
if (unknown.length) {
  console.error(`Unknown checks: ${unknown.join(", ")}; known: ${CHECKS.map((c) => c.name).join(", ")}`);
  process.exit(2);
}
if (!(Number.isFinite(scale) && scale > 0 && longest * scale <= MAX_TIMER_MS)) {
  console.error(`--timeout-scale must be a positive number up to ${Math.floor(MAX_TIMER_MS / longest)}`);
  process.exit(2);
}
if (options.out && existsSync(options.out)) {
  console.error(`${options.out} exists; choose a new file`);
  process.exit(2);
}
const selected = options.only ? CHECKS.filter((check) => options.only.includes(check.name)) : CHECKS;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Vite's command-line script, resolved from the frontend workspace as Node resolves its imports (npm hoists it). */
function viteBin() {
  const manifest = createRequire(join(frontend, "package.json")).resolve("vite/package.json");
  const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
  return join(dirname(manifest), typeof bin === "string" ? bin : bin.vite);
}

/**
 * Starts Vite in the frontend workspace on a free port and waits until it serves the host page. The port
 * is free when chosen; another process could still take it before Vite binds it, so a Vite that exits
 * gets another port, up to `VITE_ATTEMPTS` times.
 */
async function startVite() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startViteOnce();
    } catch (error) {
      if (attempt >= VITE_ATTEMPTS || !error.viteExited) throw error;
      console.error(`${error.message}; retrying on another port`);
    }
  }
}

async function startViteOnce() {
  const port = await freePort();
  const vite = spawn(process.execPath, [viteBin(), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd: frontend,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + SERVER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (vite.exitCode !== null) throw Object.assign(new Error(`Vite exited with status ${vite.exitCode}`), { viteExited: true });
    try {
      if ((await fetch(`${origin}/test/gpu-benchmark.html`, { signal: AbortSignal.timeout(2000) })).ok) return { vite, origin };
    } catch {}
    await sleep(250);
  }
  vite.kill();
  throw new Error(`Vite did not answer within ${SERVER_TIMEOUT_MS / 1000} s`);
}

/** Starts headless Chrome and returns its DevTools port, read from stderr (it picks a free one). */
function startChrome(profile) {
  const angle = options.gpu ? ["--use-angle=gl", "--enable-gpu"] : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
  const chrome = spawn(options.chrome, [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
    "--headless=new", "--ignore-gpu-blocklist", ...angle, "--window-size=1280,800", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  return new Promise((resolve, reject) => {
    let text = "";
    // A launch that fails stops Chrome too: the caller never gets the process to clean up.
    const fail = (message) => {
      clearTimeout(timer);
      chrome.kill();
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail("Chrome did not report a debugging port"), LAUNCH_TIMEOUT_MS);
    chrome.once("error", (error) => fail(`cannot start ${options.chrome}: ${error.message}`));
    chrome.once("exit", () => fail("Chrome exited before it reported a debugging port"));
    chrome.stderr.setEncoding("utf8");
    const read = (chunk) => {
      text += chunk;
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(text);
      if (!match) return;
      clearTimeout(timer);
      chrome.stderr.off("data", read).resume();
      resolve({ chrome, port: Number(match[1]) });
    };
    chrome.stderr.on("data", read);
  });
}

function connect(address) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(address);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error(`cannot connect to ${address}`)), { once: true });
  });
}

/** CDP requests matched to replies by id; each fails after `timeoutMs` or when the connection closes. */
function client(ws) {
  let next = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
    else request.resolve(message.result);
  });
  ws.addEventListener("close", () => {
    for (const request of pending.values()) request.reject(new Error("the browser closed the debugging connection"));
    pending.clear();
  });
  return (method, params = {}, timeoutMs = 60000) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: no reply in ${timeoutMs / 1000} s`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, { method, resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Leaves bulky per-window detail out, so the log shows what each check measured. */
function summary(result) {
  return isRecord(result) ? Object.fromEntries(Object.entries(result).filter(([key]) => !BULKY.has(key))) : result;
}

/** The expression that imports a check's module, calls it and applies its pass condition, as JSON. */
function checkExpression(check) {
  const condition = check.pass ? `if (!(${check.pass})) throw new Error(${JSON.stringify(`result does not meet ${check.pass}`)});` : "";
  return `(async () => {
    const module = await import(${JSON.stringify(check.module)});
    const result = await module.${check.call};
    ${condition}
    return JSON.stringify(result ?? null);
  })()`;
}

/** Loads the host page in a tab and evaluates one check there; throws the page's error when it fails. */
async function evaluateCheck(call, origin, check) {
  await call("Page.enable");
  const { errorText } = await call("Page.navigate", { url: `${origin}/test/gpu-benchmark.html` });
  if (errorText) throw new Error(`cannot load the host page: ${errorText}`);
  const reply = await call("Runtime.evaluate", { expression: checkExpression(check), awaitPromise: true, returnByValue: true }, check.seconds * scale * 1000);
  if (reply.exceptionDetails) {
    const description = reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text;
    throw new Error(description.split("\n    at ")[0]);
  }
  return JSON.parse(reply.result.value);
}

/** Runs one check in a new tab and returns its outcome; never throws. */
async function runCheck(browserCall, port, origin, check) {
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  let targetId;
  let ws;
  try {
    ({ targetId } = await browserCall("Target.createTarget", { url: "about:blank" }));
    ws = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
    const result = await evaluateCheck(client(ws), origin, check);
    return { name: check.name, passed: true, seconds: seconds(), result };
  } catch (error) {
    return { name: check.name, passed: false, seconds: seconds(), error: error.message };
  } finally {
    ws?.close();
    if (targetId) await browserCall("Target.closeTarget", { targetId }).catch(() => {});
  }
}

const profile = mkdtempSync(join(tmpdir(), "browser-checks-"));
let vite;
let chrome;
const outcomes = [];
try {
  ({ vite, origin: options.origin } = await startVite());
  let port;
  ({ chrome, port } = await startChrome(profile));
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browserWs = await connect(version.webSocketDebuggerUrl);
  const browserCall = client(browserWs);
  console.log(`${version.Browser}, ${options.gpu ? "machine GPU (ANGLE on OpenGL)" : "SwiftShader"}; ${selected.length} check(s)`);
  for (const check of selected) {
    const outcome = await runCheck(browserCall, port, options.origin, check);
    outcomes.push(outcome);
    const detail = outcome.passed ? JSON.stringify(summary(outcome.result)) : outcome.error;
    console.log(`${outcome.passed ? "PASS" : "FAIL"} ${check.name} (${outcome.seconds.toFixed(1)} s): ${detail.length > 600 ? `${detail.slice(0, 600)}…` : detail}`);
  }
  browserWs.close();
} catch (error) {
  console.error(`browser checks could not run: ${error.message}`);
  process.exitCode = 1;
} finally {
  chrome?.kill();
  vite?.kill();
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true });
}
if (options.out) writeFileSync(options.out, JSON.stringify({ gpu: options.gpu, outcomes }, null, 2) + "\n", { flag: "wx" });
const failed = outcomes.filter((outcome) => !outcome.passed);
if (outcomes.length) console.log(`${outcomes.length - failed.length}/${outcomes.length} passed`);
if (failed.length || outcomes.length < selected.length) process.exitCode = 1;
