import type * as SentryNode from "@sentry/node";
import { describeError, log, redactUrlsIn, setLogSink, type LogSink } from "./log.js";

/** The parts of `@sentry/node` the bridge uses; tests pass a fake. */
export type SentrySdk = Pick<typeof SentryNode, "init" | "logger" | "captureException" | "captureMessage" | "flush" | "onUnhandledRejectionIntegration">;

/** What the log sink calls. */
export type SinkSdk = Pick<SentrySdk, "captureException" | "captureMessage" | "flush"> & { logger: Pick<SentrySdk["logger"], "info" | "warn" | "error"> };

/** One issue event per kind of failure in this window; the log lines still go out every time. */
export const ISSUE_THROTTLE_MS = 15 * 60_000;
/** Bounds the throttle's memory when failure messages vary (addresses, ports); the oldest kind goes first. */
const MAX_THROTTLE_KEYS = 200;

/**
 * Options for `Sentry.init`. Errors and logs only: no tracing, since spans of hub requests would carry
 * system IDs in their paths, and no automatic data collection, since the bridge holds the hub
 * credentials and the salt in memory (local variables) and viewers' addresses in request headers.
 * `SENTRY_RELEASE` and `SENTRY_ENVIRONMENT` are read by the SDK itself.
 */
export function sentryOptions(dsn: string, sdk: Pick<SentrySdk, "onUnhandledRejectionIntegration">): SentryNode.NodeOptions {
  return {
    dsn,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      // The bridge's own built code, which is public.
      frameContextLines: 5,
    } satisfies SentryNode.ExhaustiveDataCollection,
    // The machine's or container's hostname says nothing useful here.
    includeServerName: false,
    // Automatic breadcrumbs would record hub request URLs; the logs give the same context.
    maxBreadcrumbs: 0,
    // Without this the SDK would add sentry-trace and baggage headers to requests to the hub.
    tracePropagationTargets: [],
    // The SDK's default "warn" would keep the process running after an unhandled rejection, which
    // Node itself turns into a crash (and a restart by Docker or systemd).
    integrations: [sdk.onUnhandledRejectionIntegration({ mode: "strict" })],
    // Exceptions reach Sentry with their own messages, also from crashes that skip the log sink; a URL
    // in one would carry the hub's address and system IDs in its path or query.
    beforeSend: redactEvent,
    beforeSendLog: (entry) => ({ ...entry, message: redactUrlsIn(entry.message) }),
  };
}

/** `beforeSend`: URLs in exception values and the message reduced to redacted paths. */
export function redactEvent<T extends SentryNode.Event>(event: T): T {
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined) exception.value = redactUrlsIn(exception.value);
  }
  if (event.message !== undefined) event.message = redactUrlsIn(event.message);
  return event;
}

/**
 * Sends every log line to Sentry Logs, and warnings and errors that carry an `Error` (and errors
 * without one) as issue events, throttled per kind of failure so a hub outage cannot use up the quota.
 */
export function sentrySink(sdk: SinkSdk, now = Date.now): LogSink {
  const due = throttle(now);
  return {
    write(level, message, error) {
      const text = error === undefined ? message : `${message}: ${describeError(error, { redactUrls: true })}`;
      sdk.logger[level](text);
      if (level !== "info") reportIssue(sdk, due, level, message, text, error);
    },
    flush: (timeoutMs) => sdk.flush(timeoutMs),
  };
}

/** Sends a warning or error as an issue event, unless one of its kind went out within the window. */
function reportIssue(sdk: SinkSdk, due: (key: string) => boolean, level: "warn" | "error", message: string, text: string, error: unknown): void {
  const kind = `${level} ${withoutDigits(message)}`;
  if (error instanceof Error) {
    if (due(`${kind} ${error.name}: ${withoutDigits(error.message)}`)) sdk.captureException(error, { level: level === "warn" ? "warning" : "error", extra: { log: message } });
  } else if (level === "error" && due(kind)) {
    sdk.captureMessage(text, "error");
  }
}

/** Digits vary between retries ("retrying in 10 s", "connect ECONNREFUSED 10.0.0.5:8090"), not between kinds of failure. */
function withoutDigits(text: string): string {
  return text.replaceAll(/\d+/g, "#");
}

/** A check that answers true for a key at most once per `ISSUE_THROTTLE_MS`. */
function throttle(now: () => number): (key: string) => boolean {
  const lastSent = new Map<string, number>();
  return (key) => {
    const time = now();
    const last = lastSent.get(key);
    if (last !== undefined && time - last < ISSUE_THROTTLE_MS) return false;
    // Re-inserting moves the key to the end, so the first key is always the one sent longest ago.
    lastSent.delete(key);
    if (lastSent.size >= MAX_THROTTLE_KEYS) lastSent.delete(lastSent.keys().next().value as string);
    lastSent.set(key, time);
    return true;
  };
}

/**
 * Turns on error reporting when `SENTRY_DSN` is set. Only then is `@sentry/node` loaded, so without it
 * the bridge opens no connection beyond the hub and its viewers. A failure to load or initialize the SDK
 * is logged and the bridge runs on without reporting.
 */
export async function startSentry(env: NodeJS.ProcessEnv, load: () => Promise<SentrySdk> = () => import("@sentry/node")): Promise<boolean> {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return false;
  try {
    const sdk = await load();
    sdk.init(sentryOptions(dsn, sdk));
    setLogSink(sentrySink(sdk));
    return true;
  } catch (error) {
    log("error", "Starting Sentry failed; running without error reporting", error);
    return false;
  }
}
