import { expect, it, vi } from "vite-plus/test";
import {
  bindingKey,
  createReviewController,
  isLaunchResultItem,
  itemHomeView,
  refreshPinnedRows,
  type ChangeBatch,
  type Item,
  type Page,
  type ReviewClient,
} from "./controller.ts";

const waitFor = <T>(callback: () => T) => vi.waitFor(callback, { interval: 1 });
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
    await waitFor(() => expect(client.changes).toHaveBeenCalled());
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
  expect(result).toEqual({
    matched: 2,
    succeeded: 2,
    skipped: 0,
    failed: 0,
    incomplete: false,
  });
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
    await waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
  } finally {
    controller.stopResults();
    await feed;
  }
});

const emptyCounts: Page["counts"] = {
  currentHeldAdmissions: 0,
  blockedHeldAdmissions: 0,
  heldAdmissions: 0,
  inFlightAdmissions: 0,
  failedAdmissions: 0,
  unresolvedAdmissions: 0,
  activeAccessScopes: 0,
  activeThreads: 0,
};
const pageOf = (records: readonly Item[]): Page => ({
  revision: "revision-1",
  policyRevision: "receiver-policy",
  counts: emptyCounts,
  records,
  access: [],
  nextCursor: null,
  recordCount: records.length,
});

it("keeps newer page evidence when an older exact read returns later", async () => {
  const exact = Promise.withResolvers<Item>();
  const client: ReviewClient = {
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2"]) }),
    page: vi.fn().mockResolvedValue(pageOf([hold])),
    lookup: vi.fn().mockResolvedValueOnce(hold).mockReturnValueOnce(exact.promise),
    lookupAccess: vi.fn(),
    mutate: vi.fn(),
    head: vi.fn(),
    changes: vi.fn(),
  };
  const controller = createReviewController(client);
  const { id, bindingDigest } = hold.record;
  await controller.load();
  await controller.lookup(id, bindingDigest);
  const delayed = controller.lookup(id, bindingDigest);
  const settled: Item = { ...hold, record: { ...hold.record, status: "denied" } };
  vi.mocked(client.page).mockResolvedValue({ ...pageOf([settled]), revision: "revision-2" });
  await controller.load("done");
  exact.resolve(hold);
  expect(await delayed).toEqual(settled);
  expect(controller.getSnapshot().page?.records).toEqual([settled]);
  expect(controller.getSnapshot().selectedItem).toEqual(settled);
});

it("invalidates only the exact binding on a definitive item-unavailable response", async () => {
  const other: Item = { ...hold, record: { ...hold.record, id: "other" } };
  const unavailable = { code: "item_unavailable" };
  const controller = createReviewController({
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2"]) }),
    page: async () => pageOf([hold, other]),
    lookup: vi.fn().mockResolvedValueOnce(hold).mockRejectedValueOnce(unavailable),
    lookupAccess: vi.fn(),
    mutate: vi.fn(),
    head: vi.fn(),
    changes: vi.fn(),
  });
  const { id, bindingDigest } = hold.record;
  await controller.load();
  await controller.lookup(id, bindingDigest);
  await expect(controller.lookup(id, bindingDigest)).rejects.toBe(unavailable);
  const state = controller.getSnapshot();
  expect(state.selectedItem).toBeNull();
  expect(state.unavailableItem).toEqual({ id, digest: bindingDigest });
  expect(state.page?.records).toEqual([other]);
  expect(state.incoming).toEqual([other]);
});
const unknownLaunch: Item = {
  ...hold,
  record: {
    ...hold.record,
    id: "unresolved-launch",
    bindingDigest: "c".repeat(64),
    status: "dispatched",
  },
  outcome: "unknown",
  launchResult: {
    outcome: "unknown",
    stages: {
      creation: "unknown",
      availability: "unknown",
      initialMessage: "unconfirmed",
      preparation: "unknown",
      providerProgress: "unknown",
    },
    threadId: null,
    recordedAt: time,
    reasonCode: "evidence_incomplete",
  },
  canRecheck: true,
};
const createdLaunch: Item = {
  ...hold,
  record: {
    ...hold.record,
    id: "created-launch",
    bindingDigest: "e".repeat(64),
    status: "dispatched",
  },
  outcome: "created",
  availability: "available",
  threadId: "created-thread",
  launchResult: {
    outcome: "created",
    stages: {
      creation: "confirmed",
      availability: "available",
      initialMessage: "accepted",
      preparation: "ready",
      providerProgress: "not_started",
    },
    threadId: "created-thread",
    recordedAt: time,
    reasonCode: "creation_receipt",
  },
};
const sendWith = (id: string, outcome: "success" | "failure" | "unknown", digit: string): Item => ({
  ...hold,
  record: {
    ...hold.record,
    id,
    bindingDigest: digit.repeat(64),
    status: "dispatched",
    envelope: { ...hold.record.envelope, operation: "t3_thread_send" },
  },
  outcome: outcome === "success" ? "succeeded" : outcome === "failure" ? "failed" : "unknown",
  dispatchResult: {
    outcome,
    reasonCode: outcome === "success" ? "dispatched" : "send_rejected",
    errorCode: outcome === "success" ? null : "send_rejected",
    message: outcome === "success" ? null : "The thread is archived.",
  },
  canRecheck: outcome === "unknown",
});

it("keeps Recheck usable and records a diagnosis when the evidence is still inconclusive", async () => {
  const diagnosis = {
    reasonCode: "contradictory_evidence",
    contradictions: ["both_identities" as const],
    observedAt: time,
  };
  const client: ReviewClient = {
    capabilities: async () => ({
      canDecide: true,
      features: new Set(["reviewV2", "recoveredResult"]),
    }),
    page: vi.fn(async (view) => pageOf(view === "unresolved" ? [unknownLaunch] : [])),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(async () => ({ item: unknownLaunch, inconclusiveRecheck: { diagnosis } })),
    head: vi.fn(async () => "head"),
    changes: vi.fn(),
  };
  const controller = createReviewController(client);
  await controller.load("unresolved");
  const recheck = {
    action: "recheck" as const,
    id: unknownLaunch.record.id,
    bindingDigest: unknownLaunch.record.bindingDigest,
  };
  await controller.mutate({ ...recheck, commandId: "first" });
  const afterFirst = controller.getSnapshot();
  // An inconclusive answer is normal: it is neither an unknown outcome nor a locked action.
  expect(afterFirst.uncertain.size).toBe(0);
  expect(afterFirst.error).toBeNull();
  expect(afterFirst.recheckNotices[bindingKey(unknownLaunch.record)]).toEqual({
    attempt: "original",
    diagnosis,
  });
  await controller.mutate({ ...recheck, commandId: "second" });
  expect(client.mutate).toHaveBeenCalledTimes(2);
  expect(client.lookup).not.toHaveBeenCalled();
});

it("drops the Recheck notice once new evidence arrives for the exact request", async () => {
  const diagnosis = { reasonCode: "claim_live", contradictions: [], observedAt: time };
  const resolved: Item = {
    ...unknownLaunch,
    attempt: "recovered:1",
    outcome: "created",
    launchResult: createdLaunch.launchResult ?? null,
    canRecheck: true,
  };
  const client: ReviewClient = {
    capabilities: async () => ({
      canDecide: true,
      features: new Set(["reviewV2", "recoveredResult"]),
    }),
    page: vi.fn(async () => pageOf([unknownLaunch])),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi
      .fn<ReviewClient["mutate"]>()
      .mockResolvedValueOnce({ item: unknownLaunch, inconclusiveRecheck: { diagnosis } })
      .mockResolvedValueOnce({ item: resolved }),
    head: vi.fn(async () => "head"),
    changes: vi.fn(),
  };
  const controller = createReviewController(client);
  await controller.load("unresolved");
  const input = {
    action: "recheck" as const,
    id: unknownLaunch.record.id,
    bindingDigest: unknownLaunch.record.bindingDigest,
  };
  await controller.mutate({ ...input, commandId: "first" });
  expect(Object.keys(controller.getSnapshot().recheckNotices)).toHaveLength(1);
  await controller.mutate({ ...input, commandId: "second" });
  expect(controller.getSnapshot().recheckNotices).toEqual({});
});

it("keeps message and other non-launch results out of the thread-created feed", async () => {
  const batch: ChangeBatch = {
    cursor: "after-batch",
    revision: "revision-2",
    results: [
      sendWith("send-failed", "failure", "1"),
      sendWith("send-unknown", "unknown", "2"),
      sendWith("send-delivered", "success", "3"),
      createdLaunch,
    ],
  };
  const client: ReviewClient = {
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2", "changeFeed"]) }),
    page: vi.fn(async () => pageOf([])),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(),
    head: vi.fn(async () => "head"),
    changes: vi
      .fn<ReviewClient["changes"]>()
      .mockResolvedValueOnce(batch)
      .mockImplementation(
        (_cursor, signal) =>
          new Promise<never>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
          ),
      ),
  };
  const controller = createReviewController(client);
  const feed = controller.watchResults();
  try {
    await waitFor(() => expect(controller.getSnapshot().results).toHaveLength(1));
    expect(controller.getSnapshot().results.map((item) => item.record.id)).toEqual([
      createdLaunch.record.id,
    ]);
  } finally {
    controller.stopResults();
    await feed;
  }
});

it("discards retained non-launch results instead of announcing them as created threads", () => {
  const controller = createReviewController({
    capabilities: async () => ({ canDecide: true, features: new Set() }),
    page: vi.fn(),
    lookup: vi.fn(),
    lookupAccess: vi.fn(),
    mutate: vi.fn(),
    head: vi.fn(),
    changes: vi.fn(),
  });
  controller.setAttentionPersistence({
    read: () => ({
      cursor: "retained",
      results: [sendWith("retained-send", "failure", "4"), createdLaunch],
    }),
    write: vi.fn(),
  });
  expect(controller.getSnapshot().results.map((item) => item.record.id)).toEqual([
    createdLaunch.record.id,
  ]);
});

it("places each request in exactly the tab the receiver lists it under", () => {
  const withStatus = (status: Item["record"]["status"], patch: Partial<Item> = {}): Item => ({
    ...hold,
    record: { ...hold.record, status },
    ...patch,
  });
  expect(itemHomeView(withStatus("held"))).toBe("current");
  expect(itemHomeView(withStatus("held", { blocked: true }))).toBe("blocked");
  for (const status of ["evaluating", "passed", "approved", "dispatching"] as const)
    expect(itemHomeView(withStatus(status))).toBe("inflight");
  for (const status of ["denied", "cancelled"] as const)
    expect(itemHomeView(withStatus(status))).toBe("done");
  expect(itemHomeView(unknownLaunch)).toBe("unresolved");
  expect(itemHomeView(createdLaunch)).toBe("done");
  expect(itemHomeView({ ...hold, record: { ...hold.record, status: "dispatched" } })).toBe(
    "unresolved",
  );
  expect(itemHomeView(sendWith("a", "unknown", "5"))).toBe("unresolved");
  expect(itemHomeView(sendWith("b", "failure", "6"))).toBe("done");
  expect(itemHomeView(sendWith("c", "success", "7"))).toBe("done");
  // An older receiver reports no dispatch result, so the tab cannot be derived honestly.
  expect(itemHomeView({ ...sendWith("d", "success", "8"), dispatchResult: null })).toBeNull();
  expect(isLaunchResultItem(sendWith("e", "success", "9"))).toBe(false);
  expect(isLaunchResultItem(createdLaunch)).toBe(true);
  expect(isLaunchResultItem(hold)).toBe(true);
});

it("keeps pinned order but shows the latest value of every row still present", () => {
  const key = (row: { id: string }) => row.id;
  const pinned = [
    { id: "a", label: "Awaiting confirmation" },
    { id: "b", label: "Dispatched" },
    { id: "gone", label: "Last seen" },
  ];
  const live = [
    { id: "new", label: "Inserted while hovered" },
    { id: "b", label: "Message not delivered" },
    { id: "a", label: "Message delivered" },
  ];
  expect(refreshPinnedRows(pinned, live, key)).toEqual([
    { id: "a", label: "Message delivered" },
    { id: "b", label: "Message not delivered" },
    { id: "gone", label: "Last seen" },
  ]);
});

it("tracks resolved non-launch outcomes across mutate and change batches without entering the thread-created feed", async () => {
  const sendHold: Item = {
    ...hold,
    record: {
      ...hold.record,
      id: "send-held-1",
      bindingDigest: "5".repeat(64),
      envelope: { ...hold.record.envelope, operation: "t3_thread_send" },
    },
  };
  const sendKey = bindingKey(sendHold.record);
  const approved: Item = {
    ...sendHold,
    record: { ...sendHold.record, status: "approved", updatedAt: "2026-11-19T16:01:00.000Z" },
    outcome: "awaiting",
  };
  const delivered: Item = {
    ...approved,
    record: { ...approved.record, status: "dispatched", updatedAt: "2026-11-19T16:02:00.000Z" },
    outcome: "succeeded",
    dispatchResult: {
      outcome: "success",
      reasonCode: "dispatched",
      errorCode: null,
      message: null,
    },
  };
  const staleAwaiting: Item = {
    ...approved,
    record: { ...delivered.record },
    outcome: "awaiting",
    dispatchResult: null,
  };
  let deliverBatch!: (batch: ChangeBatch) => void;
  const client: ReviewClient = {
    capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2", "changeFeed"]) }),
    page: vi.fn(async () => pageOf([])),
    lookup: vi.fn(async () => sendHold),
    lookupAccess: vi.fn(),
    mutate: vi.fn(async () => ({ item: approved })),
    head: vi.fn(async () => "head"),
    changes: vi.fn(
      (_cursor, signal) =>
        new Promise<ChangeBatch>((resolve, reject) => {
          deliverBatch = resolve;
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    ),
  };
  const controller = createReviewController(client);
  vi.mocked(client.page).mockResolvedValueOnce(pageOf([sendHold]));
  await controller.load();
  await controller.lookup(sendHold.record.id, sendHold.record.bindingDigest);
  await controller.mutate({
    action: "decide",
    input: {
      id: sendHold.record.id,
      bindingDigest: sendHold.record.bindingDigest,
      decision: "approve",
    },
  });
  expect(controller.getSnapshot().incoming).toEqual([]);
  expect(controller.getSnapshot().resolvedItems[sendKey]).toEqual(approved);
  expect(controller.getSnapshot().selectedItem).toEqual(approved);

  const feed = controller.watchResults();
  try {
    await waitFor(() => expect(client.changes).toHaveBeenCalledTimes(1));
    deliverBatch({ cursor: "after-delivered", revision: "rev-2", results: [delivered] });
    await waitFor(() =>
      expect(controller.getSnapshot().resolvedItems[sendKey]?.outcome).toBe("succeeded"),
    );
    expect(controller.getSnapshot().selectedItem).toEqual(delivered);
    expect(controller.getSnapshot().results).toEqual([]);

    // A stale awaiting snapshot at the same updatedAt never regresses a confirmed outcome.
    await waitFor(() => expect(client.changes).toHaveBeenCalledTimes(2));
    deliverBatch({ cursor: "after-stale", revision: "rev-3", results: [staleAwaiting] });
    await waitFor(() => expect(client.changes).toHaveBeenCalledTimes(3));
    expect(controller.getSnapshot().resolvedItems[sendKey]?.outcome).toBe("succeeded");
    expect(controller.getSnapshot().selectedItem?.outcome).toBe("succeeded");
  } finally {
    controller.stopResults();
    await feed;
  }

  controller.invalidateConnection();
  expect(controller.getSnapshot().resolvedItems).toEqual({});
});

it("reads screening for a receiver it cannot decide for, and drops it when a later read fails", async () => {
  const unused = vi.fn(async () => {
    throw new Error("Owner-only read");
  });
  const capabilities = vi.fn<ReviewClient["capabilities"]>(async () => ({
    canDecide: false,
    features: new Set(["reviewV2"]),
    screening: "off",
  }));
  const controller = createReviewController({
    capabilities,
    page: unused,
    lookup: unused,
    lookupAccess: unused,
    mutate: unused,
    head: unused,
    changes: unused,
  });
  await controller.load();
  expect(controller.getSnapshot().capabilities).toMatchObject({
    canDecide: false,
    screening: "off",
  });
  capabilities.mockRejectedValueOnce(new Error("connection lost"));
  await controller.load();
  expect(controller.getSnapshot().capabilities).toMatchObject({
    canDecide: false,
    screening: "unread",
  });
  controller.invalidateConnection();
  expect(controller.getSnapshot().capabilities).toBeNull();
  expect(unused).not.toHaveBeenCalled();
});

const heldItem = (id: string, createdAt = time): Item => ({
  ...hold,
  record: { ...hold.record, id, createdAt },
});
const untilAborted: ReviewClient["changes"] = (_after, signal) =>
  new Promise<never>((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
  );
const clientOf = (overrides: Partial<ReviewClient>): ReviewClient => ({
  capabilities: async () => ({ canDecide: true, features: new Set(["reviewV2", "changeFeed"]) }),
  page: async () => pageOf([]),
  lookup: async () => hold,
  lookupAccess: async () => {
    throw new Error("No access record");
  },
  mutate: vi.fn(async () => ({})),
  head: async () => "head",
  changes: untilAborted,
  ...overrides,
});

it.each([
  ["the first page cannot be read", 0, 0],
  ["an older page cannot be read", 1, 1],
  ["there are more pages than it reads", Infinity, 25],
])("says that clearing older requests was incomplete when %s", async (_name, readable, denied) => {
  let reads = 0;
  const client = clientOf({
    page: async (_view, cursor) => {
      if (reads++ === 0) return pageOf([]);
      const index = Number(cursor ?? 0);
      if (index >= readable) throw new Error("connection lost");
      return { ...pageOf([heldItem(`old-${index}`)]), nextCursor: String(index + 1) };
    },
  });
  const controller = createReviewController(client);
  await controller.load();
  const result = await controller.denyOlderThan(Date.parse(time) + 1);
  expect(result).toMatchObject({ matched: denied, succeeded: denied, incomplete: true });
  expect(client.mutate).toHaveBeenCalledTimes(denied);
});

it("reads the opened older pages again on every feed refresh instead of dropping them", async () => {
  let records = ["a", "b", "c", "d", "e", "f"].map((id) => heldItem(id));
  let revision = "revision-1";
  let policyRevision = "receiver-policy";
  let unreadable = "";
  const polls: PromiseWithResolvers<ChangeBatch>[] = [];
  const client = clientOf({
    page: async (_view, cursor) => {
      if (cursor && cursor === unreadable) throw new Error("connection lost");
      const start = Number(cursor ?? 0);
      const nextCursor = start + 2 < records.length ? String(start + 2) : null;
      const page = { ...pageOf(records.slice(start, start + 2)), nextCursor };
      return { ...page, revision, policyRevision };
    },
    changes: (after, signal) => {
      const poll = Promise.withResolvers<ChangeBatch>();
      polls.push(poll);
      return Promise.race([poll.promise, untilAborted(after, signal)]);
    },
  });
  const controller = createReviewController(client);
  await controller.load();
  const feed = controller.watchResults();
  const refresh = async () => {
    const count = polls.length;
    polls.at(-1)!.resolve({ cursor: "head", revision, results: [] });
    await waitFor(() => expect(polls).toHaveLength(count + 1));
    return controller.getSnapshot();
  };
  const listed = () => controller.getSnapshot().page!.records.map((entry) => entry.record.id);
  try {
    await waitFor(() => expect(polls).toHaveLength(1));
    await controller.load("current", true);
    expect(listed()).toEqual(["a", "b", "c", "d"]);

    // The evaluator settings and derived evidence change without a new history revision.
    policyRevision = "new-policy";
    records = records.map((entry) => ({ ...entry, canRecheck: true }));
    const state = await refresh();
    expect(listed()).toEqual(["a", "b", "c", "d"]);
    expect(state.page!.records.every((entry) => entry.canRecheck)).toBe(true);
    expect(state.policyRevision).toBe("new-policy");
    expect(state.page!.nextCursor).toBe("4");
    expect(state.incoming.map((entry) => entry.record.id)).toEqual(["a", "b"]);

    // A request decided on another device leaves the list.
    revision = "revision-2";
    records = records.filter((entry) => entry.record.id !== "c");
    await refresh();
    expect(listed()).toEqual(["a", "b", "d", "e"]);

    // Older requests that cannot be read again are not shown as current.
    unreadable = "2";
    await refresh();
    expect(listed()).toEqual(["a", "b"]);
    expect(controller.getSnapshot().page!.nextCursor).toBe("2");
  } finally {
    controller.stopResults();
    await feed;
  }
});

it.each(["the first head", "the held requests at start", "the held requests after a change"])(
  "keeps the result feed alive and says so while %s cannot be read",
  async (failing) => {
    let broken = failing === "the first head";
    let held = [heldItem("first")];
    let poll = Promise.withResolvers<ChangeBatch>();
    const unavailable = "Receiver result updates are unavailable.";
    const client = clientOf({
      head: async () => {
        if (broken) throw new Error("connection lost");
        return "head";
      },
      page: async (view) => {
        if (view === "current" && broken) throw new Error("connection lost");
        return pageOf(view === "current" ? held : []);
      },
      changes: vi.fn<ReviewClient["changes"]>((after, signal) =>
        Promise.race([poll.promise, untilAborted(after, signal)]),
      ),
    });
    const controller = createReviewController(client, { feedRetryBaseMs: 1, feedRetryMaxMs: 2 });
    await controller.load("done");
    if (failing === "the held requests at start") broken = true;
    const feed = controller.watchResults();
    const incoming = () => controller.getSnapshot().incoming.map((entry) => entry.record.id);
    try {
      if (failing === "the held requests after a change") {
        await waitFor(() => expect(client.changes).toHaveBeenCalledOnce());
        expect(incoming()).toEqual(["first"]);
        broken = true;
        const change = poll;
        poll = Promise.withResolvers();
        change.resolve({ cursor: "changed", revision: "revision-2", results: [] });
      }
      held = [heldItem("second")];
      await waitFor(() => expect(controller.getSnapshot().error).toContain(unavailable));
      const polls = vi.mocked(client.changes).mock.calls.length;
      broken = false;
      await waitFor(() => expect(client.changes).toHaveBeenCalledTimes(polls + 1));
      expect(incoming()).toEqual(["second"]);
      expect(controller.getSnapshot().error).toBeNull();
    } finally {
      controller.stopResults();
      await feed;
    }
  },
);
