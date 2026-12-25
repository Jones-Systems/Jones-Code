import { presentThreadShell, applyShellStreamEvent } from "@t3tools/client-runtime/state/shell";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { describe, expect, it } from "vite-plus/test";
import { resolveThreadListStatus } from "../../features/threads/threadList";
import { makeRawThreadShell } from "../../test-fixtures";

const environmentId = EnvironmentId.make("synthetic-result-dependencies");
const task = {
  taskId: "jones-dependency:answer",
  kind: "monitor",
  awaited: true,
  description: "VPS review ended its turn without answering: release readiness",
} as const;
const terminal = makeRawThreadShell({
  status: "completed",
  latestRunId: RunId.make("completed"),
  pendingBackgroundTasks: [task],
});

describe("mobile result dependency presentation", () => {
  it("presents an ordinary shell-only subagent with the same child link and Waiting state", () => {
    const child = {
      taskId: "turn-item:delegated-task:outside-window",
      kind: "subagent" as const,
      childThreadId: ThreadId.make("child"),
      description: "Review release readiness",
    };
    const thread = presentThreadShell(environmentId, {
      ...terminal,
      pendingBackgroundTasks: [child],
    });
    expect(resolveThreadListStatus(thread)).toBe("waiting");
    expect(presentPendingBackgroundWork(thread.pendingBackgroundTasks)).toMatchObject({
      waiting: true,
      items: [
        { taskId: child.taskId, label: child.description, childThreadId: child.childThreadId },
      ],
    });
  });

  it("says a task sent to another computer still waits to be matched there", () => {
    const unmatched = {
      taskId: "task:unmatched",
      kind: "subagent" as const,
      description: "Run the full suite",
      awaitingRemoteMatch: true as const,
    };
    const note = "Waiting to be matched with another computer";
    expect(presentPendingBackgroundWork([unmatched])).toMatchObject({
      title: "Waiting · Run the full suite",
      note,
    });
    // With other work running, the line names all of it and only this row keeps the note.
    expect(presentPendingBackgroundWork([unmatched, task])).toMatchObject({
      note: null,
      items: [{ note }, { note: null }],
    });
  });

  it("shows Waiting after foreground completion with who and why in the background sheet", () => {
    const thread = presentThreadShell(environmentId, terminal);
    expect(resolveThreadListStatus(thread)).toBe("waiting");
    expect(presentPendingBackgroundWork(thread.pendingBackgroundTasks)).toMatchObject({
      waiting: true,
      items: [{ taskId: task.taskId, label: task.description, kind: "monitor" }],
    });
  });

  it.each([
    ["user_input", "input"],
    ["command", "approval"],
  ] as const)("prioritizes the waiter's own %s request over the dependency", (kind, status) => {
    const thread = presentThreadShell(environmentId, {
      ...terminal,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("own-request"),
        kind,
        createdAt: terminal.updatedAt,
      },
    });
    expect(resolveThreadListStatus(thread)).toBe(status);
  });

  it("keeps active foreground work Working through the shared roster gate", () => {
    const active = { id: RunId.make("active"), ordinal: 2, status: "running" as const };
    const tasks = derivePendingBackgroundWork({
      latestRun: active,
      runs: [active],
      providerThreads: [],
      turnItems: [],
      dependencies: [task],
    });
    const thread = presentThreadShell(environmentId, {
      ...terminal,
      status: "running",
      activeRunId: active.id,
      activityRunStatus: "running",
      pendingBackgroundTasks: tasks,
    });
    expect(tasks).toEqual([]);
    expect(resolveThreadListStatus(thread)).toBe("working");
  });

  it("clears the list and sheet when an answer or release refreshes the shell without an event", () => {
    const snapshot: OrchestrationV2ShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 7,
      projects: [],
      threads: [terminal],
      archivedThreads: [],
    };
    const refreshed = applyShellStreamEvent(snapshot, {
      kind: "thread.refreshed",
      sequence: 7,
      location: "active",
      thread: { ...terminal, pendingBackgroundTasks: [] },
    });
    const source = refreshed.threads[0];
    if (source === undefined) throw new Error("The refreshed thread must remain visible");
    const thread = presentThreadShell(environmentId, source);
    expect(refreshed.snapshotSequence).toBe(7);
    expect(resolveThreadListStatus(thread)).toBe("ready");
    expect(presentPendingBackgroundWork(thread.pendingBackgroundTasks)).toBeNull();
  });
});
