import { beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";
import { detectClaudeLoginRequired } from "./parse.js";

// Stream-json events in the shape Claude Code 2.1.332 writes them, with only the
// fields the classifier reads. A tool's output reaches stdout inside a "user"
// event, and the model's own tool input inside an "assistant" event.
const SESSION = "claude-session-1";
const init = { type: "system", subtype: "init", session_id: SESSION, model: "claude-opus-5-5" };

function toolCall(command: string) {
  return {
    type: "assistant", session_id: SESSION, parent_tool_use_id: null, request_id: "req_011CVtool",
    message: {
      id: "msg_tool", model: "claude-opus-5-5", type: "message", role: "assistant",
      content: [{ type: "tool_use", id: "toolu_01", name: "Bash", input: { command, description: "Run the command" } }],
    },
  };
}

function toolResult(output: string) {
  return {
    type: "user", session_id: SESSION, parent_tool_use_id: null,
    message: { role: "user", content: [{ tool_use_id: "toolu_01", type: "tool_result", content: output, is_error: false }] },
    tool_use_result: { stdout: output, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
  };
}

// An API the agent called answered 401.
const API_401 = '{"error":"Unauthorized"}';

function apiFailure(input: { text: string; status?: number; error: string; requestId?: string }) {
  return [
    {
      type: "assistant", session_id: SESSION, parent_tool_use_id: null, error: input.error, is_api_error_message: true,
      ...(input.status ? { api_error_status: input.status } : {}),
      ...(input.requestId ? { request_id: input.requestId } : {}),
      message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: input.text }] },
    },
    {
      type: "result", subtype: "success", is_error: true, api_error_status: input.status ?? null,
      terminal_reason: "api_error", stop_reason: "stop_sequence", result: input.text, session_id: SESSION,
    },
  ];
}

const FIVE_HOUR_LIMIT = apiFailure({
  text: "You've hit your 5-hour limit · resets 3:40pm (Europe/Madrid)", status: 429, error: "rate_limit", requestId: "req_011CVlimit",
});
const STREAM_ENDED = apiFailure({
  text: "API Error: The response stream ended before completion. Please retry the request.", error: "unknown",
});

function success(text: string) {
  return { type: "result", subtype: "success", is_error: false, result: text, session_id: SESSION };
}

function proc(events: Record<string, unknown>[], extra: { exitCode?: number; stdoutPrefix?: string; stderr?: string } = {}) {
  return {
    exitCode: extra.exitCode ?? (events.some((e) => e.type === "result" && e.is_error === false) ? 0 : 1),
    signal: null,
    timedOut: false,
    stdout: [extra.stdoutPrefix, ...events.map((e) => JSON.stringify(e))].filter(Boolean).join("\n"),
    stderr: extra.stderr ?? "",
    pid: 321,
    startedAt: new Date().toISOString(),
  };
}

async function executeWith(run: ReturnType<typeof proc>) {
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version") ? { ...run, exitCode: 0, stdout: "2.1.332 (Claude Code)" } : run,
  );
  return execute({
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli" },
    context: {},
    onLog: vi.fn(async () => {}),
  } as never);
}

describe("claude_local: only the CLI's own output can ask for a login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps a usage-limit failure transient when a tool's output said Unauthorized", async () => {
    const result = await executeWith(proc([init, toolCall("curl -s https://api.example.com/v1/charges"), toolResult(API_401), ...FIVE_HOUR_LIMIT]));

    expect(result.errorCode).toBe("claude_transient_upstream");
    expect(result.errorFamily).toBe("transient_upstream");
  });

  it("ignores the word in the model's own tool input", async () => {
    const write = 'cat > src/errors.ts <<\'EOF\'\nexport const UNAUTHORIZED = gqlError("The current customer is not authorized.")\nEOF';
    const result = await executeWith(proc([init, toolCall(write), toolResult(""), ...FIVE_HOUR_LIMIT]));

    expect(result.errorCode).toBe("claude_transient_upstream");
  });

  it("does not turn a cut stream into a sign-in", async () => {
    const result = await executeWith(proc([init, toolCall("curl -s https://api.example.com/v1/charges"), toolResult(API_401), ...STREAM_ENDED]));

    expect(result.errorCode).not.toBe("claude_auth_required");
  });

  it("leaves a successful run without an error code", async () => {
    for (const events of [
      [init, toolCall("curl -s https://api.example.com/v1/charges"), toolResult(API_401), success("Done.")],
      [init, success("The provider's API answered 401 Unauthorized, so the charge was not read.")],
    ]) {
      const result = await executeWith(proc(events));
      expect(result.errorCode).toBeNull();
    }
  });

  it("still asks for a login when the CLI says so in its result", async () => {
    // Claude Code 2.1.332 with no credential at all.
    const notLoggedIn = apiFailure({ text: "Not logged in · Please run /login", error: "authentication_failed" });
    const result = await executeWith(proc([init, toolCall("curl -s https://api.example.com/v1/charges"), toolResult(API_401), ...notLoggedIn]));

    expect(result.errorCode).toBe("claude_auth_required");
  });

  it("still asks for a login when an invalid token ends a run whose tool said Unauthorized", async () => {
    const invalidToken = apiFailure({
      text: "Failed to authenticate. API Error: 401 OAuth access token is invalid.", status: 401, error: "authentication_failed", requestId: "req_011CVauth",
    });
    const result = await executeWith(proc([init, toolCall("curl -s https://api.example.com/v1/charges"), toolResult(API_401), ...invalidToken]));

    expect(result.errorCode).toBe("claude_auth_required");
  });

  it("still reads the CLI's plain-text output when it writes no result", () => {
    expect(detectClaudeLoginRequired({ parsed: null, stdout: "Not logged in · Please run /login", stderr: "" }).requiresLogin).toBe(true);
    expect(detectClaudeLoginRequired({ parsed: null, stdout: "", stderr: "Invalid API key · Please run /login" }).requiresLogin).toBe(true);
  });

  it("ignores a tool's output when the CLI wrote no result", () => {
    const stdout = [init, toolCall("curl -s https://api.example.com/v1/charges"), toolResult(API_401)].map((e) => JSON.stringify(e)).join("\n");

    expect(detectClaudeLoginRequired({ parsed: null, stdout, stderr: "" }).requiresLogin).toBe(false);
  });
});
