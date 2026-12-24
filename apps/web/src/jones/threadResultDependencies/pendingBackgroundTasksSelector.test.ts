import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import { pendingBackgroundTasksSelector } from "./pendingBackgroundTasksSelector";

const task = { taskId: "result-wait", kind: "background_task", awaited: true } as const;
const unknown = { detailAppliedSequence: null, shellSnapshotSequence: null };

describe("pendingBackgroundTasksSelector", () => {
  const structure = makeThreadProjectionFixture();
  const shell = {
    id: structure.thread.id,
    status: "idle",
    pendingBackgroundTasks: [task],
  } as unknown as OrchestrationV2ThreadShell;

  it("adds the shell's dependency tasks, and none without a shell", () => {
    expect(pendingBackgroundTasksSelector(shell, unknown)(structure)).toEqual([task]);
    expect(pendingBackgroundTasksSelector(null, unknown)(structure)).toEqual([]);
  });

  it("keeps its identity until the shell or its freshness changes", () => {
    const select = pendingBackgroundTasksSelector(shell, unknown);
    expect(pendingBackgroundTasksSelector(shell, { ...unknown })).toBe(select);
    expect(
      pendingBackgroundTasksSelector(shell, { detailAppliedSequence: 5, shellSnapshotSequence: 5 }),
    ).not.toBe(select);
    expect(pendingBackgroundTasksSelector({ ...shell }, unknown)).not.toBe(select);
    expect(pendingBackgroundTasksSelector(null, unknown)).toBe(
      pendingBackgroundTasksSelector(null, unknown),
    );
  });
});
