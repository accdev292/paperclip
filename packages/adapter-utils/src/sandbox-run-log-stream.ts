import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import { preferredShellForSandbox, shellCommandArgs } from "./sandbox-shell.js";
import { shellQuote } from "./ssh.js";

// Sandbox providers execute commands through batch RPCs, so agent CLI output
// normally only reaches the host when the process exits. This module streams
// that output during the run instead: `wrapCommand` tees the CLI's
// stdout/stderr into log files under the bridge runtime directory inside the
// sandbox, and a host-side poll loop tails those files (byte offsets +
// base64 transport, mirroring the callback-bridge queue client) and emits
// incremental `onLog` chunks through the existing run-log pipeline.

const SANDBOX_EXEC_CHANNEL_ENV = "PAPERCLIP_SANDBOX_EXEC_CHANNEL";
const SANDBOX_EXEC_CHANNEL_BRIDGE = "bridge";

const DEFAULT_TAIL_POLL_INTERVAL_MS = 250;
const DEFAULT_TAIL_MAX_CHUNK_BYTES = 64 * 1024;
const DEFAULT_TAIL_TICK_TIMEOUT_MS = 15_000;
const DEFAULT_TAIL_MAX_CONSECUTIVE_FAILURES = 3;

const TAIL_MARKER_STDOUT = "__PAPERCLIP_RUN_LOG_STDOUT__";
const TAIL_MARKER_STDERR = "__PAPERCLIP_RUN_LOG_STDERR__";
const TAIL_MARKER_STATE = "__PAPERCLIP_RUN_LOG_STATE__";
const TAIL_MARKER_END = "__PAPERCLIP_RUN_LOG_END__";
// One read of a whole log file after a followed command exits.
const FOLLOW_READ_CHUNK_BYTES = 1024 * 1024;

export type SandboxRunLogSink = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

export interface SandboxRunLogTailHandle {
  /**
   * Wrap the agent CLI invocation in a shell script that tees stdout/stderr
   * into tailable log files while preserving the original streams (the
   * provider result must keep the full stdout for adapter parsing) and the
   * original exit code.
   */
  wrapCommand(command: string, args: string[]): { command: string; args: string[] };
  /** Start the host-side poll loop that tails the log files via the runner. */
  start(onLog: SandboxRunLogSink): void;
  /**
   * Stop the poll loop and emit any bytes of the final batched output that
   * were not already streamed. Emitting the suffix past the streamed byte
   * offset both dedupes the final batch and guarantees full coverage when
   * the tail loop degraded mid-run.
   */
  finish(finalBatch: { stdout: string; stderr: string }): Promise<void>;
  /** Stop the poll loop without emitting anything further (error path). */
  abort(): Promise<void>;
  /**
   * Only after the provider lost the command's stream (`streamLost`): keep
   * reading the command's log files in the sandbox, emitting what is new,
   * until the wrapper's status file appears, then return the exit code and
   * the complete stdout and stderr read back from the files. It stops, with
   * no result, when the environment stops answering, the command ends
   * without a status, the deadline passes or the signal aborts; on the last
   * two it also asks the sandbox to stop the command.
   */
  follow?(input: { deadlineAtMs: number | null; signal?: AbortSignal | null }): Promise<SandboxRunFollowOutcome>;
}

export type SandboxRunFollowOutcome =
  | { kind: "exited"; exitCode: number; stdout: string; stderr: string }
  // `afterExit`: the sandbox answered until the command's exit status was read,
  // and only the last read of its whole output failed.
  | { kind: "unreachable"; afterExit?: true }
  | { kind: "vanished" | "deadline" | "cancelled" };

export interface SandboxRunLogTailFactory {
  create(): SandboxRunLogTailHandle;
}

export interface SandboxRunLogTailFactoryOptions {
  runner: CommandManagedRuntimeRunner;
  remoteCwd: string;
  /** Remote directory the log files live in (bridge queue `logs/` dir). */
  logsDir: string;
  shellCommand?: "bash" | "sh" | null;
  pollIntervalMs?: number | null;
  maxChunkBytesPerTick?: number | null;
  tickTimeoutMs?: number | null;
  maxConsecutiveFailures?: number | null;
}

function normalizePositiveInt(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

interface TailStreamState {
  stream: "stdout" | "stderr";
  logFile: string;
  offset: number;
  decoder: StringDecoder;
}

function decodeBase64Section(lines: string[]): Buffer {
  const joined = lines.join("").replace(/\s+/g, "");
  if (joined.length === 0) return Buffer.alloc(0);
  return Buffer.from(joined, "base64");
}

export function createSandboxRunLogTailFactory(
  options: SandboxRunLogTailFactoryOptions,
): SandboxRunLogTailFactory {
  const shellCommand = preferredShellForSandbox(options.shellCommand);
  const pollIntervalMs = normalizePositiveInt(options.pollIntervalMs, DEFAULT_TAIL_POLL_INTERVAL_MS);
  const maxChunkBytes = normalizePositiveInt(options.maxChunkBytesPerTick, DEFAULT_TAIL_MAX_CHUNK_BYTES);
  const tickTimeoutMs = normalizePositiveInt(options.tickTimeoutMs, DEFAULT_TAIL_TICK_TIMEOUT_MS);
  const maxConsecutiveFailures = normalizePositiveInt(
    options.maxConsecutiveFailures,
    DEFAULT_TAIL_MAX_CONSECUTIVE_FAILURES,
  );

  let sequence = 0;

  function createHandle(): SandboxRunLogTailHandle {
    sequence += 1;
    const baseName = `run-${sequence}`;
    const stdoutLog = path.posix.join(options.logsDir, `${baseName}-stdout.log`);
    const stderrLog = path.posix.join(options.logsDir, `${baseName}-stderr.log`);
    const statusFile = path.posix.join(options.logsDir, `${baseName}-status`);
    const pidFile = path.posix.join(options.logsDir, `${baseName}-pid`);

    const streams: [TailStreamState, TailStreamState] = [
      { stream: "stdout", logFile: stdoutLog, offset: 0, decoder: new StringDecoder("utf8") },
      { stream: "stderr", logFile: stderrLog, offset: 0, decoder: new StringDecoder("utf8") },
    ];

    let sink: SandboxRunLogSink | null = null;
    let stopped = false;
    let degraded = false;
    let loopPromise: Promise<void> | null = null;
    let wakeSleep: (() => void) | null = null;

    function sleep(ms: number): Promise<void> {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, ms);
        wakeSleep = () => {
          clearTimeout(timer);
          wakeSleep = null;
          resolve();
        };
      });
    }

    function buildStreamReadLines(): string[] {
      const lines: string[] = [`printf '%s\\n' ${shellQuote(TAIL_MARKER_STDOUT)}`];
      for (const state of streams) {
        if (state.stream === "stderr") {
          lines.push(`printf '%s\\n' ${shellQuote(TAIL_MARKER_STDERR)}`);
        }
        lines.push(
          `if [ -f ${shellQuote(state.logFile)} ]; then tail -c +${state.offset + 1} ${shellQuote(state.logFile)} | head -c ${maxChunkBytes} | base64; fi`,
        );
      }
      return lines;
    }

    function buildTickScript(): string {
      return [...buildStreamReadLines(), `printf '%s\\n' ${shellQuote(TAIL_MARKER_END)}`].join("\n");
    }

    function parseTickOutput(stdout: string): { stdout: Buffer; stderr: Buffer } | null {
      const lines = stdout.split(/\r?\n/);
      const stdoutIndex = lines.indexOf(TAIL_MARKER_STDOUT);
      const stderrIndex = lines.indexOf(TAIL_MARKER_STDERR);
      const endIndex = lines.indexOf(TAIL_MARKER_END);
      if (stdoutIndex < 0 || stderrIndex < stdoutIndex || endIndex < stderrIndex) {
        return null;
      }
      return {
        stdout: decodeBase64Section(lines.slice(stdoutIndex + 1, stderrIndex)),
        stderr: decodeBase64Section(lines.slice(stderrIndex + 1, endIndex)),
      };
    }

    async function emitBytes(state: TailStreamState, bytes: Buffer): Promise<void> {
      if (bytes.length === 0) return;
      state.offset += bytes.length;
      const text = state.decoder.write(bytes);
      if (text.length > 0 && sink) {
        await sink(state.stream, text);
      }
    }

    async function tick(): Promise<void> {
      const result = await options.runner.execute({
        command: shellCommand,
        args: shellCommandArgs(buildTickScript()),
        cwd: options.remoteCwd,
        env: { [SANDBOX_EXEC_CHANNEL_ENV]: SANDBOX_EXEC_CHANNEL_BRIDGE },
        timeoutMs: tickTimeoutMs,
      });
      if (result.timedOut || (result.exitCode ?? 1) !== 0) {
        throw new Error(
          `Run log tail tick failed (exit ${result.exitCode ?? "null"}${result.timedOut ? ", timed out" : ""}).`,
        );
      }
      const sections = parseTickOutput(result.stdout);
      if (!sections) {
        throw new Error("Run log tail tick returned unparseable output.");
      }
      await emitBytes(streams[0], sections.stdout);
      await emitBytes(streams[1], sections.stderr);
    }

    function decodeSection(lines: string[], start: string, end: string): Buffer | null {
      const from = lines.indexOf(start);
      const to = lines.indexOf(end);
      return from < 0 || to < from ? null : decodeBase64Section(lines.slice(from + 1, to));
    }

    async function runScript(script: string, timeoutMs: number): Promise<string> {
      const result = await options.runner.execute({
        command: shellCommand,
        args: shellCommandArgs(script),
        cwd: options.remoteCwd,
        env: { [SANDBOX_EXEC_CHANNEL_ENV]: SANDBOX_EXEC_CHANNEL_BRIDGE },
        timeoutMs,
      });
      if (result.timedOut || (result.exitCode ?? 1) !== 0 || result.streamLost) {
        throw new Error(`Run log follow read failed (exit ${result.exitCode ?? "null"}${result.timedOut ? ", timed out" : ""}).`);
      }
      return result.stdout;
    }

    // The wrapper's shell is checked before the status file: it writes the
    // status before it exits, so a shell found gone with no status ended
    // without one.
    async function followTick(timeoutMs: number) {
      const stdout = await runScript([
        ...buildStreamReadLines(),
        `printf '%s\\n' ${shellQuote(TAIL_MARKER_STATE)}`,
        `if [ -s ${shellQuote(pidFile)} ] && kill -0 "$(cat ${shellQuote(pidFile)})" 2>/dev/null; then echo alive; ` +
          `elif [ -s ${shellQuote(pidFile)} ]; then echo gone; else echo nopid; fi`,
        `if [ -s ${shellQuote(statusFile)} ]; then printf 'status:%s\\n' "$(cat ${shellQuote(statusFile)})"; fi`,
        `printf '%s\\n' ${shellQuote(TAIL_MARKER_END)}`,
      ].join("\n"), timeoutMs);
      const lines = stdout.split(/\r?\n/);
      const out = decodeSection(lines, TAIL_MARKER_STDOUT, TAIL_MARKER_STDERR);
      const err = decodeSection(lines, TAIL_MARKER_STDERR, TAIL_MARKER_STATE);
      const stateAt = lines.indexOf(TAIL_MARKER_STATE);
      const endAt = lines.indexOf(TAIL_MARKER_END);
      if (!out || !err || stateAt < 0 || endAt < stateAt) throw new Error("Run log follow read returned unparseable output.");
      const state = lines.slice(stateAt + 1, endAt);
      const statusLine = state.find((line) => line.startsWith("status:"));
      const status = statusLine ? Number.parseInt(statusLine.slice("status:".length), 10) : null;
      return {
        stdout: out,
        stderr: err,
        running: state[0] === "alive",
        status: status !== null && Number.isInteger(status) ? status : null,
      };
    }

    async function readWholeFile(file: string): Promise<string> {
      const chunks: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const stdout = await runScript([
          `printf '%s\\n' ${shellQuote(TAIL_MARKER_STDOUT)}`,
          `if [ -f ${shellQuote(file)} ]; then tail -c +${offset + 1} ${shellQuote(file)} | head -c ${FOLLOW_READ_CHUNK_BYTES} | base64; fi`,
          `printf '%s\\n' ${shellQuote(TAIL_MARKER_END)}`,
        ].join("\n"), tickTimeoutMs);
        const chunk = decodeSection(stdout.split(/\r?\n/), TAIL_MARKER_STDOUT, TAIL_MARKER_END);
        if (!chunk) throw new Error("Run log follow read returned unparseable output.");
        chunks.push(chunk);
        offset += chunk.length;
        if (chunk.length < FOLLOW_READ_CHUNK_BYTES) return Buffer.concat(chunks).toString("utf8");
      }
    }

    // Best effort: the run is over for Paperclip, so the command should not
    // keep working in a sandbox that may be reused.
    async function stopFollowedCommand(): Promise<void> {
      await runScript([
        `stop_tree() { for child in $(pgrep -P "$1" 2>/dev/null); do stop_tree "$child"; done; kill -TERM "$1" 2>/dev/null; }`,
        `if [ -s ${shellQuote(pidFile)} ]; then stop_tree "$(cat ${shellQuote(pidFile)})"; fi`,
        "true",
      ].join("\n"), tickTimeoutMs).catch(() => undefined);
    }

    async function loop(): Promise<void> {
      let consecutiveFailures = 0;
      while (!stopped) {
        await sleep(pollIntervalMs);
        if (stopped) break;
        try {
          await tick();
          consecutiveFailures = 0;
        } catch {
          consecutiveFailures += 1;
          if (consecutiveFailures >= maxConsecutiveFailures) {
            degraded = true;
            break;
          }
        }
      }
    }

    async function stopLoop(): Promise<void> {
      stopped = true;
      wakeSleep?.();
      if (loopPromise) {
        await loopPromise.catch(() => undefined);
        loopPromise = null;
      }
    }

    return {
      wrapCommand(command, args) {
        const quotedInvocation = [command, ...args].map(shellQuote).join(" ");
        // Tee stdout/stderr into tailable log files while keeping both
        // streams flowing to the provider result. fd 3 carries the real
        // stdout out of the inner group so stderr can ride the inner pipe
        // into its own tee. The exit status survives the pipeline through
        // the status file.
        const script = [
          `out_log=${shellQuote(stdoutLog)}`,
          `err_log=${shellQuote(stderrLog)}`,
          `status_file=${shellQuote(statusFile)}`,
          `mkdir -p ${shellQuote(options.logsDir)}`,
          // Lets a host that lost this command's stream tell a running
          // command from one that ended without writing its status.
          `printf '%s' "$$" > ${shellQuote(pidFile)}`,
          `: > "$out_log"`,
          `: > "$err_log"`,
          `rm -f "$status_file"`,
          `{`,
          `  { ${quotedInvocation} 3>&-; printf '%s' "$?" > "$status_file"; } 2>&1 1>&3 | tee -a "$err_log" >&2`,
          `} 3>&1 | tee -a "$out_log"`,
          `if [ -s "$status_file" ]; then exit "$(cat "$status_file")"; fi`,
          `exit 1`,
        ].join("\n");
        return { command: shellCommand, args: shellCommandArgs(script) };
      },
      start(onLog) {
        if (loopPromise || stopped) return;
        sink = onLog;
        loopPromise = loop();
      },
      async finish(finalBatch) {
        await stopLoop();
        if (!sink) return;
        for (const state of streams) {
          const finalBytes = Buffer.from(
            state.stream === "stdout" ? finalBatch.stdout : finalBatch.stderr,
            "utf8",
          );
          if (finalBytes.length > state.offset) {
            const text = state.decoder.write(finalBytes.subarray(state.offset));
            if (text.length > 0) {
              await sink(state.stream, text);
            }
          }
          const rest = state.decoder.end();
          if (rest.length > 0) {
            await sink(state.stream, rest);
          }
        }
        if (degraded) {
          await sink(
            "stderr",
            "[paperclip] Run log streaming degraded during the run; remaining output was delivered at completion.\n",
          );
        }
      },
      async abort() {
        await stopLoop();
      },
      async follow(input) {
        await stopLoop();
        const signal = input.signal ?? null;
        const wake = () => wakeSleep?.();
        signal?.addEventListener("abort", wake);
        try {
          let failures = 0;
          let exitCode: number | null = null;
          let doneAfterStatus = false;
          while (exitCode === null || !doneAfterStatus) {
            if (signal?.aborted) {
              await stopFollowedCommand();
              return { kind: "cancelled" };
            }
            const remainingMs = input.deadlineAtMs === null ? null : input.deadlineAtMs - Date.now();
            if (remainingMs !== null && remainingMs <= 0) {
              await stopFollowedCommand();
              return { kind: "deadline" };
            }
            let tick: Awaited<ReturnType<typeof followTick>>;
            try {
              tick = await followTick(remainingMs === null ? tickTimeoutMs : Math.max(1, Math.min(tickTimeoutMs, remainingMs)));
              failures = 0;
            } catch {
              failures += 1;
              if (failures >= maxConsecutiveFailures) return { kind: "unreachable" };
              await sleep(pollIntervalMs);
              continue;
            }
            await emitBytes(streams[0], tick.stdout);
            await emitBytes(streams[1], tick.stderr);
            const grew = tick.stdout.length > 0 || tick.stderr.length > 0;
            if (tick.status !== null) {
              // Done once a read after the one that saw the status brings
              // nothing new: the tees have flushed what the command wrote.
              doneAfterStatus = exitCode !== null && !grew;
              exitCode = tick.status;
            } else if (!tick.running) {
              return { kind: "vanished" };
            }
            if (!doneAfterStatus && tick.stdout.length < maxChunkBytes && tick.stderr.length < maxChunkBytes) {
              await sleep(pollIntervalMs);
            }
          }
          try {
            return {
              kind: "exited",
              exitCode,
              stdout: await readWholeFile(stdoutLog),
              stderr: await readWholeFile(stderrLog),
            };
          } catch {
            return { kind: "unreachable", afterExit: true };
          }
        } finally {
          signal?.removeEventListener("abort", wake);
        }
      },
    };
  }

  return { create: createHandle };
}
