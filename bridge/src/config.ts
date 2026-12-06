/** How the bridge authenticates to the hub. */
export type BeszelAuth =
  | { kind: "password"; email: string; password: string }
  /** Impersonation token minted by a superuser; for hubs with password auth disabled (OIDC only). */
  | { kind: "token"; token: string; expires: Date };

export interface Config {
  beszelUrl: string;
  auth: BeszelAuth;
  /** `realtime` adds 1 s `rt_metrics` samples on top of `systems` while viewers are connected. */
  source: "systems" | "realtime";
  bindHost: string;
  bindPort: number;
  salt: string;
  /** Mixing weights; see `mix.example.json`. */
  mixFile: string;
  /** The frontend build to serve next to `/stream`; unset when nginx serves it. */
  staticDir: string | undefined;
  /** Port for `/healthz` alone on 127.0.0.1; unset keeps `/healthz` on the main listener. */
  healthPort: number | undefined;
  /** Concurrent streams in total. */
  maxStreams: number;
  /** Concurrent streams per IPv4 address or IPv6 /64; unset for no per-client limit. */
  maxStreamsPerClient: number | undefined;
  /** Count clients by the proxy's `X-Forwarded-For`; only with `maxStreamsPerClient`. */
  trustForwardedFor: boolean;
}

/** Reads and validates the environment; throws one error listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv, now = new Date()): Config {
  const read = new EnvReader(env);
  const beszelUrl = read.required("BESZEL_URL", "http://127.0.0.1:8090");
  // Never echo a malformed address: it may contain credentials.
  if (!isHubUrl(beszelUrl)) read.errors.push("BESZEL_URL must be an http: or https: URL without embedded credentials");

  const source = read.choice("SOURCE", ["systems", "realtime"], "systems");
  const bindPort = read.port("BIND_PORT") ?? 8787;
  const healthPort = read.port("HEALTH_PORT");
  if (healthPort === bindPort) read.errors.push("HEALTH_PORT must differ from BIND_PORT");

  const limits = loadStreamLimits(read);
  const salt = read.required("STREAM_SALT");
  if (salt && salt.length < 16) read.errors.push("STREAM_SALT must be at least 16 characters");

  const config: Config = {
    beszelUrl,
    auth: loadAuth(read, now),
    source,
    bindHost: read.required("BIND_HOST", "127.0.0.1"),
    bindPort,
    salt,
    mixFile: read.required("MIX_FILE", "mix.json"),
    staticDir: read.optional("STATIC_DIR"),
    healthPort,
    ...limits,
  };
  if (read.errors.length > 0) throw new Error(`Invalid configuration:\n  ${read.errors.join("\n  ")}`);
  return config;
}

/** Settings worth a warning at startup that do not stop it. */
export function configWarnings(config: Config): string[] {
  const warnings: string[] = [];
  if (config.staticDir !== undefined && config.healthPort === undefined) {
    // The container sets HEALTH_PORT; a proxy that forwards every path to the page would expose /healthz.
    warnings.push("STATIC_DIR is set without HEALTH_PORT, so /healthz is served next to the page; set HEALTH_PORT to keep it on loopback");
  }
  return warnings;
}

/** Reads environment variables, collecting every problem in `errors` instead of stopping at the first. */
class EnvReader {
  readonly errors: string[] = [];

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  /** The trimmed value; blank counts as unset. */
  optional(name: string): string | undefined {
    return this.env[name]?.trim() || undefined;
  }

  /** The value, else `fallback`; an error when neither is set. */
  required(name: string, fallback?: string): string {
    const value = this.optional(name) ?? fallback;
    if (value === undefined) this.errors.push(`${name} is required`);
    return value ?? "";
  }

  /** One of `choices`, `fallback` when unset; an error, and `fallback`, for anything else. */
  choice<T extends string>(name: string, choices: readonly T[], fallback: T): T {
    const value = this.optional(name) ?? fallback;
    const chosen = choices.find((choice) => choice === value);
    if (chosen === undefined) {
      const expected = choices.map((choice) => JSON.stringify(choice)).join(" or ");
      this.errors.push(`${name} must be ${expected}, got "${value}"`);
    }
    return chosen ?? fallback;
  }

  port(name: string): number | undefined {
    return this.number(name, (port) => Number.isInteger(port) && port >= 1 && port <= 65535, "1-65535");
  }

  count(name: string): number | undefined {
    return this.number(name, (count) => Number.isSafeInteger(count) && count >= 1, "a whole number of at least 1");
  }

  private number(name: string, valid: (value: number) => boolean, expected: string): number | undefined {
    const raw = this.optional(name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!valid(value)) this.errors.push(`${name} must be ${expected}, got "${raw}"`);
    return value;
  }
}

function loadStreamLimits(read: EnvReader): Pick<Config, "maxStreams" | "maxStreamsPerClient" | "trustForwardedFor"> {
  const maxStreams = read.count("MAX_STREAMS") ?? 500;
  const maxStreamsPerClient = read.count("MAX_STREAMS_PER_CLIENT");
  const trustForwardedFor = read.choice("TRUST_FORWARDED_FOR", ["true", "false"], "false") === "true";
  if (trustForwardedFor && maxStreamsPerClient === undefined) read.errors.push("TRUST_FORWARDED_FOR needs MAX_STREAMS_PER_CLIENT, the only limit that uses it");
  return { maxStreams, maxStreamsPerClient, trustForwardedFor };
}

/** An http: or https: URL without credentials, which logs would otherwise show. */
function isHubUrl(address: string): boolean {
  const url = URL.parse(address);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
}

function loadAuth(read: EnvReader, now: Date): BeszelAuth {
  const token = read.optional("BESZEL_TOKEN");
  if (!token) return { kind: "password", email: read.required("BESZEL_EMAIL"), password: read.required("BESZEL_PASSWORD") };

  if (read.optional("BESZEL_EMAIL") || read.optional("BESZEL_PASSWORD")) {
    read.errors.push("Set either BESZEL_TOKEN or BESZEL_EMAIL and BESZEL_PASSWORD, not both");
  }
  const expires = tokenExpiry(token);
  if (!expires) read.errors.push("BESZEL_TOKEN is not a PocketBase auth token (JWT with an exp claim)");
  else if (expires <= now) read.errors.push(`BESZEL_TOKEN expired on ${expires.toISOString()}`);
  return { kind: "token", token, expires: expires ?? now };
}

/** Expiry of a JWT from its `exp` claim, or null when the value is not a JWT. The signature is the hub's to check. */
export function tokenExpiry(token: string): Date | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = (payload as { exp?: unknown } | null)?.exp;
    if (typeof exp !== "number") return null;
    const date = new Date(exp * 1000);
    return Number.isFinite(date.getTime()) ? date : null;
  } catch {
    return null;
  }
}
