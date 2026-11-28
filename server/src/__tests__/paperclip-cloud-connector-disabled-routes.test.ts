import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import {
  completePaperclipCloudConnectorEnrollment,
  loadPaperclipCloudConnectorIdentity,
  startPaperclipCloudConnectorEnrollment,
} from "../services/paperclip-cloud-connector-enrollment.js";
import {
  invalidatePaperclipCloudConnectorCapabilities,
  isPaperclipCloudConnectorStrategy,
} from "../services/paperclip-cloud-connector.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// An instance enrolled with Paperclip Cloud whose owner then turns the
// connector off with PAPERCLIP_CLOUD_CONNECTOR_DISABLED=1.
describe("Paperclip Cloud connector turned off", () => {
  let fixture: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home = "";
  let companyId = "";
  const userId = "cloud-off-admin";

  beforeAll(async () => {
    home = mkdtempSync(path.join(os.tmpdir(), "paperclip-cloud-off-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "cloud-off");
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://private.example.test");
    fixture = await startEmbeddedPostgresTestDatabase("paperclip-cloud-off-");
    db = createDb(fixture.connectionString);
    const [company] = await db.insert(companies).values({ name: "Cloud off", issuePrefix: "CLOFF" }).returning();
    companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "admin" });
    const broker = vi.fn(async (input: string | URL | Request) => String(input).endsWith("/v1/connector/enrollments")
      ? Response.json({ enrollmentId: "enroll-off", verificationUrl: "https://my.example.test/connections/enroll?id=enroll-off",
        expiresAt: new Date(Date.now() + 60_000).toISOString() }, { status: 201 })
      : Response.json({ id: loadPaperclipCloudConnectorIdentity()?.instanceId, environment: "development",
        origins: ["https://private.example.test"] }));
    const brokerEnv = { ...process.env, PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.example.test",
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "development" };
    await startPaperclipCloudConnectorEnrollment({ origin: "https://private.example.test", env: brokerEnv,
      request: broker as typeof fetch });
    await completePaperclipCloudConnectorEnrollment({ enrollmentId: "enroll-off", approvalCode: "approval-code",
      state: loadPaperclipCloudConnectorIdentity()!.pending!.returnState, request: broker as typeof fetch });
    expect(loadPaperclipCloudConnectorIdentity()?.status).toBe("active");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    invalidatePaperclipCloudConnectorCapabilities();
  });

  afterAll(async () => {
    await fixture?.cleanup();
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "board", userId, source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    server.use("/api", toolAccessRoutes(db, { deploymentMode: "local_trusted", deploymentExposure: "private" }));
    server.use(errorHandler);
    return server;
  }

  async function managedMethods() {
    const gallery = await request(app()).get(`/api/companies/${companyId}/tools/gallery`);
    expect(gallery.status, JSON.stringify(gallery.body)).toBe(200);
    return (gallery.body.apps as Array<{ methods: Array<{ oauthStrategy?: string }> }>)
      .flatMap((galleryApp) => galleryApp.methods)
      .filter((method) => isPaperclipCloudConnectorStrategy(method.oauthStrategy));
  }

  it("still offers the managed methods the broker grants when the switch is not set", async () => {
    const broker = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ status: "active", active: true, profiles: ["gmail.read"] }));

    expect(await managedMethods()).not.toHaveLength(0);
    expect(broker).toHaveBeenCalled();
  });

  it("reports it off, refuses enrollment with 403 and offers no managed method, all without a network request", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_DISABLED", "1");
    const network = vi.spyOn(globalThis, "fetch");
    const identity = loadPaperclipCloudConnectorIdentity();
    try {
      const status = await request(app()).get("/api/tools/oauth/cloud-connector/enrollment");
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ configured: false, status: "not_configured", disabled: true, instanceId: null });

      expect(await managedMethods()).toHaveLength(0);

      const enroll = await request(app()).post("/api/tools/oauth/cloud-connector/enrollment").send({ companyId });
      expect(enroll.status).toBe(403);
      expect(enroll.body.error).toContain("PAPERCLIP_CLOUD_CONNECTOR_DISABLED");

      const callback = await request(app()).get("/api/tools/oauth/cloud-connector/enrollment-callback")
        .query({ enrollment_id: "enroll-off", approval_code: "approval-code", state: "any" });
      expect(callback.status).toBe(403);
      expect(callback.body.error).toContain("PAPERCLIP_CLOUD_CONNECTOR_DISABLED");

      expect(network).not.toHaveBeenCalled();
      expect(loadPaperclipCloudConnectorIdentity()).toEqual(identity);
    } finally {
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_DISABLED", "");
    }
  });
});
