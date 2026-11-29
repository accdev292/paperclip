import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REMOTE_CONNECTION_LOST_ERROR_CODE,
  runAdapterExecutionTargetProcess,
  type AdapterSandboxExecutionTarget,
} from "./execution-target.js";
import { createSandboxRunLogTailFactory } from "./sandbox-run-log-stream.js";
import { runChildProcess, type RunProcessResult } from "./server-utils.js";

// A sandbox whose provider loses the main command's stream, as E2B's proxy
// does: the command keeps running in the "sandbox" (a local shell) while the
// provider call returns early with `streamLost`. Every other command (the
// run-log tail's reads) runs normally until `unreachable` is set.
const LOST_MESSAGE =
  "[unavailable] the connection to sandbox sbx-test ended before the stream completed: " +
  "The sandbox could not be reached and its state is unknown";

interface LossySandbox {
  target: AdapterSandboxExecutionTarget;
  rootDir: string;
  logsDir: string;
  /** Resolves when the main command really exits in the sandbox. */
  mainExited: Promise<RunProcessResult> | null;
  mainPid: number | null;
  unreachable: boolean;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function createLossySandbox(input: {
  /** Return the lost result once this is true for the main command's logs. */
  loseWhen: (logs: { stdout: string; stderr: string }) => boolean;
}): Promise<LossySandbox> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-stream-loss-"));
  const logsDir = path.posix.join(rootDir, "logs");
  let counter = 0;
  const sandbox: LossySandbox = {
    target: null as unknown as AdapterSandboxExecutionTarget,
    rootDir,
    logsDir,
    mainExited: null,
    mainPid: null,
    unreachable: false,
  };
  const run = (command: { command: string; args?: string[]; cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number },
    onSpawn?: (pid: number) => void) => {
    counter += 1;
    return runChildProcess(`stream-loss-${counter}`, command.command === "sh" ? "/bin/sh" : command.command, command.args ?? [], {
      cwd: command.cwd ?? rootDir,
      env: command.env ?? {},
      stdin: command.stdin,
      timeoutSec: Math.max(1, Math.ceil((command.timeoutMs ?? 30_000) / 1000)),
      graceSec: 1,
      onLog: async () => {},
      onSpawn: onSpawn ? async (meta) => onSpawn(meta.pid) : undefined,
    });
  };
  const readLog = (name: string) => readFile(path.join(logsDir, name), "utf8").catch(() => "");
  sandbox.target = {
    kind: "remote",
    transport: "sandbox",
    providerKey: "lossy-test",
    remoteCwd: rootDir,
    timeoutMs: 30_000,
    streamRunLogs: true,
    runner: {
      execute: async (command) => {
        if (sandbox.unreachable) throw new Error("sandbox unreachable");
        const isMain = (command.args ?? []).some((arg) => arg.includes("status_file="));
        if (!isMain) return await run(command);
        sandbox.mainExited = run(command, (pid) => { sandbox.mainPid = pid; });
        cleanups.push(async () => {
          if (sandbox.mainPid) {
            try { process.kill(-sandbox.mainPid, "SIGKILL"); } catch { /* already gone */ }
            try { process.kill(sandbox.mainPid, "SIGKILL"); } catch { /* already gone */ }
          }
          await sandbox.mainExited?.catch(() => undefined);
        });
        const deadline = Date.now() + 10_000;
        for (;;) {
          const logs = { stdout: await readLog("run-1-stdout.log"), stderr: await readLog("run-1-stderr.log") };
          if (input.loseWhen(logs)) break;
          if (Date.now() > deadline) throw new Error("the main command never reached the loss point");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // What E2B's SDK returns for the cut stream, through the connector.
        return {
          exitCode: null,
          signal: null,
          timedOut: true,
          stdout: "",
          stderr: `${LOST_MESSAGE}\n`,
          pid: null,
          startedAt: new Date().toISOString(),
          streamLost: { message: LOST_MESSAGE },
        };
      },
    },
  };
  cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
  return sandbox;
}

function tailFor(sandbox: LossySandbox) {
  return createSandboxRunLogTailFactory({
    runner: sandbox.target.runner!,
    remoteCwd: sandbox.rootDir,
    logsDir: sandbox.logsDir,
    shellCommand: "sh",
    pollIntervalMs: 50,
  });
}

function joined(events: Array<[string, string]>, stream: string) {
  return events.filter(([s]) => s === stream).map(([, chunk]) => chunk).join("");
}

describe("a sandbox command whose provider lost its stream", () => {
  it("fails closed with remote_connection_lost and logs the provider's message whole", async () => {
    // The first stderr line is what the run-log tail had read when the stream
    // was lost (in production, 61 bytes of a plugin's account line).
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stderr.includes("account line") });
    const tail = tailFor(sandbox);
    const events: Array<[string, string]> = [];
    const loseAfterTailRead = sandbox.target.runner!.execute;
    // Let the tail read the stderr line before the provider call returns.
    sandbox.target.runner!.execute = async (command) => {
      const result = await loseAfterTailRead(command);
      if (result.streamLost) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        sandbox.unreachable = true;
      }
      return result;
    };

    const result = await runAdapterExecutionTargetProcess(
      "run-stream-loss",
      sandbox.target,
      "/bin/sh",
      ["-c", "printf 'account line: rotation picked an account\\n' >&2; sleep 30"],
      {
        cwd: sandbox.rootDir,
        env: {},
        timeoutSec: 60,
        graceSec: 1,
        runLogTail: tail,
        onLog: async (stream, chunk) => { events.push([stream, chunk]); },
      },
    );

    expect(joined(events, "stderr")).toContain("account line: rotation picked an account\n");
    // Before, the tail's final suffix skipped as many bytes of the provider's
    // message as it had already read from the sandbox's stderr file.
    expect(joined(events, "stderr")).toContain(LOST_MESSAGE);
    expect(result).toMatchObject({
      exitCode: 1,
      timedOut: false,
      errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
      streamLost: { message: LOST_MESSAGE },
    });
  }, 20_000);
});
