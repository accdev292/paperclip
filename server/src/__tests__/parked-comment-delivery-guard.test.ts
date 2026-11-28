import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// A person's comment parked behind a run that ended under an execution hold (a
// resolved legacy reconciliation that still blocks replay). No release drains
// it; only the scheduler's saved-comment delivery can, and only while the task
// can take it.
describe("saved comments parked on a task that cannot take them", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const userId = "parked-comment-operator";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("parked-comment-guard-");
    db = createDb(temporary.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
  });

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Parked comments", issuePrefix: `P${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      membershipRole: "owner", status: "active" });
    const worker = async (name: string) => (await db.insert(agents).values({ companyId, name, role: "engineer", status: "idle",
      adapterType: "process", adapterConfig: { command: process.execPath, args: ["-e", ""] } }).returning())[0]!;
    const agent = await worker("Worker");
    const [issue] = await db.insert(issues).values({ companyId, title: "Task with a parked comment", status: "in_progress",
      assigneeAgentId: agent.id }).returning();
    const past = new Date(Date.now() - 60 * 60_000);
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, issueId: issue!.id, status: "failed",
      startedAt: past, finishedAt: past, errorCode: "process_lost", contextSnapshot: { issueId: issue!.id } }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issue!.id,
      kind: "active_run_watchdog", ownerType: "board", returnOwnerAgentId: agent.id,
      cause: "legacy_execution_requires_reconciliation", status: "resolved", outcome: "blocked",
      fingerprint: randomUUID(), evidence: { runId: run!.id, automaticRecovery: { replay: "blocked" } },
      nextAction: "Check the stopped execution." }).returning();
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue!.id, body: "Also check the export.",
      authorType: "user", authorUserId: userId }).returning();
    const park = async (reason: string, extra: Record<string, unknown> = {}) =>
      (await db.insert(agentWakeupRequests).values({ companyId, agentId: agent.id, source: "automation", triggerDetail: "system",
        reason, status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: userId,
        payload: { issueId: issue!.id, mutation: "comment", commentId: comment!.id,
          executionWait: { reason: "execution_recovery", message: "Waiting for execution recovery. Your message is saved.",
            recoveryActionId: action!.id },
          _paperclipWakeContext: { wakeReason: reason, wakeCommentId: comment!.id, wakeCommentIds: [comment!.id] },
          ...extra } }).returning())[0]!;
    return { companyId, agent, issue: issue!, park, worker };
  }

  // One scheduler pass, after the 30 s a saved queue waits between passes.
  async function pass(companyId: string) {
    await db.update(agentWakeupRequests).set({ updatedAt: new Date(Date.now() - 60_000) }).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
    await heartbeat.resumeQueuedRuns();
  }

  async function guardReceipts(companyId: string) {
    return db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "issue_state_guard_mismatch")));
  }

  async function statuses(ids: string[]) {
    return (await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests)
      .where(inArray(agentWakeupRequests.id, ids))).map((row) => row.status);
  }

  it.each([
    ["a cancelled task", "cancelled", false, false],
    ["a done task", "done", false, false],
    ["an interrupt on a task handed to another agent", "in_progress", true, true],
  ] as const)("writes no receipt per pass for %s and keeps the comment saved", async (_label, status, interrupt, handedOver) => {
    const f = await seed();
    const parked = interrupt
      ? [await f.park("issue_commented", { queuedCommentInterrupt: { actorId: userId } })]
      : [await f.park("issue_commented"), await f.park("issue_reopened_via_comment")];
    const other = handedOver ? await f.worker("Successor") : null;
    await db.update(issues).set({ status, ...(other ? { assigneeAgentId: other.id } : {}) }).where(eq(issues.id, f.issue.id));

    for (let attempt = 0; attempt < 3; attempt += 1) await pass(f.companyId);

    expect(await guardReceipts(f.companyId)).toHaveLength(0);
    expect(await statuses(parked.map((wake) => wake.id))).toEqual(parked.map(() => "deferred_issue_execution"));
  });
});
