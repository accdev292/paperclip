import { describe, expect, it, vi } from "vitest";
import {
  deliverAgentUnblockNotification,
  isSelfAbsorbedUnblockDescriptor,
  ROUTABLE_BLOCKED_ROLLOUT_AT,
} from "../services/routable-blocked.js";

const agentId = "00000000-0000-4000-8000-000000000001";

function blockedIssue(input: {
  transitionAt?: Date | null;
  notifiedAt?: Date | null;
} = {}) {
  return {
    id: "00000000-0000-4000-8000-000000000002",
    status: "blocked",
    unblockDescriptor: { owner: { agentId }, action: "Review the finding" } as const,
    blockedTransitionAt: input.transitionAt === undefined
      ? new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1)
      : input.transitionAt,
    blockedOwnerNotifiedAt: input.notifiedAt ?? null,
  };
}

describe("routable blocked notifications", () => {
  it("wakes the named agent and records delivery on a prospective transition", async () => {
    const wakeup = vi.fn(async () => undefined);
    const markNotified = vi.fn(async () => undefined);
    const now = new Date("2026-07-23T18:30:00.000Z");
    const issue = blockedIssue();

    await expect(deliverAgentUnblockNotification({ issue, wakeup, markNotified, now: () => now }))
      .resolves.toBe(true);
    expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({
      reason: "issue_unblock_requested",
      idempotencyKey: `issue-unblock:${issue.id}:${issue.blockedTransitionAt!.toISOString()}`,
      payload: { issueId: issue.id, action: "Review the finding" },
    }));
    expect(markNotified).toHaveBeenCalledWith(now);
  });

  it("marks the wake when the owner agent made the request itself", async () => {
    const wakeup = vi.fn(async (_agentId: string, _options: unknown) => undefined);
    const markNotified = vi.fn(async () => undefined);

    await deliverAgentUnblockNotification({ issue: blockedIssue(), requestingAgentId: agentId, wakeup, markNotified });
    await deliverAgentUnblockNotification({ issue: blockedIssue(), requestingAgentId: null, wakeup, markNotified });

    expect(wakeup.mock.calls[0]?.[1]).toMatchObject({ contextSnapshot: { unblockRequestedByOwner: true } });
    expect(wakeup.mock.calls[1]?.[1]).not.toHaveProperty("contextSnapshot.unblockRequestedByOwner");
  });

  it("leaves pre-existing blocked issues untouched", async () => {
    const wakeup = vi.fn(async () => undefined);
    const markNotified = vi.fn(async () => undefined);

    await expect(deliverAgentUnblockNotification({
      issue: blockedIssue({ transitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1) }),
      wakeup,
      markNotified,
    })).resolves.toBe(false);
    expect(wakeup).not.toHaveBeenCalled();
    expect(markNotified).not.toHaveBeenCalled();
  });

  it("deduplicates one transition and notifies again after a blocked flap", async () => {
    const wakeup = vi.fn(async (_agentId: string, _options: unknown) => undefined);
    const markNotified = vi.fn(async () => undefined);
    const firstTransition = new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1);
    const secondTransition = new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 2);

    await deliverAgentUnblockNotification({
      issue: blockedIssue({ transitionAt: firstTransition, notifiedAt: new Date() }),
      wakeup,
      markNotified,
    });
    await deliverAgentUnblockNotification({
      issue: blockedIssue({ transitionAt: secondTransition }),
      wakeup,
      markNotified,
    });

    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup.mock.calls[0]?.[1]).toMatchObject({
      idempotencyKey: expect.stringContaining(secondTransition.toISOString()),
    });
  });
});

describe("self-absorbed unblock descriptors", () => {
  const otherAgentId = "00000000-0000-4000-8000-000000000003";
  const ownRun = { agentId, status: "running" };

  it("detects an agent naming itself while its own run executes the issue", async () => {
    await expect(isSelfAbsorbedUnblockDescriptor({
      descriptor: { owner: { agentId }, action: "Wait for the vendor reply" },
      requestingAgentId: agentId,
      loadExecutionRun: async () => ownRun,
    })).resolves.toBe(true);
  });

  it.each([
    ["no run holds the issue", null],
    ["the holding run is only queued", { agentId, status: "queued" }],
    ["another agent's run holds the issue", { agentId: otherAgentId, status: "running" }],
  ])("leaves the descriptor routable when %s", async (_label, executionRun) => {
    await expect(isSelfAbsorbedUnblockDescriptor({
      descriptor: { owner: { agentId }, action: "Wait for the vendor reply" },
      requestingAgentId: agentId,
      loadExecutionRun: async () => executionRun,
    })).resolves.toBe(false);
  });

  it.each([
    ["the board owns the action", "board" as const, agentId],
    ["a person owns the action", { userId: "user-1" }, agentId],
    ["the owner is not the requester", { agentId }, otherAgentId],
    ["the requester is not an agent", { agentId }, null],
  ])("does not read the execution run when %s", async (_label, owner, requestingAgentId) => {
    const loadExecutionRun = vi.fn(async () => ownRun);

    await expect(isSelfAbsorbedUnblockDescriptor({
      descriptor: { owner, action: "Review the finding" },
      requestingAgentId,
      loadExecutionRun,
    })).resolves.toBe(false);
    expect(loadExecutionRun).not.toHaveBeenCalled();
  });
});
