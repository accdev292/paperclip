import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { REMOTE_CONNECTION_LOST_ERROR_CODE } from "@paperclipai/adapter-utils/execution-target";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { getServerAdapter, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { classifyContinuationFailure } from "../services/recovery/service.ts";
import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
// A conversation adapter: only those get the conversation continuation that
// lets a failed legacy run with started provider work be retried at all.
const TEST_ADAPTER_TYPE = "claude_local";

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres remote connection loss tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const LOST_RESULT: AdapterExecutionResult = {
  exitCode: 1,
  signal: null,
  timedOut: false,
  errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
  errorMessage: "Lost the connection to the remote environment after 22 min 31s; the command may still have been running there, so this is not a timeout.",
};

// What the same loss produced before it had its own code.
const TIMED_OUT_RESULT: AdapterExecutionResult = {
  exitCode: null,
  signal: null,
  timedOut: true,
  errorCode: "timeout",
  errorMessage: "Timed out after 82800s",
};

describe("remote_connection_lost in continuation recovery", () => {
  it("is classified like the timeout it was recorded as before", () => {
    const timeout = classifyContinuationFailure({ errorCode: "timeout" } as never);
    const lost = classifyContinuationFailure({ errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE } as never);
    expect(lost.kind).toBe("transient_infra");
    expect({ ...lost, errorCode: null }).toEqual({ ...timeout, errorCode: null });
  });
});

describeEmbeddedPostgres("a run that lost its remote connection", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let paperclipHome: string | null = null;
  let previousHome: string | undefined;
  let adapterResult: AdapterExecutionResult = LOST_RESULT;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-remote-connection-lost-");
    db = createDb(tempDb.connectionString);
    paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-remote-connection-lost-home-"));
    previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = paperclipHome;
    // The real claude_local module, with its execute replaced by the result its
    // sandbox branch returns for a lost stream (claude-local-execute.test.ts).
    registerServerAdapter({
      ...getServerAdapter(TEST_ADAPTER_TYPE),
      execute: async () => adapterResult,
      testEnvironment: async () => ({ adapterType: TEST_ADAPTER_TYPE, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 30_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    await db.execute(sql.raw(`
      TRUNCATE TABLE "activity_log", "heartbeat_run_events", "heartbeat_runs", "agent_wakeup_requests",
        "agent_runtime_state", "issues", "agents", "company_memberships", "companies"
      RESTART IDENTITY CASCADE
    `));
  });

  afterAll(async () => {
    unregisterServerAdapter(TEST_ADAPTER_TYPE);
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (paperclipHome) await fs.rm(paperclipHome, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  async function runAssignedTaskReturning(result: AdapterExecutionResult) {
    adapterResult = result;
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Responsible user",
      email: "remote-connection-lost@example.test", createdAt: now, updatedAt: now }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "LostCoder", role: "engineer", status: "idle",
      adapterType: TEST_ADAPTER_TYPE, adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Long task", status: "todo", priority: "medium",
      responsibleUserId: "responsible-user", assigneeAgentId: agentId, issueNumber: 1, identifier: `${issuePrefix}-1` });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(agentId, "assignment", { issueId, taskId: issueId, wakeReason: "issue_assigned" }, "system");
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();

    const finished = await heartbeat.getRun(run!.id);
    const [retry] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, run!.id)));
    return { finished, retry };
  }

  it("fails with its own code and stop reason and gets, through recovery, the bounded transient retry a timeout got", async () => {
    const { finished, retry } = await runAssignedTaskReturning(LOST_RESULT);
    expect(finished).toMatchObject({ status: "failed", errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE, error: LOST_RESULT.errorMessage });
    expect(finished?.resultJson).toMatchObject({ stopReason: "remote_connection_lost", timeoutFired: false });
    expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
    expect((retry?.contextSnapshot as Record<string, unknown>).wakeReason).toBe("transient_failure_retry");
  }, 30_000);

  it("matches the retry the same loss got as a timeout", async () => {
    const { finished, retry } = await runAssignedTaskReturning(TIMED_OUT_RESULT);
    expect(finished).toMatchObject({ status: "timed_out", errorCode: "timeout" });
    expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
    expect((retry?.contextSnapshot as Record<string, unknown>).wakeReason).toBe("transient_failure_retry");
  }, 30_000);
});
