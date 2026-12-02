import { expect, it, vi } from "vite-plus/test";
import { createReviewController, type Item, type Page, type ReviewClient } from "./controller.ts";

const time = "2026-11-19T16:00:00.000Z";
const hold: Item = {
  record: {
    id: "held-during-disconnect",
    idempotencyKey: "synthetic-request",
    bindingDigest: "a".repeat(64),
    requestDigest: "b".repeat(64),
    envelope: {
      identity: { clientId: "synthetic-origin", linkId: null },
      operation: "t3_thread_launch",
      payload: {},
      target: { projectId: null, threadId: null, runtimeMode: "auto", interactionMode: "default" },
      receiverPolicy: { enabled: true, revision: "receiver-policy", modelSelection: null },
    },
    status: "held",
    commandId: null,
    reason: null,
    category: null,
    createdAt: time,
    updatedAt: time,
    resolvedBy: null,
    resolvedAt: null,
  },
  attempt: "original",
  blocked: false,
  accessId: null,
  grantEligible: false,
  outcome: null,
  availability: "unknown",
  threadId: null,
  messageStage: null,
  reason: null,
  canRetry: false,
  canRecheck: false,
};

it("surfaces a current hold on reconnect while Done is selected and the next change is still pending", async () => {
  const page = (records: readonly Item[]): Page => ({
    revision: "current-revision",
    policyRevision: "receiver-policy",
    records,
    access: [],
    nextCursor: null,
    recordCount: records.length,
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
  });
  const client: ReviewClient = {
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2", "changeFeed"]) }),
    page: vi.fn(async (view) => page(view === "current" ? [hold] : [])),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(),
    head: vi.fn(async () => "receiver-head"),
    changes: vi.fn<ReviewClient["changes"]>(
      (_cursor, signal) =>
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        ),
    ),
  };
  const controller = createReviewController(client);
  await controller.load("done");
  expect(controller.getSnapshot().incoming).toEqual([]);
  const feed = controller.watchResults();
  try {
    await vi.waitFor(() => expect(client.changes).toHaveBeenCalled());
    expect(controller.getSnapshot().view).toBe("done");
    expect(controller.getSnapshot().incoming).toEqual([hold]);
    expect(controller.getSnapshot().results).toEqual([]);
    expect(client.head).toHaveBeenCalledOnce();
    expect(client.mutate).not.toHaveBeenCalled();
  } finally {
    controller.stopResults();
    await feed;
  }
});

it("decides multiple held requests in bulk with per-item grant eligibility", async () => {
  const grantable: Item = {
    ...hold,
    record: { ...hold.record, id: "bulk-1", bindingDigest: "1".repeat(64) },
    grantEligible: true,
  };
  const nonGrantable: Item = {
    ...hold,
    record: { ...hold.record, id: "bulk-2", bindingDigest: "2".repeat(64) },
    grantEligible: false,
  };
  const alreadyDone: Item = {
    ...hold,
    record: { ...hold.record, id: "bulk-3", bindingDigest: "3".repeat(64), status: "denied" },
    grantEligible: true,
  };
  const page: Page = {
    revision: "rev-1",
    policyRevision: "receiver-policy",
    records: [grantable, nonGrantable, alreadyDone],
    access: [],
    nextCursor: null,
    recordCount: 3,
    counts: {
      currentHeldAdmissions: 2,
      blockedHeldAdmissions: 0,
      heldAdmissions: 2,
      inFlightAdmissions: 0,
      failedAdmissions: 0,
      unresolvedAdmissions: 0,
      activeAccessScopes: 0,
      activeThreads: 0,
    },
  };
  const client: ReviewClient = {
    capabilities: async () => ({
      canDecide: true,
      features: new Set(["reviewV2", "grants", "changeFeed"]),
    }),
    page: vi.fn(async () => page),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(async () => ({})),
    head: vi.fn(async () => "head"),
    changes: vi.fn(),
  };
  const controller = createReviewController(client);
  await controller.load();
  const result = await controller.decideMany(
    [grantable, nonGrantable, alreadyDone],
    "approve",
    172800,
  );
  expect(result).toEqual({ succeeded: 2, skipped: 1, failed: 0 });
  expect(client.mutate).toHaveBeenCalledTimes(2);
  expect(client.mutate).toHaveBeenCalledWith({
    action: "decide",
    input: {
      id: "bulk-1",
      bindingDigest: "1".repeat(64),
      decision: "approve",
      grant: { durationSeconds: 172800 },
    },
  });
  expect(client.mutate).toHaveBeenCalledWith({
    action: "decide",
    input: {
      id: "bulk-2",
      bindingDigest: "2".repeat(64),
      decision: "approve",
    },
  });
});

it("pages through older requests and denies only those older than the cutoff", async () => {
  const recent: Item = {
    ...hold,
    record: {
      ...hold.record,
      id: "recent-1",
      bindingDigest: "1".repeat(64),
      createdAt: "2026-12-02T10:30:00.000Z",
    },
  };
  const oldPage1: Item = {
    ...hold,
    record: {
      ...hold.record,
      id: "old-1",
      bindingDigest: "2".repeat(64),
      createdAt: "2026-12-02T08:00:00.000Z",
    },
  };
  const oldPage2: Item = {
    ...hold,
    record: {
      ...hold.record,
      id: "old-2",
      bindingDigest: "3".repeat(64),
      createdAt: "2026-12-01T22:00:00.000Z",
    },
  };
  const basePage: Omit<Page, "records" | "nextCursor"> = {
    revision: "rev-1",
    policyRevision: "receiver-policy",
    access: [],
    recordCount: 3,
    counts: {
      currentHeldAdmissions: 3,
      blockedHeldAdmissions: 0,
      heldAdmissions: 3,
      inFlightAdmissions: 0,
      failedAdmissions: 0,
      unresolvedAdmissions: 0,
      activeAccessScopes: 0,
      activeThreads: 0,
    },
  };
  const client: ReviewClient = {
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2"]) }),
    page: vi.fn(async (_view, cursor) =>
      cursor === "page-2"
        ? { ...basePage, records: [oldPage2], nextCursor: null }
        : { ...basePage, records: [recent, oldPage1], nextCursor: "page-2" },
    ),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(async () => ({})),
    head: vi.fn(async () => "head"),
    changes: vi.fn(),
  };
  const controller = createReviewController(client);
  await controller.load();
  const cutoffMs = Date.parse("2026-12-02T09:00:00.000Z");
  const result = await controller.denyOlderThan(cutoffMs, "current");
  expect(result).toEqual({ matched: 2, succeeded: 2, skipped: 0, failed: 0 });
  expect(client.mutate).toHaveBeenCalledTimes(2);
  expect(client.mutate).toHaveBeenCalledWith({
    action: "decide",
    input: { id: "old-1", bindingDigest: "2".repeat(64), decision: "deny" },
  });
  expect(client.mutate).toHaveBeenCalledWith({
    action: "decide",
    input: { id: "old-2", bindingDigest: "3".repeat(64), decision: "deny" },
  });
});

it("retries watchResults after a transient feed failure instead of stopping permanently", async () => {
  const page: Page = {
    revision: "rev-1",
    policyRevision: "receiver-policy",
    records: [hold],
    access: [],
    nextCursor: null,
    recordCount: 1,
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
  };
  let attempts = 0;
  const client: ReviewClient = {
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2", "changeFeed"]) }),
    page: vi.fn(async () => page),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(),
    head: vi.fn(async () => "head-1"),
    changes: vi.fn<ReviewClient["changes"]>((_cursor, signal) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("transient disconnect"));
      }
      return new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    }),
  };
  const controller = createReviewController(client, { feedRetryBaseMs: 5, feedRetryMaxMs: 10 });
  const feed = controller.watchResults();
  try {
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
  } finally {
    controller.stopResults();
    await feed;
  }
});
