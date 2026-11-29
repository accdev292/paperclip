import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  CommandExitError,
  Sandbox,
  SandboxNotFoundError,
  SandboxUnreachableError,
  TimeoutError,
} from "e2b";
import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";

interface E2bDriverConfig {
  template: string;
  apiKey: string | null;
  timeoutMs: number;
  reuseLease: boolean;
}

function parseDriverConfig(raw: Record<string, unknown>): E2bDriverConfig {
  const template = typeof raw.template === "string" && raw.template.trim().length > 0
    ? raw.template.trim()
    : "base";
  const timeoutMs = Number(raw.timeoutMs ?? 3_600_000);
  return {
    template,
    apiKey: typeof raw.apiKey === "string" && raw.apiKey.trim().length > 0 ? raw.apiKey.trim() : null,
    timeoutMs: Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : 3_600_000,
    reuseLease: raw.reuseLease === true,
  };
}

function resolveApiKey(config: E2bDriverConfig): string {
  if (config.apiKey) {
    return config.apiKey;
  }
  const envApiKey = process.env.E2B_API_KEY?.trim() ?? "";
  if (!envApiKey) {
    // The host passes its E2B_API_KEY to the worker only for the npm package
    // @paperclipai/plugin-e2b from a trusted origin (server/src/services/plugin-loader.ts,
    // buildPluginWorkerEnv): a build installed from another local folder never gets it.
    throw new Error(
      "This E2B environment has no API key: set one on the environment (Instance Settings -> Environments). " +
        "The host's E2B_API_KEY reaches the plugin worker only for @paperclipai/plugin-e2b installed from npm or " +
        "a bundled plugin folder, never for a build installed from another local path.",
    );
  }
  return envApiKey;
}

// A short, non-reversible tag of the API key that created a sandbox, kept in the
// lease metadata. E2B answers "not found" for a sandbox of another account too,
// so that answer proves the sandbox is gone only when it comes from the same key.
function apiKeyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex").slice(0, 16);
}

// Whether E2B's "not found" for this lease, asked with `apiKey`, proves that its
// sandbox no longer exists. A lease recorded by an older connector carries no
// fingerprint: then only the environment's own key counts, never the host-level
// fallback, which may belong to another account.
function notFoundProvesAbsence(
  config: E2bDriverConfig,
  apiKey: string,
  leaseMetadata: Record<string, unknown> | undefined,
): boolean {
  const recorded = leaseMetadata?.apiKeyFingerprint;
  if (typeof recorded === "string" && recorded.length > 0) return recorded === apiKeyFingerprint(apiKey);
  return config.apiKey !== null;
}

function unprovenAbsenceError(providerLeaseId: string): Error {
  return new Error(
    `E2B has no sandbox ${providerLeaseId} for the current API key, but that key is not the one that created it, ` +
      "so its absence is not proof that it stopped. Put the environment's original E2B key back and the cleanup " +
      "retry will settle it.",
  );
}

async function createSandbox(config: E2bDriverConfig): Promise<Sandbox> {
  const options = {
    apiKey: resolveApiKey(config),
    timeoutMs: config.timeoutMs,
    metadata: {
      paperclipProvider: "e2b",
    },
  };
  return await Sandbox.create(config.template, options);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readTimeoutStream(error: TimeoutError, key: "stdout" | "stderr"): string {
  const record = error as unknown as Record<string, unknown>;
  const direct = record[key];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const nested = (record as { result?: Record<string, unknown> }).result?.[key];
  if (typeof nested === "string") return nested;
  return typeof direct === "string" ? direct : "";
}

function buildTimeoutExecuteResult(error: TimeoutError): PluginEnvironmentExecuteResult {
  const stdout = readTimeoutStream(error, "stdout");
  const stderrOutput = readTimeoutStream(error, "stderr");
  const message = error.message.trim();
  const stderr = stderrOutput.length > 0
    ? message.length > 0 && !stderrOutput.includes(message)
      ? `${stderrOutput}${stderrOutput.endsWith("\n") ? "" : "\n"}${message}\n`
      : stderrOutput
    : message.length > 0
      ? `${message}\n`
      : "";
  return {
    exitCode: null,
    timedOut: true,
    stdout,
    stderr,
  };
}

async function ensureSandboxWorkspace(sandbox: Sandbox, remoteCwd: string): Promise<void> {
  await sandbox.commands.run(`mkdir -p ${shellQuote(remoteCwd)}`);
}

async function resolveSandboxWorkingDirectory(sandbox: Sandbox): Promise<string> {
  const result = await sandbox.commands.run("pwd");
  const cwd = result.stdout.trim();
  const remoteCwd = path.posix.join(cwd.length > 0 ? cwd : "/", "paperclip-workspace");
  await ensureSandboxWorkspace(sandbox, remoteCwd);
  return remoteCwd;
}

async function connectSandbox(config: E2bDriverConfig, providerLeaseId: string): Promise<Sandbox> {
  return await Sandbox.connect(providerLeaseId, {
    apiKey: resolveApiKey(config),
    timeoutMs: config.timeoutMs,
  });
}


function leaseMetadata(input: {
  config: E2bDriverConfig;
  sandbox: Sandbox;
  remoteCwd: string;
  resumedLease: boolean;
}) {
  return {
    provider: "e2b",
    apiKeyFingerprint: apiKeyFingerprint(resolveApiKey(input.config)),
    shellCommand: "bash",
    template: input.config.template,
    timeoutMs: input.config.timeoutMs,
    reuseLease: input.config.reuseLease,
    sandboxId: input.sandbox.sandboxId,
    sandboxDomain: input.sandbox.sandboxDomain,
    remoteCwd: input.remoteCwd,
    resumedLease: input.resumedLease,
  };
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function isValidShellEnvKey(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

// Source the user's login profiles before exec so commands run with the same
// PATH the user sees in an interactive shell. e2b's `sandbox.commands.run`
// otherwise spawns a non-login, non-interactive shell whose PATH does not
// include npm-globals or anything else the template installs via
// .profile/.bashrc — which makes the hello probe fail with
// `exec: <cli>: not found` even when the binary is on disk. The wrapper no
// longer sources `nvm.sh`; the sandbox image supplies `node` on the PATH.
function buildLoginShellScript(input: {
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const env = input.env ?? {};
  for (const key of Object.keys(env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid sandbox environment variable key: ${key}`);
    }
  }
  const envArgs = Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${shellQuote(value)}`);
  const commandParts = [shellQuote(input.command), ...input.args.map(shellQuote)].join(" ");
  const execLine = envArgs.length > 0
    ? `exec env ${envArgs.join(" ")} ${commandParts}`
    : `exec ${commandParts}`;
  return [
    'if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
    // .bash_profile typically sources .bashrc itself; only source .bashrc
    // directly when no .bash_profile exists to avoid re-running idempotency-
    // sensitive setup (nvm, PATH prepends) twice on templates that wire
    // .bash_profile -> .bashrc.
    'if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.zprofile" ]; then . "$HOME/.zprofile" >/dev/null 2>&1 || true; fi',
    execLine,
  ].join(" && ");
}

// Teardown goes through the static API calls, which address the sandbox by ID.
// `Sandbox.connect` would first resume a paused sandbox. Each call either
// returns E2B's answer or throws (authentication, rate limit, network), so a
// receipt below always comes from the provider, never from a swallowed error.
async function destroySandbox(
  config: E2bDriverConfig,
  providerLeaseId: string,
  leaseMetadata: Record<string, unknown> | undefined,
): Promise<PluginEnvironmentTerminationReceipt> {
  const apiKey = resolveApiKey(config);
  // `true`: E2B killed it. `false`: E2B has no such sandbox for this key.
  if (!(await Sandbox.kill(providerLeaseId, { apiKey })) && !notFoundProvesAbsence(config, apiKey, leaseMetadata)) {
    throw unprovenAbsenceError(providerLeaseId);
  }
  return { providerLeaseId, state: "destroyed" };
}

// A stop must end the run's processes and keep its files. E2B's default pause
// snapshots memory too, and resuming it revives those processes, so it is not a
// stop. A filesystem pause drops memory: a later resume cold-boots from disk.
// Throws SandboxNotFoundError when the sandbox is gone, whose files are gone too.
async function stopSandbox(
  config: E2bDriverConfig,
  providerLeaseId: string,
): Promise<PluginEnvironmentTerminationReceipt> {
  const apiKey = resolveApiKey(config);
  if (await Sandbox.pause(providerLeaseId, { apiKey, mode: "filesystem" })) {
    return { providerLeaseId, state: "stopped" };
  }
  // The SDK returns `false` for any 409, and E2B's 409 is a generic Conflict,
  // not only "already paused": only a sandbox E2B reports paused is stopped.
  // This connector only pauses in filesystem mode; a sandbox paused with memory
  // by an older connector is not told apart.
  const info = await Sandbox.getInfo(providerLeaseId, { apiKey });
  if (info.sandboxId === providerLeaseId && info.state === "paused") {
    return { providerLeaseId, state: "stopped" };
  }
  throw new Error(`E2B refused to pause sandbox ${providerLeaseId} (409 Conflict) and reports it ${info.state}.`);
}

async function stopLease(
  params: PluginEnvironmentReleaseLeaseParams,
): Promise<PluginEnvironmentTerminationReceipt> {
  if (!params.providerLeaseId) {
    throw new Error("No provider lease ID available to stop.");
  }
  // Never falls back to kill: the caller asked to keep the files.
  return await stopSandbox(parseDriverConfig(params.config), params.providerLeaseId);
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("E2B sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "E2B sandbox provider plugin healthy" };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseDriverConfig(params.config);
    const errors: string[] = [];

    if (typeof params.config.template === "string" && params.config.template.trim().length === 0) {
      errors.push("E2B sandbox environments require a template.");
    }
    if (config.timeoutMs < 1 || config.timeoutMs > 86_400_000) {
      errors.push("timeoutMs must be between 1 and 86400000.");
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    return {
      ok: true,
      normalizedConfig: { ...config },
    };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const config = parseDriverConfig(params.config);
    try {
      const sandbox = await createSandbox(config);
      try {
        await sandbox.setTimeout(config.timeoutMs);
        const remoteCwd = await resolveSandboxWorkingDirectory(sandbox);
        return {
          ok: true,
          summary: `Connected to E2B sandbox template ${config.template}.`,
          metadata: {
            provider: "e2b",
            template: config.template,
            timeoutMs: config.timeoutMs,
            reuseLease: config.reuseLease,
            sandboxId: sandbox.sandboxId,
            sandboxDomain: sandbox.sandboxDomain,
            remoteCwd,
          },
        };
      } finally {
        await sandbox.kill().catch(() => undefined);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        summary: `E2B sandbox probe failed for template ${config.template}.`,
        metadata: {
          provider: "e2b",
          template: config.template,
          timeoutMs: config.timeoutMs,
          reuseLease: config.reuseLease,
          error: message,
        },
      };
    }
  },

  async onEnvironmentAcquireLease(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    const sandbox = await createSandbox(config);
    try {
      await sandbox.setTimeout(config.timeoutMs);
      const remoteCwd = await resolveSandboxWorkingDirectory(sandbox);

      return {
        providerLeaseId: sandbox.sandboxId,
        metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: false }),
      };
    } catch (error) {
      await sandbox.kill().catch(() => undefined);
      throw error;
    }
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    try {
      const sandbox = await connectSandbox(config, params.providerLeaseId);
      // A reconnect failure must preserve the retained allocation and its work.
      // Explicit release or destroy owns cleanup of an existing sandbox.
      await sandbox.setTimeout(config.timeoutMs);
      const remoteCwd = await resolveSandboxWorkingDirectory(sandbox);

      return {
        providerLeaseId: sandbox.sandboxId,
        metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: true }),
      };
    } catch (error) {
      if (error instanceof SandboxNotFoundError) {
        return { providerLeaseId: null, metadata: { expired: true } };
      }
      throw error;
    }
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    if (params.resourceDisposition === "stop_and_retain") return await stopLease(params);
    const config = parseDriverConfig(params.config);
    if (!config.reuseLease) return await destroySandbox(config, params.providerLeaseId, params.leaseMetadata);

    try {
      return await stopSandbox(config, params.providerLeaseId);
    } catch (error) {
      if (error instanceof SandboxNotFoundError) {
        if (!notFoundProvesAbsence(config, resolveApiKey(config), params.leaseMetadata)) {
          throw unprovenAbsenceError(params.providerLeaseId);
        }
        return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
      }
      console.warn(
        `Failed to pause E2B sandbox during lease release: ${formatErrorMessage(error)}. Attempting kill instead.`,
      );
      // A failed kill throws, so the host keeps the lease for its cleanup retry.
      return await destroySandbox(config, params.providerLeaseId, params.leaseMetadata);
    }
  },

  onEnvironmentStopLease: stopLease,

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    return await destroySandbox(parseDriverConfig(params.config), params.providerLeaseId, params.leaseMetadata);
  },

  async onEnvironmentInspectLease(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation> {
    const unknown = { providerLeaseId: params.providerLeaseId, state: "unknown" as const };
    // This connector creates no sandbox under a creation-operation identity.
    if (params.creationOperation !== undefined) return unknown;
    const config = parseDriverConfig(params.config);
    // E2B answers "not found" for a sandbox of another account, so without a
    // key that provably created it there is nothing to observe.
    const recorded = params.leaseMetadata?.apiKeyFingerprint;
    if (config.apiKey === null && (typeof recorded !== "string" || recorded.length === 0)) return unknown;
    const apiKey = resolveApiKey(config);
    try {
      // getInfo only reads state; connect would resume a paused sandbox.
      const info = await Sandbox.getInfo(params.providerLeaseId, { apiKey });
      if (info.sandboxId !== params.providerLeaseId) return unknown;
      return { providerLeaseId: params.providerLeaseId, state: info.state === "paused" ? "stopped" : "active" };
    } catch (error) {
      if (error instanceof SandboxNotFoundError) {
        if (!notFoundProvesAbsence(config, apiKey, params.leaseMetadata)) return unknown;
        return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
      }
      // Authentication, rate-limit and network failures are not absence.
      throw error;
    }
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const config = parseDriverConfig(params.config);
    const remoteCwd =
      typeof params.lease.metadata?.remoteCwd === "string" &&
      params.lease.metadata.remoteCwd.trim().length > 0
        ? params.lease.metadata.remoteCwd.trim()
        : params.workspace.remotePath ?? params.workspace.localPath ?? "/paperclip-workspace";

    if (params.lease.providerLeaseId) {
      const sandbox = await connectSandbox(config, params.lease.providerLeaseId);
      await ensureSandboxWorkspace(sandbox, remoteCwd);
    }

    return {
      cwd: remoteCwd,
      metadata: {
        provider: "e2b",
        remoteCwd,
      },
    };
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    if (!params.lease.providerLeaseId) {
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "No provider lease ID available for execution.",
      };
    }

    const config = parseDriverConfig(params.config);
    const sandbox = await connectSandbox(config, params.lease.providerLeaseId);
    // Refresh the sandbox death clock on every command. E2B's `timeoutMs` is
    // the absolute sandbox lifetime from create/connect; without this, a run
    // longer than `config.timeoutMs` will have its sandbox killed mid-command
    // and the next call throws "Sandbox is probably not running anymore".
    // The refresh is best-effort: the sandbox is already healthy at this
    // point, so a transient API error on setTimeout should not block the
    // command from running. Worst case the existing lifetime stands.
    try {
      await sandbox.setTimeout(config.timeoutMs);
    } catch {
      // ignore — keep going with the existing sandbox lifetime
    }
    const baseCommand = buildLoginShellScript({
      command: params.command,
      args: params.args ?? [],
      env: params.env,
    });
    const timeoutMs = params.timeoutMs ?? config.timeoutMs;

    // For commands with stdin, stage the payload to a temp file inside the
    // sandbox and shell-redirect it. Streaming stdin via `sendStdin` raced
    // with fast-failing commands (the process exits before the RPC lands),
    // and the previous code awaited a foreground `run` before sending stdin
    // at all, so the data was never delivered. The staged-file approach
    // keeps execution synchronous, avoids the race, and is unaffected by
    // whether the command exits in microseconds or minutes.
    let stagedStdinPath: string | null = null;
    if (params.stdin != null) {
      stagedStdinPath = `/tmp/paperclip-stdin-${randomUUID()}`;
      try {
        await sandbox.files.write(stagedStdinPath, params.stdin);
      } catch (error) {
        // Best-effort cleanup in case the write partially succeeded; ignore
        // remove failures so the original error is what propagates.
        await sandbox.files.remove(stagedStdinPath).catch(() => undefined);
        throw error;
      }
    }

    const command = stagedStdinPath
      ? `${baseCommand} < ${shellQuote(stagedStdinPath)}`
      : baseCommand;

    try {
      // Env is interpolated into the script via `exec env KEY=val …` after
      // profile sourcing so user-configured env wins over anything profiles
      // export. No need to pass `envs:` separately.
      const result = await sandbox.commands.run(command, {
        cwd: params.cwd,
        timeoutMs,
      }) as Awaited<ReturnType<Sandbox["commands"]["run"]>> & {
        exitCode: number;
        stdout: string;
        stderr: string;
      };
      return {
        exitCode: result.exitCode,
        timedOut: false,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (error) {
      if (error instanceof CommandExitError) {
        return {
          exitCode: error.exitCode,
          timedOut: false,
          stdout: error.stdout,
          stderr: error.stderr,
        };
      }
      // E2B's proxy can end a command's stream while the sandbox and the
      // command keep running ("the connection to sandbox … ended before the
      // stream completed"). The SDK makes that a TimeoutError subclass, so it is
      // told apart first. The other fields stay as before for older hosts.
      if (error instanceof SandboxUnreachableError) {
        return { ...buildTimeoutExecuteResult(error), streamLost: { message: error.message.trim() } };
      }
      if (error instanceof TimeoutError) {
        return buildTimeoutExecuteResult(error);
      }
      throw error;
    } finally {
      if (stagedStdinPath) {
        await sandbox.files.remove(stagedStdinPath).catch(() => undefined);
      }
    }
  },
});

export default plugin;
