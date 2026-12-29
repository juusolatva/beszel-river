import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { SystemRecord, SystemStatsRecord } from "../src/beszel/types.js";
import * as anonymize from "../src/pipeline/anonymize.js";
import { bandWidths, streamId } from "../src/pipeline/anonymize.js";
import { coreProfile } from "../src/pipeline/features.js";
import { HostTable, REALTIME_STALE_MS } from "../src/pipeline/hosts.js";
import { loadMixConfig, parseMixConfig } from "../src/pipeline/mix.js";

const salt = "0123456789abcdef-test";
const mix = loadMixConfig(fileURLToPath(new URL("../mix.example.json", import.meta.url)));
const now = new Date("2026-10-22T12:00:00Z");

// `name` as from a hub that ignored the fields filter: it must not reach a frame either.
const system = (id: string, status: SystemRecord["status"] = "up", info: SystemRecord["info"] = { t: 4, cpu: 10, mp: 20 }): SystemRecord => ({ id, status, info, name: `host-${id}` }) as SystemRecord;
const stats = (systemId: string, created: string, cpu: number): SystemStatsRecord => ({ id: `${systemId}-${created}`, system: systemId, type: "1m", created, stats: { cpu, mp: 50, b: [1000, 1000] } });

describe("HostTable", () => {
  it("rotates idle streams at UTC midnight even if a new viewer already took a snapshot", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "down", null));
    const before = new Date("2026-10-22T23:59:59.999Z");
    const after = new Date("2026-10-23T00:00:00.000Z");
    const oldId = table.frame(before).streams[0].id;
    expect(table.tick(2, before.getTime())).toBe(false);
    const newId = table.frame(after).streams[0].id;
    expect(newId).not.toBe(oldId);
    expect(table.tick(2, after.getTime())).toBe(true);
    expect(table.tick(2, after.getTime() + 2000)).toBe(false);
    const restarted = new HostTable(salt, mix);
    restarted.upsertSystem(system("a", "down", null));
    expect(restarted.frame(after).streams[0].id).toBe(newId);
  });

  it("reuses the daily layout cache and invalidates it when hosts are added, paused, resumed, removed, or the UTC day rotates", () => {
    const day1Later = new Date("2026-10-22T18:30:00Z");
    const day2 = new Date("2026-10-23T00:00:00Z");
    const idA = streamId(salt, "a", now);
    const idB = streamId(salt, "b", now);
    const idADay2 = streamId(salt, "a", day2);
    const idSpy = vi.spyOn(anonymize, "streamId");
    const orderSpy = vi.spyOn(anonymize, "bandOrder");
    const table = new HostTable(salt, mix);

    table.upsertSystem(system("a", "up"));
    expect(table.frame(now).streams.map((s) => s.id)).toEqual([idA]);
    expect(idSpy).toHaveBeenCalledTimes(1);
    expect(orderSpy).toHaveBeenCalledTimes(1);

    // Same day and same non-paused host set (including up/down status changes and paused/unknown edits) reuse the cache.
    expect(table.frame(day1Later).streams.map((s) => s.id)).toEqual([idA]);
    table.upsertSystem(system("a", "down"));
    expect(table.frame(day1Later).streams[0]).toMatchObject({ id: idA, alive: false });
    table.upsertSystem(system("p", "paused"));
    expect(table.removeSystem("p")).toBe(false);
    expect(table.removeSystem("unknown")).toBe(false);
    expect(table.frame(day1Later).streams).toHaveLength(1);
    expect(idSpy).toHaveBeenCalledTimes(1);
    expect(orderSpy).toHaveBeenCalledTimes(1);

    // Adding a non-paused host on the same day rebuilds the layout.
    table.upsertSystem(system("b", "up"));
    expect(table.frame(day1Later).streams.map((s) => s.id).sort()).toEqual([idA, idB].sort());
    expect(orderSpy).toHaveBeenCalledTimes(2);

    // Pausing and resuming a host on the same day each rebuild the layout, while repeated snapshots reuse it.
    table.upsertSystem(system("b", "paused"));
    expect(table.frame(day1Later).streams.map((s) => s.id)).toEqual([idA]);
    expect(table.frame(day1Later).streams.map((s) => s.id)).toEqual([idA]);
    expect(orderSpy).toHaveBeenCalledTimes(3);

    table.upsertSystem(system("b", "up"));
    expect(table.frame(day1Later).streams).toHaveLength(2);
    expect(orderSpy).toHaveBeenCalledTimes(4);

    // Removing a non-paused host on the same day rebuilds the layout.
    expect(table.removeSystem("b")).toBe(true);
    expect(table.frame(day1Later).streams.map((s) => s.id)).toEqual([idA]);
    expect(orderSpy).toHaveBeenCalledTimes(5);

    // Midnight rotation rebuilds the layout for the new UTC day and reuses it afterwards.
    expect(table.frame(day2).streams.map((s) => s.id)).toEqual([idADay2]);
    expect(table.frame(day2).streams.map((s) => s.id)).toEqual([idADay2]);
    expect(orderSpy).toHaveBeenCalledTimes(6);

    idSpy.mockRestore();
    orderSpy.mockRestore();
  });

  it("emits anonymized streams without names or system IDs", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("sysA"));
    const frame = table.frame(now);
    expect(frame.v).toBe(1);
    expect(frame.t).toBe(now.getTime());
    expect(frame.streams).toHaveLength(1);
    expect(frame.streams[0]?.id).toBe(streamId(salt, "sysA", now));
    expect(JSON.stringify(frame)).not.toMatch(/sysA|host-/);
  });

  it("leaves paused hosts out and marks down and pending ones not alive", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("up"));
    table.upsertSystem(system("down", "down"));
    table.upsertSystem(system("pending", "pending"));
    table.upsertSystem(system("paused", "paused"));
    const alive = Object.fromEntries(table.frame(now).streams.map((s) => [s.id, s.alive]));
    expect(alive).toEqual({ [streamId(salt, "up", now)]: true, [streamId(salt, "down", now)]: false, [streamId(salt, "pending", now)]: false });
  });

  it("reports status changes and removal", () => {
    const table = new HostTable(salt, mix);
    expect(table.upsertSystem(system("a"))).toBe(true);
    expect(table.upsertSystem(system("a"))).toBe(false);
    expect(table.upsertSystem(system("a", "down"))).toBe(true);
    expect(table.removeSystem("a")).toBe(true);
    expect(table.frame(now).streams).toHaveLength(0);
  });

  it("keeps a host's thread count and info when an update has none", () => {
    const table = new HostTable(salt, mix);
    expect(table.upsertSystem(system("a", "up", { t: 4, cpu: 100, mp: 0 }))).toBe(true);
    // No info, or Beszel's zero-filled count: the known count stands, so nothing visible changed.
    expect(table.upsertSystem(system("a", "up", null))).toBe(false);
    expect(table.upsertSystem(system("a", "up", { t: 0, cpu: 100, mp: 0 }))).toBe(false);
    expect(table.upsertSystem(system("a", "up", { t: 8, cpu: 100, mp: 0 }))).toBe(true);
    // The info summary kept from before still seeds the stream until the first stats record.
    const kept = new HostTable(salt, mix);
    kept.upsertSystem(system("b", "up", { t: 4, cpu: 100, mp: 0 }));
    kept.upsertSystem(system("b", "up", null));
    expect(kept.frame(now).streams[0]?.flow).toBe(0.7);
  });

  it("does not report changes confined to paused hosts, which would time hidden inventory changes", () => {
    const table = new HostTable(salt, mix);
    // Adding, editing and removing a paused host leaves the frame alone, even with no visible hosts.
    expect(table.upsertSystem(system("p", "paused"))).toBe(false);
    expect(table.upsertSystem(system("p", "paused", { t: 8, cpu: 10, mp: 20 }))).toBe(false);
    expect(table.removeSystem("p")).toBe(false);
    // Moving into and out of the visible set does change it.
    expect(table.upsertSystem(system("q", "paused"))).toBe(false);
    expect(table.upsertSystem(system("q", "up"))).toBe(true);
    expect(table.upsertSystem(system("q", "up", { t: 8, cpu: 10, mp: 20 }))).toBe(true);
    expect(table.upsertSystem(system("q", "paused"))).toBe(true);
    expect(table.frame(now).streams).toHaveLength(0);
    // A paused host's stats stay quiet too.
    expect(table.addStats(stats("q", "2026-10-22 11:59:00.000Z", 50), now.getTime())).toBe(false);
  });

  it("mixes stats in time order and ignores older or unknown records", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", null));
    // History records apply at once, which keeps this to the order.
    expect(table.addHistory(stats("a", "2026-10-22 11:58:00.000Z", 100))).toBe(true);
    expect(table.frame(now).streams[0]?.flow).toBe(0.7);
    expect(table.addHistory(stats("a", "2026-10-22 11:57:00.000Z", 0))).toBe(false);
    // A second record for the same minute, or one whose time does not parse, is ignored too.
    expect(table.addHistory(stats("a", "2026-10-22 11:58:00.000Z", 0))).toBe(false);
    expect(table.addHistory(stats("a", "not a date", 0))).toBe(false);
    expect(table.addStats(stats("unknown", "2026-10-22 11:59:00.000Z", 0))).toBe(false);
    expect(table.addHistory(stats("a", "2026-10-22 11:59:00.000Z", 0))).toBe(true);
    // CPU dropped to 0, so flow decays from 0.7 over the 60 s gap with the template's time constant.
    expect(table.frame(now).streams[0]?.flow).toBeCloseTo(0.7 * Math.exp(-60 / mix.channels.flow.tau), 3);
  });

  it("glides a live record's channels over the following minute", () => {
    const t0 = Date.parse("2026-10-22T12:00:00Z");
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", null));
    table.addStats(stats("a", "2026-10-22 11:58:00.000Z", 100), t0);
    expect(table.addStats(stats("a", "2026-10-22 11:59:00.000Z", 0), t0)).toBe(true);
    const flowOf = () => table.frame(now).streams[0]?.flow ?? NaN;
    const target = 0.7 * Math.exp(-60 / mix.channels.flow.tau);
    expect(flowOf()).toBe(0.7);
    expect(table.tick(2, t0 + 2000)).toBe(true);
    expect(flowOf()).toBeCloseTo(0.7 + (target - 0.7) / 30, 3);
    table.tick(2, t0 + 60_000);
    expect(flowOf()).toBeCloseTo(target, 3);
  });

  it("applies history records at once and without pulses", () => {
    const t0 = Date.parse("2026-10-22T12:00:00Z");
    const table = new HostTable(salt, mix, () => 0.5);
    table.upsertSystem(system("a", "up", null));
    table.addHistory(stats("a", "2026-10-22 08:58:00.000Z", 0), t0);
    // A CPU rise of 80 points three hours ago: burst 1, but old news.
    table.addHistory(stats("a", "2026-10-22 08:59:00.000Z", 80), t0);
    expect(table.frame(now).streams[0]?.flow).toBeCloseTo(0.7 * 0.8 * (1 - Math.exp(-60 / mix.channels.flow.tau)), 3);
    for (let t = 2000; t <= 60_000; t += 2000) expect(table.tick(2, t0 + t)).toBe(false);
    expect(table.frame(now).streams[0]?.pulse).toBe(0);
  });

  it("drops pending pulses when a host stops being up", () => {
    const t0 = Date.parse("2026-10-22T12:00:00Z");
    const table = new HostTable(salt, { ...mix, glide: 0 }, () => 0.5);
    table.upsertSystem(system("a", "up", null));
    table.addStats(stats("a", "2026-10-22 11:58:00.000Z", 0), t0);
    table.addStats(stats("a", "2026-10-22 11:59:00.000Z", 80), t0);
    expect(table.upsertSystem(system("a", "down", null))).toBe(true);
    for (let t = 2000; t <= 60_000; t += 2000) expect(table.tick(2, t0 + t)).toBe(false);
    expect(table.frame(now).streams[0]).toMatchObject({ alive: false, pulse: 0 });
  });

  it("marks every stream not alive while the hub connection is lost, and restores statuses after", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("up"));
    table.upsertSystem(system("down", "down"));
    table.upsertSystem(system("paused", "paused"));
    const alive = () => Object.fromEntries(table.frame(now).streams.map((s) => [s.id, s.alive]));
    const before = alive();

    expect(table.setUpstream(false)).toBe(true);
    expect(alive()).toEqual({ [streamId(salt, "up", now)]: false, [streamId(salt, "down", now)]: false });
    expect(table.setUpstream(false)).toBe(false);
    expect(table.setUpstream(true)).toBe(true);
    expect(alive()).toEqual(before);
    expect(table.setUpstream(true)).toBe(false);
  });

  it("reports no frame change for a lost hub connection when no stream was alive", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("down", "down"));
    expect(table.setUpstream(false)).toBe(false);
    expect(table.setUpstream(true)).toBe(false);
  });

  it("drops pending pulses when the hub connection is lost", () => {
    const t0 = Date.parse("2026-10-22T12:00:00Z");
    const table = new HostTable(salt, { ...mix, glide: 0 }, () => 0.5);
    table.upsertSystem(system("a", "up", null));
    table.addStats(stats("a", "2026-10-22 11:58:00.000Z", 0), t0);
    table.addStats(stats("a", "2026-10-22 11:59:00.000Z", 80), t0);
    expect(table.setUpstream(false)).toBe(true);
    for (let t = 2000; t <= 60_000; t += 2000) expect(table.tick(2, t0 + t)).toBe(false);
    expect(table.frame(now).streams[0]).toMatchObject({ alive: false, pulse: 0 });
  });

  it("uses the info summary until the first stats record", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", { t: 4, cpu: 100, mp: 0 }));
    expect(table.frame(now).streams[0]?.flow).toBe(0.7);
  });

  it("treats Beszel's zero-filled info for unreachable hosts as unknown", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("big", "up", { t: 32 }));
    table.upsertSystem(system("small", "up", { t: 2 }));
    // As sent by Beszel 0.21.0 for a system it cannot reach.
    table.upsertSystem(system("unreachable", "down", { dt: 0, bb: 0, la: [0, 0, 0], t: 0, cpu: 0, mp: 0 }));
    const streams = new Map(table.frame(now).streams.map((s) => [s.id, s]));
    expect(streams.get(streamId(salt, "unreachable", now))).toMatchObject({ alive: false, heat: 0.5 });
  });

  it("takes band widths from the day's seed, not from thread counts", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("big", "up", { t: 32 }));
    table.upsertSystem(system("small", "up", { t: 2 }));
    table.upsertSystem(system("unknown", "up", null));
    const widths = bandWidths(salt, ["big", "small", "unknown"], now);
    const streams = new Map(table.frame(now).streams.map((s) => [s.id, s.width]));
    for (const id of ["big", "small", "unknown"]) expect(streams.get(streamId(salt, id, now))).toBe(widths.get(id));
  });

  it("scatters a minute record's pulse over the following minute", () => {
    const t0 = Date.parse("2026-10-22T12:00:00Z");
    // Without the glide, ticks report pulses only.
    const table = new HostTable(salt, { ...mix, glide: 0 }, () => 0.5);
    table.upsertSystem(system("a", "up", null));
    table.addStats(stats("a", "2026-10-22 11:58:00.000Z", 0), t0);
    // A CPU rise of 80 points: burst 1, so pulse 1. First pulse at 2.5 s; two more, 0.6 each, 10 s gaps
    // (pulseDecay + tick) apart in the middle of the window, at 27.5 s and 37.5 s.
    table.addStats(stats("a", "2026-10-22 11:59:00.000Z", 80), t0);
    const pulseOf = () => table.frame(now).streams[0]?.pulse;
    expect(pulseOf()).toBe(0);
    expect(table.tick(2, t0 + 2000)).toBe(false);
    expect(table.tick(2, t0 + 4000)).toBe(true);
    expect(pulseOf()).toBe(1);
    for (let t = 6000; t <= 26_000; t += 2000) table.tick(2, t0 + t);
    expect(pulseOf()).toBeLessThan(0.1);
    expect(table.tick(2, t0 + 28_000)).toBe(true);
    expect(pulseOf()).toBe(0.6);
    for (let t = 30_000; t <= 36_000; t += 2000) table.tick(2, t0 + t);
    expect(table.tick(2, t0 + 38_000)).toBe(true);
    expect(pulseOf()).toBe(0.6);
  });

  it("rounds channels to three decimals", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", { t: 3, cpu: 33.3333, mp: 66.6666 }));
    for (const value of Object.values(table.frame(now).streams[0] ?? {})) {
      if (typeof value === "number") expect(Math.round(value * 1000) / 1000).toBe(value);
    }
  });
});

describe("HostTable realtime", () => {
  const t0 = Date.parse("2026-10-22T12:00:00Z");
  const flowOf = (table: HostTable) => table.frame(now).streams[0]?.flow;

  it.each(["seed", "minute", "realtime"] as const)("omits CPU filaments from legacy recipes for %s samples", (kind) => {
    const legacy = parseMixConfig({ flow: { inputs: { cpu: 1 } }, density: { inputs: {} }, turbulence: { inputs: {} }, pulse: { inputs: {} }, heat: { inputs: {} }, pulseDecay: 8 });
    const table = new HostTable(salt, legacy);
    table.upsertSystem(system("a", "up", null));
    for (let i = 0; i < 3; i++) {
      const record = { ...stats("a", new Date(t0 + i * 60_000).toISOString(), 50), stats: { cpu: 50, cpus: [10, 90] } };
      if (kind === "realtime") table.addRealtime("a", record.stats, t0 + i * 60_000);
      else if (kind === "minute") table.addStats(record, t0 + i * 60_000);
      else table.addHistory(record, t0 + i * 60_000);
      table.tick(2, t0 + i * 60_000 + 60_000);
      expect(table.frame(now).streams[0]).not.toHaveProperty("filaments");
      expect(flowOf(table)).toBe(0.5);
    }
  });

  it("mixes realtime samples and holds minute records back while they arrive", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", null));
    expect(table.addRealtime("a", { cpu: 100 }, t0)).toBe(true);
    expect(flowOf(table)).toBe(0.7);
    expect(table.addStats(stats("a", "2026-10-22 12:00:00.000Z", 0), t0 + REALTIME_STALE_MS - 1)).toBe(false);
    expect(flowOf(table)).toBe(0.7);
    // Realtime stopped: minute records count again, gliding from where realtime left the river.
    expect(table.addStats(stats("a", "2026-10-22 12:01:00.000Z", 0), t0 + REALTIME_STALE_MS)).toBe(true);
    expect(flowOf(table)).toBe(0.7);
    table.tick(2, t0 + REALTIME_STALE_MS + 60_000);
    expect(flowOf(table)).toBeCloseTo(0.7 * Math.exp(-60 / mix.channels.flow.tau), 3);
  });

  it("keeps using minute records while realtime samples cannot be processed", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", null));
    const malformed = JSON.parse('{"cpu":100,"cpus":[{"toString":null}]}');
    expect(() => table.addRealtime("a", malformed, t0)).toThrow(TypeError);
    expect(table.addStats(stats("a", "2026-10-22 12:00:00.000Z", 100), t0 + 1)).toBe(true);
    expect(flowOf(table)).toBe(0.7);
  });

  it("smooths realtime samples over the time between them", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("a", "up", null));
    table.addRealtime("a", { cpu: 100 }, t0);
    table.addRealtime("a", { cpu: 0 }, t0 + 3000);
    expect(flowOf(table)).toBeCloseTo(0.7 * Math.exp(-3 / mix.channels.flow.tau), 3);
  });

  it("counts rises between realtime samples as bursts, but not the step from a minute average", () => {
    const fromRealtime = new HostTable(salt, mix);
    fromRealtime.upsertSystem(system("a", "up", null));
    fromRealtime.addRealtime("a", { cpu: 0 }, t0);
    fromRealtime.addRealtime("a", { cpu: 80 }, t0 + 1000);
    expect(fromRealtime.frame(now).streams[0]?.pulse).toBe(1);

    const fromMinute = new HostTable(salt, mix);
    fromMinute.upsertSystem(system("a", "up", null));
    fromMinute.addStats(stats("a", "2026-10-22 11:59:00.000Z", 0), t0);
    fromMinute.addRealtime("a", { cpu: 80, b: [1000, 1000] }, t0 + 1000);
    expect(fromMinute.frame(now).streams[0]?.pulse).toBe(0);
  });

  it("raises a minute record's first pulse at once and drops the rest when realtime samples take over", () => {
    const table = new HostTable(salt, mix, () => 0.5);
    table.upsertSystem(system("a", "up", null));
    table.addStats(stats("a", "2026-10-22 11:58:00.000Z", 0), t0);
    // Its first pulse would fire at 2.5 s, the later ones at 27.5 s and 37.5 s.
    table.addStats(stats("a", "2026-10-22 11:59:00.000Z", 80), t0);
    table.addRealtime("a", { cpu: 80 }, t0 + 1000);
    const pulseOf = () => table.frame(now).streams[0]?.pulse ?? NaN;
    expect(pulseOf()).toBe(1);
    for (let t = 3000; t <= 61_000; t += 2000) {
      const before = pulseOf();
      table.tick(2, t0 + t);
      expect(pulseOf()).toBeLessThanOrEqual(before);
    }
  });

  it("keeps realtime samples out of the 24 h baseline", () => {
    // flow follows the network level directly, to read the baseline's reference back.
    const byNet = parseMixConfig({ flow: { inputs: { net: 1 } }, density: { inputs: {} }, turbulence: { inputs: {} }, pulse: { inputs: {} }, heat: { inputs: {} }, pulseDecay: 8 });
    const table = new HostTable(salt, byNet);
    table.upsertSystem(system("a", "up", null));
    const MB = 1024 * 1024;
    table.addStats({ ...stats("a", "2026-10-22 11:59:00.000Z", 0), stats: { b: [MB / 2, MB / 2] } }, t0);
    for (let i = 0; i < 100; i++) table.addRealtime("a", { b: [50 * MB, 50 * MB] }, t0 + i * 1000);
    table.addRealtime("a", { b: [MB / 2, MB / 2] }, t0 + 100_000);
    // At the minute records' 1 MB/s reference; 100 MB/s would give 0.15.
    expect(flowOf(table)).toBe(1);
  });

  it("ignores realtime samples for unknown and paused hosts", () => {
    const table = new HostTable(salt, mix);
    table.upsertSystem(system("paused", "paused"));
    expect(table.addRealtime("paused", { cpu: 50 }, t0)).toBe(false);
    expect(table.addRealtime("unknown", { cpu: 50 }, t0)).toBe(false);
  });

  it("targets only hosts that are up", () => {
    const table = new HostTable(salt, mix);
    for (const status of ["up", "down", "paused", "pending"] as const) table.upsertSystem(system(status, status));
    table.upsertSystem(system("up2"));
    expect(table.realtimeTargets().sort()).toEqual(["up", "up2"]);
  });

  it("sends six filaments from per-core usage, in a daily order, and none without it", () => {
    const table = new HostTable(salt, mix, () => 0.5);
    table.upsertSystem(system("a", "up", null));
    table.upsertSystem(system("b", "up", null));
    table.addRealtime("a", { cpu: 50, cpus: [10, 90, 35, 70] }, t0);
    table.addRealtime("b", { cpu: 50 }, t0);
    const streams = new Map(table.frame(now).streams.map((s) => [s.id, s]));
    const filaments = streams.get(streamId(salt, "a", now))?.filaments ?? [];
    expect(filaments).toHaveLength(6);
    const { bias, center, weight } = mix.filaments!;
    const expected = (coreProfile([10, 90, 35, 70]) as number[]).map((v) => Math.round(Math.min(1, Math.max(0, bias + weight * (v - center))) * 1000) / 1000);
    expect([...filaments].sort()).toEqual([...expected].sort());
    expect(streams.get(streamId(salt, "b", now))).not.toHaveProperty("filaments");
  });
});
