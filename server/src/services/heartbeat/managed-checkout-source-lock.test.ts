import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveManagedProjectWorkspaceDir } from "../../home-paths.js";
import { withIndependentWorkspaceSourceLocks } from "../workspace-source-lock.js";
import { ensureManagedProjectWorkspace } from "./workspaces.js";

const runGit = promisify(execFile);
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Managed checkout source lock tests require Postgres: ${support.reason}`);

// Two run preparations of one project, each in its own source scope. The first
// checks out its primary repository and so holds the project's source lock. The
// second wants another repository of the project as its primary and waits for that
// lock. The first then checks out that same repository as an extra project
// repository. Both must finish: the first must not wait on the second's checkout.
describePostgres("managed checkouts inside workspace source scopes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let testRoot: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("managed-checkout-source-lock-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      await database?.cleanup();
    }
  });

  beforeEach(async () => {
    testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-managed-checkout-lock-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(testRoot, "home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "managed-checkout-lock-test");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(testRoot, { recursive: true, force: true });
  });

  async function createRepository(relative: string, text: string) {
    const cwd = path.join(testRoot, "sources", relative);
    await fs.mkdir(cwd, { recursive: true });
    await runGit("git", ["init", cwd]);
    await runGit("git", ["-C", cwd, "config", "user.email", "workspace-test@example.com"]);
    await runGit("git", ["-C", cwd, "config", "user.name", "Workspace Test"]);
    await fs.writeFile(path.join(cwd, "README.md"), text);
    await runGit("git", ["-C", cwd, "add", "README.md"]);
    await runGit("git", ["-C", cwd, "commit", "-m", "initial"]);
    // A file URL, unlike a bare path, gives the managed checkout the repository's name.
    return pathToFileURL(cwd).href;
  }

  async function backendPid(lock: Pick<typeof db, "execute">) {
    const [row] = await lock.execute(sql`select pg_backend_pid() as pid`);
    return Number(row!.pid);
  }

  async function advisoryLocks(pid: number, granted: boolean) {
    const [row] = await db.execute(sql`select count(*)::int as count from pg_locks
      where pid = ${pid} and locktype = 'advisory' and granted = ${granted}`);
    return Number(row!.count);
  }

  async function overlap(primaryRepoUrl: string, otherRepoUrl: string) {
    const companyId = randomUUID(), projectId = randomUUID();
    const pids: number[] = [];
    let holdsProject!: () => void, resume!: () => void, secondStarted!: (pid: number) => void;
    const firstHoldsProject = new Promise<void>(resolve => { holdsProject = resolve; });
    const firstMayResume = new Promise<void>(resolve => { resume = resolve; });
    const secondPid = new Promise<number>(resolve => { secondStarted = resolve; });

    const first = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [randomUUID()] }, async lock => {
      const pid = await backendPid(lock);
      pids.push(pid);
      const primary = await ensureManagedProjectWorkspace({ companyId, projectId, repoUrl: primaryRepoUrl });
      holdsProject();
      await firstMayResume;
      const other = await ensureManagedProjectWorkspace({ companyId, projectId, repoUrl: otherRepoUrl });
      // The issue lock and one project lock, whichever checkout path was used.
      return { primary: primary.cwd, other: other.cwd, heldLocks: await advisoryLocks(pid, true) };
    });
    await firstHoldsProject;
    const second = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [randomUUID()] }, async lock => {
      const pid = await backendPid(lock);
      pids.push(pid);
      secondStarted(pid);
      return (await ensureManagedProjectWorkspace({ companyId, projectId, repoUrl: otherRepoUrl })).cwd;
    });

    let settledByThemselves = false;
    try {
      const waitingPid = await secondPid;
      const deadline = Date.now() + 10_000;
      while (await advisoryLocks(waitingPid, false) === 0) {
        if (Date.now() > deadline) throw new Error("the second preparation never waited for the project lock");
        await delay(20);
      }
      resume();
      const settled = await Promise.race([Promise.allSettled([first, second]), delay(10_000).then(() => null)]);
      if (!settled) throw new Error("the preparations deadlocked on the project's checkout");
      settledByThemselves = true;
      const [firstResult, secondResult] = settled;
      if (firstResult.status === "rejected") throw firstResult.reason;
      if (secondResult.status === "rejected") throw secondResult.reason;
      const projectDirectory = path.dirname(resolveManagedProjectWorkspaceDir({ companyId, projectId }));
      return { first: firstResult.value, second: secondResult.value, projectDirectory };
    } finally {
      resume();
      if (!settledByThemselves) {
        // A deadlock never settles by itself: end both scopes' sessions so the
        // preparations fail and release their in-flight checkouts.
        await db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity
          where pid in (${sql.join(pids.map(pid => sql`${pid}`), sql`, `)})`);
        await Promise.allSettled([first, second]);
      }
    }
  }

  it("lets a preparation that holds the project lock check out a repository another preparation is waiting to check out", async () => {
    const primary = await createRepository("app", "primary repository\n");
    const other = await createRepository("library", "other repository\n");
    const result = await overlap(primary, other);
    expect(result.first.heldLocks).toBe(2);
    expect(result.first.primary).toBe(path.join(result.projectDirectory, "app"));
    expect(result.first.other).toBe(path.join(result.projectDirectory, "library"));
    expect(result.second).toBe(result.first.other);
    expect(await fs.readFile(path.join(result.first.other, "README.md"), "utf8")).toBe("other repository\n");
  }, 60_000);

  it("keeps the hash-suffixed checkout of a same-named repository under the same project lock", async () => {
    const primary = await createRepository("one/repo", "primary repository\n");
    const other = await createRepository("two/repo", "same-named repository\n");
    const result = await overlap(primary, other);
    expect(result.first.heldLocks).toBe(2);
    expect(result.first.primary).toBe(path.join(result.projectDirectory, "repo"));
    expect(result.first.other).toMatch(/[/\\]repo-[a-f0-9]{12}$/);
    expect(path.dirname(result.first.other)).toBe(result.projectDirectory);
    expect(result.second).toBe(result.first.other);
    expect(await fs.readFile(path.join(result.first.other, "README.md"), "utf8")).toBe("same-named repository\n");
  }, 60_000);
});
