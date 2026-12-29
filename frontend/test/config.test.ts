import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";

const noMedia = () => false;

describe("readConfig", () => {
  it("applies defaults", () => {
    const config = readConfig("", noMedia);
    expect(config).toMatchObject({
      particles: 10000,
      particlesFixed: false,
      motion: 1,
      demo: false,
      demoStreams: 4,
      demoIntervalMs: 1000,
      debug: false,
      cpu: false,
      scale: 1,
      sound: false,
    });
    expect(config.seed).toBeGreaterThanOrEqual(0);
    expect(config.seed).toBeLessThanOrEqual(2 ** 31);
  });

  it("shows the sound control only with ?sound", () => {
    expect(readConfig("", noMedia).sound).toBe(false);
    expect(readConfig("?sound", noMedia).sound).toBe(true);
  });

  it("scales budget and motion for coarse pointers and reduced motion", () => {
    expect(readConfig("", (q) => q === "(pointer: coarse)")).toMatchObject({ particles: 8000, motion: 1 });
    expect(readConfig("", (q) => q === "(prefers-reduced-motion: reduce)")).toMatchObject({ particles: 5000, motion: 0.5 });
    expect(readConfig("", () => true)).toMatchObject({ particles: 4000, motion: 0.5 });
    expect(readConfig("?particles=invalid", (q) => q === "(prefers-reduced-motion: reduce)"))
      .toMatchObject({ particles: 5000, particlesFixed: true, motion: 0.5 });
    expect(readConfig("?particles=invalid", () => true))
      .toMatchObject({ particles: 4000, particlesFixed: true, motion: 0.5 });
  });

  it("clamps the drawing scale to 0.25–1 and ignores non-numbers", () => {
    const scale = (search: string) => readConfig(search, noMedia).scale;
    expect(scale("?scale=0.75")).toBe(0.75);
    expect(scale("?scale=0.1")).toBe(0.25);
    expect(scale("?scale=2")).toBe(1);
    expect(scale("?scale=abc")).toBe(1);
    expect(scale("?scale=0.5x")).toBe(1);
    expect(scale("?scale=%20")).toBe(1);
    expect(scale("?scale=.5")).toBe(0.5);
    expect(scale("?scale")).toBe(1);
  });

  it("parses flags, clamps integer parameters, and ignores non-numbers", () => {
    expect(readConfig("?demo&debug&cpu&particles=50000&streams=10&interval=5000&seed=123&scale=0.5&sound", noMedia)).toEqual({
      particles: 10000,
      particlesFixed: true,
      motion: 1,
      demo: true,
      demoStreams: 10,
      demoIntervalMs: 5000,
      seed: 123,
      debug: true,
      cpu: true,
      scale: 0.5,
      sound: true,
    });
    // `?gpu` opted in before the GPU became the default; old links keep working and change nothing.
    expect(readConfig("?gpu&seed=1", noMedia)).toEqual(readConfig("?seed=1", noMedia));
    expect(readConfig("?gpu&cpu", noMedia).cpu).toBe(true);
    expect(readConfig("?particles=10&streams=-5&interval=50&seed=-100", noMedia)).toMatchObject({
      particles: 100,
      demoStreams: 0,
      demoIntervalMs: 100,
      seed: 0,
    });
    expect(readConfig("?particles=1000000&streams=100&interval=9999999&seed=9999999999", noMedia)).toMatchObject({
      particles: 10000,
      demoStreams: 32,
      demoIntervalMs: 600000,
      seed: 2 ** 31,
    });
    expect(readConfig("?particles=abc&streams=def&interval=ghi&seed=jkl", noMedia)).toMatchObject({
      particles: 10000,
      particlesFixed: true,
      demoStreams: 4,
      demoIntervalMs: 1000,
    });
  });

  it.each([10000, 10001, 20000, 200000])("caps explicit particle counts at 10,000 (%i requested)", (requested) => {
    expect(readConfig(`?particles=${requested}`, noMedia)).toMatchObject({ particles: 10000, particlesFixed: true });
    expect(readConfig(`?particles=${requested}`, () => true)).toMatchObject({ particles: 10000, particlesFixed: true, motion: 0.5 });
  });
});
