import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());
const mockConnect = vi.hoisted(() => vi.fn());
const mockKill = vi.hoisted(() => vi.fn());
const mockGetInfo = vi.hoisted(() => vi.fn());
const mockPause = vi.hoisted(() => vi.fn());
const { MockCommandExitError, MockSandboxNotFoundError, MockTimeoutError, MockSandboxUnreachableError } = vi.hoisted(() => {
  class MockCommandExitError extends Error {
    exitCode: number;
    stdout: string;
    stderr: string;

    constructor(result: { exitCode: number; stdout: string; stderr: string }) {
      super("command failed");
      this.exitCode = result.exitCode;
      this.stdout = result.stdout;
      this.stderr = result.stderr;
    }
  }
  class MockSandboxNotFoundError extends Error {}
  class MockTimeoutError extends Error {
    stdout: string;
    stderr: string;
    result?: { stdout?: string; stderr?: string };

    constructor(message: string, streams: { stdout?: string; stderr?: string; nested?: boolean } = {}) {
      super(message);
      this.stdout = streams.nested ? "" : (streams.stdout ?? "");
      this.stderr = streams.nested ? "" : (streams.stderr ?? "");
      this.result = streams.nested ? { stdout: streams.stdout, stderr: streams.stderr } : undefined;
    }
  }
  class MockSandboxUnreachableError extends MockTimeoutError {}
  return { MockCommandExitError, MockSandboxNotFoundError, MockTimeoutError, MockSandboxUnreachableError };
});

vi.mock("e2b", () => ({
  CommandExitError: MockCommandExitError,
  SandboxNotFoundError: MockSandboxNotFoundError,
  TimeoutError: MockTimeoutError,
  SandboxUnreachableError: MockSandboxUnreachableError,
  Sandbox: {
    create: mockCreate,
    connect: mockConnect,
    kill: mockKill,
    getInfo: mockGetInfo,
    pause: mockPause,
  },
}));

import plugin from "./plugin.js";

function createMockSandbox(overrides: {
  sandboxId?: string;
  sandboxDomain?: string;
  pwd?: string;
  waitResult?: { exitCode: number; stdout: string; stderr: string };
} = {}) {
  const handle = {
    pid: 42,
    stdout: "",
    stderr: "",
    wait: vi.fn().mockResolvedValue(overrides.waitResult ?? {
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    }),
  };
  return {
    sandboxId: overrides.sandboxId ?? "sandbox-123",
    sandboxDomain: overrides.sandboxDomain ?? "sandbox.example.test",
    setTimeout: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn().mockResolvedValue(undefined),
    files: {
      write: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    },
    commands: {
      run: vi.fn(async (command: string, options?: { background?: boolean }) => {
        if (options?.background) return handle;
        if (command === "pwd") {
          return {
            exitCode: 0,
            stdout: `${overrides.pwd ?? "/home/user"}\n`,
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
        };
      }),
      sendStdin: vi.fn().mockResolvedValue(undefined),
      closeStdin: vi.fn().mockResolvedValue(undefined),
    },
    handle,
  };
}

describe("E2B sandbox provider plugin", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockConnect.mockReset();
    mockKill.mockReset();
    mockGetInfo.mockReset();
    mockPause.mockReset();
    vi.restoreAllMocks();
    delete process.env.E2B_API_KEY;
  });

  it("declares environment lifecycle handlers", async () => {
    expect(await plugin.definition.onHealth?.()).toEqual({
      status: "ok",
      message: "E2B sandbox provider plugin healthy",
    });
    expect(plugin.definition.onEnvironmentAcquireLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentExecute).toBeTypeOf("function");
  });

  it("normalizes E2B config through the generic provider shape", async () => {
    const result = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "e2b",
      config: {
        template: "  base  ",
        apiKey: "  e2b_test_key  ",
        timeoutMs: "450000.9",
        reuseLease: true,
      },
    });

    expect(result).toEqual({
      ok: true,
      normalizedConfig: {
        template: "base",
        apiKey: "e2b_test_key",
        timeoutMs: 450000,
        reuseLease: true,
      },
    });
  });

  it("defaults a missing template to base", async () => {
    const result = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "e2b",
      config: {
        timeoutMs: "450000.9",
        reuseLease: true,
      },
    });

    expect(result).toEqual({
      ok: true,
      normalizedConfig: {
        template: "base",
        apiKey: null,
        timeoutMs: 450000,
        reuseLease: true,
      },
    });
  });

  it("rejects empty template strings instead of silently normalizing them", async () => {
    await expect(plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "e2b",
      config: {
        template: "   ",
      },
    })).resolves.toEqual({
      ok: false,
      errors: ["E2B sandbox environments require a template."],
    });
  });

  it("uses resolved config keys before falling back to E2B_API_KEY", async () => {
    const sandbox = createMockSandbox();
    mockCreate.mockResolvedValue(sandbox);
    process.env.E2B_API_KEY = "host-key";

    const lease = await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
    });

    expect(mockCreate).toHaveBeenCalledWith("base", expect.objectContaining({
      apiKey: "resolved-key",
      timeoutMs: 300000,
    }));
    expect(lease).toMatchObject({
      providerLeaseId: "sandbox-123",
      metadata: {
        provider: "e2b",
        remoteCwd: "/home/user/paperclip-workspace",
      },
    });
    expect(sandbox.commands.run).toHaveBeenNthCalledWith(1, "pwd");
    expect(sandbox.commands.run).toHaveBeenNthCalledWith(2, "mkdir -p '/home/user/paperclip-workspace'");
  });

  it("kills the sandbox if acquire setup fails after creation", async () => {
    const sandbox = createMockSandbox();
    const failure = new Error("set-timeout failed");
    sandbox.setTimeout.mockRejectedValueOnce(failure);
    mockCreate.mockResolvedValue(sandbox);

    await expect(plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
    })).rejects.toThrow("set-timeout failed");

    expect(sandbox.kill).toHaveBeenCalled();
  });

  it("falls back to host E2B_API_KEY when config omits the API key", async () => {
    process.env.E2B_API_KEY = "host-key";
    const sandbox = createMockSandbox();
    mockCreate.mockResolvedValue(sandbox);

    await expect(plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: {
        template: "base",
        apiKey: null,
        timeoutMs: 300000,
        reuseLease: false,
      },
    })).resolves.toMatchObject({
      providerLeaseId: "sandbox-123",
    });
    expect(mockCreate).toHaveBeenCalledWith("base", expect.objectContaining({ apiKey: "host-key" }));
  });

  it.each(([true, false] as const).flatMap(reuseLease =>
    (["timeout", "workspace"] as const).map(phase => ({ reuseLease, phase }))))(
    "preserves the retained sandbox after resume $phase failure (reuse=$reuseLease)", async ({ reuseLease, phase }) => {
    const sandbox = createMockSandbox();
    const failure = new Error("retained sandbox readiness failed");
    if (phase === "timeout") sandbox.setTimeout.mockRejectedValueOnce(failure);
    else sandbox.commands.run.mockRejectedValueOnce(failure);
    mockConnect.mockResolvedValue(sandbox);

    await expect(plugin.definition.onEnvironmentResumeLease?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      providerLeaseId: "sandbox-123",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease,
      },
    })).rejects.toBe(failure);

    expect(sandbox.kill).not.toHaveBeenCalled();
    expect(sandbox.files.remove).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("executes commands through a connected sandbox when stdin is provided", async () => {
    const sandbox = createMockSandbox();
    sandbox.commands.run.mockImplementation(async (command: string, options?: { background?: boolean }) => {
      if (options?.background) return sandbox.handle;
      if (command === "pwd") {
        return {
          exitCode: 0,
          stdout: "/home/user\n",
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: "stdin\n",
        stderr: "",
      };
    });
    mockConnect.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: { FOO: "bar" },
      stdin: "input",
      timeoutMs: 1000,
    });

    expect(mockConnect).toHaveBeenCalledWith("sandbox-123", expect.objectContaining({ apiKey: "resolved-key" }));
    expect(sandbox.files.write).toHaveBeenCalledWith(expect.stringMatching(/^\/tmp\/paperclip-stdin-/), "input");
    const stdinCall = sandbox.commands.run.mock.calls.find(([cmd]) => cmd.includes("'printf'"));
    expect(stdinCall).toBeDefined();
    if (!stdinCall) throw new Error("stdinCall not found");
    expect(stdinCall[0]).toMatch(/\.profile/);
    expect(stdinCall[0]).toMatch(/exec env FOO='bar' 'printf' 'hello' < '\/tmp\/paperclip-stdin-/);
    expect(stdinCall[1]).toEqual(expect.objectContaining({ cwd: "/workspace", timeoutMs: 1000 }));
    expect(stdinCall[1]).not.toHaveProperty("envs");
    expect(stdinCall[1]).not.toHaveProperty("background");
    expect(sandbox.commands.sendStdin).not.toHaveBeenCalled();
    expect(sandbox.commands.closeStdin).not.toHaveBeenCalled();
    expect(sandbox.handle.wait).not.toHaveBeenCalled();
    expect(sandbox.files.remove).toHaveBeenCalledWith(expect.stringMatching(/^\/tmp\/paperclip-stdin-/));
    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      stdout: "stdin\n",
      stderr: "",
    });
  });

  it("executes non-stdin commands in foreground mode", async () => {
    const sandbox = createMockSandbox();
    sandbox.commands.run.mockImplementation(async (command: string, options?: { background?: boolean }) => {
      if (options?.background) return sandbox.handle;
      if (command === "pwd") {
        return {
          exitCode: 0,
          stdout: "/home/user\n",
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: "foreground\n",
        stderr: "",
      };
    });
    mockConnect.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: { FOO: "bar" },
      timeoutMs: 1000,
    });

    const fgCall = sandbox.commands.run.mock.calls.find(([cmd]) => cmd.includes("'printf'"));
    expect(fgCall).toBeDefined();
    if (!fgCall) throw new Error("fgCall not found");
    expect(fgCall[0]).toMatch(/\.profile/);
    // The wrapper sources no `nvm.sh`; the sandbox image supplies node on PATH.
    expect(fgCall[0]).not.toMatch(/nvm\.sh/);
    expect(fgCall[0]).not.toMatch(/NVM_DIR/);
    expect(fgCall[0]).toMatch(/exec env FOO='bar' 'printf' 'hello'$/);
    expect(fgCall[1]).toEqual(expect.objectContaining({ cwd: "/workspace", timeoutMs: 1000 }));
    expect(fgCall[1]).not.toHaveProperty("envs");
    expect(fgCall[1]).not.toHaveProperty("background");
    expect(sandbox.commands.sendStdin).not.toHaveBeenCalled();
    expect(sandbox.commands.closeStdin).not.toHaveBeenCalled();
    expect(sandbox.handle.wait).not.toHaveBeenCalled();
    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      stdout: "foreground\n",
      stderr: "",
    });
  });

  it("refreshes the sandbox lifetime on every execute so long runs don't die mid-command", async () => {
    const sandbox = createMockSandbox();
    mockConnect.mockResolvedValue(sandbox);

    await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 1_800_000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: {},
      timeoutMs: 1000,
    });

    expect(sandbox.setTimeout).toHaveBeenCalledWith(1_800_000);
  });

  it("still runs the command when the setTimeout refresh fails transiently", async () => {
    const sandbox = createMockSandbox();
    sandbox.setTimeout.mockRejectedValueOnce(new Error("transient e2b api error"));
    mockConnect.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 1_800_000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: {},
      timeoutMs: 1000,
    });

    expect(sandbox.setTimeout).toHaveBeenCalledWith(1_800_000);
    expect(sandbox.commands.run).toHaveBeenCalled();
    expect(result?.exitCode).toBe(0);
  });

  it("cleans up staged stdin even when writing it fails", async () => {
    const sandbox = createMockSandbox();
    const failure = new Error("write failed");
    sandbox.files.write.mockRejectedValueOnce(failure);
    mockConnect.mockResolvedValue(sandbox);

    await expect(plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: { FOO: "bar" },
      stdin: "input",
      timeoutMs: 1000,
    })).rejects.toThrow("write failed");

    expect(sandbox.files.remove).toHaveBeenCalledWith(expect.stringMatching(/^\/tmp\/paperclip-stdin-/));
    expect(sandbox.commands.sendStdin).not.toHaveBeenCalled();
    expect(sandbox.handle.wait).not.toHaveBeenCalled();
  });

  it("preserves partial foreground output when a non-stdin command times out", async () => {
    const sandbox = createMockSandbox();
    sandbox.commands.run.mockImplementation(async (command: string, options?: { background?: boolean }) => {
      if (options?.background) return sandbox.handle;
      if (command === "pwd") {
        return {
          exitCode: 0,
          stdout: "/home/user\n",
          stderr: "",
        };
      }
      throw new MockTimeoutError("command timed out", {
        stdout: "partial stdout\n",
        stderr: "partial stderr\n",
      });
    });
    mockConnect.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: { FOO: "bar" },
      timeoutMs: 1000,
    });

    expect(result).toEqual({
      exitCode: null,
      timedOut: true,
      stdout: "partial stdout\n",
      stderr: "partial stderr\ncommand timed out\n",
    });
  });

  it("reports a stream that E2B lost as streamLost, keeping the fields an older host reads", async () => {
    const sandbox = createMockSandbox();
    const lost = "[unavailable] the connection to sandbox sandbox-123 ended before the stream completed: " +
      "The sandbox could not be reached and its state is unknown";
    sandbox.commands.run.mockImplementation(async (command: string, options?: { background?: boolean }) => {
      if (options?.background) return sandbox.handle;
      if (command === "pwd") return { exitCode: 0, stdout: "/home/user\n", stderr: "" };
      throw new MockSandboxUnreachableError(lost, { stdout: "partial stdout\n", stderr: "partial stderr\n" });
    });
    mockConnect.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: { template: "base", apiKey: "resolved-key", timeoutMs: 300000, reuseLease: false },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "claude",
      args: ["--print"],
      cwd: "/workspace",
      env: {},
      timeoutMs: 82_800_000,
    });

    expect(result).toEqual({
      exitCode: null,
      timedOut: true,
      stdout: "partial stdout\n",
      stderr: `partial stderr\n${lost}\n`,
      streamLost: { message: lost },
    });
  });

  it("preserves partial foreground output when a stdin command times out", async () => {
    const sandbox = createMockSandbox();
    sandbox.commands.run.mockImplementation(async (command: string, options?: { background?: boolean }) => {
      if (options?.background) return sandbox.handle;
      if (command === "pwd") {
        return {
          exitCode: 0,
          stdout: "/home/user\n",
          stderr: "",
        };
      }
      throw new MockTimeoutError("command timed out", {
        stdout: "stdin stdout\n",
        stderr: "stdin stderr\n",
        nested: true,
      });
    });
    mockConnect.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
      lease: { providerLeaseId: "sandbox-123", metadata: {} },
      command: "printf",
      args: ["hello"],
      cwd: "/workspace",
      env: { FOO: "bar" },
      stdin: "input",
      timeoutMs: 1000,
    });

    expect(result).toEqual({
      exitCode: null,
      timedOut: true,
      stdout: "stdin stdout\n",
      stderr: "stdin stderr\ncommand timed out\n",
    });
  });

  it("creates the remote workspace before returning it", async () => {
    const sandbox = createMockSandbox({ sandboxId: "sandbox-realize" });
    mockConnect.mockResolvedValue(sandbox);

    await expect(plugin.definition.onEnvironmentRealizeWorkspace?.({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: {
        template: "base",
        apiKey: "resolved-key",
        timeoutMs: 300000,
        reuseLease: false,
      },
      lease: {
        providerLeaseId: "sandbox-realize",
        metadata: { remoteCwd: "/home/user/paperclip-workspace" },
      },
      workspace: {
        localPath: "/tmp/paperclip-workspace",
      },
    })).resolves.toEqual({
      cwd: "/home/user/paperclip-workspace",
      metadata: {
        provider: "e2b",
        remoteCwd: "/home/user/paperclip-workspace",
      },
    });

    expect(mockConnect).toHaveBeenCalledWith("sandbox-realize", expect.objectContaining({ apiKey: "resolved-key" }));
    expect(sandbox.commands.run).toHaveBeenCalledWith("mkdir -p '/home/user/paperclip-workspace'");
  });

  describe("lease teardown receipts", () => {
    const leaseParams = (config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
      driverKey: "e2b",
      companyId: "company-1",
      environmentId: "env-1",
      config: { template: "base", apiKey: "resolved-key", timeoutMs: 300000, reuseLease: false, ...config },
      providerLeaseId: "sandbox-1",
      ...extra,
    });
    const destroyed = { providerLeaseId: "sandbox-1", state: "destroyed" };
    const stopped = { providerLeaseId: "sandbox-1", state: "stopped" };

    it("advertises stop and inspect", () => {
      expect(plugin.definition.onEnvironmentStopLease).toBeTypeOf("function");
      expect(plugin.definition.onEnvironmentInspectLease).toBeTypeOf("function");
    });

    it("kills an ephemeral lease by ID and returns a destroyed receipt", async () => {
      mockKill.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams())).resolves.toEqual(destroyed);
      expect(mockKill).toHaveBeenCalledWith("sandbox-1", { apiKey: "resolved-key" });
      // connect would resume a paused sandbox before killing it.
      expect(mockConnect).not.toHaveBeenCalled();
    });

    it("treats a sandbox E2B no longer has as destroyed", async () => {
      mockKill.mockResolvedValueOnce(false);
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams())).resolves.toEqual(destroyed);
      mockKill.mockResolvedValueOnce(false);
      await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams())).resolves.toEqual(destroyed);
    });

    it("throws when the kill fails instead of reporting a clean release", async () => {
      mockKill.mockRejectedValueOnce(new Error("rate limited"));
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams())).rejects.toThrow("rate limited");
      mockKill.mockRejectedValueOnce(new Error("kill failed"));
      await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams())).rejects.toThrow("kill failed");
    });

    it("destroys a lease and returns a destroyed receipt", async () => {
      mockKill.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams({ reuseLease: true }))).resolves.toEqual(destroyed);
      expect(mockPause).not.toHaveBeenCalled();
    });

    it("pauses a reusable lease in filesystem mode and returns a stopped receipt", async () => {
      mockPause.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }))).resolves.toEqual(stopped);
      expect(mockPause).toHaveBeenCalledWith("sandbox-1", { apiKey: "resolved-key", mode: "filesystem" });
      expect(mockKill).not.toHaveBeenCalled();
      expect(mockConnect).not.toHaveBeenCalled();
    });

    it("returns a stopped receipt for a reusable lease that is already paused", async () => {
      mockPause.mockResolvedValueOnce(false);
      mockGetInfo.mockResolvedValueOnce({ sandboxId: "sandbox-1", state: "paused" });
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }))).resolves.toEqual(stopped);
      expect(mockGetInfo).toHaveBeenCalledWith("sandbox-1", { apiKey: "resolved-key" });
      expect(mockKill).not.toHaveBeenCalled();
    });

    // The SDK maps every 409 of the pause call to `false`, and E2B's 409 is a
    // generic Conflict: a sandbox that is still running is no stop.
    it("does not take a pause conflict for a stop while E2B reports the sandbox running", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      mockPause.mockResolvedValue(false);
      mockGetInfo.mockResolvedValue({ sandboxId: "sandbox-1", state: "running" });
      await expect(plugin.definition.onEnvironmentStopLease?.(leaseParams())).rejects.toThrow("refused to pause");
      await expect(plugin.definition.onEnvironmentReleaseLease?.(
        leaseParams({}, { resourceDisposition: "stop_and_retain" }),
      )).rejects.toThrow("refused to pause");
      expect(mockKill).not.toHaveBeenCalled();

      // A reusable release still ends the run: it falls back to a kill.
      mockKill.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }))).resolves.toEqual(destroyed);
      expect(mockKill).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();
      mockPause.mockReset();
      mockGetInfo.mockReset();
    });

    describe("a not-found answer proves absence only with the key that created the sandbox", () => {
      const fingerprint = (key: string) => createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);

      it("records a non-reversible fingerprint of the key in the lease metadata", async () => {
        mockCreate.mockResolvedValue(createMockSandbox());
        const lease = await plugin.definition.onEnvironmentAcquireLease?.({
          driverKey: "e2b", companyId: "company-1", environmentId: "env-1", runId: "run-1",
          config: { template: "base", apiKey: "resolved-key", timeoutMs: 300000, reuseLease: false },
        });
        expect(lease?.metadata?.apiKeyFingerprint).toBe(fingerprint("resolved-key"));
        expect(JSON.stringify(lease)).not.toContain("resolved-key");

        mockConnect.mockResolvedValue(createMockSandbox());
        const resumed = await plugin.definition.onEnvironmentResumeLease?.({
          driverKey: "e2b", companyId: "company-1", environmentId: "env-1", runId: "run-2",
          providerLeaseId: "sandbox-123",
          config: { template: "base", apiKey: "rotated-key", timeoutMs: 300000, reuseLease: true },
        });
        expect(resumed?.metadata?.apiKeyFingerprint).toBe(fingerprint("rotated-key"));
      });

      it("refuses a destroyed receipt when the key changed since the sandbox was created", async () => {
        const created = { leaseMetadata: { apiKeyFingerprint: fingerprint("original-key") } };
        mockKill.mockResolvedValue(false);
        await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({}, created)))
          .rejects.toThrow("not the one that created it");
        await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams({}, created)))
          .rejects.toThrow("not the one that created it");
        // A kill that found the sandbox proves this key can reach it.
        mockKill.mockResolvedValueOnce(true);
        await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams({}, created))).resolves.toEqual(destroyed);
        mockKill.mockReset();

        mockPause.mockRejectedValueOnce(new MockSandboxNotFoundError("gone"));
        await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }, created)))
          .rejects.toThrow("not the one that created it");
        expect(mockKill).not.toHaveBeenCalled();
      });

      it("accepts the host-level key only when it is the one that created the sandbox", async () => {
        process.env.E2B_API_KEY = "host-key";
        const hostConfig = { apiKey: null };
        mockKill.mockResolvedValue(false);
        await expect(plugin.definition.onEnvironmentDestroyLease?.(
          leaseParams(hostConfig, { leaseMetadata: { apiKeyFingerprint: fingerprint("host-key") } }),
        )).resolves.toEqual(destroyed);
        // A lease from an older connector has no fingerprint, and the host key
        // may belong to another account.
        await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams(hostConfig)))
          .rejects.toThrow("not the one that created it");
        mockKill.mockReset();
      });

      it("inspects with the same rule", async () => {
        const inspect = (config: Record<string, unknown>, leaseMetadata?: Record<string, unknown>) =>
          plugin.definition.onEnvironmentInspectLease!({
            driverKey: "e2b", companyId: "company-1", environmentId: "env-1", config, providerLeaseId: "sandbox-1",
            ...(leaseMetadata ? { leaseMetadata } : {}),
          });
        mockGetInfo.mockRejectedValueOnce(new MockSandboxNotFoundError("gone"));
        await expect(inspect({ apiKey: "resolved-key" }, { apiKeyFingerprint: fingerprint("original-key") }))
          .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "unknown" });
        process.env.E2B_API_KEY = "host-key";
        mockGetInfo.mockRejectedValueOnce(new MockSandboxNotFoundError("gone"));
        await expect(inspect({}, { apiKeyFingerprint: fingerprint("host-key") }))
          .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "destroyed" });
        expect(mockGetInfo).toHaveBeenLastCalledWith("sandbox-1", { apiKey: "host-key" });
      });
    });

    it("fails clearly when the environment has no key and the worker has no host key", async () => {
      await expect(plugin.definition.onEnvironmentAcquireLease?.({
        driverKey: "e2b", companyId: "company-1", environmentId: "env-1", runId: "run-1",
        config: { template: "base", apiKey: null, timeoutMs: 300000, reuseLease: false },
      })).rejects.toThrow(/no API key: set one on the environment.*never for a build installed from another local path/);
      await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams({ apiKey: null })))
        .rejects.toThrow("no API key");
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockKill).not.toHaveBeenCalled();
    });

    it("kills a reusable lease whose pause fails, and throws when that kill fails too", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      mockPause.mockRejectedValueOnce(new Error("pause failed"));
      mockKill.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }))).resolves.toEqual(destroyed);
      expect(warnSpy).toHaveBeenCalled();

      mockPause.mockRejectedValueOnce(new Error("pause failed"));
      mockKill.mockRejectedValueOnce(new Error("kill failed"));
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }))).rejects.toThrow("kill failed");
    });

    it("reports a reusable lease E2B no longer has as destroyed without killing", async () => {
      mockPause.mockRejectedValueOnce(new MockSandboxNotFoundError("gone"));
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({ reuseLease: true }))).resolves.toEqual(destroyed);
      expect(mockKill).not.toHaveBeenCalled();
    });

    it("stops and retains on request, and never falls back to kill", async () => {
      mockPause.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentReleaseLease?.(
        leaseParams({}, { resourceDisposition: "stop_and_retain" }),
      )).resolves.toEqual(stopped);
      expect(mockPause).toHaveBeenCalledWith("sandbox-1", { apiKey: "resolved-key", mode: "filesystem" });

      mockPause.mockResolvedValueOnce(true);
      await expect(plugin.definition.onEnvironmentStopLease?.(leaseParams())).resolves.toEqual(stopped);

      mockPause.mockRejectedValueOnce(new Error("pause failed"));
      await expect(plugin.definition.onEnvironmentReleaseLease?.(
        leaseParams({ reuseLease: true }, { resourceDisposition: "stop_and_retain" }),
      )).rejects.toThrow("pause failed");
      // A missing sandbox has lost its files, so it is no retained stop either.
      mockPause.mockRejectedValueOnce(new MockSandboxNotFoundError("gone"));
      await expect(plugin.definition.onEnvironmentStopLease?.(leaseParams())).rejects.toThrow("gone");
      await expect(plugin.definition.onEnvironmentStopLease?.(leaseParams({}, { providerLeaseId: null })))
        .rejects.toThrow("No provider lease ID");
      expect(mockKill).not.toHaveBeenCalled();
    });

    it("returns no receipt and calls nothing without a provider lease ID", async () => {
      await expect(plugin.definition.onEnvironmentReleaseLease?.(leaseParams({}, { providerLeaseId: null }))).resolves.toBeUndefined();
      await expect(plugin.definition.onEnvironmentDestroyLease?.(leaseParams({}, { providerLeaseId: null }))).resolves.toBeUndefined();
      expect(mockKill).not.toHaveBeenCalled();
      expect(mockPause).not.toHaveBeenCalled();
    });

    it("inspects a lease without touching it: running, paused and missing", async () => {
      const inspect = (config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
        plugin.definition.onEnvironmentInspectLease!({
          driverKey: "e2b",
          companyId: "company-1",
          environmentId: "env-1",
          config: { template: "base", apiKey: "resolved-key", ...config },
          providerLeaseId: "sandbox-1",
          ...extra,
        });
      mockGetInfo.mockResolvedValueOnce({ sandboxId: "sandbox-1", state: "running" });
      await expect(inspect()).resolves.toEqual({ providerLeaseId: "sandbox-1", state: "active" });
      mockGetInfo.mockResolvedValueOnce({ sandboxId: "sandbox-1", state: "paused" });
      await expect(inspect()).resolves.toEqual({ providerLeaseId: "sandbox-1", state: "stopped" });
      mockGetInfo.mockRejectedValueOnce(new MockSandboxNotFoundError("gone"));
      await expect(inspect()).resolves.toEqual({ providerLeaseId: "sandbox-1", state: "destroyed" });
      expect(mockGetInfo).toHaveBeenCalledWith("sandbox-1", { apiKey: "resolved-key" });
      expect(mockConnect).not.toHaveBeenCalled();
      expect(mockKill).not.toHaveBeenCalled();
      expect(mockPause).not.toHaveBeenCalled();
    });

    it("does not take a permission or network failure for absence", async () => {
      mockGetInfo.mockRejectedValueOnce(new Error("Unauthorized, please check your credentials."));
      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "e2b", companyId: "company-1", environmentId: "env-1",
        config: { apiKey: "resolved-key" }, providerLeaseId: "sandbox-1",
      })).rejects.toThrow("Unauthorized");
    });

    it("answers unknown when it cannot observe this exact allocation", async () => {
      process.env.E2B_API_KEY = "host-key";
      const base = { driverKey: "e2b", companyId: "company-1", environmentId: "env-1", providerLeaseId: "sandbox-1" };
      // The host fallback key may belong to another account.
      await expect(plugin.definition.onEnvironmentInspectLease!({ ...base, config: {} }))
        .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "unknown" });
      await expect(plugin.definition.onEnvironmentInspectLease!({
        ...base, config: { apiKey: "resolved-key" }, creationOperation: { id: "op-1", runId: "run-1" },
      })).resolves.toEqual({ providerLeaseId: "sandbox-1", state: "unknown" });
      mockGetInfo.mockResolvedValueOnce({ sandboxId: "sandbox-2", state: "running" });
      await expect(plugin.definition.onEnvironmentInspectLease!({ ...base, config: { apiKey: "resolved-key" } }))
        .resolves.toEqual({ providerLeaseId: "sandbox-1", state: "unknown" });
      expect(mockGetInfo).toHaveBeenCalledTimes(1);
    });
  });
});
