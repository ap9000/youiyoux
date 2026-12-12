import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { startStdioServer } from "../src/index.ts";

vi.mock("@youiyoux/discover", async (original) => ({
  ...await original<typeof import("@youiyoux/discover")>(), closeSharedStores: vi.fn(async () => {}),
}));

async function start() {
  const host = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough({ highWaterMark: 1 }),
    exit: vi.fn(),
  });
  await startStdioServer({ projectRoot: "/fixture" }, host);
  return host;
}

const request = (id: number, method = "tools/list") => JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) + "\n";

test.each(["EOF", "SIGTERM", "closed pipe"])("%s closes the stdio session even with another live handle", async (event) => {
  const host = await start();
  host.stdout.resume();
  host.stdin.write(request(1, "ping"));
  await once(host.stdout, "data");
  if (event === "EOF") host.stdin.end();
  else if (event === "SIGTERM") host.emit(event);
  else host.stdout.destroy();
  await setImmediate();
  expect(host.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(host.listenerCount("SIGTERM")).toBe(0);
  expect(host.stdin.listenerCount("data")).toBe(0);
  expect(host.stdout.listenerCount("error")).toBe(0);
});

test("a stalled client cannot buffer N tool lists and the session resumes without losing responses", async () => {
  const host = await start();
  const count = 128;
  host.stdin.write(Array.from({ length: count }, (_, i) => request(i + 1)).join(""));
  await setImmediate();
  const bytes = host.stdout.writableLength;
  const listeners = host.stdout.listenerCount("drain");
  const ids: number[] = [];
  const complete = Promise.withResolvers<void>();
  host.stdout.on("data", (chunk: Buffer) => {
    ids.push(JSON.parse(chunk.toString()).id);
    if (ids.length === count) complete.resolve();
  });
  await complete.promise;
  host.stdin.end();
  await setImmediate();
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(256 * 1024);
  expect(listeners).toBeLessThanOrEqual(8);
  expect(ids).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  expect(host.stdout.listenerCount("drain")).toBe(0);
  expect(host.exit).toHaveBeenCalledOnce();
});

test("EOF is observed even when stdout is blocked and the request limit has been reached", async () => {
  const host = await start();
  host.stdin.write(Array.from({ length: 12 }, (_, i) => request(i + 1)).join(""));
  await setImmediate();
  host.stdin.end();
  await setImmediate();
  expect(host.exit).toHaveBeenCalledOnce();
});

test("a stalled store cannot keep the process alive after SIGTERM", async () => {
  const { closeSharedStores } = await import("@youiyoux/discover");
  vi.mocked(closeSharedStores).mockReturnValueOnce(new Promise(() => {}));
  const host = await start();
  vi.useFakeTimers();
  try {
    host.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(501);
    expect(host.exit).toHaveBeenCalledExactlyOnceWith(0);
  } finally {
    vi.useRealTimers();
  }
});

test("fragmented requests, cancellations and error responses leave capacity for later lookups", async () => {
  const host = await start();
  const ids: number[] = [];
  host.stdout.on("data", (chunk: Buffer) => ids.push(JSON.parse(chunk.toString()).id));
  for (let id = 1; id <= 10; id++) {
    host.stdin.write(request(id, "ping") + JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }) + "\n");
    await setImmediate();
  }
  const missing = Array.from({ length: 10 }, (_, i) => request(i + 11, "unknown")).join("");
  host.stdin.write(missing + request(21).slice(0, 8));
  host.stdin.write(request(21).slice(8));
  await setImmediate();
  expect(ids.slice(-11)).toEqual(Array.from({ length: 11 }, (_, i) => i + 11));
  host.stdin.end();
  await setImmediate();
  expect(host.exit).toHaveBeenCalledOnce();
});
