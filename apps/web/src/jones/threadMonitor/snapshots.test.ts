import {
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  DESKTOP_THREAD_MONITOR_PROTOCOL,
  THREAD_MONITOR_LIMITS,
  threadMonitorFrameByteLength,
  type ThreadMonitorViewChunk,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { testEnvironment, testRow } from "./fixtures.test-support";
import { monitorSnapshot } from "./snapshots";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { projectMonitorDetail } from "./detail";

const metadata = {
  publisherGeneration: "generation",
  revision: 12,
  counts: { needsYou: 2, working: 3, waiting: 900, done: 4 },
};

function chunk(
  environments: ThreadMonitorViewChunk["environments"],
  upserts: ThreadMonitorViewChunk["upserts"],
  chunkIndex = 0,
  chunkCount = 1,
): ThreadMonitorViewChunk {
  return {
    ...metadata,
    type: "view",
    snapshotId: "generation:12",
    replace: true,
    environments,
    upserts,
    removed: [],
    chunkIndex,
    chunkCount,
    complete: chunkIndex === chunkCount - 1,
  };
}

describe("monitorSnapshot", () => {
  it("publishes a complete replacement even when both lists are empty", () => {
    expect(monitorSnapshot({ ...metadata, environments: [], rows: [] })).toEqual([chunk([], [])]);
  });

  it("packs environments before rows and applies the two count limits independently", () => {
    const environments = Array.from({ length: 65 }, (_, i) => ({
      ...testEnvironment,
      environmentId: EnvironmentId.make(String(i)),
    }));
    const rows = Array.from({ length: 130 }, (_, i) =>
      testRow({ threadId: ThreadId.make(String(i)) }),
    );
    expect(monitorSnapshot({ ...metadata, environments, rows })).toEqual([
      chunk(environments.slice(0, 64), [], 0, 4),
      chunk(environments.slice(64), rows.slice(0, 64), 1, 4),
      chunk([], rows.slice(64, 128), 2, 4),
      chunk([], rows.slice(128), 3, 4),
    ]);
  });

  it("matches whole-frame JSON sizing at the byte limit and one byte over", () => {
    const other = {
      ...testEnvironment,
      environmentId: EnvironmentId.make("other"),
      label: "東京\n",
    };
    const first = testRow({ title: '🧵 "quoted" \\ \u0000' });
    const last = testRow({ threadId: ThreadId.make("last") });
    const bytes = threadMonitorFrameByteLength({
      schemaVersion: DESKTOP_THREAD_MONITOR_PROTOCOL,
      payload: {
        ...chunk([testEnvironment, other], [first, last]),
        chunkIndex: 999999,
        chunkCount: 999999,
        complete: false,
      },
    });
    const padding = "x".repeat(THREAD_MONITOR_LIMITS.frameBytes - bytes);
    const environments = [
      testEnvironment,
      { ...other, environmentId: EnvironmentId.make(other.environmentId + padding) },
    ];
    const input = { ...metadata, environments, rows: [first, last] };
    expect(monitorSnapshot(input)).toEqual([chunk(environments, input.rows)]);

    const larger = { ...last, title: last.title + "x" };
    expect(monitorSnapshot({ ...input, rows: [first, larger] })).toEqual([
      chunk(environments, [first], 0, 2),
      chunk([], [larger], 1, 2),
    ]);
  });

  it("keeps the original split around an oversized first entry", () => {
    const large = {
      ...testEnvironment,
      environmentId: EnvironmentId.make("x".repeat(THREAD_MONITOR_LIMITS.frameBytes)),
    };
    const environments = [large, testEnvironment];
    expect(monitorSnapshot({ ...metadata, environments, rows: [] })).toEqual([
      chunk([], [], 0, 3),
      chunk([large], [], 1, 3),
      chunk([testEnvironment], [], 2, 3),
    ]);
  });

  it("reads each environment and row only once when sizing a full chunk", () => {
    let labels = 0;
    let titles = 0;
    const environments = Array.from({ length: 64 }, () => ({
      ...testEnvironment,
      get label() {
        labels++;
        return testEnvironment.label;
      },
    }));
    const rows = Array.from({ length: 64 }, () => ({
      ...testRow(),
      get title() {
        titles++;
        return "Thread";
      },
    }));
    const frames = monitorSnapshot({ ...metadata, environments, rows });
    expect(frames).toHaveLength(1);
    expect(labels).toBe(environments.length);
    expect(titles).toBe(rows.length);
  });
});

it("directs child attention to the parent where approval controls or the question link can be reached", () => {
  const projection = makeThreadProjectionFixture();
  const detail = projectMonitorDetail({
    selection: {
      publisherGeneration: testEnvironment.publisherGeneration,
      environmentId: testEnvironment.environmentId,
      environmentEpoch: testEnvironment.environmentEpoch,
      threadId: projection.thread.id,
      selectionId: "selection",
    },
    revision: 1,
    projection,
    unavailableReason: null,
    planUnavailableReason: null,
    childAttention: true,
  });
  expect(detail.unavailableReason).toBe(
    "A child thread needs attention. Open this thread to answer its approval or reach its question.",
  );
  expect(detail.threadId).toBe(projection.thread.id);
  expect(detail.request).toBeNull();
});

it("preserves a current connection failure ahead of child-attention guidance", () => {
  const projection = makeThreadProjectionFixture();
  const detail = projectMonitorDetail({
    selection: {
      publisherGeneration: testEnvironment.publisherGeneration,
      environmentId: testEnvironment.environmentId,
      environmentEpoch: testEnvironment.environmentEpoch,
      threadId: projection.thread.id,
      selectionId: "selection",
    },
    revision: 1,
    projection,
    unavailableReason: "Waiting for current detail",
    planUnavailableReason: null,
    childAttention: true,
  });
  expect(detail.unavailableReason).toBe("Waiting for current detail");
});

it("shows a queued prompt after the answer it waited for, on resume as on a fresh page", () => {
  const page = makeThreadProjectionFixture();
  const createdAt = page.thread.createdAt;
  const threadId = page.thread.id;
  const message = (id: string, role: "user" | "assistant"): OrchestrationV2ConversationMessage => ({
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    role,
    text: id,
    attachments: [],
    streaming: false,
    createdAt,
    updatedAt: createdAt,
  });
  const arrive = (entry: OrchestrationV2ConversationMessage, ordinal: number) => {
    const item = {
      id: TurnItemId.make(`item-${entry.id}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: createdAt,
      completedAt: createdAt,
      updatedAt: createdAt,
      messageId: entry.id,
      text: entry.text,
    };
    return [
      {
        id: EventId.make(`message-${entry.id}`),
        type: "message.updated",
        threadId,
        occurredAt: createdAt,
        payload: entry,
      },
      {
        id: EventId.make(`item-${entry.id}`),
        type: "turn-item.updated",
        threadId,
        occurredAt: createdAt,
        payload:
          entry.role === "assistant"
            ? { ...item, type: "assistant_message", streaming: false }
            : {
                ...item,
                type: "user_message",
                createdBy: "user",
                creationSource: "web",
                inputIntent: "turn_start",
                attachments: [],
              },
      },
    ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
  };
  const prompt = message("prompt", "user");
  const queued = message("queued", "user");
  const answer = message("answer", "assistant");
  const resumed = [...arrive(prompt, 1), ...arrive(queued, 3), ...arrive(answer, 2)].reduce(
    (projection, event) => applyOrchestrationV2ProjectionEvent(projection, event)!,
    page,
  );
  const entries = (projection: typeof page) =>
    projectMonitorDetail({
      selection: {
        publisherGeneration: testEnvironment.publisherGeneration,
        environmentId: testEnvironment.environmentId,
        environmentEpoch: testEnvironment.environmentEpoch,
        threadId,
        selectionId: "selection",
      },
      revision: 1,
      projection,
      unavailableReason: null,
      planUnavailableReason: null,
      childAttention: false,
    }).entries.map(({ id }) => String(id));
  expect(resumed.messages.map(({ id }) => String(id))).toEqual(["prompt", "queued", "answer"]);
  expect(entries(resumed)).toEqual(["prompt", "answer", "queued"]);
  // The server sorts a page's messages by turn item.
  expect(entries({ ...resumed, messages: [prompt, answer, queued] })).toEqual(entries(resumed));

  // A prompt that is still queued has no turn item until it is dispatched.
  const second = message("second", "user");
  const waiting = [...arrive(prompt, 1), arrive(second, 3)[0]!, ...arrive(answer, 2)].reduce(
    (projection, event) => applyOrchestrationV2ProjectionEvent(projection, event)!,
    page,
  );
  expect(waiting.messages.map(({ id }) => String(id))).toEqual(["prompt", "second", "answer"]);
  expect(waiting.turnItems).toHaveLength(2);
  expect(entries(waiting)).toEqual(["prompt", "answer", "second"]);

  // Prompts without an item go by creation time, then ID, whatever order they arrived in.
  const at = (id: string, seconds: number) => ({
    ...message(id, "user"),
    createdAt: DateTime.add(createdAt, { seconds }),
  });
  const queue = [at("later", 2), at("b", 1), at("a", 1)];
  expect(entries({ ...waiting, messages: [...queue, prompt, answer] })).toEqual([
    "prompt",
    "answer",
    "a",
    "b",
    "later",
  ]);

  // A queued prompt can be older than every loaded message when a long turn fills the window.
  const queuedRun = { userMessageId: queued.id, status: "queued" } as (typeof page.runs)[number];
  const early = { ...queued, createdAt: DateTime.add(createdAt, { seconds: -60 }) };
  expect(entries({ ...waiting, runs: [queuedRun], messages: [early, prompt, answer] })).toEqual([
    "prompt",
    "answer",
    "queued",
  ]);

  // A bounded page keeps a few messages from before its window, without their items.
  const old = at("old", -60);
  expect(entries({ ...waiting, messages: [old, prompt, second, answer] })).toEqual([
    "old",
    "prompt",
    "answer",
    "second",
  ]);
});
