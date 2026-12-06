import type { ContextMenuItem } from "@t3tools/contracts";
import { msg } from "gt-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  openPersonalWorkstreams,
  personalThreadKey,
  visiblePersonalWorkstreamId,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { ThreadActionMenuId } from "../../components/threadActionMenu.logic";
import { toastManager } from "../../components/ui/toast";
import { m } from "../../i18n/messages";
import { showPersonalAssignment, showPersonalFailure } from "./personalNotifications";
import { resolveWorkstreamMenuIconImages } from "./workstreamNameIconMenuImages";
import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";

import type { PlacementWrite } from "./personalPlacementOperation";

export function resolvePersonalWorkstreamMenuIcons(
  state: PersonalWorkstreamsState,
  projects: readonly WorkstreamNameIconProject[],
): Promise<ReadonlyMap<string, string>> {
  return resolveWorkstreamMenuIconImages(openPersonalWorkstreams(state), projects);
}

type AssignableThread = PersonalThreadRef & Partial<Pick<EnvironmentThreadShell, "pinnedAt">>;

export async function assignPersonalThreads<T extends AssignableThread>(input: {
  controller: PersonalWorkstreamsController;
  threads: readonly T[];
  id: string | null;
  canOperate: () => boolean;
  alreadyAssigned?: (thread: T) => boolean;
  afterAssign?: (thread: T) => Promise<boolean>;
  write?: PlacementWrite;
}): Promise<boolean> {
  const { controller, threads, id, canOperate, alreadyAssigned, afterAssign } = input;
  const write = input.write ?? ((operation) => operation());
  let completed = 0;
  for (const thread of threads) {
    if (!canOperate() || !controller.canAssign(thread)) break;
    try {
      if (!alreadyAssigned?.(thread)) {
        const result = await write(() => controller.assign(thread, id));
        if (result === undefined) return false;
        if (!result.ok) {
          showPersonalFailure(result.failure);
          continue;
        }
      }
      const confirmed = afterAssign ? await write(() => afterAssign(thread)) : true;
      if (confirmed === undefined) return false;
      if (confirmed) completed++;
    } catch {
      showPersonalFailure({
        action: id === null ? "unassign" : "assign",
        reason: "unconfirmed",
        environmentId: thread.environmentId,
        dedupeKey: `assign:${personalThreadKey(thread)}:unconfirmed`,
      });
    }
  }
  if (completed !== threads.length) {
    toastManager.add({
      type: "error",
      title: m(msg("Completed {completed} of {count} thread moves"), {
        completed,
        count: threads.length,
      }),
      description: m(msg("Check the Workstream and try again for any remaining threads.")),
    });
  }
  return completed === threads.length;
}

export async function assignPersonalThread(
  controller: PersonalWorkstreamsController,
  thread: AssignableThread,
  id: string | null,
  name: string | null,
): Promise<boolean> {
  try {
    const result = await controller.assign(thread, id);
    if (!result.ok) showPersonalFailure(result.failure);
    else showPersonalAssignment(name, thread.pinnedAt != null);
    return result.ok;
  } catch {
    showPersonalFailure({
      action: id === null ? "unassign" : "assign",
      reason: "failed",
      environmentId: thread.environmentId,
      dedupeKey: `assign:${personalThreadKey(thread)}:failed`,
    });
    return false;
  }
}

export function personalThreadAssignmentMenu(input: {
  controller: PersonalWorkstreamsController;
  state: PersonalWorkstreamsState;
  thread: AssignableThread;
  additionalThreads?: readonly AssignableThread[];
  canOperate: () => boolean;
  openPicker: () => void;
  iconImages?: ReadonlyMap<string, string>;
}) {
  const { controller, state, thread, canOperate, openPicker, iconImages } = input;
  const threads = [thread, ...(input.additionalThreads ?? [])];
  const canAssign = () => canOperate() && threads.every((item) => controller.canAssign(item));
  const disabled = !canAssign();
  const workstreams = openPersonalWorkstreams(state);
  const visibleIds = threads.map((item) => visiblePersonalWorkstreamId(state, item));
  const savedIds = threads.map(
    (item) => state.assignmentsByThreadKey.get(personalThreadKey(item))?.workstreamId,
  );
  const assign = (id: string | null, name: string | null) => {
    if (threads.length > 1) void assignPersonalThreads({ controller, threads, id, canOperate });
    else void assignPersonalThread(controller, thread, id, name);
  };
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    {
      id: "assign-workstream:picker",
      label: "Search or create Workstream…",
      disabled,
    },
    ...workstreams.map((item) => {
      const iconImage = iconImages?.get(item.id);
      return {
        id: `assign-workstream:group:${item.id}` as const,
        label: item.name,
        checked: visibleIds.every((id) => id === item.id),
        disabled,
        ...(iconImage === undefined ? {} : { iconImage }),
      };
    }),
    {
      id: "assign-workstream:remove",
      label:
        threads.length === 1 && visibleIds[0] === null && savedIds[0] != null
          ? "Remove saved Workstream"
          : "Unassigned",
      checked: savedIds.every((id) => id == null),
      disabled,
      separatorBefore: true,
    },
  ];
  return {
    items,
    onAction(action: string) {
      if (!canAssign()) return;
      // The controller serializes each thread's intents, including concurrent drag and menu choices.
      if (action === "assign-workstream:picker") openPicker();
      else if (action === "assign-workstream:remove") assign(null, null);
      else {
        const item = workstreams.find((entry) => action === `assign-workstream:group:${entry.id}`);
        if (item) assign(item.id, item.name);
      }
    },
  };
}
