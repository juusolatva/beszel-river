/**
 * Installed by page-run.mjs before the river page's own scripts; the runner sends this function's source to
 * the browser, so it must not refer to anything outside its body. It records every animation-frame callback
 * (timestamp and the time spent in it) and every change of the particle budget's limit, without `?debug`,
 * which would read GPU live counts back continuously. Under Vite dev, importing /src/sim/budget.ts returns the
 * module instance main.ts uses, so patching its prototype reaches the page's budget without changing the page.
 * Works only against `npm run dev:frontend`, not a production build.
 */
export function installPageRunHook() {
  if (window.__pageRun) return;
  // 10 minutes at 360 Hz; later callbacks are counted in `overflow` but not recorded.
  const CAPACITY = 250000;
  const R = (window.__pageRun = {
    n: 0,
    overflow: 0,
    ts: new Float64Array(CAPACITY),
    work: new Float64Array(CAPACITY),
    /** Budget updates seen: none means this is not the river page, or its loop has stopped. */
    updates: 0,
    /** The limit before the first update: the settled limit of a run without changes. */
    initialLimit: null,
    /** [page time ms, new limit, live count the budget saw] per limit change. On the GPU path without ?debug that "count" is the limit (`GpuBudgetLive`). */
    limits: [],
    /** The live count of the last budget update: exact on the CPU path; on the GPU path, without ?debug, the limit except shortly after a drop. */
    lastLive: -1,
    /** Whether the page asked `GpuBudgetLive` for a live count, so ran the GPU simulation, whatever the URL says. */
    gpu: false,
    warns: [],
    visibility: [],
    hooked: false,
    hookError: null,
  });
  // One wrapper per page callback, made once: the page passes the same `frame` every time, so scheduling the
  // next frame inside a measured callback allocates nothing.
  const raf = window.requestAnimationFrame.bind(window);
  const wrappers = new WeakMap();
  const wrap = (callback) => (now) => {
    const start = performance.now();
    try {
      callback(now);
    } finally {
      if (R.n < CAPACITY) {
        R.ts[R.n] = now;
        R.work[R.n] = performance.now() - start;
        R.n++;
      } else R.overflow++;
    }
  };
  window.requestAnimationFrame = (callback) => {
    let wrapper = wrappers.get(callback);
    if (!wrapper) wrappers.set(callback, (wrapper = wrap(callback)));
    return raf(wrapper);
  };
  // main.ts warns when the GPU simulation cannot be set up and the page falls back to the CPU.
  const warn = console.warn.bind(console);
  console.warn = (...args) => {
    R.warns.push([performance.now(), args.map(String).join(" ")]);
    warn(...args);
  };
  document.addEventListener("visibilitychange", () => R.visibility.push([performance.now(), document.visibilityState]));
  import("/src/sim/budget.ts")
    .then(({ ParticleBudget }) => {
      const update = ParticleBudget.prototype.update;
      ParticleBudget.prototype.update = function (interval, live, workSeconds) {
        if (R.initialLimit === null) R.initialLimit = this.limit;
        const changed = update.call(this, interval, live, workSeconds);
        R.updates++;
        R.lastLive = live;
        if (changed) {
          R.limits.push([performance.now(), this.limit, live]);
          console.info(`[page-run] limit ${this.limit} at ${(performance.now() / 1000).toFixed(1)} s (live ${live})`);
        }
        return changed;
      };
      R.hooked = true;
    })
    .catch((error) => (R.hookError = String(error)));
  // The CPU path loads this module only for the hook, which evaluates it but sets up no GPU state.
  import("/src/gpu-backend.ts")
    .then(({ GpuBudgetLive }) => {
      const live = GpuBudgetLive.prototype.live;
      GpuBudgetLive.prototype.live = function (limit) {
        R.gpu = true;
        return live.call(this, limit);
      };
    })
    .catch((error) => (R.hookError ??= `gpu-backend: ${error}`));
}
