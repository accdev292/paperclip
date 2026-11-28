import type { IssueUnblockDescriptor } from "@paperclipai/shared";

export const ROUTABLE_BLOCKED_ROLLOUT_AT = new Date("2026-07-23T18:13:03.000Z");

type RoutableBlockedIssue = {
  id: string;
  status: string;
  unblockDescriptor?: IssueUnblockDescriptor | null;
  blockedTransitionAt?: Date | null;
  blockedOwnerNotifiedAt?: Date | null;
};

type ProspectiveBlockedIssue = RoutableBlockedIssue & {
  status: "blocked";
  blockedTransitionAt: Date;
};

export function isProspectiveBlockedTransition(issue: RoutableBlockedIssue): issue is ProspectiveBlockedIssue {
  return issue.status === "blocked" &&
    Boolean(issue.blockedTransitionAt && issue.blockedTransitionAt >= ROUTABLE_BLOCKED_ROLLOUT_AT);
}

export const SELF_ABSORBED_UNBLOCK_DESCRIPTOR_ERROR =
  "An unblockDescriptor naming you cannot be the only waiting path while your run is executing this issue: " +
  "its notification would merge into this run, and nothing would wake anyone after the run ends. " +
  "Do the unblock action now, keep the issue in_progress with a scheduled issue monitor to check again later, " +
  "or wait on a person (a pending interaction) or on another issue (blockedByIssueIds).";

/**
 * Whether the owner notification below would reach no one. It wakes the owner
 * agent on this issue; while a run of that same agent holds the issue's
 * execution and is running, the wake merges into that run
 * (`decideWakeAdmission`) and no run follows it. Recovery leaves a block made
 * by the assignee alone (`shouldWakeOnRestoredBlockedDependency`), so the issue
 * would rest blocked, with no open blocker, until a person reopened it. The
 * route refuses such a descriptor when it is the only waiting path.
 */
export async function isSelfAbsorbedUnblockDescriptor(input: {
  descriptor: IssueUnblockDescriptor | null | undefined;
  requestingAgentId: string | null | undefined;
  /** The run holding the issue's execution, if any. */
  loadExecutionRun: () => Promise<{ agentId: string; status: string } | null>;
}): Promise<boolean> {
  const owner = input.descriptor?.owner;
  if (!owner || owner === "board" || !("agentId" in owner)) return false;
  if (!input.requestingAgentId || owner.agentId !== input.requestingAgentId) return false;
  const executionRun = await input.loadExecutionRun();
  return executionRun?.status === "running" && executionRun.agentId === owner.agentId;
}

/**
 * Set on the owner wake when the owner agent made the request itself. A turn of
 * that owner already running on the issue absorbs such a wake; any other owner
 * wake waits for that turn and runs after it (`shouldQueueFollowupForRunningIssueWake`).
 */
export const UNBLOCK_REQUESTED_BY_OWNER_CONTEXT_KEY = "unblockRequestedByOwner";

export async function deliverAgentUnblockNotification(input: {
  issue: RoutableBlockedIssue;
  /** The agent making the request, or null for a person or the board. */
  requestingAgentId?: string | null;
  wakeup: (agentId: string, options: {
    source: "automation";
    triggerDetail: "system";
    reason: "issue_unblock_requested";
    idempotencyKey: string;
    payload: { issueId: string; action: string };
    contextSnapshot: {
      wakeReason: "issue_unblock_requested";
      issueId: string;
      taskId: string;
      [UNBLOCK_REQUESTED_BY_OWNER_CONTEXT_KEY]?: true;
    };
  }) => Promise<unknown>;
  markNotified: (notifiedAt: Date) => Promise<unknown>;
  now?: () => Date;
}) {
  const { issue } = input;
  if (!isProspectiveBlockedTransition(issue) || !issue.unblockDescriptor || issue.blockedOwnerNotifiedAt) {
    return false;
  }

  const owner = issue.unblockDescriptor.owner;
  if (owner === "board" || !("agentId" in owner)) return false;

  await input.wakeup(owner.agentId, {
    source: "automation",
    triggerDetail: "system",
    reason: "issue_unblock_requested",
    idempotencyKey: `issue-unblock:${issue.id}:${issue.blockedTransitionAt.toISOString()}`,
    payload: { issueId: issue.id, action: issue.unblockDescriptor.action },
    contextSnapshot: {
      wakeReason: "issue_unblock_requested",
      issueId: issue.id,
      taskId: issue.id,
      ...(input.requestingAgentId && input.requestingAgentId === owner.agentId
        ? { [UNBLOCK_REQUESTED_BY_OWNER_CONTEXT_KEY]: true as const }
        : {}),
    },
  });
  await input.markNotified((input.now ?? (() => new Date()))());
  return true;
}
