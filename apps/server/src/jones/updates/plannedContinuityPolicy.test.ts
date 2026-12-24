import { expect, it } from "@effect/vitest";
import { MessageId, RunId, RuntimeRequestId, NodeId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";
import { workModeCommand } from "../workMode/Policy.ts";
import {
  canReleasePlannedQueue,
  captureThreadContinuity,
  changesPlannedControl,
  continuationRunIds,
} from "./plannedContinuityPolicy.ts";

function queuedFixture(): OrchestrationV2ThreadProjection {
  const projection = workModeFixture();
  const run = {
    ...projection.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    queuePosition: 1,
    userMessageId: MessageId.make("queued-message"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  return {
    ...projection,
    runs: [...projection.runs, run],
    messages: [
      ...projection.messages,
      {
        ...projection.messages[0]!,
        id: run.userMessageId,
        runId: run.id,
        text: "Captured queued work",
      },
    ],
  };
}
const capture = (projection: OrchestrationV2ThreadProjection) =>
  captureThreadContinuity({
    projection,
    explicitContinuation: true,
    workModeEnabled: false,
    liveWorkOwner: false,
    nowMs: 0,
    receiptRowId: 1,
    receiptCommandId: "capture-anchor",
  });

it("only releases the unchanged queue after its root or exact continuation succeeds", () => {
  const projection = queuedFixture();
  const snapshot = capture(projection)!;
  expect(snapshot.queue).not.toBeNull();
  const held = {
    ...projection,
    runs: projection.runs.map((run) =>
      run.status === "queued" ? { ...run, queueHeld: true } : run,
    ),
  };
  expect(canReleasePlannedQueue(snapshot, held)).toBe(true);
  const root = projection.runs[0]!;
  for (const status of ["running", "waiting", "failed", "cancelled", "interrupted"] as const)
    expect(
      canReleasePlannedQueue(snapshot, { ...held, runs: [{ ...root, status }, held.runs[1]!] }),
    ).toBe(false);
  const continued = {
    ...root,
    id: RunId.make("continued-root"),
    ordinal: 3,
    restartContinuationOfRunId: root.id,
    completedAt: DateTime.makeUnsafe(1),
  };
  const recovered = {
    ...held,
    runs: [{ ...root, status: "cancelled" as const }, held.runs[1]!, continued],
  };
  expect(canReleasePlannedQueue(snapshot, recovered)).toBe(true);
  expect(
    canReleasePlannedQueue(snapshot, {
      ...recovered,
      runs: [
        ...recovered.runs,
        {
          ...continued,
          id: RunId.make("unrelated"),
          ordinal: 4,
          restartContinuationOfRunId: undefined,
        },
      ],
    }),
  ).toBe(false);
  expect(
    canReleasePlannedQueue(snapshot, {
      ...held,
      messages: held.messages.map((message) =>
        message.id === held.runs[1]!.userMessageId
          ? { ...message, text: "Edited after capture" }
          : message,
      ),
    }),
  ).toBe(false);
  expect(
    canReleasePlannedQueue(snapshot, {
      ...held,
      thread: { ...held.thread, branch: "different-branch" },
    }),
  ).toBe(false);
});

it("preserves preexisting holds and recognizes later Stop or hold even without new run events", () => {
  const projection = queuedFixture();
  expect(
    capture({ ...projection, runs: projection.runs.map((run) => ({ ...run, queueHeld: true })) }),
  ).toBeUndefined();
  const snapshot = capture(projection)!;
  const ids = continuationRunIds(snapshot, projection);
  for (const command_type of [
    "queue.hold",
    "run.interrupt",
    "thread.runtime.stop",
    "thread.metadata.update",
    "message.dispatch",
  ])
    expect(
      changesPlannedControl({ command_id: "later-user-command", command_type }, snapshot, ids),
    ).toBe(true);
  expect(
    changesPlannedControl({ command_id: "visit", command_type: "thread.visit" }, snapshot, ids),
  ).toBe(false);
  expect(
    changesPlannedControl(
      {
        command_id: `command:restart-continuation:${snapshot.sourceRunId}`,
        command_type: "message.dispatch",
      },
      snapshot,
      ids,
    ),
  ).toBe(false);
});

it("does not capture roots paused for approval or user input", () => {
  const projection = queuedFixture();
  for (const kind of ["permission", "user_input"] as const) {
    const request = {
      id: RuntimeRequestId.make("pending-request"),
      nodeId: NodeId.make("pending-node"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: DateTime.makeUnsafe(0),
      resolvedAt: null,
    };
    expect(capture({ ...projection, runtimeRequests: [request] })).toBeUndefined();
  }
});

it("recognizes only the exact internal recovery receipt for the captured thread and acceptance time", () => {
  const projection = queuedFixture();
  const snapshot = capture(projection)!;
  const ids = continuationRunIds(snapshot, projection);
  const accepted_at = "2026-10-10T10:00:00.000Z";
  for (const [command_type, trigger, foreignType] of [
    ["provider-runtime.reconcile", "startup", "provider-runtime.reconcile-orphaned-records"],
    ["provider-runtime.reconcile", "shutdown", "provider-runtime.reconcile-orphaned-records"],
    [
      "provider-runtime.reconcile-orphaned-records",
      "orphaned-records",
      "provider-runtime.reconcile",
    ],
  ] as const) {
    const receipt = {
      command_type,
      command_id: `command:runtime-reconcile:${trigger}:${snapshot.threadId}:${accepted_at}`,
      accepted_at,
    };
    expect(changesPlannedControl(receipt, snapshot, ids)).toBe(false);
    for (const patch of [
      { command_type: "thread.stop" },
      { command_type: foreignType },
      { command_id: receipt.command_id.replace(snapshot.threadId, "other-thread") },
      { command_id: `${receipt.command_id}:extra` },
      { command_id: receipt.command_id.replace(trigger, "unknown") },
      { accepted_at: "2026-10-10T10:00:01.000Z" },
      { accepted_at: "invalid" },
      { accepted_at: undefined },
    ])
      expect(changesPlannedControl({ ...receipt, ...patch }, snapshot, ids)).toBe(true);
  }
});

it("allows successful checkpoint receipts only for the captured continuation chain", () => {
  const projection = queuedFixture();
  const snapshot = capture(projection)!;
  const ids = continuationRunIds(snapshot, projection);
  const receipt = {
    command_type: "checkpoint.capture",
    command_id: `command:effect:checkpoint.capture:${snapshot.sourceRunId}`,
  };
  expect(changesPlannedControl(receipt, snapshot, ids)).toBe(false);
  expect(
    changesPlannedControl({ ...receipt, command_id: `${receipt.command_id}:other` }, snapshot, ids),
  ).toBe(true);
  expect(changesPlannedControl({ ...receipt, command_type: "thread.stop" }, snapshot, ids)).toBe(
    true,
  );
});

it("does not mistake a Stop reusing the planned Work command ID for a Work dispatch", () => {
  const projection = workModeFixture();
  const snapshot = captureThreadContinuity({
    projection,
    explicitContinuation: true,
    workModeEnabled: true,
    liveWorkOwner: true,
    nowMs: 0,
    receiptRowId: 0,
    receiptCommandId: "",
  })!;
  const command = workModeCommand({
    threadId: snapshot.threadId,
    generation: snapshot.workGeneration!,
  });
  const receipt = { command_id: command.commandId, command_type: command.type };
  const ids = continuationRunIds(snapshot, projection);
  expect(changesPlannedControl(receipt, snapshot, ids)).toBe(false);
  expect(changesPlannedControl({ ...receipt, command_type: "thread.stop" }, snapshot, ids)).toBe(
    true,
  );
});

it("ignores a recovery-cancelled provider wake without ignoring a user Stop or hold", () => {
  const projection = queuedFixture();
  const root = projection.runs[0]!;
  const wake = {
    ...root,
    id: RunId.make("never-started-provider-wake"),
    ordinal: 3,
    status: "cancelled" as const,
    requestedAt: DateTime.makeUnsafe(1),
    startedAt: null,
    completedAt: DateTime.makeUnsafe(2),
  };
  const recovered = { ...projection, runs: [...projection.runs, wake] };
  const snapshot = capture(recovered)!;
  expect(snapshot.sourceRunId).toBe(root.id);
  expect(canReleasePlannedQueue(snapshot, recovered)).toBe(true);
  for (const command_type of ["run.interrupt", "thread.runtime.stop", "queue.hold"])
    expect(
      changesPlannedControl(
        { command_id: "explicit-user-control", command_type },
        snapshot,
        continuationRunIds(snapshot, recovered),
      ),
    ).toBe(true);
  for (const status of ["interrupted", "failed"] as const) {
    const stopped = { ...projection, runs: [...projection.runs, { ...wake, status }] };
    expect(capture(stopped)).toBeUndefined();
    expect(canReleasePlannedQueue(snapshot, stopped)).toBe(false);
  }
  expect(
    capture({
      ...recovered,
      runs: recovered.runs.map((run) =>
        run.status === "queued" ? { ...run, queueHeld: true } : run,
      ),
    }),
  ).toBeUndefined();
});
