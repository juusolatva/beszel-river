# GPU acceptance runs 3 (X280 part) and 4: the page itself, and software rendering — 2026-12-08

**Result: on the X280 the page itself does 66–83 % less callback work on the GPU path, in both browsers, with no
more missed display periods and the same number of live particles, and the budget never drops on either path.
On a software renderer the GPU path draws fewer frames and stalls after every budget drop, which supports
keeping software renderers on the CPU.** Run 3's X280 part passes the
[gate](../PLAN.md#gpu-production-proposal--2026-11-28): callback work and missed periods in the timed runs
(one run per cell, so without a run-to-run range), occupancy parity in a separate `?debug` run of the same page.
Run 3's by-eye `?demo` check and its phone part, and run 2, are not part of this record.

## Runs

`frontend/test/page-run.mjs` (README, "Page runs"): the river page itself, without `?debug`, for 600 s in one
fresh browser per run, with `test/page-run-hook.js` injected before the page's scripts. The hook records every
animation-frame callback (its timestamp and the time spent in it, which includes the page's simulation,
rendering submission and budget) and every limit change of the page's `ParticleBudget`, which it patches
through the module instance Vite dev serves, so the page's code is unchanged. Missed display periods are counted
as in the GPU benchmark: an interval spanning n periods missed n − 1; intervals above 0.25 s count as pauses.
The runs used the tool's first version (`9da772f`). Review fixes since then change how it launches browsers
and handles failures, and its hook now reuses one wrapper per callback instead of allocating a closure per frame
and also loads `gpu-backend.ts` on the CPU path to tell the paths apart; the summaries of these runs are
unchanged under the current `--summarize`.

- **Page:** `http://localhost:5173/?demo&seed=7` (CPU path) and the same with `&gpu` (GPU path), under
  `npm run dev:frontend`. Demo frames (4 streams, one frame a second), since this laptop has no bridge
  configuration (user decision, 2026-12-08); the seed gives both paths the same frames. Default pool and
  adaptive budget (10,000 particles). Before the switch the GPU path is `?gpu`; after it, it is the default and
  the CPU path `?cpu`.
- **Commit:** `bb0c847` (`main` after #166).
- **Machine:** X280 (Fedora 44, kernel 7.3.6, UHD Graphics 620, 60.05 Hz panel at 1920×1080), on AC with the
  battery at 100 %, powersave governor, nothing else running. Runs started 18:35–19:48 UTC, one after another,
  20 s apart.
- **Run 3:** headed, full screen (kiosk mode), in the order Chrome CPU, Chrome GPU, Firefox GPU, Firefox CPU.
  Chrome 158 over CDP; Firefox 161 over WebDriver BiDi with `privacy.reduceTimerPrecision` off. Chrome rounds
  `performance.now()` to 0.1 ms on this page, so its callback work has that resolution; Firefox's has 20 µs.
  Missed periods at 60.05 Hz.
- **Run 4:** headless Chrome 158 with SwiftShader (`--use-angle=swiftshader --enable-unsafe-swiftshader`),
  window 960×640 and 1920×1080 (viewports 960×553 and 1920×993 at DPR 1, the rest is the window frame), in
  the order CPU, GPU at 960×640, then GPU, CPU at 1920×1080. SwiftShader runs on the X280's CPU, so this
  measures what a visitor without hardware WebGL would see on a laptop like it. Missed periods at 60 Hz, the
  headless frame rate.

Raw runs, one JSON per run (`meta`, and `raw` with every callback timestamp and work time in ms rounded to 1 µs,
the limit changes, warnings and visibility changes); `node frontend/test/page-run.mjs --summarize <file>`
recomputes the figures below:
[run 3 Chrome CPU](2026-12-08-gpu-accept-run3-x280-chrome-cpu.json),
[Chrome GPU](2026-12-08-gpu-accept-run3-x280-chrome-gpu.json),
[Firefox CPU](2026-12-08-gpu-accept-run3-x280-firefox-cpu.json),
[Firefox GPU](2026-12-08-gpu-accept-run3-x280-firefox-gpu.json);
[run 4 960×640 CPU](2026-12-08-gpu-accept-run4-swiftshader-960x640-cpu.json),
[960×640 GPU](2026-12-08-gpu-accept-run4-swiftshader-960x640-gpu.json),
[1920×1080 CPU](2026-12-08-gpu-accept-run4-swiftshader-1920x1080-cpu.json),
[1920×1080 GPU](2026-12-08-gpu-accept-run4-swiftshader-1920x1080-gpu.json).

Every run lasted its 600 s, its hook installed, and none had a visibility change or a GPU setup warning: the
GPU runs ran on the GPU path.

**Occupancy:** the timed runs cannot show the GPU path's live count, which it reads back only after a drop
without `?debug`. So after them the same page ran with `?debug` on each path for 300 s, in headless Chrome on the
UHD 620 (`--use-angle=gl --enable-gpu --ignore-gpu-blocklist`, window 1920×1080, 20:44–20:55 UTC), sampling the
debug panel's live count once a second ([CPU](2026-12-08-gpu-accept-run3-x280-parity-cpu.json),
[GPU](2026-12-08-gpu-accept-run3-x280-parity-gpu.json); `[seconds, panel header]` pairs).

## Run 3: the page on the X280

Whole run, CPU / GPU.

| Browser | Viewport (framebuffer) | Callback work, median | p95 | p99 | Frame interval, median / p95 | Missed periods | Limit |
|---|---|---|---|---|---|---|---|
| Chrome 158 | 1597×898 @ 1.203 (1921×1080) | 4.2 / 0.7 ms (−83 %) | 6.0 / 1.1 ms (−82 %) | 6.7 / 1.3 ms | 16.7 / 16.7 ms, both | 19 / 18 | 10,000 throughout, both |
| Firefox 161 | 1600×900 @ 1.2 (1920×1080) | 3.90 / 1.30 ms (−67 %) | 5.36 / 1.80 ms (−66 %) | 5.84 / 1.92 ms | 16.32 / 17.20 (GPU 17.22) ms | 0 / 0 | 10,000 throughout, both |

- **Callback work:** the GPU path's p99 is below the CPU path's median in both browsers. The figures after the
  first minute are the same within 0.1 ms. Callback work excludes GPU execution on both paths, and run 1 found
  no battery power saving, so this is headroom on the main thread.
- **Occupancy:** in the `?debug` runs the mean live count from 60 to 300 s was 6,324 on the CPU path and 6,320
  on the GPU path (−0.06 %); every 30 s window agreed within 0.5 %, and every five-second window within 2.6 %; both ranged from about 4,800 to 8,400
  as the demo channels drift, and the limit stayed at 10,000. The timed CPU runs ended at 8,542 (Chrome) and
  8,630 (Firefox) live. Four demo streams never fill the pool.
- **Missed periods:** all but one of Chrome's came from one 0.4 s stall that began within 0.2 s of 180 s of page
  time in both Chrome runs: one 50 ms and four 83 ms intervals with ordinary callback work (CPU 4–7 ms, GPU
  0.4–0.9 ms). It appears on both paths and not in Firefox with the same frames, so it is not the river's work;
  its cause (a Chrome timer or the CDP harness) was not identified. Outside it, the CPU path missed one (the
  first interval) and the GPU path none. Firefox's callback timestamps alternate around the period (median
  16.32, p95 17.2 ms) while averaging 60.05 Hz, and no interval reached two periods.
- **Worst callbacks:** Chrome CPU 15.6 ms at 235 s, GPU 5.8 ms (the second callback); Firefox CPU 25.6 ms at
  8 s, GPU 12.5 ms at 73 s.
- **Budget:** no limit change in any run. With four demo streams the X280 keeps up on both paths, so the
  budget's behaviour on the GPU path (a drop confirmed through `GpuBudgetLive`, `workSeconds` as submission
  time) is not exercised on this hardware, nor is a 32-stream page; run 4 exercises drops on a software
  renderer.

## Run 4: software rendering

Whole run, CPU / GPU. Callback work is not comparable here: SwiftShader draws in Chrome's GPU process, outside
the callback, so the frame interval is the measure.

| Window | Frame interval, median | p95 | Frames per second after the first minute | Missed periods | Limit | Pauses (> 0.25 s) | Longest callback |
|---|---|---|---|---|---|---|---|
| 960×640 | 50.0 / 66.6 ms | 83.5 / 66.8 ms | 18.96 / 16.48 | 24,670 / 26,320 | 2,500 after 15.4 / 19.7 s | 0 / 7 | 9.8 / 338 ms |
| 1920×1080 | 100.0 / 100.0 ms | 116.7 / 149.9 ms | 10.58 / 9.75 | 29,651 / 30,202 | 2,500 after 15.0 / 23.1 s | 0 / 5 | 15.6 / 431 ms |

After the first minute, CPU / GPU: frame interval median 50 / 66.6 ms and p95 83.4 / 66.7 ms at 960×640,
100 / 100 ms and 116.7 / 116.7 ms at 1920×1080; longest callback 6.6 / 1.5 ms and 6.5 / 1.2 ms.

- **Both paths overload:** both budgets drop six times by a fifth and once more to the floor of 2,500 (a
  quarter of the pool), the same sequence on all four runs, and stay there.
- **The GPU path draws fewer frames:** 13 % fewer at 960×640 and 8 % fewer at 1920×1080 after the first minute,
  and misses 2–7 % more periods. Once settled its intervals are steadier (p95 66.7 against 83.4 ms at 960×640,
  equal at 1920×1080): it is slower, not more uneven.
- **It stalls after each drop:** in the fourth callback after every limit drop (14 of 14) one callback takes
  130–430 ms, 0.5–0.8 s after the drop at these frame rates; one more stall at 1920×1080 comes 3.3 s after a
  drop. A fixed callback offset fits the live-count readback that `GpuBudgetLive` starts after a drop (a fence
  some steps later, then a synchronous read on the software renderer), and not shader or buffer work, since a
  limit change only changes a uniform and the spawn accounting; nothing was instrumented to prove it. The CPU path's longest callback is
  16 ms. Not seen: the runs were headless, and only timestamps were recorded.
- **Settling:** the GPU path reaches the floor 4–8 s later, 2.5–3.5 s between drops (one 5.9 s) against
  about 2.1 s on the CPU path. After a drop `GpuBudgetLive` gives the budget no live count, and so no overload
  to count, until a readback shows the pool at or below the new limit; the CPU path knows its count at once.
  The GPU path's pauses (7 and 5 intervals above 0.25 s, including one at start-up of 280–350 ms at 0.3–0.4 s,
  before any drop) also reset the budget's load windows. Both causes are read from the code, not measured.

## Gate

The proposal's gate for runs 1, 3 and 4: no cell where the GPU path's median or p95 callback work exceeds the
CPU path's beyond its run-to-run range; occupancy parity in every gated run; no more missed display periods
than the CPU path. These runs have one run per cell, so no run-to-run range.

- **Run 3, callback work:** passed in both browsers. Without a range the gate's wording cannot be applied
  exactly, but the differences (−66 to −83 %) are far larger than the spread between repetitions in run 1
  (at most 0.4 ms in medians and about 1 ms in p95).
- **Run 3, missed periods:** passed: Chrome GPU 18, CPU 19 (all but the CPU path's first interval from one
  stall that is not the river's), Firefox 0 and 0.
- **Run 3, occupancy parity:** passed in the separate `?debug` runs: mean live counts within 0.06 %, and all 48
  five-second windows from 60 to 300 s within 2.6 %, inside the harness gate's `max(5 particles, 5 %)`. The timed runs
  themselves have no GPU count.
- **Run 4:** on SwiftShader the GPU path's callback work is lower (0.3 against 0.8 ms median) only because the
  drawing leaves the callback; it draws 8–13 % fewer frames, misses slightly more periods and stalls after
  every budget drop. This supports the proposal's plan to keep software renderers on the CPU path. It does not
  test the mechanism: whether `failIfMajorPerformanceCaveat` refuses a context on SwiftShader (and on
  llvmpipe) is for the switch PR to check.

## Limits

- One 600 s run per cell; demo frames with 4 streams, not real hosts, so the pool never fills; Vite dev, not the
  production build; the hook adds a closure per callback on both paths.
- The occupancy check ran headless with `?debug`, which reads the GPU count back every frame, after the timed
  runs rather than in them.
- Run 3 ran on AC only, on one laptop; run 4 on SwiftShader only (not llvmpipe, which Firefox may use).
- Not covered here: run 3's `?demo` check by eye (32 rotating streams, reduced motion, a resize and a
  hidden-tab return on both paths, with `?debug`), its phone part, and run 2.
