import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createApp } from "../app.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";
import { REPO_ROOT } from "../services/plugin-loader.js";

// The file system is the only piece replaced: chokidar's events are fired by
// hand so the test does not depend on macOS file events. Everything else is
// the real server: createApp, the install route, both lifecycle managers, the
// dev watcher it builds and a real plugin worker process.
const watchers = vi.hoisted(() => [] as Array<{ paths: string[]; emit: (event: string, file: string) => void }>);
vi.mock("chokidar", () => ({
  default: {
    watch: (paths: string[]) => {
      const handlers: Array<(event: string, file: string) => void> = [];
      const watcher = {
        on(event: string, handler: (event: string, file: string) => void) {
          if (event === "all") handlers.push(handler);
          return watcher;
        },
        close: async () => undefined,
      };
      watchers.push({ paths, emit: (event, file) => handlers.forEach((handler) => handler(event, file)) });
      return watcher;
    },
  },
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping plugin API install watch test on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function writeFixturePlugin(dir: string, pluginKey: string) {
  const sdk = pathToFileURL(path.join(REPO_ROOT, "packages", "plugins", "sdk", "dist", "index.js")).href;
  await mkdir(path.join(dir, "dist"), { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "plugin-api-install-watch-fixture",
    version: "0.1.0",
    type: "module",
    paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
  }));
  await writeFile(path.join(dir, "dist", "manifest.js"), `export default ${JSON.stringify({
    id: pluginKey,
    apiVersion: 1,
    version: "0.1.0",
    displayName: "API install watch fixture",
    description: "A local plugin installed through the API while the server runs.",
    author: "Paperclip",
    categories: ["automation"],
    capabilities: ["companies.read"],
    entrypoints: { worker: "./dist/worker.js" },
  })};\n`);
  await writeFile(path.join(dir, "dist", "worker.js"), [
    `import { definePlugin, runWorker } from ${JSON.stringify(sdk)};`,
    "const plugin = definePlugin({ async setup() {}, async onHealth() { return { status: \"ok\" }; } });",
    "export default plugin;",
    "runWorker(plugin, import.meta.url);",
    "",
  ].join("\n"));
}

describeEmbeddedPostgres("a local plugin installed through the API", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let root: string;
  let workerManager: ReturnType<typeof createPluginWorkerManager>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let previousHome: string | undefined;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-api-watch-");
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-api-watch-")));
    previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = path.join(root, "home");
    workerManager = createPluginWorkerManager();
    app = await createApp(createDb(tempDb.connectionString), {
      uiMode: "none", serverPort: 0,
      storageService: createStorageService(createLocalDiskStorageProvider(path.join(root, "storage"))),
      deploymentMode: "local_trusted", deploymentExposure: "private",
      allowedHostnames: ["127.0.0.1"], bindHost: "127.0.0.1", authReady: true,
      companyDeletionEnabled: false, instanceId: `plugin-watch-${randomUUID()}`,
      localPluginDir: path.join(root, "plugins"),
      pluginWorkerManager: workerManager,
      decisionServiceOptions: { wakeOriginAgent: async () => undefined },
    });
    await app.locals.bundledPluginsStartup;
  }, 120_000);

  afterAll(async () => {
    await app?.locals.paperclipShutdown?.().catch(() => undefined);
    await workerManager?.stopAll?.().catch(() => undefined);
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (root) await rm(root, { recursive: true, force: true });
    await tempDb?.cleanup();
  }, 60_000);

  it("is followed by the dev watcher without a restart, and a change to it reloads its worker", async () => {
    const pluginDir = path.join(root, "fixture-plugin");
    const pluginKey = `paperclip.api_install_watch_${randomUUID().slice(0, 8)}`;
    await writeFixturePlugin(pluginDir, pluginKey);

    const installed = await request(app).post("/api/plugins/install").send({ packageName: pluginDir, isLocalPath: true });
    expect(installed.status, JSON.stringify(installed.body)).toBe(200);
    expect(installed.body).toMatchObject({ pluginKey, status: "ready" });
    const pluginId = installed.body.id as string;
    const firstPid = workerManager.getWorker(pluginId)?.diagnostics().pid ?? null;
    expect(firstPid).not.toBeNull();

    // Before, only plugins loaded at startup were watched: this list stayed empty.
    await vi.waitFor(() => {
      expect(watchers.some((watcher) => watcher.paths.some((watched) => watched.startsWith(pluginDir)))).toBe(true);
    }, { timeout: 5_000 });

    const watcher = watchers.find((candidate) => candidate.paths.some((watched) => watched.startsWith(pluginDir)))!;
    watcher.emit("change", path.join(pluginDir, "dist", "worker.js"));
    await vi.waitFor(() => {
      const pid = workerManager.getWorker(pluginId)?.diagnostics().pid ?? null;
      expect(pid).not.toBeNull();
      expect(pid).not.toBe(firstPid);
    }, { timeout: 15_000, interval: 100 });
  }, 60_000);
});
