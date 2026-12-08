// Injected by page-run.mjs before the river page's own scripts. Records every animation-frame callback
// (timestamp and the time spent in it) and every change of the particle budget's limit, without `?debug`,
// which would read GPU live counts back continuously. Under Vite dev, importing /src/sim/budget.ts returns
// the module instance main.ts uses, so patching its prototype reaches the page's budget without changing
// the page. Works only against `npm run dev:frontend`, not a production build.
(() => {
  if (window.__pageRun) return;
  // 10 minutes at 360 Hz; later callbacks are counted in `overflow` but not recorded.
  const CAPACITY = 250000;
  const R = (window.__pageRun = {
    n: 0,
    overflow: 0,
    /** Budget updates seen: none means this is not the river page, or its loop has stopped. */
    updates: 0,
    ts: new Float64Array(CAPACITY),
    work: new Float64Array(CAPACITY),
    /** [page time ms, new limit, live count the budget saw] per limit change. On the GPU path without ?debug that "count" is the limit (`GpuBudgetLive`). */
    limits: [],
    warns: [],
    visibility: [],
    /** The live count of the last budget update: exact on the CPU path; on the GPU path, without ?debug, the limit except shortly after a drop. */
    lastLive: -1,
    hooked: false,
    hookError: null,
  });
  // One closure per callback on both paths: a small cost the paired runs share.
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    raf((now) => {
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
    });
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
})();
