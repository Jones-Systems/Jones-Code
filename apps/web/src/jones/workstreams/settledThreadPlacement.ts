import {
  personalThreadKey,
  visiblePersonalWorkstreamId,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { showPersonalPositionWaiting, showSettledRestoreFailure } from "./personalNotifications";
import { runPersonalPlacement } from "./personalPlacementOperation";
import { assignPersonalThreads } from "./personalThreadAssignmentMenu";

/**
 * Moves a settled thread to a Workstream and un-settles it. Assigning comes first: if it fails, the
 * thread is unchanged, and if only un-settling fails, the notice says what was saved.
 */
export async function restoreSettledThread(input: {
  readonly thread: EnvironmentThreadShell;
  readonly destinationId: string | null;
  readonly state: PersonalWorkstreamsState;
  readonly controller: PersonalWorkstreamsController;
  readonly canOperate: () => boolean;
  readonly unsettle: () => Promise<boolean>;
}): Promise<boolean> {
  const { thread, destinationId, controller, canOperate } = input;
  if (!canOperate() || !controller.canAssign(thread)) return false;
  const assigned = visiblePersonalWorkstreamId(input.state, thread) === destinationId;
  return runPersonalPlacement([thread], showPersonalPositionWaiting, (write) =>
    assignPersonalThreads({
      controller,
      threads: [thread],
      id: destinationId,
      canOperate,
      alreadyAssigned: () => assigned,
      afterAssign: async () => {
        if (await input.unsettle()) return true;
        showSettledRestoreFailure(personalThreadKey(thread), !assigned);
        return false;
      },
      write,
    }),
  );
}
