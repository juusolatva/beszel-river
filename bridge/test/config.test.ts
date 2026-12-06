import { describe, expect, it } from "vitest";
import { configWarnings, loadConfig, tokenExpiry } from "../src/config.js";

const valid = { BESZEL_EMAIL: "bridge@example.com", BESZEL_PASSWORD: "secret", STREAM_SALT: "a-long-enough-salt" };
const now = new Date("2026-10-22T00:00:00Z");

/** Unsigned JWT with the given payload; the bridge only reads `exp`, the hub checks the signature. */
function jwt(payload: object): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part(payload)}.signature`;
}
const inAYear = jwt({ type: "auth", refreshable: false, exp: Date.parse("2027-10-22T00:00:00Z") / 1000 });

describe("loadConfig", () => {
  it("applies defaults", () => {
    expect(loadConfig(valid)).toEqual({
      beszelUrl: "http://127.0.0.1:8090",
      auth: { kind: "password", email: "bridge@example.com", password: "secret" },
      source: "systems",
      bindHost: "127.0.0.1",
      bindPort: 8787,
      salt: "a-long-enough-salt",
      mixFile: "mix.json",
      staticDir: undefined,
      healthPort: undefined,
      maxStreams: 500,
      maxStreamsPerClient: undefined,
      trustForwardedFor: false,
    });
  });

  it("reads the stream limits", () => {
    expect(loadConfig({ ...valid, MAX_STREAMS: " 2000 ", MAX_STREAMS_PER_CLIENT: "8", TRUST_FORWARDED_FOR: "true" })).toMatchObject({
      maxStreams: 2000,
      maxStreamsPerClient: 8,
      trustForwardedFor: true,
    });
    expect(loadConfig({ ...valid, MAX_STREAMS: "", MAX_STREAMS_PER_CLIENT: " ", TRUST_FORWARDED_FOR: "false" })).toMatchObject({
      maxStreams: 500,
      maxStreamsPerClient: undefined,
      trustForwardedFor: false,
    });
  });

  it.each(["0", "-1", "8.5", "many", "1e999"])("rejects stream limits of %s", (value) => {
    expect(() => loadConfig({ ...valid, MAX_STREAMS: value })).toThrow(`MAX_STREAMS must be a whole number of at least 1, got "${value}"`);
    expect(() => loadConfig({ ...valid, MAX_STREAMS_PER_CLIENT: value })).toThrow(`MAX_STREAMS_PER_CLIENT must be a whole number of at least 1, got "${value}"`);
  });

  it("accepts TRUST_FORWARDED_FOR only as true or false, and true only with a per-client limit", () => {
    expect(() => loadConfig({ ...valid, MAX_STREAMS_PER_CLIENT: "8", TRUST_FORWARDED_FOR: "yes" })).toThrow('TRUST_FORWARDED_FOR must be "true" or "false", got "yes"');
    expect(() => loadConfig({ ...valid, TRUST_FORWARDED_FOR: "true" })).toThrow("TRUST_FORWARDED_FOR needs MAX_STREAMS_PER_CLIENT");
  });

  it("reads STATIC_DIR and HEALTH_PORT, treating blank values as unset", () => {
    expect(loadConfig({ ...valid, STATIC_DIR: " /app/frontend ", HEALTH_PORT: "8788" })).toMatchObject({ staticDir: "/app/frontend", healthPort: 8788 });
    expect(loadConfig({ ...valid, STATIC_DIR: " ", HEALTH_PORT: "" })).toMatchObject({ staticDir: undefined, healthPort: undefined });
  });

  it.each(["0", "65536", "8788.5", "health", "-1"])("rejects HEALTH_PORT=%s", (value) => {
    expect(() => loadConfig({ ...valid, HEALTH_PORT: value })).toThrow(`HEALTH_PORT must be 1-65535, got "${value}"`);
  });

  it("rejects HEALTH_PORT equal to BIND_PORT, explicit or default", () => {
    expect(() => loadConfig({ ...valid, BIND_PORT: "8095", HEALTH_PORT: "8095" })).toThrow("HEALTH_PORT must differ from BIND_PORT");
    expect(() => loadConfig({ ...valid, HEALTH_PORT: "8787" })).toThrow("HEALTH_PORT must differ from BIND_PORT");
  });

  it("lists every problem at once, in the order the variables are read", () => {
    const env = {
      BESZEL_URL: "ftp://hub",
      SOURCE: "carrier-pigeon",
      BIND_PORT: " 99999 ",
      HEALTH_PORT: "health",
      MAX_STREAMS: "0",
      MAX_STREAMS_PER_CLIENT: "many",
      TRUST_FORWARDED_FOR: "yes",
      STREAM_SALT: "short",
      BESZEL_TOKEN: "not-a-jwt",
      BESZEL_EMAIL: "bridge@example.com",
    };
    expect(() => loadConfig(env)).toThrow(
      [
        "Invalid configuration:",
        "BESZEL_URL must be an http: or https: URL without embedded credentials",
        'SOURCE must be "systems" or "realtime", got "carrier-pigeon"',
        // Quoted trimmed, like every other number.
        'BIND_PORT must be 1-65535, got "99999"',
        'HEALTH_PORT must be 1-65535, got "health"',
        'MAX_STREAMS must be a whole number of at least 1, got "0"',
        'MAX_STREAMS_PER_CLIENT must be a whole number of at least 1, got "many"',
        'TRUST_FORWARDED_FOR must be "true" or "false", got "yes"',
        "STREAM_SALT must be at least 16 characters",
        "Set either BESZEL_TOKEN or BESZEL_EMAIL and BESZEL_PASSWORD, not both",
        "BESZEL_TOKEN is not a PocketBase auth token (JWT with an exp claim)",
      ].join("\n  "),
    );
  });

  it("treats blank choices as unset", () => {
    expect(loadConfig({ ...valid, SOURCE: " ", TRUST_FORWARDED_FOR: "" })).toMatchObject({ source: "systems", trustForwardedFor: false });
  });

  it("lists missing values at once", () => {
    expect(() => loadConfig({ BIND_PORT: "99999", STREAM_SALT: "short" })).toThrow(
      /BIND_PORT must be 1-65535[\s\S]*STREAM_SALT must be at least 16[\s\S]*BESZEL_EMAIL is required[\s\S]*BESZEL_PASSWORD is required/,
    );
  });

  it("accepts the realtime source and rejects unknown ones", () => {
    expect(loadConfig({ ...valid, SOURCE: "realtime" }).source).toBe("realtime");
    expect(() => loadConfig({ ...valid, SOURCE: "carrier-pigeon" })).toThrow(/SOURCE must be/);
  });

  // The userinfo below is deliberately fake.
  it.each(["not a url", "file:///tmp/hub", "data:text/plain,hub", "ws://hub", "https://user:secret@hub", "http://user@hub", "http://:secret@hub", "http://us%65r:s%65cret@hub", "https://user:secret@["])("rejects unsafe URLs without echoing them: %s", (beszelUrl) => { // betterleaks:allow -- synthetic URL credentials
    expect(() => loadConfig({ ...valid, BESZEL_URL: beszelUrl })).toThrow("BESZEL_URL must be an http: or https: URL without embedded credentials");
    try { loadConfig({ ...valid, BESZEL_URL: beszelUrl }); } catch (error) {
      expect((error as Error).message).not.toContain(beszelUrl);
    }
  });

  it.each(["http://hub:8090", "https://hub.example/beszel/", "http://[::1]:8090"])("accepts a hub URL: %s", (beszelUrl) => {
    expect(loadConfig({ ...valid, BESZEL_URL: beszelUrl }).beszelUrl).toBe(beszelUrl);
  });

  it("uses BESZEL_TOKEN instead of email and password", () => {
    const config = loadConfig({ STREAM_SALT: valid.STREAM_SALT, BESZEL_TOKEN: ` ${inAYear} ` }, now);
    expect(config.auth).toEqual({ kind: "token", token: inAYear, expires: new Date("2027-10-22T00:00:00Z") });
  });

  it("rejects a token together with a password, a malformed token and an expired token", () => {
    expect(() => loadConfig({ ...valid, BESZEL_TOKEN: inAYear }, now)).toThrow(/either BESZEL_TOKEN or BESZEL_EMAIL/);
    expect(() => loadConfig({ STREAM_SALT: valid.STREAM_SALT, BESZEL_TOKEN: "not-a-token" }, now)).toThrow(/not a PocketBase auth token/);
    const expired = jwt({ exp: Date.parse("2026-10-21T00:00:00Z") / 1000 });
    expect(() => loadConfig({ STREAM_SALT: valid.STREAM_SALT, BESZEL_TOKEN: expired }, now)).toThrow(/expired on 2026-10-21T00:00:00.000Z/);
  });
});

describe("configWarnings", () => {
  it("warns when STATIC_DIR puts /healthz next to the page", () => {
    expect(configWarnings(loadConfig({ ...valid, STATIC_DIR: "/app/frontend" }))).toEqual([expect.stringContaining("set HEALTH_PORT")]);
    expect(configWarnings(loadConfig({ ...valid, STATIC_DIR: "/app/frontend", HEALTH_PORT: "8788" }))).toEqual([]);
    expect(configWarnings(loadConfig(valid))).toEqual([]);
  });
});

describe("tokenExpiry", () => {
  it("reads exp and returns null for anything that is not a JWT with a numeric exp", () => {
    expect(tokenExpiry(jwt({ exp: 1_800_000_000 }))).toEqual(new Date(1_800_000_000_000));
    expect(tokenExpiry("a.b")).toBeNull();
    expect(tokenExpiry("a.%%%.c")).toBeNull();
    expect(tokenExpiry(jwt({ exp: "soon" }))).toBeNull();
    expect(tokenExpiry(jwt({ exp: 1e20 }))).toBeNull();
    expect(tokenExpiry(`x.${Buffer.from("null").toString("base64url")}.y`)).toBeNull();
  });
});
