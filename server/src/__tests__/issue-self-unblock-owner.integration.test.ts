import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { SELF_ABSORBED_UNBLOCK_DESCRIPTOR_ERROR } from "../services/routable-blocked.js";
import type { StorageService } from "../storage/types.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// The agent is a real `process` adapter run that calls the HTTP API with its own
// run JWT. It asks the fixture which requests to make for the issue its run is on,
// so the server-side wake admission, coalescing and release run as in production.
const agentScript = String.raw`
const base = process.env.SELF_UNBLOCK_TEST_API_URL;
const headers = { authorization: 'Bearer ' + process.env.PAPERCLIP_API_KEY, 'content-type': 'application/json',
  'x-paperclip-run-id': process.env.PAPERCLIP_RUN_ID };
async function main() {
  const plan = await (await fetch(base + '/fixture/steps?run=' + process.env.PAPERCLIP_RUN_ID)).json();
  const results = [];
  for (const step of plan.steps) {
    if (step.ifPreviousStatus !== undefined && results.at(-1)?.status !== step.ifPreviousStatus) continue;
    const response = await fetch(base + step.path, { method: step.method, headers, body: JSON.stringify(step.body) });
    results.push({ status: response.status, body: await response.json().catch(() => null) });
  }
  await fetch(base + '/fixture/report', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: process.env.PAPERCLIP_RUN_ID, results }) });
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
`;

type Step = { method: "PATCH" | "POST"; path: string; body?: Record<string, unknown>; ifPreviousStatus?: number };
type Report = { runId: string; results: Array<{ status: number; body: { error?: string } | null }> };

describe("an agent naming itself as unblock owner from its own run", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let server: Server | undefined;
  let api = "";
  let planFor: (run: { issueId: string | null; wakeReason: string | null }) => Step[] = () => [];
  // A person acting through the API while the agent's turn runs (see /fixture/board-block).
  let boardBlock: (() => Promise<{ status: number; body: unknown }>) | null = null;
  const reports: Report[] = [];
  const oldJwt = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  const oldApi = process.env.PAPERCLIP_API_URL;

  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "self-unblock-owner-integration-secret";
    temporary = await startEmbeddedPostgresTestDatabase("self-unblock-owner-integration-");
    db = createDb(temporary.connectionString);
    heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const app = express();
    app.use(express.json());
    app.get("/fixture/steps", async (req, res) => {
      const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, String(req.query.run)));
      const issueId = run?.contextSnapshot?.issueId;
      const wakeReason = run?.contextSnapshot?.wakeReason;
      res.json({ steps: planFor({ issueId: typeof issueId === "string" ? issueId : null,
        wakeReason: typeof wakeReason === "string" ? wakeReason : null }) });
    });
    app.post("/fixture/board-block", async (_req, res) => {
      const result = await boardBlock!();
      res.status(result.status).json(result.body);
    });
    app.post("/fixture/report", (req, res) => { reports.push(req.body); res.json({ ok: true }); });
    app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    const storage = { provider: "local_disk", putFile: async () => { throw new Error("unused"); },
      getObject: async () => { throw new Error("unused"); }, headObject: async () => ({ exists: false }),
      deleteObject: async () => {} } satisfies StorageService;
    app.use("/api", issueRoutes(db, storage));
    app.use(errorHandler);
    server = await new Promise<Server>(resolve => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.PAPERCLIP_API_URL = api;
  });

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    reports.length = 0;
    planFor = () => [];
    boardBlock = null;
  });

  afterAll(async () => {
    if (server) { const listening = server; await new Promise<void>(resolve => listening.close(() => resolve())); }
    await temporary?.cleanup();
    if (oldJwt === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET; else process.env.PAPERCLIP_AGENT_JWT_SECRET = oldJwt;
    if (oldApi === undefined) delete process.env.PAPERCLIP_API_URL; else process.env.PAPERCLIP_API_URL = oldApi;
  });

  async function seedCompany() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Self unblock owner", issuePrefix: `S${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      membershipRole: "operator", status: "active" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle",
      adapterType: "process", adapterConfig: { command: process.execPath, args: ["-e", agentScript], timeoutSec: 20,
        graceSec: 1, env: { SELF_UNBLOCK_TEST_API_URL: api } } });
    const issue = async (title: string, status: string, assigneeAgentId: string | null = agentId) =>
      (await db.insert(issues).values({ companyId, title, status, priority: "medium", assigneeAgentId,
        responsibleUserId: userId }).returning())[0]!;
    return { companyId, agentId, userId, issue };
  }

  function boardApp(companyId: string, userId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId, companyIds: [companyId], isInstanceAdmin: true, source: "local_implicit",
        memberships: [{ companyId, membershipRole: "operator", status: "active" }] };
      next();
    });
    app.use("/api", issueRoutes(db, {} as StorageService));
    app.use(errorHandler);
    return app;
  }

  async function runAgentOn(agentId: string, issueId: string, expectedReports = 1) {
    const run = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
    expect(run).not.toBeNull();
    await expect.poll(() => reports.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(expectedReports);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  }

  // The state this guard exists for: blocked, every recorded blocker closed, and
  // nothing pending that would ever run the task again.
  async function nobodyToWake(companyId: string, issueId: string) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    if (issue?.status !== "blocked") return false;
    const readiness = await issueService(db).getDependencyReadiness(issueId);
    const pendingWakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"])));
    const liveRuns = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"])));
    return readiness.unresolvedBlockerCount === 0 && pendingWakes.length === 0 && liveRuns.length === 0;
  }

  async function wakeTrail(companyId: string) {
    return db.select({ reason: agentWakeupRequests.reason, status: agentWakeupRequests.status })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
  }

  it("refuses it when it is the only waiting path, so the task never rests with no one to wake", async () => {
    const { companyId, agentId, issue } = await seedCompany();
    const blocker = await issue("Finished dependency", "done", null);
    const task = await issue("Task whose dependency already finished", "todo");
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: task.id, type: "blocks" });
    planFor = () => [
      { method: "PATCH", path: `/api/issues/${task.id}`, body: { status: "blocked", comment: "Waiting." } },
      { method: "PATCH", path: `/api/issues/${task.id}`, body: { status: "blocked", comment: "Waiting.",
        unblockDescriptor: { owner: { agentId }, action: "Check again once the vendor replies." } } },
      // An agent that takes the refusal's advice does the work in this run.
      { method: "PATCH", path: `/api/issues/${task.id}`, body: { status: "done", comment: "Done in this run." },
        ifPreviousStatus: 422 },
    ];

    await runAgentOn(agentId, task.id);

    expect(await nobodyToWake(companyId, task.id), JSON.stringify(await wakeTrail(companyId))).toBe(false);
    const [plain, selfOwned] = reports[0]!.results;
    expect(plain!.status).toBe(422);
    expect(selfOwned!.status, JSON.stringify(selfOwned!.body)).toBe(422);
    expect(selfOwned!.body?.error).toBe(SELF_ABSORBED_UNBLOCK_DESCRIPTOR_ERROR);
    expect((await db.select().from(issues).where(eq(issues.id, task.id)))[0]!.status).toBe("done");
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(1);
  }, 45_000);

  it("keeps it when the task still has an open blocker", async () => {
    const { companyId, agentId, issue } = await seedCompany();
    const openBlocker = await issue("Open dependency", "todo", null);
    const task = await issue("Task with an open dependency", "todo");
    planFor = () => [{ method: "PATCH", path: `/api/issues/${task.id}`, body: { status: "blocked",
      blockedByIssueIds: [openBlocker.id], unblockDescriptor: { owner: { agentId }, action: "Resume after the dependency." } } }];

    await runAgentOn(agentId, task.id);

    expect(reports[0]!.results[0]!.status, JSON.stringify(reports[0]!.results[0]!.body)).toBe(200);
    expect((await db.select().from(issues).where(eq(issues.id, task.id)))[0]!.status).toBe("blocked");
    expect((await issueService(db).getDependencyReadiness(task.id)).unresolvedBlockerCount).toBe(1);
    expect(await nobodyToWake(companyId, task.id)).toBe(false);
  }, 45_000);

  it("keeps it from a run on another task, and the owner wake runs the blocked task", async () => {
    const { agentId, issue } = await seedCompany();
    const current = await issue("Task the run is on", "todo");
    const other = await issue("Another task of the same agent", "todo");
    planFor = run => run.issueId === current.id
      ? [
        { method: "PATCH", path: `/api/issues/${other.id}`, body: { status: "blocked",
          unblockDescriptor: { owner: { agentId }, action: "Finish the follow-up on the other task." } } },
        { method: "PATCH", path: `/api/issues/${current.id}`, body: { status: "done", comment: "Done." } },
      ]
      : [{ method: "PATCH", path: `/api/issues/${other.id}`, body: { status: "done", comment: "Follow-up done." } }];

    await runAgentOn(agentId, current.id, 2);

    expect(reports[0]!.results.map(result => result.status), JSON.stringify(reports[0]!.results)).toEqual([200, 200]);
    const runs = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.map(run => run.contextSnapshot?.issueId)).toEqual(expect.arrayContaining([current.id, other.id]));
    expect(runs.find(run => run.contextSnapshot?.issueId === other.id)?.contextSnapshot?.wakeReason)
      .toBe("issue_unblock_requested");
    expect(reports[1]!.results[0]!.status, JSON.stringify(reports[1]!.results[0]!.body)).toBe(200);
    expect((await db.select().from(issues).where(eq(issues.id, other.id)))[0]!.status).toBe("done");
  }, 45_000);

  it("runs the owner after its turn when a person blocks the task under it, and that run cannot wake itself again", async () => {
    const { companyId, agentId, userId, issue } = await seedCompany();
    const openBlocker = await issue("Open dependency", "todo", null);
    const task = await issue("Task a person blocks while the agent works", "todo");
    const board = boardApp(companyId, userId);
    boardBlock = async () => {
      const response = await request(board).patch(`/api/issues/${task.id}`).send({ status: "blocked",
        unblockDescriptor: { owner: { agentId }, action: "Rotate the expired credential, then resume." } });
      return { status: response.status, body: response.body };
    };
    planFor = run => run.wakeReason === "issue_unblock_requested"
      ? [
        { method: "PATCH", path: `/api/issues/${task.id}`, body: { status: "blocked",
          unblockDescriptor: { owner: { agentId }, action: "Check again later." } } },
        { method: "PATCH", path: `/api/issues/${task.id}`, body: { status: "blocked", blockedByIssueIds: [openBlocker.id],
          unblockDescriptor: { owner: { agentId }, action: "Resume after the dependency." } } },
      ]
      : [
        { method: "POST", path: `/api/issues/${task.id}/comments`, body: { body: "Started on the task." } },
        { method: "POST", path: "/fixture/board-block" },
      ];

    await runAgentOn(agentId, task.id);

    expect(reports[0]!.results.map(result => result.status), JSON.stringify(reports[0]!.results)).toEqual([201, 200]);
    const runs = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId)).orderBy(heartbeatRuns.createdAt);
    expect(runs.map(run => run.contextSnapshot?.wakeReason), JSON.stringify(await wakeTrail(companyId)))
      .toEqual(["issue_assigned", "issue_unblock_requested"]);
    // From that run the agent cannot name itself as the only way out, and naming
    // itself next to an open blocker merges into the run instead of starting another.
    const [alone, besideBlocker] = reports[1]!.results;
    expect(alone!.status).toBe(422);
    expect(alone!.body?.error).toBe(SELF_ABSORBED_UNBLOCK_DESCRIPTOR_ERROR);
    expect(besideBlocker!.status, JSON.stringify(besideBlocker!.body)).toBe(200);
    expect((await wakeTrail(companyId)).filter(wake => wake.status === "coalesced")).toHaveLength(1);
    expect(await nobodyToWake(companyId, task.id)).toBe(false);
  }, 45_000);
});
