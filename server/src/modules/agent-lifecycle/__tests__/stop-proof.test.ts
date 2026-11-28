import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { agentExecutionStopState, agentExecutionsHaveStopped } from "../../../services/agent-execution-stop.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../../../services/agent-lifecycle.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// The shapes an upgraded instance carries from releases that wrote no stop proof.
(support.supported ? describe : describe.skip)("agent stop proof", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId: string;
  const workers: ReturnType<typeof configureAgentLifecycle>[] = [];
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external, { maxConnections: 6 }); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-agent-stop-proof-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => {
    for (const worker of workers) await worker.stop();
    if (external) await closeRegisteredClients(external);
    else await database?.cleanup();
  });
  beforeEach(async () => {
    // Commands schedule the latest configured worker; an earlier test's must not race this one.
    for (const work of workers) await work.stop();
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stop proof test", issuePrefix: `S${companyId.slice(0, 7)}` });
  });

  function worker() {
    const value = configureAgentLifecycle(db, createLifecycleDriver(db, {} as never));
    workers.push(value);
    return value;
  }
  async function readyAgent() {
    const [agent] = await db.insert(agents).values({ companyId, name: "Agent", adapterType: "process",
      status: "idle", lifecycleState: "ready" }).returning();
    return agent!;
  }
  async function current(id: string) { return (await db.select().from(agents).where(eq(agents.id, id)))[0]!; }
  /** A legacy run cancelled by an older release: its controller lease expired,
   * no process identity, no acknowledged cancellation, not settled. */
  async function cancelledLegacyRun(agentId: string, fields: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "cancelled",
      invocationSource: "on_demand", runtimeMode: "legacy", startedAt: new Date(Date.now() - 120_000),
      finishedAt: new Date(Date.now() - 60_000), controllerBootId: randomUUID(),
      controllerLeaseExpiresAt: new Date(Date.now() - 60_000), executionStage: "preparing",
      errorCode: "workspace_busy", ...fields }).returning();
    return run!;
  }

  /** A legacy E2B run cancelled after dispatch, as older releases and today's
   * void-returning provider leave it: the lease is closed with successful
   * cleanup but carries no termination receipt and no provider expiry. */
  async function cancelledRemoteRun(agentId: string, lease: Partial<typeof environmentLeases.$inferInsert> = {}) {
    const run = await cancelledLegacyRun(agentId, { executionStage: "dispatching", errorCode: "cancelled" });
    await db.insert(environmentLeases).values({ companyId, heartbeatRunId: run.id, status: "expired",
      leasePolicy: "ephemeral", provider: "e2b", providerLeaseId: `sandbox-${randomUUID()}`, releasedAt: new Date(Date.now() - 60_000),
      cleanupStatus: "success", metadata: { provider: "e2b", agentId, timeoutMs: 3_600_000 }, ...lease });
    return run;
  }

  it("treats a legacy run cancelled before its adapter was dispatched as stopped, so the pause completes", async () => {
    const agent = await readyAgent();
    await cancelledLegacyRun(agent.id);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
    const work = worker();
    await createAgentLifecycle(db).pauseAgent(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "paused", status: "paused" });
  });

  it.each([
    ["it reached dispatch", { executionStage: "dispatching" }],
    ["no controller lease kept its stage", { controllerBootId: null }],
    ["a process start was recorded", { processStartedAt: new Date(Date.now() - 90_000) }],
  ] as const)("still requires stop proof for a cancelled legacy run when %s", async (_case, fields) => {
    const agent = await readyAgent();
    await cancelledLegacyRun(agent.id, fields);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("still waits while the cancelled run's controller lease is live", async () => {
    const agent = await readyAgent();
    await cancelledLegacyRun(agent.id, { controllerLeaseExpiresAt: new Date(Date.now() + 60_000) });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("keeps a pause without remote stop proof out of paused, and lets resume return the agent to work", async () => {
    const agent = await readyAgent();
    await cancelledRemoteRun(agent.id);
    expect(await agentExecutionStopState(db, [agent.id])).toBe("unconfirmed");
    const work = worker();
    await createAgentLifecycle(db).pauseAgent(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "pausing", status: "paused",
      lifecycleError: expect.stringContaining("cannot confirm that a cancelled run ended") });
    await createAgentLifecycle(db).resumeAgent(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleHolds: [], lifecycleError: null });
  });

  it("keeps termination waiting without remote stop proof", async () => {
    const agent = await readyAgent();
    await cancelledRemoteRun(agent.id);
    const work = worker();
    await createAgentLifecycle(db).terminateAgent(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "terminating",
      lifecycleError: expect.stringContaining("cannot confirm that a cancelled run ended") });
  });

  it.each([
    ["a cancelled process is still alive", async (agentId: string) => {
      await cancelledLegacyRun(agentId, { executionStage: "dispatching", processPid: process.pid });
    }],
    ["a cancelled run's remote lease is still active within its provider expiry", async (agentId: string) => {
      await cancelledRemoteRun(agentId, { status: "active", releasedAt: null, cleanupStatus: null,
        expiresAt: new Date(Date.now() + 3_600_000) });
    }],
  ] as const)("keeps waiting, even after resume, while %s", async (_case, arrange) => {
    const agent = await readyAgent();
    await arrange(agent.id);
    expect(await agentExecutionStopState(db, [agent.id])).toBe("running");
    const work = worker();
    await createAgentLifecycle(db).pauseAgent(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "pausing", lifecycleError: null });
    await createAgentLifecycle(db).resumeAgent(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "pausing", status: "paused", lifecycleHolds: [] });
  });

  it("requires full stop proof again when a pause arrives after a resume", async () => {
    const agent = await readyAgent();
    await cancelledRemoteRun(agent.id);
    // A resume removed every hold and the host step already completed under that rule.
    await db.update(agents).set({ lifecycleState: "pausing", status: "paused", lifecycleHolds: [], pauseReason: null,
      lifecycleOperation: { id: randomUUID(), hostComplete: true, completedPluginIds: [], attempts: 1,
        resumeState: "ready", retryAt: new Date(Date.now() + 60_000).toISOString() } }).where(eq(agents.id, agent.id));
    const work = worker();
    await createAgentLifecycle(db).pauseAgent(agent.id);
    const paused = await current(agent.id);
    expect(paused.lifecycleHolds).toEqual(["manual"]);
    expect(paused.lifecycleOperation).toMatchObject({ hostComplete: false });
    expect(paused.lifecycleOperation).not.toHaveProperty("retryAt");
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "pausing",
      lifecycleError: expect.stringContaining("cannot confirm that a cancelled run ended") });
  });
});
