import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { IsolatedRepositorySourceBusy, withIsolatedRepositorySourceLock } from "./isolated-remote-workspace-source.js";
import {
  assertCurrentWorkspaceSourceHeld,
  retainCurrentWorkspaceSource,
  withIndependentWorkspaceSourceLocks,
  withWorkspaceSourceLocks,
  WorkspaceSourceScopeLost,
} from "./workspace-source-lock.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Workspace source lock tests require Postgres: ${support.reason}`);

describePostgres("workspace source ownership during preparation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-source-lock-");
    db = createDb(database.connectionString, { maxConnections: 1 });
    const rows = await db.execute(sql`select current_user as name`);
    const role = String(rows[0].name);
    await db.execute(sql`alter role ${sql.identifier(role)} set idle_in_transaction_session_timeout = '1s'`);
  });

  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      await database?.cleanup();
    }
  });

  it("keeps preparation exclusive beyond the idle timeout while the ordinary pool stays usable", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const preparation = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
      await db.execute(sql`select 1`);
      entered();
      await pending;
      return withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "prepared");
    }).then(value => ({ value }), error => ({ error }));

    try {
      await started;
      await delay(1400);
      await expect(db.execute(sql`select 1 as usable`)).resolves.toMatchObject([{ usable: 1 }]);
      await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
      await expect(withIsolatedRepositorySourceLock(db, randomUUID(), issueId, async () => "independent", true))
        .resolves.toBe("independent");
    } finally {
      release();
      await preparation;
    }
    expect(await preparation).toEqual({ value: "prepared" });
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "next", true))
      .resolves.toBe("next");
  });

  it("releases a failed preparation and preserves the original failure", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const failure = new Error("source preparation failed");
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
      await delay(1400);
      throw failure;
    })).rejects.toBe(failure);
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "recovered", true))
      .resolves.toBe("recovered");
  });

  // RC-53: a recovery timer armed inside one source scope later dispatched a
  // reattached run. Its preparation joined the committed scope and failed with
  // `Failed query: select pg_try_advisory_xact_lock(...)` on a closed connection.
  it("gives work detached from a finished scope its own source lock", async () => {
    const companyId = randomUUID(), outerIssueId = randomUUID(), laterIssueId = randomUUID();
    let fire!: () => void, entered!: () => void, release!: () => void;
    const fired = new Promise<void>(resolve => { fire = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let detached!: Promise<unknown>;
    await withIsolatedRepositorySourceLock(db, companyId, outerIssueId, async () => {
      detached = fired.then(() => withIsolatedRepositorySourceLock(db, companyId, laterIssueId, async () => {
        entered();
        await pending;
        return "prepared";
      })).then(value => ({ value }), error => ({ error: String(error) }));
    });
    fire();
    expect(await Promise.race([started.then(() => "entered"), detached])).toBe("entered");
    try {
      await expect(withIsolatedRepositorySourceLock(db, companyId, laterIssueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
    } finally {
      release();
    }
    expect(await detached).toEqual({ value: "prepared" });
  });

  it("keeps an independent preparation's lock after the scope that started it commits", async () => {
    const companyId = randomUUID(), outerIssueId = randomUUID(), runIssueId = randomUUID();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let preparation!: Promise<unknown>;
    await withIsolatedRepositorySourceLock(db, companyId, outerIssueId, async () => {
      preparation = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [runIssueId] }, async () => {
        entered();
        await pending;
        return "prepared";
      }).then(value => ({ value }), error => ({ error: String(error) }));
      await started;
    });
    try {
      await expect(withIsolatedRepositorySourceLock(db, companyId, runIssueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
    } finally {
      release();
    }
    expect(await preparation).toEqual({ value: "prepared" });
  });

  it("loses a scope as soon as its keepalive finds the transaction aborted", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let observed!: (result: { joined: unknown; connected: boolean }) => void;
    const afterAbort = new Promise<{ joined: unknown; connected: boolean }>(resolve => { observed = resolve; });
    const owner = withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async lock => {
      const [row] = await lock.execute(sql`select pg_backend_pid() as pid`);
      // A failed statement of the work aborts the transaction and leaves the connection open.
      await lock.execute(sql`select 1 / 0`).catch(() => undefined);
      const deadline = Date.now() + 5_000;
      let joined: unknown;
      for (;;) {
        joined = await withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async () => "joined")
          .catch((error: unknown) => error);
        if (joined !== "joined" || Date.now() > deadline) break;
        await delay(20);
      }
      const [session] = await db.execute(sql`select count(*)::int as count from pg_stat_activity where pid = ${Number(row!.pid)}`);
      observed({ joined, connected: Number(session!.count) === 1 });
    }).then(() => null, (error: unknown) => error);
    const { joined, connected } = await afterAbort;
    expect(joined).toBeInstanceOf(WorkspaceSourceScopeLost);
    // Lost through the failed probe, before the idle timeout closed the session.
    expect(connected).toBe(true);
    expect(await owner).toBeInstanceOf(Error);
  });
});

describePostgres("workspace source scopes that lose their transaction", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string | undefined;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-source-loss-");
    db = createDb(database.connectionString);
    const rows = await db.execute(sql`select current_user as name`);
    // No keepalive query, so only the transaction itself can report the loss.
    await db.execute(sql`alter role ${sql.identifier(String(rows[0].name))} set idle_in_transaction_session_timeout = 0`);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-source-loss-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "source-loss-test");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      await database?.cleanup();
      if (home) await fs.rm(home, { recursive: true, force: true });
    }
  });

  const projectCheckout = (companyId: string, projectId: string) =>
    path.join(resolvePaperclipInstanceRoot(), "projects", companyId, projectId, "repo");
  const lostScope = (result: PromiseSettledResult<unknown>) =>
    result.status === "rejected" && result.reason instanceof WorkspaceSourceScopeLost;

  it("fails the work of a scope whose connection closed instead of letting it run without locks", async () => {
    const companyId = randomUUID(), projectId = randomUUID();
    const cwd = projectCheckout(companyId, projectId);
    let entered!: (pid: number) => void, release!: () => void;
    let checked!: (results: PromiseSettledResult<unknown>[]) => void;
    const started = new Promise<number>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const afterLoss = new Promise<PromiseSettledResult<unknown>[]>(resolve => { checked = resolve; });
    const owner = withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async lock => {
      const [row] = await lock.execute(sql`select pg_backend_pid() as pid`);
      entered(Number(row!.pid));
      await pending;
      checked(await Promise.allSettled([
        retainCurrentWorkspaceSource(cwd),
        assertCurrentWorkspaceSourceHeld(cwd),
        withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async () => "joined"),
      ]));
    }).then(() => null, (error: unknown) => error);
    try {
      await db.execute(sql`select pg_terminate_backend(${await started})`);
      // The transaction fails at once, its work still running, and the lock is free.
      expect(await owner).toBeInstanceOf(Error);
      await expect(withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async () => "next", true))
        .resolves.toBe("next");
    } finally {
      release();
    }
    expect((await afterLoss).map(lostScope)).toEqual([true, true, true]);
  });

  it("loses a scope whose lock statement fails, so its work cannot go on with the locks it had", async () => {
    const companyId = randomUUID(), projectId = randomUUID(), issueId = randomUUID();
    const cwd = projectCheckout(companyId, projectId);
    let holding!: () => void, releaseHolder!: () => void, waiting!: (pid: number) => void;
    let checked!: (results: [unknown, ...PromiseSettledResult<unknown>[]]) => void;
    const holds = new Promise<void>(resolve => { holding = resolve; });
    const holderPending = new Promise<void>(resolve => { releaseHolder = resolve; });
    const waiterPid = new Promise<number>(resolve => { waiting = resolve; });
    const afterFailure = new Promise<[unknown, ...PromiseSettledResult<unknown>[]]>(resolve => { checked = resolve; });
    const holder = withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async () => {
      holding();
      await holderPending;
    });
    let waiter: Promise<unknown> | undefined;
    try {
      await holds;
      waiter = withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async lock => {
        const [row] = await lock.execute(sql`select pg_backend_pid() as pid`);
        waiting(Number(row!.pid));
        // Waits for the project lock the holder has, until it is cancelled.
        const blocked = await retainCurrentWorkspaceSource(cwd).then(() => null, (error: unknown) => error);
        checked([blocked, ...await Promise.allSettled([
          withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async () => "joined"),
          retainCurrentWorkspaceSource(cwd),
        ])]);
      }).then(() => null, (error: unknown) => error);
      const pid = await waiterPid;
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [row] = await db.execute(sql`select count(*)::int as count from pg_locks
          where pid = ${pid} and locktype = 'advisory' and not granted`);
        if (Number(row!.count) > 0) break;
        if (Date.now() > deadline) throw new Error("the scope never waited for the project lock");
        await delay(20);
      }
      await db.execute(sql`select pg_cancel_backend(${pid})`);
      const [blocked, ...after] = await afterFailure;
      const failure = blocked as { code?: string; cause?: { code?: string } } | null;
      expect(failure?.cause?.code ?? failure?.code).toBe("57014");
      expect(after.map(lostScope)).toEqual([true, true]);
      // The aborted transaction still fails as a whole.
      expect(await waiter).toBeInstanceOf(Error);
    } finally {
      releaseHolder();
      await holder;
      await waiter;
    }
  });
});
