import { afterEach, describe, expect, it, vi } from "vitest";
import { flushLogs, log, setLogSink } from "../src/log.js";
import { ISSUE_THROTTLE_MS, redactEvent, sentryOptions, sentrySink, startSentry, type SentrySdk } from "../src/sentry.js";

function fakeSdk() {
  const integration = { name: "OnUnhandledRejection" };
  return {
    init: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    flush: vi.fn().mockResolvedValue(true),
    onUnhandledRejectionIntegration: vi.fn(() => integration),
    integration,
  };
}

function asSdk(fake: ReturnType<typeof fakeSdk>): SentrySdk {
  return fake as unknown as SentrySdk;
}

afterEach(() => {
  setLogSink(undefined);
  vi.restoreAllMocks();
});

describe("sentryOptions", () => {
  it("collects no request, user or variable data, and sends no breadcrumbs, traces or server name", () => {
    const sdk = fakeSdk();
    const options = sentryOptions("https://key@example.invalid/1", sdk);
    expect(options.dsn).toBe("https://key@example.invalid/1");
    expect(options.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    });
    expect(options.includeServerName).toBe(false);
    expect(options.maxBreadcrumbs).toBe(0);
    expect(options.tracePropagationTargets).toEqual([]);
    expect(options).not.toHaveProperty("tracesSampleRate");
    expect(options).not.toHaveProperty("tracesSampler");
  });

  it("redacts URLs in exception values, messages and logs before sending", () => {
    const options = sentryOptions("dsn", fakeSdk());
    const event = {
      message: "GET http://hub:8090/api/collections/systems/records/abc123 failed",
      exception: { values: [{ type: "Error", value: "fetch http://user:pw@hub/api/x?filter=(system='abc123')" }, { type: "Error" }] }, // betterleaks:allow -- synthetic URL credentials
    };
    expect(options.beforeSend).toBe(redactEvent);
    expect(redactEvent(event)).toEqual({
      message: "GET /api/collections/systems/records/:id failed",
      exception: { values: [{ type: "Error", value: "fetch /api/x" }, { type: "Error" }] },
    });
    expect(redactEvent({})).toEqual({});
    const entry = { level: "error" as const, message: "Login at https://hub/api/x?token=t failed" };
    expect(options.beforeSendLog?.(entry)).toEqual({ level: "error", message: "Login at /api/x failed" });
  });

  it("keeps Node's crash on an unhandled rejection", () => {
    const sdk = fakeSdk();
    expect(sentryOptions("dsn", sdk).integrations).toEqual([sdk.integration]);
    expect(sdk.onUnhandledRejectionIntegration).toHaveBeenCalledWith({ mode: "strict" });
  });
});

describe("sentrySink", () => {
  it("sends every line as a log, with HTTP causes redacted", () => {
    const sdk = fakeSdk();
    const sink = sentrySink(sdk);
    sink.write("info", "Listening", undefined);
    sink.write("warn", "Careful", undefined);
    sink.write("error", "Login failed", new Error("Forbidden.", { cause: { status: 403, url: "http://hub/api/collections/systems/records/abc?filter=x" } }));
    expect(sdk.logger.info).toHaveBeenCalledWith("Listening");
    expect(sdk.logger.warn).toHaveBeenCalledWith("Careful");
    expect(sdk.logger.error).toHaveBeenCalledWith("Login failed: Forbidden. ← HTTP 403 /api/collections/systems/records/:id");
  });

  it("reports errors and warnings that carry an Error as issues, and errors without one as messages", () => {
    const sdk = fakeSdk();
    const sink = sentrySink(sdk);
    const failure = new Error("fetch failed");
    const skipped = new TypeError("bad record");
    sink.write("error", "Connecting to Beszel failed, retrying in 5 s", failure);
    sink.write("warn", "Skipping a stats record that could not be processed", skipped);
    sink.write("error", "Invalid configuration", undefined);
    sink.write("warn", "No error object", "text");
    sink.write("info", "Has an error but is info", new Error("x"));
    expect(sdk.captureException.mock.calls).toEqual([
      [failure, { level: "error", extra: { log: "Connecting to Beszel failed, retrying in 5 s" } }],
      [skipped, { level: "warning", extra: { log: "Skipping a stats record that could not be processed" } }],
    ]);
    expect(sdk.captureMessage.mock.calls).toEqual([["Invalid configuration", "error"]]);
  });

  it("sends one issue per kind of failure per throttle window, and every log line", () => {
    const sdk = fakeSdk();
    let time = 0;
    const sink = sentrySink(sdk, () => time);
    sink.write("error", "Connecting to Beszel failed, retrying in 5 s", new Error("fetch failed"));
    sink.write("error", "Connecting to Beszel failed, retrying in 10 s", new Error("fetch failed"));
    sink.write("error", "Connecting to Beszel failed, retrying in 20 s", new Error("Forbidden."));
    // Only digits differ, as with a hub at another port.
    sink.write("error", "Connecting to Beszel failed, retrying in 40 s", new Error("Forbidden: 10.0.0.5:8091"));
    sink.write("error", "Connecting to Beszel failed, retrying in 60 s", new Error("Forbidden: 10.0.0.6:8092"));
    sink.write("error", "Invalid configuration", undefined);
    sink.write("error", "Invalid configuration", undefined);
    expect(sdk.captureException).toHaveBeenCalledTimes(3);
    expect(sdk.captureMessage).toHaveBeenCalledTimes(1);
    expect(sdk.logger.error).toHaveBeenCalledTimes(7);
    time = ISSUE_THROTTLE_MS;
    sink.write("error", "Connecting to Beszel failed, retrying in 60 s", new Error("fetch failed"));
    sink.write("error", "Invalid configuration", undefined);
    expect(sdk.captureException).toHaveBeenCalledTimes(4);
    expect(sdk.captureMessage).toHaveBeenCalledTimes(2);
  });

  it("forgets only the kind sent longest ago when the table is full", () => {
    const sdk = fakeSdk();
    const sink = sentrySink(sdk, () => 0);
    const fail = (name: string) => sink.write("error", "Connect failed", new Error(`connect ECONNREFUSED ${name}`));
    // Digits do not tell kinds apart, so the names differ in length.
    const host = (i: number) => `host-${"x".repeat(i)}`;
    for (let i = 0; i < 200; i++) fail(host(i));
    expect(sdk.captureException).toHaveBeenCalledTimes(200);
    // A new kind evicts the first one only: the second stays throttled, the first is reported again.
    fail("new");
    fail(host(1));
    expect(sdk.captureException).toHaveBeenCalledTimes(201);
    fail(host(0));
    expect(sdk.captureException).toHaveBeenCalledTimes(202);
  });

  it("flushes through the SDK", async () => {
    const sdk = fakeSdk();
    await sentrySink(sdk).flush(1234);
    expect(sdk.flush).toHaveBeenCalledWith(1234);
  });
});

describe("startSentry", () => {
  it.each([undefined, "", "  "])("does nothing and loads no SDK when SENTRY_DSN is %j", async (dsn) => {
    const load = vi.fn();
    await expect(startSentry({ SENTRY_DSN: dsn }, load)).resolves.toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it("never evaluates @sentry/node without SENTRY_DSN", async () => {
    vi.resetModules();
    const evaluated = vi.fn();
    vi.doMock("@sentry/node", () => {
      evaluated();
      return {};
    });
    try {
      const fresh = await import("../src/sentry.js");
      await expect(fresh.startSentry({})).resolves.toBe(false);
      expect(evaluated).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@sentry/node");
      vi.resetModules();
    }
  });

  it("logs a failed start and keeps the bridge running without reporting", async () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => stderr.push(String(chunk)) > 0);
    await expect(startSentry({ SENTRY_DSN: "https://key@example.invalid/1" }, () => Promise.reject(new Error("Cannot find package")))).resolves.toBe(false);
    expect(stderr.join("")).toContain("ERROR Starting Sentry failed; running without error reporting: Cannot find package");
    const sdk = fakeSdk();
    sdk.init.mockImplementation(() => {
      throw new Error("Invalid Sentry Dsn");
    });
    await expect(startSentry({ SENTRY_DSN: "nonsense" }, () => Promise.resolve(asSdk(sdk)))).resolves.toBe(false);
    expect(stderr.join("")).toContain("Invalid Sentry Dsn");
    // No sink was installed.
    await flushLogs();
    expect(sdk.flush).not.toHaveBeenCalled();
  });

  it("initializes the SDK and routes log lines to it when SENTRY_DSN is set", async () => {
    const sdk = fakeSdk();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(startSentry({ SENTRY_DSN: " https://key@example.invalid/1 " }, () => Promise.resolve(asSdk(sdk)))).resolves.toBe(true);
    expect(sdk.init).toHaveBeenCalledWith(expect.objectContaining({ dsn: "https://key@example.invalid/1", maxBreadcrumbs: 0 }));
    log("info", "routed");
    await flushLogs(10);
    expect(sdk.logger.info).toHaveBeenCalledWith("routed");
    expect(sdk.flush).toHaveBeenCalledWith(10);
  });

  it("loads @sentry/node by default", async () => {
    const init = vi.fn();
    vi.doMock("@sentry/node", async (importOriginal) => ({ ...(await importOriginal<typeof import("@sentry/node")>()), init }));
    try {
      await expect(startSentry({ SENTRY_DSN: "https://key@example.invalid/1" })).resolves.toBe(true);
      expect(init).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@sentry/node");
    }
  });
});
