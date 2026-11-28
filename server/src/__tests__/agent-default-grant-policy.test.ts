import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, agents, companies, companyMemberships, createDb, principalPermissionGrants } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { agentJoinGrantsFromDefaults } from "../services/invite-grants.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("operator default agent grant policy", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | undefined;
  const companyIds: string[] = [];

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("agent-default-grant-policy");
    db = createDb(started.connectionString);
    cleanup = started.cleanup;
  }, 20_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const companyId of companyIds.splice(0)) {
      await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
      await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
      await db.delete(agents).where(eq(agents.companyId, companyId));
      await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
      await db.delete(companies).where(eq(companies.id, companyId));
    }
  });

  afterAll(async () => {
    await cleanup?.();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    companyIds.push(companyId);
    await db.insert(companies).values({
      id: companyId,
      name: "Grant policy",
      issuePrefix: `GP${companyId.slice(0, 6).toUpperCase()}`,
    });
    return companyId;
  }

  const hire = (companyId: string, input: { name: string; role?: string; status?: "pending_approval" }) =>
    createAgentLifecycle(db).requestHire(companyId, {
      name: input.name,
      role: input.role ?? "engineer",
      ...(input.status ? { status: input.status } : {}),
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

  async function grantsOf(agentId: string) {
    const rows = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, agentId));
    return rows.map((row) => ({ permissionKey: row.permissionKey, scope: row.scope }))
      .sort((left, right) => left.permissionKey.localeCompare(right.permissionKey));
  }

  it("gives a new standard agent only the operator's grants, with their scopes, on every activation path", async () => {
    vi.stubEnv("PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS", "tasks:assign, tasks:assign_scope");
    const companyId = await seedCompany();

    const direct = await hire(companyId, { name: "Direct hire" });
    expect(await grantsOf(direct.id)).toEqual([
      { permissionKey: "tasks:assign", scope: null },
      { permissionKey: "tasks:assign_scope", scope: { subtreeRootAgentId: direct.id } },
    ]);

    const pending = await hire(companyId, { name: "Pending hire", status: "pending_approval" });
    expect(await grantsOf(pending.id)).toEqual([]);
    expect((await createAgentLifecycle(db).approveHire(pending.id))?.activated).toBe(true);
    expect(await grantsOf(pending.id)).toEqual([
      { permissionKey: "tasks:assign", scope: null },
      { permissionKey: "tasks:assign_scope", scope: { subtreeRootAgentId: pending.id } },
    ]);

    // Invitation approval keeps the invitation's own grants and adds the policy's set.
    const invitedId = randomUUID();
    expect(agentJoinGrantsFromDefaults({ agent: { grants: [{ permissionKey: "tools:use" }] } }, invitedId)).toEqual([
      { permissionKey: "tools:use", scope: null },
      { permissionKey: "tasks:assign", scope: null },
      { permissionKey: "tasks:assign_scope", scope: { subtreeRootAgentId: invitedId } },
    ]);
  });

  it("gives a new standard agent no direct grants when the policy is none", async () => {
    vi.stubEnv("PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS", "none");
    const companyId = await seedCompany();

    const direct = await hire(companyId, { name: "Direct hire" });
    expect(await grantsOf(direct.id)).toEqual([]);
    const pending = await hire(companyId, { name: "Pending hire", status: "pending_approval" });
    expect((await createAgentLifecycle(db).approveHire(pending.id))?.activated).toBe(true);
    expect(await grantsOf(pending.id)).toEqual([]);
    expect(agentJoinGrantsFromDefaults(null, randomUUID())).toEqual([]);
  });

  it("keeps the root CEO's default grants to the operator's set when grants are re-ensured", async () => {
    vi.stubEnv("PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS", "none");
    const companyId = await seedCompany();
    const root = await hire(companyId, { name: "CEO", role: "ceo" });

    vi.stubEnv("PAPERCLIP_ROOT_AGENT_DEFAULT_GRANTS", "none");
    expect(await builtInAgentService(db).ensureCompanyDefaultAgentGrants(companyId)).toBe(0);
    expect(await grantsOf(root.id)).toEqual([]);

    vi.stubEnv("PAPERCLIP_ROOT_AGENT_DEFAULT_GRANTS", "agents:read");
    expect(await builtInAgentService(db).ensureCompanyDefaultAgentGrants(companyId)).toBe(1);
    expect(await grantsOf(root.id)).toEqual([{ permissionKey: "agents:read", scope: null }]);
  });

  it("refuses an agent activation when the policy names an unknown permission key", async () => {
    vi.stubEnv("PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS", "tasks:asign");
    const companyId = await seedCompany();
    await expect(hire(companyId, { name: "Typo" })).rejects.toThrow(/PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS.*"tasks:asign"/);
    expect(await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.companyId, companyId))).toEqual([]);
  });
});
