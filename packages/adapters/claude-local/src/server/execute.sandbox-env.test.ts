import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execute } from "./execute.js";

type SandboxCall = { args: string[]; env: Record<string, string> };

describe("claude sandbox preflight env", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("sends the sandbox the agent env, never the server's process env or the run's API key", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "server-jwt-secret");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "server-oauth-token");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-sandbox-env-"));
    cleanupDirs.push(cwd);
    const calls: SandboxCall[] = [];
    // The runtime install works, but `claude` never resolves, so the run stops after the preflight.
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "fixture",
      remoteCwd: "/home/user/workspace",
      runner: {
        async execute(input) {
          const args = input.args ?? [];
          calls.push({ args, env: { ...(input.env ?? {}) } });
          const exitCode = args.some((arg) => arg.includes("install-claude-runtime")) ? 0 : 1;
          return { exitCode, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() };
        },
      },
    };

    await expect(execute({
      runId: "run-sandbox-env",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "claude", cwd, env: { AGENT_SETTING: "from-agent-config" } },
      context: {},
      authToken: "run-api-key",
      runtimeCommandSpec: { command: "claude", detectCommand: "claude", installCommand: "install-claude-runtime" },
      executionTarget: target,
      onLog: async () => {},
    })).rejects.toThrow(/not installed or not on PATH in the sandbox/);

    // The runtime install (probe, install) and the CLI check (probe, install, probe).
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.env.AGENT_SETTING).toBe("from-agent-config");
      expect(call.env.PAPERCLIP_RUN_ID).toBe("run-sandbox-env");
      expect(Object.values(call.env)).not.toContain("server-jwt-secret");
      expect(Object.values(call.env)).not.toContain("server-oauth-token");
      expect(Object.values(call.env)).not.toContain("run-api-key");
    }
  });
});
