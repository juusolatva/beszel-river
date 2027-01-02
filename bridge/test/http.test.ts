import { Agent, createServer, get, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { addressKey, clientKey, closer } from "../src/http.js";
import { preconnect, within } from "./sockets.js";

let server: Server | undefined;
let agent: Agent | undefined;
afterEach(() => {
  agent?.destroy();
  server?.closeAllConnections();
  server?.close();
  server = agent = undefined;
});

/** A server whose responses end `delayMs` after the request, or never when `delayMs` is null. */
async function start(delayMs: number | null, graceMs?: number): Promise<{ base: string; close: () => Promise<void> }> {
  server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.write("partial ");
    if (delayMs !== null) setTimeout(() => response.end("done"), delayMs);
  });
  const close = closer(server, graceMs);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

/**
 * `started` resolves when the first chunk arrives or the request fails; `done` with the body once the
 * response ends, or with what arrived and `aborted` if it is cut off.
 */
function fetchBody(base: string): { started: Promise<void>; done: Promise<{ body: string; aborted: boolean }> } {
  agent ??= new Agent({ keepAlive: true });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const done = new Promise<{ body: string; aborted: boolean }>((resolve, reject) => {
    get(base, { agent }, (response) => {
      let body = "";
      response.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; markStarted(); });
      response.on("end", () => resolve({ body, aborted: false }));
      response.on("aborted", () => resolve({ body, aborted: true }));
      response.on("error", () => resolve({ body, aborted: true }));
    }).on("error", reject);
  });
  // Also when there is no chunk to wait for; an error is then reported through `done` alone.
  done.then(markStarted, markStarted);
  return { started, done };
}

describe("addressKey", () => {
  it.each([
    ["192.0.2.7", "192.0.2.7"],
    ["::ffff:192.0.2.7", "192.0.2.7"],
    ["::FFFF:192.0.2.7", "192.0.2.7"],
    ["::ffff:c000:207", "192.0.2.7"],
    ["0:0:0:0:0:FFFF:C000:0207", "192.0.2.7"],
    ["::ffff:0:192.0.2.7", "0:0:0:0::/64"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:ffff::1", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8:0:0::2", "2001:db8:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["::", "0:0:0:0::/64"],
    ["2001:db8::", "2001:db8:0:0::/64"],
    // The dotted quad fills two groups, so the fourth group is 2, not 1.
    ["::1:2:3:4:192.0.2.7", "0:0:1:2::/64"],
    ["64:ff9b::192.0.2.7", "64:ff9b:0:0::/64"],
  ])("keys %s as %s", (address, key) => {
    expect(addressKey(address)).toBe(key);
  });

  it.each(["", "unknown", "192.0.2.256", "2001:db8::1::2", "[2001:db8::1]", "192.0.2.7:443"])("rejects %j", (address) => {
    expect(addressKey(address)).toBeNull();
  });
});

describe("clientKey", () => {
  const request = (forwardedFor: string | string[] | undefined, remoteAddress: string | null = "127.0.0.1") =>
    ({ headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor }, socket: { remoteAddress: remoteAddress ?? undefined } }) as unknown as IncomingMessage;

  it("uses the connection's address unless X-Forwarded-For is trusted", () => {
    expect(clientKey(request("192.0.2.7"), false)).toEqual({ key: "127.0.0.1", fallback: false });
    expect(clientKey(request(undefined, "2001:db8::5"), false)).toEqual({ key: "2001:db8:0:0::/64", fallback: false });
  });

  it("takes the last X-Forwarded-For entry, the one the proxy added", () => {
    expect(clientKey(request("192.0.2.7"), true)).toEqual({ key: "192.0.2.7", fallback: false });
    expect(clientKey(request("198.51.100.1, 2001:db8:1:2::9"), true)).toEqual({ key: "2001:db8:1:2::/64", fallback: false });
    expect(clientKey(request(["198.51.100.1", "192.0.2.7"]), true)).toEqual({ key: "192.0.2.7", fallback: false });
  });

  it("falls back to the connection's address, flagged, when the header is missing or not an address", () => {
    expect(clientKey(request(undefined), true)).toEqual({ key: "127.0.0.1", fallback: true });
    expect(clientKey(request("192.0.2.7, junk"), true)).toEqual({ key: "127.0.0.1", fallback: true });
    expect(clientKey(request(undefined, null), true)).toEqual({ key: "", fallback: true });
  });
});

describe("closer", () => {
  it("lets a response in progress finish, then closes its keep-alive connection", async () => {
    const { base, close } = await start(100);
    const { started, done } = fetchBody(base);
    // A connection whose request has not arrived yet counts as unused, and close() drops it.
    await started;
    const closed = close();
    await expect(done).resolves.toEqual({ body: "partial done", aborted: false });
    await expect(within(closed, 1000)).resolves.toBeUndefined();
  });

  it("closes connections that never sent a request at once", async () => {
    const { base, close } = await start(0);
    const socket = await preconnect(base);
    const socketClosed = new Promise<boolean>((resolve) => socket.once("close", resolve));
    await expect(within(close(), 500)).resolves.toBeUndefined();
    await expect(within(socketClosed, 500)).resolves.toBe(false);
  });

  it("does not wait for idle keep-alive connections", async () => {
    const { base, close } = await start(0);
    await expect(fetchBody(base).done).resolves.toEqual({ body: "partial done", aborted: false });
    await expect(within(close(), 500)).resolves.toBeUndefined();
  });

  it("cuts off a response still unfinished after the grace period", async () => {
    const { base, close } = await start(null, 50);
    const { started, done } = fetchBody(base);
    await started;
    await expect(within(close(), 1000)).resolves.toBeUndefined();
    await expect(done).resolves.toEqual({ body: "partial ", aborted: true });
  });
});
