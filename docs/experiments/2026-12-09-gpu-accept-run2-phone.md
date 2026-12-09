# GPU acceptance run 2: the phone, charging, Chrome — 2026-12-09

**Result: on the phone the GPU path does 39–49 % less callback work than the CPU path with 8,000–10,000
particles at full screen and misses almost no display periods where the CPU path misses hundreds. It saves
10–19 % at the 2,500–4,096 particles the phone's budget settles at. With an empty pool the two paths now cost
the same (+0.1 to +0.3 ms, against +0.6 to +0.7 ms before the active horizon). The 960×640 canvas still costs
the GPU path 7–9 % more (p95 13–18 %) at those limits.** Occupancy parity passed in every gated run, and every
final state matched its validation replay. Phone results are reported, not gated (proposal decision 3).

## Runs

`test/gpu-sequence.html` (README, "GPU performance benchmark"), the full Task 6 matrix rather than the
proposal's focused set: every workload (`dense-10000`, `dense-8000`, `dense-2500`, `dense-1000`, `drop-2500`,
`draining`, `drained`, `rotation`), both viewports, three repetitions with CPU/GPU order alternating, plus each
viewport's CPU adaptive discovery and three CPU-schedule replay pairs; 30 s warmup (60 s for `drained`), 60 s
measured, seed 42, capacity 10,000. 110 planned runs, 113 attempts: three failed (960×640: `dense-1000` GPU, `draining`
CPU and schedule-replay GPU, all repetition 3) and were retried at the end of the sequence at the same size
(the page appends retries to its plan, so it reports 113/113), giving 110 results, all valid.

| Conditions as entered | Renderer as reported | Viewports (framebuffer @ DPR) | Runs | Span (UTC) | Battery |
|---|---|---|---|---|---|
| OnePlus Nord CE 4 Lite 5G, charging, Google Chrome (158, "Desktop site" on) | ANGLE (Qualcomm, Adreno (TM) 619, OpenGL ES 3.2); RGBA16F; 60 Hz | 960×640 1440×960 @ 1.5; full 1470×2942 @ 1.5 | 110/110 | 2026-12-08 20:14 – 2026-12-09 07:10 | 44 → 90 %, charging |

Commit `bb0c847` (`main` after #166), served by `npm run dev:frontend` on the desktop and forwarded to the
phone over wireless adb. It predates the live-count readback fix of 2026-12-09, which the benchmark does not
use (counting is off unless asked for).

**Layout: not production size (user decision, 2026-12-09).** Chrome's "Desktop site" was on, needed for the
960×640 cell, so Chrome sent a desktop user agent and ignored the harness page's viewport tag: the page was
laid out 980 CSS pixels wide, as in the 2026-11-17 phone runs (where the tag was missing). The proposal asked
for production size, about 360–540 CSS pixels wide in portrait, and for portrait and landscape in place of
960×640. The user accepted this layout because the run is about performance. Particle simulation and submission
do not depend on the size; trail fill, frame intervals and missed periods do, so the missed periods here are for
a larger canvas than the page draws on this phone. The sizes match the 2026-11-17 phone run exactly, so the two
compare directly.

Raw exports, unchanged except for a final newline: `2026-12-09-gpu-accept-run2-phone-ac`
([`.json`](2026-12-09-gpu-accept-run2-phone-ac.json), [`.md`](2026-12-09-gpu-accept-run2-phone-ac.md)).
The earlier phone run on the same layout: [2026-11-17 charging](2026-11-17-gpu-sequence-phone-ac.json), from
the CPU path before parts 1–2 and the GPU path before the active horizon
([Task 6 runs](2026-11-18-gpu-task6.md)).

## Callback work

Median of the three per-run values in ms, CPU / GPU, with the range in brackets where the runs differ.
Missed display periods per 60 s run. The 2026-11-17 columns are the same cells on the older code
(`dense-2500` and `drop-2500` were not run then).

### Full screen (1470×2942)

| Workload | Median | p95 | Missed | 2026-11-17 median | 2026-11-17 missed |
|---|---|---|---|---|---|
| `dense-10000` | 19.1 (19.1–19.3) / 9.8 (9.7–9.9) (−49 %) | 21.0 (20.8–21.6) / 12.3 (11.8–12.7) (−41 %) | 571 (569–618) / 0 (0–6) | 20.5 / 9.8 | 790 / 2 |
| `dense-8000` | 16.1 (16.0–16.3) / 9.8 (9.7–9.8) (−39 %) | 18.3 (18.3–18.5) / 12.3 (11.8–12.4) (−33 %) | 65 (59–84) / 1 (0–11) | 17.2 / 9.7 | 291 / 0 |
| `dense-2500` | 10.6 (10.4–10.6) / 9.3 (9.3–9.4) (−12 %) | 13.7 (13.4–13.7) / 11.6 (11.4–11.8) (−15 %) | 15 (3–16) / 1 (1–2) | — | — |
| `dense-1000` | 10.6 (10.2–11.0) / 8.8 (8.7–8.8) (−17 %) | 19.9 (19.9–20.3) / 11.2 (11.2–11.3) (−44 %) | 18 (11–19) / 3 (0–4) | 9.6 / 9.2 | 40 / 0 |
| `drop-2500` | 10.5 / 9.4 (9.3–9.6) (−10 %) | 13.5 (13.5–13.6) / 11.8 (11.5–12.1) (−13 %) | 6 (2–9) / 1 (0–1) | — | — |
| `draining` | 5.7 (5.6–5.9) / 6.5 (6.2–6.5) (+14 %) | 19.6 (19.2–19.6) / 11.1 (11.0–11.1) (−43 %) | 88 (82–92) / 1 (0–1) | 7.1 / 7.8 | 131 / 3 |
| `drained` | 5.0 / 5.3 (5.0–5.3) (+6 %) | 7.4 (7.4–7.5) / 7.5 (7.4–7.7) (+1 %) | 3 (2–5) / 2 (1–2) | 6.2 / 6.9 | 3 / 2 |
| `rotation` | 16.9 (16.8–17.4) / 9.5 (9.2–9.7) (−44 %) | 20.7 (20.5–21.1) / 12.0 (11.2–12.5) (−42 %) | 293 (267–351) / 1 (0–3) | 17.7 / 9.5 | 455 / 0 |
| schedule replay | 11.9 (11.8–12.0) / 9.6 (9.6–9.6) (−19 %) | 14.2 (13.9–14.4) / 12.0 (11.9–12.4) (−15 %) | 1 (0–1) / 1 (0–1) | 11.7 / 9.6 | 1 / 1 |

### 960×640 (1440×960)

| Workload | Median | p95 | Missed | 2026-11-17 median | 2026-11-17 missed |
|---|---|---|---|---|---|
| `dense-10000` | 18.8 (18.2–22.6) / 13.0 (12.4–13.1) (−31 %) | 21.0 (19.3–24.4) / 17.0 (16.1–17.4) (−19 %) | 541 (415–1025) / 1 (0–3) | 20.1 / 12.7 | 736 / 2 |
| `dense-8000` | 15.1 (14.8–15.5) / 12.4 (12.1–13.0) (−18 %) | 16.4 (15.6–17.2) / 16.3 (14.7–16.6) (−1 %) | 1 (1–3) / 1 (0–2) | 16.8 / 12.5 | 161 / 1 |
| `dense-2500` | 11.2 (11.1–11.2) / 12.0 (11.8–12.6) (+7 %) | 13.4 / 15.8 (15.4–16.1) (+18 %) | 2 (1–2) / 1 (0–3) | — | — |
| `dense-1000` | 9.0 (8.0–9.1) / 12.4 (11.8–12.5) (+38 %) | 23.9 (23.4–24.0) / 15.8 (15.3–16.1) (−34 %) | 89 (87–98) / 0 (0–2) | 9.2 / 12.9 | 126 / 2 |
| `drop-2500` | 10.8 (10.7–11.1) / 11.8 (11.8–11.9) (+9 %) | 13.5 (13.0–13.8) / 15.2 (14.9–15.9) (+13 %) | 1 (0–3) / 1 (0–3) | — | — |
| `draining` | 9.5 (9.5–9.6) / 9.9 (9.7–9.9) (+4 %) | 19.4 (18.9–19.4) / 14.1 (13.6–14.6) (−27 %) | 86 (74–87) / 0 (0–1) | 10.4 / 10.7 | 119 / 1 |
| `drained` | 8.9 (8.8–9.0) / 9.0 (9.0–9.3) (+1 %) | 11.8 (11.8–12.1) / 11.9 (11.9–12.0) (+1 %) | 2 (1–3) / 1 (0–2) | 9.9 / 10.5 | 3 / 1 |
| `rotation` | 16.9 (16.8–16.9) / 12.3 (12.1–12.9) (−27 %) | 19.8 (19.2–20.2) / 16.3 (14.7–16.7) (−18 %) | 232 (214–252) / 0 (0–2) | 17.5 / 13.2 | 347 / 1 |
| schedule replay | 11.8 (11.7–11.8) / 12.7 (12.6–12.7) (+8 %) | 14.0 (13.9–14.0) / 16.0 (15.9–16.6) (+14 %) | 0 (0–1) / 2 (0–2) | 11.4 / 13.0 | 1 / 2 |

Frame-interval p95 is 16.8 ms on the GPU path in every cell; on the CPU path it is 33.4–33.5 ms in
`dense-10000` and `rotation` at both viewports, so there the CPU path drops to 30 Hz for long stretches.

## Findings

- **Dense pool:** unchanged from 2026-11-17 on the GPU path (full screen 9.8 ms at 10,000 both times); the CPU
  path is 1.1–1.7 ms faster after parts 1–2 and misses fewer periods (571 against 790 at 10,000), but still misses
  about a sixth of them there, where the GPU path misses none or almost none.
- **Empty pool (`drained`):** the GPU path's extra cost fell from +0.7 to +0.3 ms at full screen and from +0.6 to
  +0.1 ms at 960×640, with p95 within 0.1 ms of the CPU path's: the active horizon removes it on the phone as on
  the X280. Both paths are also about 1 ms cheaper than on 2026-11-17 with no particles at all, which this run
  does not attribute (browser version, code since then and device state all changed).
- **The budget's own range:** the discovery runs settled at 4,096 (full screen, after 70 s) and 3,277
  (960×640, after 19 s); on 2026-11-17 at 3,277 and 2,500. At full screen the GPU path saves 10–19 % in that
  range (`dense-2500`, `drop-2500`, schedule replay). At 960×640 it costs 7–9 % more (p95 13–18 %), as on
  2026-11-17 (+14 % in the replay then, +8 % now): the active horizon narrowed the gap but did not close it.
  Why the smaller canvas costs the GPU path more than full screen was not investigated; it has no production
  counterpart on a phone.
- **Sparse pools (`dense-1000`, `draining`):** the CPU path's p95 (19–24 ms) and missed periods (18–89) are
  much higher than its median suggests; the GPU path's median is higher in three of the four cells but its p95 is 27–44 % lower
  and it misses 0–3 periods.
- **GPU time:** not available; the phone's Chrome has no `EXT_disjoint_timer_query_webgl2`.

## Not covered

- Dropped from run 2 (user decision, 2026-12-09): production size (portrait and landscape at the page's own
  layout, see "Layout" above), the two 10-minute runs of the default and `?cpu` page on battery comparing drain
  and heat, and Firefox on the phone. The run's purpose is whether the GPU path performs better on a phone too;
  battery drain and heat are out of scope, and Firefox was measured on the X280. Run 2 is complete with this
  record.
- The phone part of run 3 (the page itself without `?debug`), and the live-count readback delay on the phone.
