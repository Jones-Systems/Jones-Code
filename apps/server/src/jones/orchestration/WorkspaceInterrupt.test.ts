import { assert, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type {
  ProjectionRecordField,
  ProjectionRecords,
} from "../../orchestration-v2/ProjectionStore.ts";
import { restartStopRequested } from "../../orchestration-v2/RestartContinuation.ts";
import { WORKSPACE_CHANGED_REASON } from "./WorkspaceInterrupt.ts";

const parentId = ThreadId.make("thread:parent");
const childId = ThreadId.make("thread:child");
const taskId = NodeId.make("task:child");
const parentRunId = RunId.make("run:parent");

/** A server restart cut a child's run short; its parent's run holds the given interrupt. */
const parentStopped = (request: Partial<OrchestrationV2TurnItem>) =>
  restartStopRequested(
    <K extends ProjectionRecordField>(threadId: ThreadId) =>
      Effect.succeed({
        turnItems:
          threadId === parentId
            ? [
                {
                  type: "run_interrupt_request",
                  status: "completed",
                  runId: parentRunId,
                  ...request,
                },
              ]
            : [],
        subagents: [{ id: taskId, runId: parentRunId, result: null, status: "running" }],
      } as unknown as ProjectionRecords<K>),
    {
      id: childId,
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
    },
    { id: RunId.make("run:child") },
  );

it.effect("a child still resumes after a restart when its parent only attached a worktree", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* parentStopped({ message: WORKSPACE_CHANGED_REASON }));
    assert.isTrue(yield* parentStopped({ message: "Stopped by user." }));
    assert.isTrue(
      yield* parentStopped({
        message: WORKSPACE_CHANGED_REASON,
        stoppedBy: { threadId: ThreadId.make("thread:other"), title: "Other" },
      } as Partial<OrchestrationV2TurnItem>),
    );
  }),
);
