import type { ReviewTransport } from "@t3tools/client-runtime/jones/remoteAdmission/adapter";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  REMOTE_ADMISSION_REVIEW_VERSION,
  type RemoteAdmissionReviewItem,
} from "@t3tools/contracts/jones/remoteAdmissionReview";
import { expect, it, vi } from "vite-plus/test";
import { fromThread, phoneReview, requestDetails, requestState, visibleRequests } from "./inbox";

const origin = { environmentId: EnvironmentId.make("source"), threadId: ThreadId.make("origin") };
const policy = { revision: "v1", enabled: true, modelSelection: null };
const now = "2026-12-10T14:00:00Z";
const held: RemoteAdmissionReviewItem = {
  record: {
    id: "launch",
    bindingDigest: "a".repeat(64),
    requestDigest: "b".repeat(64),
    idempotencyKey: "key",
    status: "held",
    commandId: null,
    createdAt: now,
    updatedAt: now,
    resolvedBy: null,
    resolvedAt: null,
    reason: "Review this task",
    category: "risky",
    envelope: {
      operation: "t3_thread_launch",
      identity: { clientId: "peer", linkId: "peer" },
      target: { projectId: null, threadId: null, runtimeMode: "auto", interactionMode: "default" },
      receiverPolicy: policy,
      payload: {
        params: { message: "Read the plan\nand summarize" },
        invocation: {
          client: {
            sessionId: "peer",
            label: "Source computer",
            remoteOrigin: {
              linkSessionId: "peer",
              environmentId: "source",
              thread: { threadId: "origin", title: "Review plan" },
            },
          },
        },
        advisory: { requestContext: { thread: { threadId: "unrelated" } } },
      },
    },
  },
  extension: {
    grantable: true,
    grantUnavailableReason: null,
    grant: null,
    evaluator: null,
    blocked: null,
    accessBasis: null,
    attemptId: null,
    result: null,
    recoveredResult: null,
    originNotifiedAt: null,
    retryEligible: false,
    recheckEligible: false,
  },
};

function fixture() {
  let current = held;
  let offline = false;
  let supported = true;
  const decision = vi.fn<ReviewTransport["decision"]>(async (input) => {
    if (offline) throw new Error("destination unreachable");
    current = {
      ...held,
      record: { ...held.record, status: input.decision === "approve" ? "approved" : "denied" },
    };
    return { committed: true, record: current.record, grant: null };
  });
  const transport: ReviewTransport = {
    capabilities: async () => ({
      version: REMOTE_ADMISSION_REVIEW_VERSION,
      features: { reviewV2: true, grants: true, conflicts: true, changeFeed: true },
      principal: { canDecide: false, ...(supported ? { canDecideOnce: true } : {}) },
    }),
    review: async () => {
      if (offline) throw new Error("offline");
      return {
        view: "current",
        snapshotRevision: "1",
        nextCursor: null,
        serverNow: now,
        policy,
        items: current.record.status === "held" ? [current] : [],
        retainedRecordCount: 1,
        counts: {
          currentHeldAdmissions: 1,
          blockedHeldAdmissions: 0,
          heldAdmissions: 1,
          inFlightAdmissions: 0,
          failedAdmissions: 0,
          unresolvedAdmissions: 0,
          activeAccessScopes: 0,
          activeThreads: 0,
        },
        grants: [],
        blockedEvents: [],
        blockedSummaries: [],
        blockedDiagnosticCounts: { logicalEvents: 0, repeatArrivals: 0, summaryRows: 0 },
      };
    },
    decision,
    item: async () => current,
    grants: vi.fn(),
    changes: vi.fn(),
    retry: vi.fn(),
    recheck: vi.fn(),
    updateGrant: vi.fn(),
    revokeGrant: vi.fn(),
    restoreGrant: vi.fn(),
  };
  const controller = phoneReview(transport);
  return {
    controller,
    decision,
    disconnect: () => {
      offline = true;
    },
    legacy: () => {
      supported = false;
    },
  };
}
const binding = { id: held.record.id, bindingDigest: held.record.bindingDigest };

it.each(["approve", "deny"] as const)(
  "phone %s sends only the displayed binding and keeps the receiver outcome",
  async (decision) => {
    const f = fixture();
    await f.controller.load();
    const rows = visibleRequests([], f.controller.getSnapshot());
    const item = rows[0]!;
    expect(requestDetails(item)).toMatchObject({
      thread: "Review plan",
      source: "Source computer",
      message: "Read the plan\nand summarize",
    });
    expect(fromThread(item, origin)).toBe(true);
    expect(fromThread(item, { ...origin, environmentId: EnvironmentId.make("other") })).toBe(false);
    expect(fromThread(item, { ...origin, threadId: ThreadId.make("unrelated") })).toBe(false);
    await f.controller.mutate({ action: "decide", input: { ...binding, decision } });
    expect(f.decision.mock.calls).toEqual([[{ ...binding, decision }]]);
    const state = f.controller.getSnapshot();
    expect(requestState(state, visibleRequests(rows, state)[0]!)).toBe(
      decision === "approve" ? "awaiting" : "denied",
    );
  },
);

it("does not submit a changed binding or turn an unreachable destination into success", async () => {
  const f = fixture();
  await f.controller.load();
  const rows = visibleRequests([], f.controller.getSnapshot());
  const input = { ...binding, decision: "approve" as const };
  await f.controller.mutate({
    action: "decide",
    input: { ...input, bindingDigest: "0".repeat(64) },
  });
  expect(f.decision).not.toHaveBeenCalled();
  f.disconnect();
  await f.controller.mutate({ action: "decide", input });
  const state = f.controller.getSnapshot();
  expect(state.loadFailed).toBe(true);
  expect(requestState(state, visibleRequests(rows, state)[0]!)).toBe("unknown");
  await f.controller.mutate({ action: "decide", input });
  expect(f.decision).toHaveBeenCalledOnce();
});
it("an older receiver grants no phone review authority", async () => {
  const f = fixture();
  f.legacy();
  await f.controller.load();
  expect(f.controller.getSnapshot().capabilities?.canDecide).toBe(false);
  expect(visibleRequests([], f.controller.getSnapshot())).toEqual([]);
});
