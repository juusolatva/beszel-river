type Level = "info" | "warn" | "error";

/** Where log lines go besides stdout and stderr: error reporting (`sentry.ts`), when it is on. */
export interface LogSink {
  write(level: Level, message: string, error: unknown): void;
  /** Resolves once queued events are sent, or after `timeoutMs`. */
  flush(timeoutMs: number): Promise<unknown>;
}

let sink: LogSink | undefined;

/** Hands every later log line to `next` as well; `undefined` stops that. */
export function setLogSink(next: LogSink | undefined): void {
  sink = next;
}

/** Waits for the sink, if any, to send what it has queued; call before `process.exit`. Never rejects. */
export async function flushLogs(timeoutMs = 2000): Promise<void> {
  // A failed flush must not keep the process from exiting.
  await sink?.flush(timeoutMs).catch(() => undefined);
}

/**
 * Error message with its `cause` chain, e.g. "Something went wrong. ← fetch failed ← connect ECONNREFUSED".
 * With `redactUrls`, an HTTP cause keeps only its path, with record IDs replaced: query strings carry
 * filters on system IDs, and record paths carry the IDs themselves.
 */
export function describeError(error: unknown, options: { redactUrls?: boolean } = {}, depth = 0): string {
  // A depth cap also terminates cyclic cause chains.
  if (depth >= 5) return "[cause chain truncated]";
  // The PocketBase SDK sets an HTTP error's cause to a plain { url, status, data } object.
  const http = error as { url?: unknown; status?: unknown } | null;
  if (!(error instanceof Error) && typeof http?.status === "number" && typeof http.url === "string") {
    return `HTTP ${http.status} ${describeUrl(http.url, options.redactUrls === true)}`;
  }
  if (!(error instanceof Error)) return String(error);
  return error.cause === undefined ? error.message : `${error.message} ← ${describeError(error.cause, options, depth + 1)}`;
}

function describeUrl(href: string, redact: boolean): string {
  const url = URL.parse(href);
  if (!url) return "[invalid URL]";
  if (redact) return redactPath(url);
  url.username = url.password = "";
  return url.href;
}

/** Only the path, with record IDs replaced: no host, credentials or query string. */
function redactPath(url: URL): string {
  return url.pathname.replace(/(\/records\/)[^/]+/g, "$1:id");
}

/** Replaces every http(s) URL in `text` with its redacted path, as `describeError` does with `redactUrls`. */
export function redactUrlsIn(text: string): string {
  // Quotes are part of the URL here: PocketBase filters quote their values, as in ?filter=(system='id').
  return text.replaceAll(/\bhttps?:\/\/[^\s"<>]+/g, (href) => {
    const url = URL.parse(href);
    return url ? redactPath(url) : "[invalid URL]";
  });
}

export function log(level: Level, message: string, error?: unknown): void {
  const cause = error === undefined ? "" : `: ${describeError(error)}`;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}${cause}`.replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`);
  if (level === "info") process.stdout.write(line + "\n");
  else process.stderr.write(line + "\n");
  sink?.write(level, message, error);
}
