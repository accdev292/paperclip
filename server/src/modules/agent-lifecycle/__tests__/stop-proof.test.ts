import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { agentExecutionsHaveStopped } from "../../../services/agent-execution-stop.js";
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

  it("treats a legacy run cancelled before its adapter was dispatched as stopped, so the pause completes", async () => {
    const agent = await readyAgent();
    await cancelledLegacyRun(agent.id);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
    await createAgentLifecycle(db).pauseAgent(agent.id);
    await worker().process(agent.id);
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
});
