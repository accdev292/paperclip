import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { cancellationResultJson, suppressedDispositionRepairStop } from "../services/run-cancellation.js";

describe("legacy continuation persisted authority", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("legacy-authority-"); db = createDb(temporary.connectionString); }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });
  async function fixture(context: Record<string, unknown> = {}, continuationAttempt = 0) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Authority fixture", issuePrefix: `A${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Implement export", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", continuationAttempt, contextSnapshot: { issueId, ...context }, livenessState: "blocked", resultJson: { summary: "All done. Need approval. I will continue." } });
    const createRecovery = (afterEnqueue?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>) => recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId, source: "automation", reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId, invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }).then(async run => { await afterEnqueue?.(run); return run; }),
    });
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    async function finish(run: typeof heartbeatRuns.$inferSelect) {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
      if (run.wakeupRequestId) await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, run.wakeupRequestId));
    }
    return { companyId, agentId, issueId, runId, createRecovery, runs, actions, finish };
  }
  it("does not freeze a never-started dispatch cancellation or retain its historical hold", async () => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ status: "queued", resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId: f.companyId,
      runId: f.runId, expectedStatus: "queued", now: new Date() })).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
    const run = (await f.runs())[0];
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
    await terminalizeLegacyExecution({ db, run, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });
    expect(await f.actions()).toHaveLength(0);
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${run.id}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile",
      evidence: { runId: run.id, automaticRecovery: { replay: "blocked" } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    for (const errorCode of ["issue_not_found", "issue_not_in_progress", "issue_waiting_for_response",
      "issue_dependencies_blocked", "issue_blocked",
      "issue_execution_lock_changed", "issue_terminal_status", "issue_review_participant_changed"]) {
      const changed = { ...run, errorCode };
      await db.update(heartbeatRuns).set(changed).where(eq(heartbeatRuns.id, run.id));
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, changed)).toBe(false);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    }
    const reviewWait = { ...run, errorCode: "issue_continuation_waiting_on_review", resultJson: {
      stopReason: "issue_continuation_waiting_on_review", timeoutSource: "stale_queued_run_gate",
    } };
    await db.update(issues).set({ assigneeAgentId: f.agentId }).where(eq(issues.id, f.issueId));
    await db.update(heartbeatRuns).set(reviewWait).where(eq(heartbeatRuns.id, run.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, reviewWait)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ canRetry: true });
    for (const patch of [{ finishedAt: null }, { startedAt: new Date() }, { runtimeModeResolvedAt: new Date() },
      { processPid: 123456789 }, { processGroupId: 123456789 }, { processStartedAt: new Date() },
      { sessionIdAfter: "provider-session" }, { controllerBootId: randomUUID() },
      { controllerLeaseExpiresAt: new Date() }, { executionStage: "adapter_running" }, { errorCode: "cancelled" },
      { resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } },
      { resultJson: { workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } } },
      ...["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace", "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"]
        .map(key => ({ runnerProfileJson: { [key]: { retained: true } } }))]) {
      const changed = { ...run, ...patch };
      await db.update(heartbeatRuns).set(changed).where(eq(heartbeatRuns.id, run.id));
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, changed)).toBe(true);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    }
    await db.update(heartbeatRuns).set(run).where(eq(heartbeatRuns.id, run.id));
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: run.id, agentId: f.agentId,
      seq: 2, eventType: "adapter.invoke" });
    await db.update(heartbeatRuns).set({ nextEventSeq: 3 }).where(eq(heartbeatRuns.id, run.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
  it("keeps historical holds for missing, foreign, or conflicting sources and workspace recovery", async () => {
    const f = await fixture(), foreign = await fixture();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, foreign.issueId));
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: "issue_dependencies_blocked", resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
    const evidence = { runId: f.runId, automaticRecovery: { replay: "blocked" } };
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.runId}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile", evidence }).returning();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    for (const changed of [{ ...evidence, runId: "malformed" }, { ...evidence, runId: randomUUID() },
      { ...evidence, runId: foreign.runId }, { automaticRecovery: evidence.automaticRecovery },
      { ...evidence, workspaceRestoreFailure: "restore_unsafe_archive" },
      { ...evidence, workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } }]) {
      await db.update(issueRecoveryActions).set({ evidence: changed }).where(eq(issueRecoveryActions.id, hold.id));
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    }
    await db.update(issueRecoveryActions).set({ evidence: { sourceRunId: f.runId,
      automaticRecovery: evidence.automaticRecovery } }).where(eq(issueRecoveryActions.id, hold.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Another task" }).returning();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: other.id } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    await db.update(heartbeatRuns).set({ issueId: f.issueId,
      contextSnapshot: { issueId: f.issueId } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await f.actions()).toHaveLength(1);
  });
  it.each(["released environment", "provider event"])("retains a hold with a recorded %s", async retained => {
    const f = await fixture();
    const [run] = await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: "issue_dependencies_blocked", resultJson: null }).where(eq(heartbeatRuns.id, f.runId)).returning();
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.runId}`, status: "active", nextAction: "Reconcile", evidence: { runId: f.runId } });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    if (retained === "released environment") await db.insert(environmentLeases).values({ companyId: f.companyId,
      heartbeatRunId: f.runId, issueId: f.issueId, provider: "local", status: "released", releasedAt: new Date(), cleanupStatus: "success" });
    else {
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.runId, agentId: f.agentId,
        seq: 1, eventType: "provider.diagnostic", sourceEventId: "provider-event-1" });
      await db.update(heartbeatRuns).set({ nextEventSeq: 2 }).where(eq(heartbeatRuns.id, f.runId));
    }
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
  it.each([1, 2, 3, 4, 5])("deduplicates concurrent replay with stale prose-derived liveness (%s)", async () => {
    const f = await fixture();
    const recovery = f.createRecovery();
    await Promise.all([recovery.reconcileLegacyContinuation(f.runId), recovery.reconcileLegacyContinuation(f.runId)]);
    expect(await f.runs()).toHaveLength(2);
    expect(await f.actions()).toHaveLength(1);
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    expect(await f.runs()).toHaveLength(2);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(repair.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 1, maxAttempts: 2 } });
  });
  it("does not roll back the ledger when a fast repair finishes before enqueue returns", async () => {
    const f = await fixture();
    await f.createRecovery(async first => {
      await f.finish(first);
      await f.createRecovery().reconcileLegacyContinuation(first.id);
      expect((await f.actions())[0].attemptCount).toBe(2);
    }).reconcileLegacyContinuation(f.runId);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect((await f.actions())[0]).toMatchObject({ attemptCount: 2, wakePolicy: { scheduledRunId: second.id, attempt: 2 } });
    expect(await f.runs()).toHaveLength(3);
  });
  it("keeps the same bounded episode across restart and commentary, then escalates only after agent attempts", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, body: "I will continue; all done; no approval required." });
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(second.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 2, maxAttempts: 2 } });
    await f.finish(second);
    expect(await f.createRecovery().reconcileLegacyContinuation(second.id)).toBe("escalated");
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2 });
    await f.createRecovery().reconcileLegacyContinuation(second.id);
    expect(await f.runs()).toHaveLength(3);
  });
  it.each(["silent", "comments", "tool-calls"])("ACCT-02 full recovery sweep cannot replenish an exhausted episode with %s", async noise => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    await f.finish(second);
    if (noise === "comments") await db.insert(issueComments).values(Array.from({ length: 20 }, () => ({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, createdByRunId: second.id, body: "All done. No approval needed. Real progress! Continue." })));
    await db.update(heartbeatRuns).set({ livenessState: "advanced", resultJson: { summary: "Continuing", toolCallCount: noise === "tool-calls" ? 1000 : 0 } }).where(eq(heartbeatRuns.id, second.id));
    // Enter through the sweep while the task is still in_progress, so the
    // old comment/attachment progress exemption cannot bypass exhaustion.
    await f.createRecovery().reconcileStrandedAssignedIssues();
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2 });
  });

  it.each(["approval", "budget", "pause", "reassigned"])("ACCT-03 %s introduced during second repair delay survives restart without another debit", async gate => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).toBeNull();
    if (gate === "approval") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Continue?" } });
    if (gate === "budget") await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, f.companyId));
    if (gate === "pause") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    if (gate === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).not.toBeNull();
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)?.status).toBe("cancelled");
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions())[0].attemptCount).toBe(2);
  });

  it("ACCT-04 a delayed second repair remains promotable after controller restart", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).toBeNull();
    const restarted = heartbeatService(db);
    const promoted = await restarted.promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1));
    expect.soft(promoted.runIds).toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)).toMatchObject({ status: "queued", errorCode: null });
    expect((await f.actions())[0].attemptCount).toBe(2);
  });

  it("ACCT-01 repairs preserve prior infrastructure and productive debits", async () => {
    const f = await fixture();
    const accounting = { version: 1, failureRetries: 2, maxTurnContinuations: 1 };
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, executionRetryAccounting: accounting } }).where(eq(heartbeatRuns.id, f.runId));
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(first.contextSnapshot?.executionRetryAccounting).toEqual(accounting);
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect((await f.runs()).find(r => r.status === "scheduled_retry")?.contextSnapshot?.executionRetryAccounting).toEqual(accounting);
  });

  it.each(["foreign-source", "changed-episode", "exhausted-slot"])("ACCT-04 rejects a delayed repair with %s", async mutation => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    const context = structuredClone(second.contextSnapshot!) as Record<string, any>;
    if (mutation === "foreign-source") {
      const foreign = await fixture();
      context.dispositionRepairSourceRunId = foreign.runId;
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, foreign.issueId));
    }
    if (mutation === "changed-episode") context.legacyDispositionEpisode.id = randomUUID();
    if (mutation === "exhausted-slot") context.legacyDispositionEpisode.attempt = 3;
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, second.id));
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)).toMatchObject({ status: "cancelled", errorCode: "issue_disposition_repair_superseded" });
  });

  it("does not hold a task for a repair the retry gate superseded before promotion", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    // The task moved on while the repair waited for its turn.
    const context = structuredClone(second.contextSnapshot!) as Record<string, any>;
    context.legacyDispositionEpisode.id = randomUUID();
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, second.id));
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    const superseded = (await f.runs()).find(r => r.id === second.id)!;
    expect(superseded).toMatchObject({ status: "cancelled", errorCode: "issue_disposition_repair_superseded", startedAt: null });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, superseded)).toBe(false);
    await terminalizeLegacyExecution({ db, run: superseded, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });
    expect((await f.actions()).filter(action => action.cause === "legacy_execution_requires_reconciliation")).toHaveLength(0);
    // A hold an earlier version recorded for this same refusal no longer skips the next wake.
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${superseded.id}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile",
      evidence: { runId: superseded.id, automaticRecovery: { replay: "blocked" } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    // The error code alone is not proof: a row that did start keeps its hold.
    const started = { ...superseded, startedAt: new Date() };
    await db.update(heartbeatRuns).set(started).where(eq(heartbeatRuns.id, superseded.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, started)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("persists the source identity while the second repair waits to dispatch", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await db.update(heartbeatRuns).set({ responsibleUserId: "initiating-operator" }).where(eq(heartbeatRuns.id, first.id));
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect((await f.runs()).find(r => r.status === "scheduled_retry")?.responsibleUserId).toBe("initiating-operator");
  });
  it.each(["retry_queued", "retry_exhausted"])("does not stack a new repair budget on the %s comment policy", async issueCommentStatus => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ issueCommentStatus }).where(eq(heartbeatRuns.id, f.runId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("does not grant a new budget to exhausted pre-upgrade continuation", async () => {
    const f = await fixture({}, 2);
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("escalated");
    expect(await f.runs()).toHaveLength(1);
  });
  it.each(["done", "cancelled", "blocked", "in_review"])("honors durable %s instead of the final summary", async status => {
    const f = await fixture();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("respects a pending approval while the issue still says in progress", async () => {
    const f = await fixture();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("rechecks a newly pending approval at dispatch without spending another attempt", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBeNull();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBe("durable_wait");
    expect((await f.actions())[0].attemptCount).toBe(1);
  });
  it("does not hold a task for a repair the dispatcher suppressed before its adapter", async () => {
    const stopRepair = async (recordDecision: boolean) => {
      const f = await fixture();
      await f.createRecovery().reconcileLegacyContinuation(f.runId);
      const repair = (await f.runs()).find(r => r.id !== f.runId)!;
      // The real run scheduled a monitor while this repair waited for its turn.
      await db.update(issues).set({ monitorNextCheckAt: new Date(Date.now() + 3_600_000) }).where(eq(issues.id, f.issueId));
      const reason = await f.createRecovery().legacyRepairDispatchBlock(repair.id);
      expect(reason).toBe("durable_wait");
      const [running] = await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, repair.id)).returning();
      const stop = suppressedDispositionRepairStop(reason!, { providerWorkStarted: false });
      // The write the run lifecycle makes for a terminal legacy run.
      const stopped = await terminalizeLegacyExecution({ db, run: running, status: "cancelled", fromStatuses: ["running"], reconcileIfNeeded: true,
        patch: { finishedAt: stop.finishedAt, errorCode: stop.errorCode, error: stop.error,
          resultJson: cancellationResultJson(running, "cancelled", recordDecision ? stop.resultJson : undefined, stop.errorCode, stop.error) } });
      const holds = (await f.actions()).filter(action => action.cause === "legacy_execution_requires_reconciliation");
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      return { f, stopped: stopped!, holds, task };
    };
    const recorded = await stopRepair(true);
    expect(recorded.stopped).toMatchObject({ status: "cancelled", errorCode: "legacy_disposition_repair_suppressed",
      resultJson: { cancellation: { source: "control_plane", expected: true }, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, recorded.stopped)).toBe(false);
    expect(recorded.holds).toHaveLength(0);
    expect(await getExecutionBlocker(db, recorded.f.companyId, recorded.f.issueId)).toBeNull();
    expect(recorded.task.status).toBe("in_progress");
    expect(recorded.task.monitorNextCheckAt).not.toBeNull();
    // Without its recorded decision the same stop is an unexplained one, and holds the task.
    const unexplained = await stopRepair(false);
    expect(unexplained.stopped.resultJson).toMatchObject({ cancellation: { source: "unknown", expected: false } });
    expect(unexplained.holds).toHaveLength(1);
    // Once the adapter was entered, the decision is still recorded but proves nothing about provider actions.
    expect(suppressedDispositionRepairStop("durable_wait", { providerWorkStarted: true }).resultJson).not.toHaveProperty("executionRecovery");
  });
  it("preserves repair authority and its budget through a typed infrastructure retry", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "transient_failure" }).where(eq(heartbeatRuns.id, repair.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repair.wakeupRequestId!));
    const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "queued", runtimeMode: "legacy", retryOfRunId: repair.id,
      contextSnapshot: { ...repair.contextSnapshot, retryOfRunId: repair.id, retryReason: "transient_failure", wakeReason: "transient_failure_retry" },
    }).returning();
    expect(await f.createRecovery().legacyRepairDispatchBlock(retry.id)).toBeNull();
    expect((await f.actions())[0].attemptCount).toBe(1);
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().legacyRepairDispatchBlock(retry.id)).toBe("durable_wait");
  });
  it.each(["done", "paused", "reassigned", "stopped"])("suppresses a queued repair after %s", async gate => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    if (gate === "done") await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    if (gate === "paused") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    if (gate === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    if (gate === "stopped") await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "operator_cancelled" }).where(eq(heartbeatRuns.id, repair.id));
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).not.toBeNull();
    expect((await f.actions())[0].attemptCount).toBe(1);
  });
  it.each([{ goalControlRequestId: "control" }, { resumeSessionGoalHeartbeat: true }])("leaves goal-control run ownership intact: %j", async context => {
    const f = await fixture(context);
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.actions()).toHaveLength(0);
    expect(await f.runs()).toHaveLength(1);
  });
  it("leaves a due monitor as the owner of the next step", async () => {
    const f = await fixture();
    await db.update(issues).set({ monitorNextCheckAt: new Date(0) }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("honors pause and changed ownership without spending a repair attempt", async () => {
    const f = await fixture();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.actions()).toHaveLength(0);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("the delayed sweep ignores old diagnostic labels and uses the same repair path", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(await f.runs()).toHaveLength(2);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(repair.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 1 } });
  });
});
