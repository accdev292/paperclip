import { readProcessStartedAt } from "./hot-restart.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";

/** `running`: the host still holds something of these agents, or a recorded
 * process may be alive. `unconfirmed`: the host has nothing left to stop, but a
 * terminal execution has no stop proof (a provider gave no termination
 * receipt, or no process identity was recorded). `stopped`: every execution
 * has stop proof. */
export type AgentExecutionStopState = "running" | "unconfirmed" | "stopped";

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return await agentExecutionStopState(db, agentIds) === "stopped";
}

export async function agentExecutionStopState(db: Db, agentIds: string[]): Promise<AgentExecutionStopState> {
  if (!agentIds.length) return "stopped";
  const runs = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return "running";
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return "running";
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return "running";
  }
  let unconfirmed = false;
  for (const run of runs) {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "running";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return "running";
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    if (runLeases.some(lease => lease.provider && lease.provider !== "local")) {
      // Every lease is already released (checked above): the host has nothing
      // left to stop here, only the provider's confirmation can be missing.
      if (run.status === "cancelled" && !runLeases.every(hasRemoteTerminationReceipt)) unconfirmed = true;
      continue;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return "running";
    // One missing proof already decides `unconfirmed`; later runs can only still make it `running`.
    if (run.status !== "cancelled" || !run.startedAt || unconfirmed) continue;
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) unconfirmed = true;
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
        !(run.executionStage === "settled" && !await runUsedConversationAdapter(db, run)) &&
        !legacyRunNeverDispatched(run) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) unconfirmed = true;
  }
  if (unconfirmed) return "unconfirmed";
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return "running";
  }
  return "stopped";
}

/** A legacy controller commits "dispatching" in the same lease renewal that
 * admits the adapter (`renewLegacyControllerLease`), and only a running run
 * under its own unexpired lease can renew. A terminal run that is still
 * "preparing" under a controller lease, with no process identity, never
 * dispatched its adapter. Without a controller lease the stage was not kept,
 * so it proves nothing. The caller has already checked that the lease ended. */
function legacyRunNeverDispatched(run: typeof heartbeatRuns.$inferSelect) {
  return run.runtimeMode === "legacy" && run.executionStage === "preparing" && Boolean(run.controllerBootId) &&
    !run.processPid && !run.processGroupId && !run.processStartedAt;
}
