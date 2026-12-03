import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareAdapterExecutionTargetRuntime,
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
        // The command outlives its lost stream: it is bounded by the sandbox,
        // not by the provider call that returned.
        sandbox.mainExited = run({ ...command, timeoutMs: 120_000 }, (pid) => { sandbox.mainPid = pid; });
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
      streamLost: { message: LOST_MESSAGE, followFailure: "unreachable" },
    });
    expect(result.stderr).not.toContain("Followed the command");
  }, 20_000);

  // A CLI that writes about 1.6 MB to stdout, in 2 KB lines, with progress on
  // stderr, and exits with 3. The stream is lost a tenth of the way through.
  const LINES = 800;
  const lineFor = (i: number) => `${String(i).padStart(4, "0")} ${"x".repeat(2000)}\n`;
  const expectedStdout = Array.from({ length: LINES }, (_, i) => lineFor(i)).join("");
  const expectedStderr = Array.from({ length: LINES / 100 }, (_, i) => `progress ${i * 100}\n`).join("");
  const longCli = [
    "-e",
    `const line = (i) => String(i).padStart(4, "0") + " " + "x".repeat(2000) + "\\n"; let i = 0;
     const t = setInterval(() => { for (let k = 0; k < 4 && i < ${LINES}; k++, i++) {
       if (i % 100 === 0) process.stderr.write("progress " + i + "\\n"); process.stdout.write(line(i)); }
       if (i >= ${LINES}) { clearInterval(t); process.stdout.write("", () => process.exit(3)); } }, 5);`,
  ];

  it("follows the command to its end in the sandbox and returns its whole output once", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.length > 160_000 });
    const events: Array<[string, string]> = [];

    const result = await runAdapterExecutionTargetProcess("run-stream-followed", sandbox.target, process.execPath, longCli, {
      cwd: sandbox.rootDir,
      env: {},
      timeoutSec: 60,
      graceSec: 1,
      runLogTail: tailFor(sandbox),
      onLog: async (stream, chunk) => { events.push([stream, chunk]); },
    });

    expect(result.errorCode ?? null).toBeNull();
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.streamLost).toBeUndefined();
    expect(result.stdout.length).toBe(expectedStdout.length);
    expect(result.stdout).toBe(expectedStdout);
    expect(result.stderr).toBe(expectedStderr);
    // The run log has every byte exactly once, across the loss.
    expect(joined(events, "stdout")).toBe(expectedStdout);
    expect(joined(events, "stderr")).toContain(expectedStderr.trimEnd().split("\n").at(-1));
    expect(joined(events, "stderr")).toContain(LOST_MESSAGE);
    expect(joined(events, "stderr")).toContain("Followed the command in the environment to its end: exit code 3.");
  }, 30_000);

  it("gives up with remote_connection_lost when the command ends without its status", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.length > 0 });
    const events: Array<[string, string]> = [];
    const execute = sandbox.target.runner!.execute;
    sandbox.target.runner!.execute = async (command) => {
      const result = await execute(command);
      // The whole process group dies at once, as when the sandbox kills it.
      if (result.streamLost && sandbox.mainPid) process.kill(-sandbox.mainPid, "SIGKILL");
      return result;
    };

    const result = await runAdapterExecutionTargetProcess("run-stream-vanished", sandbox.target, "/bin/sh",
      ["-c", "echo started; sleep 30"], {
        cwd: sandbox.rootDir, env: {}, timeoutSec: 60, graceSec: 1, runLogTail: tailFor(sandbox),
        onLog: async (stream, chunk) => { events.push([stream, chunk]); },
      });

    expect(result).toMatchObject({
      exitCode: 1,
      timedOut: false,
      errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
      streamLost: { followFailure: "vanished" },
    });
    expect(joined(events, "stderr")).toContain("ended there without recording its exit status");
  }, 20_000);

  it("stops at the run's own time limit as a timeout and stops the command", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.length > 0 });
    const startedAt = Date.now();

    const result = await runAdapterExecutionTargetProcess("run-stream-deadline", sandbox.target, "/bin/sh",
      ["-c", "echo started; sleep 30; echo late"], {
        cwd: sandbox.rootDir, env: {}, timeoutSec: 3, graceSec: 1, runLogTail: tailFor(sandbox),
        onLog: async () => {},
      });

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    expect(result.streamLost).toBeUndefined();
    expect(result.errorCode ?? null).toBeNull();
    // Asked to stop: the sandbox's command ends well before its 30 s sleep.
    const exited = await Promise.race([sandbox.mainExited!, new Promise((resolve) => setTimeout(() => resolve("still running"), 5_000))]);
    expect(exited).not.toBe("still running");
  }, 20_000);

  it("stops following when the run is cancelled, and stops the command", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.length > 0 });
    const controller = new AbortController();
    const execute = sandbox.target.runner!.execute;
    sandbox.target.runner!.execute = async (command) => {
      const result = await execute(command);
      if (result.streamLost) setTimeout(() => controller.abort(), 500);
      return result;
    };
    const startedAt = Date.now();

    const result = await runAdapterExecutionTargetProcess("run-stream-cancelled", sandbox.target, "/bin/sh",
      ["-c", "echo started; sleep 30"], {
        cwd: sandbox.rootDir, env: {}, timeoutSec: 60, graceSec: 1, runLogTail: tailFor(sandbox),
        signal: controller.signal, onLog: async () => {},
      });

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
      streamLost: { followFailure: "cancelled" },
    });
    const exited = await Promise.race([sandbox.mainExited!, new Promise((resolve) => setTimeout(() => resolve("still running"), 5_000))]);
    expect(exited).not.toBe("still running");
  }, 20_000);

  it("changes nothing when the stream holds: one provider call per tail read, no follow", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-stream-healthy-"));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
    const scripts: string[] = [];
    let counter = 0;
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote", transport: "sandbox", providerKey: "healthy-test", remoteCwd: rootDir, timeoutMs: 30_000, streamRunLogs: true,
      runner: {
        execute: async (command) => {
          scripts.push((command.args ?? []).join(" "));
          counter += 1;
          return await runChildProcess(`stream-healthy-${counter}`, "/bin/sh", command.args ?? [], {
            cwd: command.cwd ?? rootDir, env: command.env ?? {}, stdin: command.stdin, timeoutSec: 30, graceSec: 1,
            onLog: async () => {},
          });
        },
      },
    };
    const tail = createSandboxRunLogTailFactory({ runner: target.runner!, remoteCwd: rootDir, logsDir: path.posix.join(rootDir, "logs"),
      shellCommand: "sh", pollIntervalMs: 50 });

    const result = await runAdapterExecutionTargetProcess("run-stream-healthy", target, "/bin/sh", ["-c", "echo done; sleep 0.3"], {
      cwd: rootDir, env: {}, timeoutSec: 30, graceSec: 1, runLogTail: tail, onLog: async () => {},
    });

    expect(result).toMatchObject({ exitCode: 0, timedOut: false, stdout: "done\n" });
    // Besides the launch, only the tail's own reads: no state probe, no whole-file read, no stop.
    expect(scripts.slice(1).every((script) => script.includes("__PAPERCLIP_RUN_LOG_END__") && !script.includes("__PAPERCLIP_RUN_LOG_STATE__"))).toBe(true);
    expect(scripts.some((script) => script.includes("pgrep"))).toBe(false);
  }, 20_000);
});

// What an adapter does around its command: stage the host workspace, run the
// command, and restore the workspace in its `finally`, whatever the result.
describe("the workspace of a sandbox whose command stream was lost", () => {
  async function stageWorkspace(sandbox: LossySandbox, runId: string) {
    const hostDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-stream-loss-host-"));
    cleanups.push(() => rm(hostDir, { recursive: true, force: true }));
    await writeFile(path.join(hostDir, "notes.txt"), "host bytes\n");
    const remoteDir = path.posix.join(sandbox.rootDir, "workspace");
    // A copy with its own cwd, as an adapter's runtime target is: same runner.
    const target: AdapterSandboxExecutionTarget = { ...sandbox.target, remoteCwd: remoteDir };
    const prepared = await prepareAdapterExecutionTargetRuntime({ runId, target, adapterKey: "test", workspaceLocalDir: hostDir });
    return { hostDir, remoteDir, target, prepared };
  }
  const hostNotes = (staged: { hostDir: string }) => readFile(path.join(staged.hostDir, "notes.txt"), "utf8");
  const answering = (sandbox: LossySandbox, onAsked: () => void) =>
    async (command: Parameters<NonNullable<AdapterSandboxExecutionTarget["runner"]>["execute"]>[0]) => {
      onAsked();
      return await runChildProcess("stream-loss-answering", command.command === "sh" ? "/bin/sh" : command.command, command.args ?? [], {
        cwd: command.cwd ?? sandbox.rootDir, env: command.env ?? {}, stdin: command.stdin, timeoutSec: 30, graceSec: 1,
        onLog: async () => {},
      });
    };

  it("is not asked of an environment that stopped answering", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.includes("started") });
    const staged = await stageWorkspace(sandbox, "run-restore-unreachable");
    const execute = sandbox.target.runner!.execute;
    let asked = 0;
    sandbox.target.runner!.execute = async (command) => {
      asked += 1;
      const result = await execute(command);
      if (result.streamLost) sandbox.unreachable = true;
      return result;
    };

    const result = await runAdapterExecutionTargetProcess("run-restore-unreachable", staged.target, "/bin/sh",
      ["-c", "echo started; sleep 30"], {
        cwd: staged.remoteDir, env: {}, timeoutSec: 60, graceSec: 1, runLogTail: tailFor(sandbox), onLog: async () => {},
      });
    expect(result).toMatchObject({
      errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
      streamLost: { followFailure: "unreachable" },
    });

    // Before, the restore ran its commands there under the run's own time
    // limit. A sandbox that answers nothing fails them, and that error replaced
    // the run's typed result; one that starts them and hangs held the run for
    // as long as that limit (28 minutes in production, of 23 hours).
    asked = 0;
    const lines: string[] = [];
    await staged.prepared.restoreWorkspace((line) => { lines.push(line); });
    expect(asked).toBe(0);
    expect(lines.join("")).toContain("the environment stopped answering");
    expect(await hostNotes(staged)).toBe("host bytes\n");
  }, 20_000);

  it("is still brought back when the environment answers after the loss", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.includes("written") });
    const staged = await stageWorkspace(sandbox, "run-restore-vanished");
    const execute = sandbox.target.runner!.execute;
    let asked = 0;
    sandbox.target.runner!.execute = async (command) => {
      asked += 1;
      const result = await execute(command);
      if (result.streamLost && sandbox.mainPid) process.kill(-sandbox.mainPid, "SIGKILL");
      return result;
    };

    const result = await runAdapterExecutionTargetProcess("run-restore-vanished", staged.target, "/bin/sh",
      ["-c", "echo 'sandbox bytes' > notes.txt; echo written; sleep 30"], {
        cwd: staged.remoteDir, env: {}, timeoutSec: 60, graceSec: 1, runLogTail: tailFor(sandbox), onLog: async () => {},
      });
    expect(result).toMatchObject({
      errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
      streamLost: { followFailure: "vanished" },
    });

    asked = 0;
    await staged.prepared.restoreWorkspace();
    expect(asked).toBeGreaterThan(0);
    expect(await hostNotes(staged)).toBe("sandbox bytes\n");
  }, 20_000);

  it("is still brought back when only the last read of a finished command failed", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.includes("written") });
    const staged = await stageWorkspace(sandbox, "run-restore-after-exit");
    const execute = sandbox.target.runner!.execute;
    let failWholeFileReads = true;
    sandbox.target.runner!.execute = async (command) => {
      // The read of a whole output file, once the command's status was seen.
      if (failWholeFileReads && (command.args ?? []).some((arg) => arg.includes(`head -c ${1024 * 1024} | base64`))) {
        throw new Error("one read failed");
      }
      return await execute(command);
    };

    const result = await runAdapterExecutionTargetProcess("run-restore-after-exit", staged.target, "/bin/sh",
      ["-c", "echo 'sandbox bytes' > notes.txt; echo written; sleep 0.5"], {
        cwd: staged.remoteDir, env: {}, timeoutSec: 60, graceSec: 1, runLogTail: tailFor(sandbox), onLog: async () => {},
      });
    expect(result).toMatchObject({
      errorCode: REMOTE_CONNECTION_LOST_ERROR_CODE,
      streamLost: { followFailure: "unreachable" },
    });

    failWholeFileReads = false;
    await staged.prepared.restoreWorkspace();
    expect(await hostNotes(staged)).toBe("sandbox bytes\n");
  }, 20_000);

  it("is brought back once a later command completes in that environment", async () => {
    const sandbox = await createLossySandbox({ loseWhen: (logs) => logs.stdout.includes("started") });
    const staged = await stageWorkspace(sandbox, "run-restore-recovered");
    const execute = sandbox.target.runner!.execute;
    sandbox.target.runner!.execute = async (command) => {
      const result = await execute(command);
      if (result.streamLost) sandbox.unreachable = true;
      return result;
    };
    const lost = await runAdapterExecutionTargetProcess("run-restore-recovered", staged.target, "/bin/sh",
      ["-c", "echo started; sleep 30"], {
        cwd: staged.remoteDir, env: {}, timeoutSec: 60, graceSec: 1, runLogTail: tailFor(sandbox), onLog: async () => {},
      });
    expect(lost.streamLost).toMatchObject({ followFailure: "unreachable" });

    // The same run launches again (an adapter's own retry) and this time the
    // command completes: what it wrote must reach the host.
    let asked = 0;
    sandbox.target.runner!.execute = answering(sandbox, () => { asked += 1; });
    const second = await runAdapterExecutionTargetProcess("run-restore-recovered", staged.target, "/bin/sh",
      ["-c", "echo 'second attempt bytes' > notes.txt"], {
        cwd: staged.remoteDir, env: {}, timeoutSec: 30, graceSec: 1, onLog: async () => {},
      });
    expect(second).toMatchObject({ exitCode: 0, timedOut: false });

    asked = 0;
    await staged.prepared.restoreWorkspace();
    expect(asked).toBeGreaterThan(0);
    expect(await hostNotes(staged)).toBe("second attempt bytes\n");
  }, 20_000);
});
