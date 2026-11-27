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
import { detectClaudeLoginRequired, isClaudeProviderQuotaError, isClaudeTransientUpstreamError } from "./parse.js";

// The stream-json lines Claude Code 2.1.332 writes when an API request fails: a synthetic assistant message with the
// HTTP status, and the request id when Anthropic's API answered, then the result. Only the fields the classifier
// reads are kept. The CLI writes every 401 and 403 as "Failed to authenticate. API Error: <status> <message>".
const SESSION = "claude-session-1";
const CLOUDFLARE_403 = "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";

function apiErrorRun(input: { status: number; text: string; requestId?: string; error?: string; priorTurns?: number }) {
  const lines: Record<string, unknown>[] = [{ type: "system", subtype: "init", session_id: SESSION, model: "claude-opus-5-5" }];
  // Earlier turns of the same run were answered by the API, so their assistant events carry a request id.
  for (let turn = 0; turn < (input.priorTurns ?? 0); turn += 1) {
    lines.push({
      type: "assistant", session_id: SESSION, parent_tool_use_id: null, request_id: `req_011CVturn${turn}`,
      message: { id: `msg_${turn}`, model: "claude-opus-5-5", content: [{ type: "text", text: "Working on it." }] },
    });
  }
  lines.push({
    type: "assistant", session_id: SESSION, parent_tool_use_id: null, error: input.error ?? "authentication_failed",
    api_error_status: input.status, api_error_origin: "first_party", is_api_error_message: true,
    ...(input.requestId ? { request_id: input.requestId } : {}),
    message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: input.text }] },
  });
  lines.push({
    type: "result", subtype: "success", is_error: true, api_error_status: input.status, api_error_origin: "first_party",
    terminal_reason: "api_error", stop_reason: "stop_sequence", num_turns: (input.priorTurns ?? 0) + 1,
    result: input.text, session_id: SESSION,
  });
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: lines.map((line) => JSON.stringify(line)).join("\n"),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
  };
}

function classifierInput(run: ReturnType<typeof apiErrorRun>) {
  const lines = run.stdout.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { parsed: lines[lines.length - 1]!, stdout: run.stdout, stderr: run.stderr };
}

async function executeWith(run: ReturnType<typeof apiErrorRun>) {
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

describe("claude_local: a 403 from a network edge is transient, a credential failure is not", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retries Cloudflare's block page in front of Anthropic's API instead of asking for a sign-in", async () => {
    // Seen during the Anthropic incident of 2026-11-13: the request failed at once, with no request id.
    const run = apiErrorRun({ status: 403, text: CLOUDFLARE_403 });

    expect(detectClaudeLoginRequired(classifierInput(run)).requiresLogin).toBe(false);
    expect(isClaudeTransientUpstreamError(classifierInput(run))).toBe(true);
    expect(isClaudeProviderQuotaError(classifierInput(run))).toBe(false);
    const result = await executeWith(run);
    expect(result.errorCode).toBe("claude_transient_upstream");
    expect(result.errorFamily).toBe("transient_upstream");
    expect(result.resultJson?.errorFamily).toBe("transient_upstream");
  });

  it("retries the edge page when it ends a run whose earlier turns the API answered", async () => {
    const result = await executeWith(apiErrorRun({ status: 403, text: CLOUDFLARE_403, priorTurns: 3 }));

    expect(result.errorCode).toBe("claude_transient_upstream");
  });

  it("retries a proxy's bare Forbidden", async () => {
    const result = await executeWith(apiErrorRun({ status: 403, text: "Failed to authenticate. API Error: 403 Forbidden" }));

    expect(result.errorCode).toBe("claude_transient_upstream");
  });

  it("keeps a 403 that Anthropic's API answered as a credential failure", async () => {
    const run = apiErrorRun({
      status: 403,
      text: "Failed to authenticate. API Error: 403 OAuth token does not meet scope requirement user:inference",
      requestId: "req_011CVscope",
    });

    expect(isClaudeTransientUpstreamError(classifierInput(run))).toBe(false);
    expect((await executeWith(run)).errorCode).toBe("claude_auth_required");
  });

  it("keeps an invalid, expired or revoked token as a credential failure", async () => {
    for (const message of [
      "OAuth access token is invalid.",
      "OAuth token has expired. Please obtain a new token or refresh your existing token.",
      "OAuth token has been revoked",
    ]) {
      const run = apiErrorRun({ status: 401, text: `Failed to authenticate. API Error: 401 ${message}`, requestId: "req_011CVauth" });
      expect(isClaudeTransientUpstreamError(classifierInput(run))).toBe(false);
      expect((await executeWith(run)).errorCode).toBe("claude_auth_required");
    }
  });

  it("keeps a 401 as a credential failure even without a request id", async () => {
    const result = await executeWith(apiErrorRun({ status: 401, text: "Failed to authenticate. API Error: 401 Access denied | Cloudflare" }));

    expect(result.errorCode).toBe("claude_auth_required");
  });

  it("leaves Anthropic's 403 for a subscription turned off by the organization as it was", async () => {
    const result = await executeWith(apiErrorRun({
      status: 403,
      error: "oauth_org_not_allowed",
      text: "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access",
      requestId: "req_011CVorg",
    }));

    expect(result.errorCode).toBeNull();
    expect(result.errorFamily).toBeNull();
  });

  it("keeps a 529 Overloaded on the transient lane", async () => {
    const result = await executeWith(apiErrorRun({
      status: 529,
      error: "server_error",
      text: "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.",
      requestId: "req_011CVload",
    }));

    expect(result.errorCode).toBe("claude_transient_upstream");
    expect(result.errorFamily).toBe("transient_upstream");
  });
});
