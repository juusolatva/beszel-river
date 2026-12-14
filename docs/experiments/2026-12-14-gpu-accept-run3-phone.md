# GPU acceptance run 3, phone part: the page itself on the phone — 2026-12-14

**Result: on the phone, at production size, the page does 43 % less callback work on the GPU path (p95 −60 %)
and misses 41 display periods in 10 minutes against the CPU path's 760, while its budget keeps the starting
limit of 8,000 particles; the CPU path's budget thins to 4,096 within 20 s.** Run 3's phone part passes the
[gate](../PLAN.md#gpu-production-proposal--2026-11-28) for callback work and missed periods (one run per cell,
so without a run-to-run range). Occupancy parity does not apply here: the two paths ended at different limits.
The GPU path's parity at equal limits on this phone was gated in [run 2](2026-12-09-gpu-accept-run2-phone.md).
With this part, all four acceptance runs are done.

## Runs

`frontend/test/page-run.mjs --browser android` (README, "Page runs"), as in the X280 part of
[run 3](2026-12-08-gpu-accept-runs-3-4.md): the river page itself, without `?debug`, for 600 s, with
`test/page-run-hook.js` installed before the page's scripts. The runner reaches Chrome on the phone over adb
(wireless debugging), forwards the phone's `localhost:5173` to the laptop's Vite server with `adb reverse`, and
runs each page in a new tab, which it closes afterwards. The phone's Chrome kept running between the runs: each
run had a new tab, not a fresh browser.

- **Page:** `http://localhost:5173/?demo&seed=7` (CPU path) and the same with `&gpu` (GPU path), under
  `npm run dev:frontend`: the same demo frames and seed as the X280 part. Default pool and adaptive budget,
  which starts at 8,000 particles on a phone.
- **Code:** the page at `b030342` (`main` after #171, which includes the live-count readback fix of #168); the
  runner's Android mode from the PR that adds this record.
- **Phone:** OnePlus Nord CE 4 Lite 5G (CPH2621, Android 16, Adreno 619), Google Chrome 158.0.8127.107, plugged
  in with "Stay awake" on (battery at 90 % after the runs), portrait, "Desktop site" off. The display offers
  120 Hz, but Chrome ran the page at 60 Hz (median frame interval 16.7 ms on both paths); missed periods at
  60 Hz.
- **Size:** viewport 360×664 CSS pixels at DPR 3, canvas 540×1080: the size a visitor gets, unlike every earlier
  phone run (see the note under "Evidence so far" in the plan).
- **Order:** CPU at 02:20 UTC, GPU at 02:34 UTC.

Raw runs, one JSON per run; `node frontend/test/page-run.mjs --summarize <file>` recomputes the figures below:
[CPU](2026-12-14-gpu-accept-run3-phone-cpu.json), [GPU](2026-12-14-gpu-accept-run3-phone-gpu.json).

Both runs lasted their 600 s, the hook installed, and neither had a visibility change or a GPU setup warning:
the GPU run ran on the GPU path.

## Results

Whole run, CPU / GPU.

| Callback work, median | p95 | p99 | Longest | Frame interval, median / p95 / p99 | Missed periods | Limit |
|---|---|---|---|---|---|---|
| 11.0 / 6.3 ms (−43 %) | 23.7 / 9.5 ms (−60 %) | 31.0 / 11.1 ms | 64.1 / 27.2 ms | 16.7 / 16.8 / 33.4 ms; 16.7 / 16.8 / 16.8 ms | 760 / 41 | CPU 8,000 → 4,096 after 19.6 s; GPU 8,000 throughout |

- **Callback work:** after the CPU budget settled (from 20 s on) the figures are the same: CPU 11.0 / 23.9 ms,
  GPU 6.3 / 9.5 ms (median / p95). The GPU path's p95 is below the CPU path's median. Callback work excludes
  GPU execution on both paths, and Chrome on this phone has no timer-query extension, so GPU time is not known.
- **Missed periods:** the CPU path had 701 intervals over 25 ms, about one in 50, spread over the whole run; the
  GPU path had 37.
- **Budget:** the CPU path dropped by a fifth three times (6,400 at 10.3 s, 5,120 at 14.8 s, 4,096 at 19.6 s,
  with 3,700–4,500 live) and stayed at 4,096, ending at 3,456 live. The GPU path never dropped, so it was allowed
  twice as many particles and still did less work. Its live count is not read back without `?debug`, so how
  many of the 8,000 the four demo streams filled is not known; on the X280 the same frames kept 4,800–8,400
  live at a limit of 10,000. A drop on the GPU path, and so the live-count readback delay on this phone, was not
  exercised.
- **What a visitor sees:** on this phone the GPU path can show a denser river than the CPU path, because the
  budget does not thin it. That is the budget doing its job with the headroom, not a difference in how the
  particles behave.
- **Worst callbacks:** CPU 64.1 ms at 281 s, 56.8 ms at 343 s, 53.4 ms at 283 s; GPU 27.2 ms at 527 s, 21.5 ms at
  42 s, 20.8 ms at 191 s.

## Not measured

GPU time (no timer extension), battery drain and heat (out of scope for the phone, user decision of
2026-12-09), Firefox on the phone, a budget drop on the GPU path, and a full pool or 32 streams on the page.
