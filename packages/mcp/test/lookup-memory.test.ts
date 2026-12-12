import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { collectComponents, loadProject, scanProject, type ScanOptions } from "@youiyoux/scanner";
import { afterEach, expect, test, vi } from "vitest";
import { createServer } from "../src/index.ts";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), existsSync: () => true }));
vi.mock("@youiyoux/scanner", async (original) => ({
  ...await original<typeof import("@youiyoux/scanner")>(),
  loadProject: vi.fn(async () => ({ root: "/fixture", config: {}, system: { components: [] } })),
  scanProject: vi.fn(async (_project, options?: ScanOptions) => {
    const modules = new Map();
    for (const [file, code] of Object.entries(options?.overrides ?? {})) {
      modules.set(file, await options?.cache?.parse(file, code));
    }
    return {
      modules, tokens: { tokens: [] }, identity: { system: {}, design: {}, project: {} },
      report: { usages: [], violations: [], lookalikes: [], unknowns: [], checks: [], coverage: { failed: [] } },
    };
  }),
  collectComponents: vi.fn(async () => ({ components: [], primitives: [], dependencies: [] })),
}));
vi.mock("@youiyoux/discover", async (original) => {
  const discover = await original<typeof import("@youiyoux/discover")>();
  return { ...discover, readCatalog: async () => { throw new discover.MissingIndexError("/fixture"); } };
});

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

async function connect() {
  const server = createServer({ projectRoot: "/fixture", scanTtlMs: 100 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  clients.push(client);
  await Promise.all([client.connect(a), server.connect(b)]);
  return client;
}

test.each(["scan", "inventory"])("a slow %s stays shared across the TTL and expires after completion", async (stage) => {
  const client = await connect();
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const work = stage === "scan" ? scanProject : collectComponents;
  const original = vi.mocked(work).getMockImplementation()!;
  vi.mocked(work).mockImplementationOnce(async (...args: Parameters<typeof work>) => {
    started.resolve();
    await done.promise;
    return Reflect.apply(original, undefined, args);
  });
  const find = () => client.callTool({ name: "ui_find_component", arguments: { need: "button" } });
  const first = find();
  await started.promise;
  now.mockReturnValue(2000);
  const burst = () => Promise.all([
    ...Array.from({ length: 6 }, find),
    client.callTool({ name: "system_get_tokens", arguments: { group: "color" } }),
  ]);
  const others = burst();
  await new Promise<void>((resolve) => setImmediate(resolve));
  done.resolve();
  expect((await first).isError).toBeFalsy();
  for (const result of await others) expect(result.isError).toBeFalsy();

  // Keep the clock fixed within one TTL. Sample the worker's heap, not the
  // process-wide RSS shared with unrelated Vitest workers. Allow GC headroom.
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 64; i++) {
    const replies = await burst();
    expect(replies.some((r) => r.isError)).toBe(false);
  }
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 1024 * 1024);
  expect(work).toHaveBeenCalledTimes(1);
  now.mockReturnValue(2200);
  await find();
  expect(work).toHaveBeenCalledTimes(2);
});

test("a missing project yields one tool error and the next token lookup retries", async () => {
  const client = await connect();
  vi.mocked(loadProject).mockRejectedValueOnce(new Error("missing project"));
  const tokens = () => client.callTool({ name: "system_get_tokens", arguments: { group: "color" } });
  expect((await tokens()).isError).toBe(true);
  expect((await tokens()).isError).toBeFalsy();
});

test("a failed scan retries without waiting for the TTL", async () => {
  const client = await connect();
  vi.mocked(scanProject).mockRejectedValueOnce(new Error("incomplete"));
  const tokens = () => client.callTool({ name: "system_get_tokens", arguments: { group: "color" } });
  expect((await tokens()).isError).toBe(true);
  expect((await tokens()).isError).toBeFalsy();
});

test("virtual edits do not accumulate syntax trees in a session cache", async () => {
  const client = await connect();
  const count = 64;
  for (let i = 0; i < count; i++) {
    const path = `draft-${i}.tsx`;
    const result = await client.callTool({ name: "system_check", arguments: { path, code: "export const A = <p/>" } });
    expect(result.isError).toBeFalsy();
  }
  expect(scanProject).toHaveBeenCalledTimes(count);
  const cache = vi.mocked(scanProject).mock.calls.at(-1)![1]?.cache;
  const retained = Array.from({ length: count }, (_, i) => cache?.hashOf(`draft-${i}.tsx`)).filter(Boolean);
  expect(retained.length).toBeLessThanOrEqual(1);
});
