import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environments,
  issues,
} from "@paperclipai/db";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import * as environmentTarget from "../services/environment-execution-target.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runtimeMcpServerReachableFrom } from "../services/heartbeat/run-preparation.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const TEST_ADAPTER_TYPE = "runtime_mcp_target_capture";

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres runtime MCP target tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("runtimeMcpServerReachableFrom", () => {
  const sandbox = { kind: "remote", transport: "sandbox" } as AdapterExecutionTarget;
  const ssh = { kind: "remote", transport: "ssh" } as AdapterExecutionTarget;
  const local = { kind: "local" } as AdapterExecutionTarget;
  const server = (url: string): AdapterRuntimeMcpServer => ({ name: "s", url, token: "t", connectionId: "c" });

  it.each([
    "http://127.0.0.1:3100/api/mcp/project-tools",
    "http://127.8.9.10:3100/mcp/runtime-tools",
    "http://localhost:3100/mcp/runtime-tools",
    "http://paperclip.localhost:3100/mcp/runtime-tools",
    "http://[::1]:3100/mcp/gateways/abc",
    "http://[::ffff:127.0.0.1]:3100/mcp/gateways/abc",
    "http://0.0.0.0:3100/mcp/runtime-tools",
  ])("keeps %s away from sandbox and SSH targets only", (url) => {
    expect(runtimeMcpServerReachableFrom(server(url), sandbox)).toBe(false);
    expect(runtimeMcpServerReachableFrom(server(url), ssh)).toBe(false);
    expect(runtimeMcpServerReachableFrom(server(url), local)).toBe(true);
    expect(runtimeMcpServerReachableFrom(server(url), null)).toBe(true);
  });

  it.each([
    "https://paperclip.example/api/mcp/project-tools",
    "http://10.0.0.5:3100/mcp/runtime-tools",
    "http://128.0.0.1/mcp/runtime-tools",
  ])("offers %s everywhere, because only the remote side knows whether it can reach it", (url) => {
    expect(runtimeMcpServerReachableFrom(server(url), sandbox)).toBe(true);
    expect(runtimeMcpServerReachableFrom(server(url), ssh)).toBe(true);
  });

  it("keeps an unparseable address away from a remote target", () => {
    expect(runtimeMcpServerReachableFrom(server("not a url"), sandbox)).toBe(false);
    expect(runtimeMcpServerReachableFrom(server("not a url"), local)).toBe(true);
  });
});

describeEmbeddedPostgres("Paperclip's runtime MCP servers and the execution target", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let paperclipHome: string | null = null;
  let remoteCwd: string | null = null;
  const previousEnv = new Map<string, string | undefined>();
  const captured = new Map<string, {
    servers: AdapterRuntimeMcpServer[] | null;
    targetKind: string;
    authToken: string | undefined;
  }>();

  function setEnv(key: string, value: string) {
    if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
    process.env[key] = value;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-runtime-mcp-target-");
    db = createDb(tempDb.connectionString);
    paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-mcp-target-home-"));
    setEnv("PAPERCLIP_HOME", paperclipHome);
    // Production shape: the operator pins the API URL to the server's own loopback.
    setEnv("PAPERCLIP_API_URL", "http://127.0.0.1:3100");
    // Mints the run JWT ("Paperclip projects") and the runtime-tools token ("Paperclip connections").
    setEnv("PAPERCLIP_AGENT_JWT_SECRET", "runtime-mcp-target-test-secret");
    // A sandbox run, as the orchestrator hands it to the adapter. The built-in fake
    // provider only leases; it resolves no remote target for a test adapter type.
    remoteCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-mcp-target-sandbox-"));
    const resolveTarget = environmentTarget.resolveEnvironmentExecutionTarget;
    vi.spyOn(environmentTarget, "resolveEnvironmentExecutionTarget").mockImplementation(async (input) => {
      if (input.environment.driver !== "sandbox") return await resolveTarget(input);
      return {
        kind: "remote",
        transport: "sandbox",
        providerKey: "fake",
        environmentId: input.environment.id ?? null,
        leaseId: input.leaseId ?? null,
        remoteCwd: remoteCwd!,
        timeoutMs: 30_000,
        runner: {
          execute: async (command) => await runChildProcess(`runtime-mcp-target-${randomUUID()}`, command.command, command.args ?? [], {
            cwd: command.cwd ?? remoteCwd!, env: command.env ?? {}, stdin: command.stdin,
            timeoutSec: 30, graceSec: 5, onLog: command.onLog ?? (async () => {}),
          }),
        },
      } as AdapterExecutionTarget;
    });
    registerServerAdapter({
      type: TEST_ADAPTER_TYPE,
      supportsLocalAgentJwt: true,
      runtimeToolDelivery: "native_mcp",
      execute: async (ctx) => {
        captured.set(ctx.runId, {
          servers: ctx.runtimeMcp ? ctx.runtimeMcp.getServers() : null,
          targetKind: ctx.executionTarget?.kind ?? "none",
          authToken: ctx.authToken,
        });
        return { exitCode: 0, signal: null, timedOut: false, label: "Captured runtime MCP servers" };
      },
      testEnvironment: async () => ({
        adapterType: TEST_ADAPTER_TYPE,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });
  }, 30_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    captured.clear();
    await db.execute(sql.raw(`
      TRUNCATE TABLE
        "activity_log",
        "environment_leases",
        "environments",
        "heartbeat_run_events",
        "heartbeat_runs",
        "agent_wakeup_requests",
        "agent_runtime_state",
        "issues",
        "agents",
        "company_memberships",
        "companies"
      RESTART IDENTITY CASCADE
    `));
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    unregisterServerAdapter(TEST_ADAPTER_TYPE);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (paperclipHome) await fs.rm(paperclipHome, { recursive: true, force: true });
    if (remoteCwd) await fs.rm(remoteCwd, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  async function runAssignedTask(driver: "local" | "sandbox") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const environmentId = driver === "sandbox" ? randomUUID() : null;
    const issuePrefix = `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(authUsers).values({
      id: "responsible-user", name: "Responsible user", email: "runtime-mcp@example.test",
      createdAt: now, updatedAt: now,
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member",
    });
    if (environmentId) {
      await db.insert(environments).values({
        id: environmentId,
        name: `Sandbox ${environmentId}`,
        driver: "sandbox",
        status: "active",
        config: { provider: "fake", image: "fake:test", reuseLease: false },
      });
    }
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "McpCoder",
      role: "engineer",
      status: "idle",
      adapterType: TEST_ADAPTER_TYPE,
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      ...(environmentId ? { defaultEnvironmentId: environmentId } : {}),
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Use the project tools",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(
      agentId,
      "assignment",
      { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      "system",
    );
    expect(run).not.toBeNull();
    const deadline = Date.now() + 15_000;
    let finished = await heartbeat.getRun(run!.id);
    while (finished && ["queued", "running"].includes(finished.status) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      finished = await heartbeat.getRun(run!.id);
    }
    expect(finished?.status, `${finished?.errorCode ?? ""} ${finished?.error ?? ""}`).toBe("succeeded");
    const log = (await heartbeat.readLog(run!.id)).content;
    return { capture: captured.get(run!.id), log };
  }

  it("offers both Paperclip servers to a run on this host", async () => {
    const { capture } = await runAssignedTask("local");
    expect(capture?.targetKind).toBe("local");
    expect(capture?.servers?.map((server) => server.name)).toEqual(["Paperclip projects", "Paperclip connections"]);
    expect(capture?.servers?.[0]?.url).toBe("http://127.0.0.1:3100/api/mcp/project-tools");
    expect(capture?.servers?.[1]?.url).toBe("http://127.0.0.1:3100/mcp/runtime-tools");
  }, 30_000);

  it("does not offer a sandbox run servers at this host's loopback, nor their tokens", async () => {
    const { capture, log } = await runAssignedTask("sandbox");
    expect(capture?.targetKind).toBe("remote");
    // The run JWT still reaches the adapter, which hands it to the host side of the callback bridge only.
    expect(capture?.authToken).toBeTruthy();
    // Without the fix the sandbox CLI got both, failed to connect to its own 127.0.0.1:3100,
    // and carried the run JWT and the runtime-tools token in its MCP config file.
    expect(capture?.servers ?? []).toEqual([]);
    expect(log).toContain("Paperclip projects, Paperclip connections");
    expect(log).toContain("http://127.0.0.1:3100");
  }, 30_000);
});
