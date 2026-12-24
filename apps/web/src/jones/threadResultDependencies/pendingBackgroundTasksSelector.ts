import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

import { deriveThreadPendingBackgroundTasks } from "../../components/ChatView.logic";

interface Freshness {
  readonly detailAppliedSequence: number | null;
  readonly shellSnapshotSequence: number | null;
}

type Select = (
  structure: ThreadStructure | null,
) => ReturnType<typeof deriveThreadPendingBackgroundTasks>;

const selectWithoutShell: Select = (structure) => deriveThreadPendingBackgroundTasks(structure);
const latestByShell = new WeakMap<
  OrchestrationV2ThreadShell,
  Freshness & { readonly select: Select }
>();

/**
 * The thread's background work with its dependency tasks. One selector per shell and freshness, so
 * their identity decides when the value is read again.
 */
export function pendingBackgroundTasksSelector(
  shell: OrchestrationV2ThreadShell | null,
  freshness: Freshness,
): Select {
  if (shell === null) return selectWithoutShell;
  const latest = latestByShell.get(shell);
  if (
    latest !== undefined &&
    latest.detailAppliedSequence === freshness.detailAppliedSequence &&
    latest.shellSnapshotSequence === freshness.shellSnapshotSequence
  ) {
    return latest.select;
  }
  const { detailAppliedSequence, shellSnapshotSequence } = freshness;
  const select: Select = (structure) =>
    deriveThreadPendingBackgroundTasks(structure, shell, {
      detailAppliedSequence,
      shellSnapshotSequence,
    });
  latestByShell.set(shell, { detailAppliedSequence, shellSnapshotSequence, select });
  return select;
}
