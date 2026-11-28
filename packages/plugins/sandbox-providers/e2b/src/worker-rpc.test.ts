import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startWorkerRpcHost } from "@paperclipai/plugin-sdk";

const mockKill = vi.hoisted(() => vi.fn());
const mockGetInfo = vi.hoisted(() => vi.fn());
const mockPause = vi.hoisted(() => vi.fn());
const { MockSandboxNotFoundError } = vi.hoisted(() => ({ MockSandboxNotFoundError: class extends Error {} }));

vi.mock("e2b", () => ({
  CommandExitError: class extends Error {},
  SandboxNotFoundError: MockSandboxNotFoundError,
  TimeoutError: class extends Error {},
  Sandbox: { create: vi.fn(), connect: vi.fn(), kill: mockKill, getInfo: mockGetInfo, pause: mockPause },
}));

import plugin from "./plugin.js";
import manifest from "./manifest.js";

// The host reaches the connector only through the SDK's JSON-RPC worker host:
// it calls stop and inspect only when `initialize` lists them, and it reads the
// receipt from the RPC result. This drives that host over in-memory streams.
function workerHarness() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  let sequence = 0;
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method) {
      // Worker-to-host calls (logs, spans) get an empty answer.
      if (message.id !== undefined) stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: null }) + "\n");
      return;
    }
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter?.reject(new Error(message.error.message));
    else waiter?.resolve(message.result);
  });
  const worker = startWorkerRpcHost({ plugin, stdin, stdout });
  const call = (method: string, params: unknown): Promise<unknown> => {
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  return {
    call,
    initialize: () => call("initialize", {
      manifest, config: {}, apiVersion: 1, instanceInfo: { instanceId: "fixture", hostVersion: "0.0.0" },
    }) as Promise<{ ok: boolean; supportedMethods: string[] }>,
    close() { worker.stop(); lines.close(); stdin.destroy(); stdout.destroy(); },
  };
}

const lease = {
  driverKey: "e2b",
  companyId: "company-1",
  environmentId: "env-1",
  config: { template: "base", apiKey: "resolved-key", timeoutMs: 300000, reuseLease: false },
  providerLeaseId: "sandbox-1",
};

describe("E2B connector through the plugin worker RPC host", () => {
  let worker: ReturnType<typeof workerHarness>;
  beforeEach(() => {
    mockKill.mockReset();
    mockGetInfo.mockReset();
    mockPause.mockReset();
    worker = workerHarness();
  });
  afterEach(() => worker.close());

  it("announces every teardown method the host needs for a receipt", async () => {
    const result = await worker.initialize();
    expect(result.ok).toBe(true);
    expect(result.supportedMethods).toEqual(expect.arrayContaining([
      "environmentReleaseLease", "environmentDestroyLease", "environmentStopLease", "environmentInspectLease",
    ]));
  });

  it("returns receipts and observations over RPC", async () => {
    await worker.initialize();
    mockKill.mockResolvedValueOnce(true);
    await expect(worker.call("environmentReleaseLease", lease))
      .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "destroyed" });
    mockKill.mockResolvedValueOnce(true);
    await expect(worker.call("environmentDestroyLease", lease))
      .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "destroyed" });
    mockPause.mockResolvedValueOnce(true);
    await expect(worker.call("environmentStopLease", lease))
      .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "stopped" });
    mockGetInfo.mockResolvedValueOnce({ sandboxId: "sandbox-1", state: "paused" });
    await expect(worker.call("environmentInspectLease", lease))
      .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "stopped" });
  });

  it("returns an RPC error, never a receipt, when E2B does not confirm", async () => {
    await worker.initialize();
    mockKill.mockRejectedValueOnce(new Error("Rate limit exceeded"));
    await expect(worker.call("environmentDestroyLease", lease)).rejects.toThrow("Rate limit exceeded");
    mockPause.mockResolvedValueOnce(false);
    mockGetInfo.mockResolvedValueOnce({ sandboxId: "sandbox-1", state: "running" });
    await expect(worker.call("environmentStopLease", lease)).rejects.toThrow("refused to pause");
    mockKill.mockResolvedValueOnce(false);
    await expect(worker.call("environmentReleaseLease", {
      ...lease, leaseMetadata: { apiKeyFingerprint: "0000000000000000" },
    })).rejects.toThrow("not the one that created it");
  });
});
