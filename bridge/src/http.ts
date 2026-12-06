import { isIPv4, isIPv6, type AddressInfo, type Socket } from "node:net";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

/**
 * The key a per-client limit counts `address` under, like the nginx configs' `river_client_key`: an IPv4
 * address in full (also when IPv4-mapped, in either notation), an IPv6 address by its /64, so rotating
 * through one prefix does not multiply the limit. Null when `address` is not an IP address.
 */
export function addressKey(address: string): string | null {
  const bare = address.split("%", 1)[0];
  if (isIPv4(bare)) return bare;
  if (!isIPv6(bare)) return null;
  const words = ipv6Words(bare);
  // ::ffff:192.0.2.7 and ::ffff:c000:207 are the same IPv4 viewer; as IPv6 they would share ::/64.
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff].join(".");
  }
  return `${words.slice(0, 4).map((word) => word.toString(16)).join(":")}::/64`;
}

/** The eight 16-bit groups of an address `isIPv6` accepted. */
function ipv6Words(address: string): number[] {
  const parse = (part: string): number[] =>
    part === ""
      ? []
      : part.split(":").flatMap((group) => {
          if (!group.includes(".")) return [Number.parseInt(group, 16)];
          // A trailing dotted quad fills the last two groups.
          const [a, b, c, d] = group.split(".").map(Number);
          return [(a << 8) | b, (c << 8) | d];
        });
  const [head, tail] = address.split("::");
  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * The client a stream request counts against. With `trustForwardedFor`, the last `X-Forwarded-For`
 * entry: the address the proxy in front saw, which it appends (nginx) or writes alone (Caddy, which
 * drops values sent by untrusted clients). When that header is missing or its last entry is not an IP
 * address, the connection's address is used and `fallback` is set, so the caller can warn.
 */
export function clientKey(request: IncomingMessage, trustForwardedFor: boolean): { key: string; fallback: boolean } {
  if (trustForwardedFor) {
    // Node joins repeated X-Forwarded-For headers with ", "; its types allow an array too.
    const header = request.headers["x-forwarded-for"];
    const last = (Array.isArray(header) ? header.join(",") : header)?.split(",").pop()?.trim();
    const key = last === undefined ? null : addressKey(last);
    if (key !== null) return { key, fallback: false };
  }
  const remote = request.socket.remoteAddress ?? "";
  return { key: addressKey(remote) ?? remote, fallback: trustForwardedFor };
}

/**
 * The request-target's path before `?`, exactly as sent. Not a URL parser's: a parser throws on some
 * targets ("//") and resolves "..", "\" and "//host" in ways the proxy that routed the request need
 * not share. Callers compare it with exact strings, which cannot throw and answer only what was asked.
 */
export function requestPath(request: IncomingMessage): string {
  return (request.url ?? "/").split("?", 1)[0];
}

/** Starts `server` listening; resolves with the bound port (useful with port 0). */
export function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  });
}

/** How long shutdown lets responses already in progress finish before cutting their connections. */
const CLOSE_GRACE_MS = 5000;

/**
 * Returns a function that stops `server` and resolves once it has closed; set it up right after
 * creating the server. server.close() alone waits for every connection without a request in progress
 * to end on its own, including one a browser opened speculatively and never used, and closes idle
 * keep-alive connections only once, so one whose response finishes later stays open. This closes
 * unused connections at once, lets responses in progress finish and then closes their connections,
 * and cuts off any still unfinished after `graceMs`.
 */
export function closer(server: Server, graceMs = CLOSE_GRACE_MS): () => Promise<void> {
  const unused = new Set<Socket>();
  let closing = false;
  server.on("connection", (socket: Socket) => {
    unused.add(socket);
    socket.once("close", () => unused.delete(socket));
  });
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    unused.delete(request.socket);
    // The connection only counts as idle once the response has detached from it.
    response.once("finish", () => {
      if (closing) setImmediate(() => server.closeIdleConnections());
    });
  });
  return () => {
    closing = true;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of unused) socket.destroy();
    const timer = setTimeout(() => server.closeAllConnections(), graceMs);
    return closed.finally(() => clearTimeout(timer));
  };
}
