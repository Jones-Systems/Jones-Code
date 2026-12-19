import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { PersonalThreadRef } from "@t3tools/client-runtime/jones/workstreams/personal";
import { useState, type MouseEvent } from "react";

import { reportMarkdownActionFailure } from "../../components/chat/markdownActionFailure";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { ensureEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { personalWorkstreamsController as controller } from "../../state/workstreamsPersonal";
import { projectWorkstreamSnoozes } from "./personalSnooze";
import {
  personalThreadAssignmentMenu,
  resolvePersonalWorkstreamMenuIcons,
} from "./personalThreadAssignmentMenu";
import { useWorkstreamNameIconProjects } from "./workstreamNameIconMenuImages";
import { WorkstreamPicker } from "./WorkstreamPicker";

export function useLinkedThreadWorkstreamMenu(thread: PersonalThreadRef | null) {
  const [pickerThread, setPickerThread] = useState<PersonalThreadRef | null>(null);
  const nameIconProjects = useWorkstreamNameIconProjects();

  const onContextMenu = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || thread === null) return;
    const api = readLocalApi();
    const state = appAtomRegistry.get(controller.state);
    if (!api || !state.environments.some((entry) => entry.status !== "update_required")) return;

    event.preventDefault();
    event.stopPropagation();
    const { href } = event.currentTarget;
    const bounds = event.currentTarget.getBoundingClientRect();
    const position =
      event.clientX === 0 && event.clientY === 0
        ? { x: bounds.left, y: bounds.bottom }
        : { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    const selection = window.getSelection()?.toString() ?? "";
    // Upstream (5be1af763f) shows the in-app menu on macOS desktop too; only a native menu can
    // offer the platform Copy role for a text selection.
    const nativeBridge =
      window.desktopBridge && window.desktopBridge.getClientPlatform() !== "darwin"
        ? window.desktopBridge
        : null;
    const { environmentId, id: threadId } = thread;

    void (async () => {
      await ensureEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
      const now = new Date();
      const { visibleState } = projectWorkstreamSnoozes(appAtomRegistry.get(controller.state), {
        utcMinute: now.toISOString().slice(0, 16),
        wakeClockMs: now.getTime(),
      });
      const iconImages = await resolvePersonalWorkstreamMenuIcons(visibleState, nameIconProjects);
      const assignment = personalThreadAssignmentMenu({
        controller,
        state: visibleState,
        thread: readThreadShell({ environmentId, threadId }) ?? thread,
        canOperate: () => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        openPicker: () => setPickerThread(thread),
        iconImages,
      });
      const items = [
        {
          id: "assign-thread",
          label: "Assign thread",
          icon: "folder",
          children: assignment.items,
        },
        ...(nativeBridge
          ? []
          : ([
              ...(selection ? [{ id: "copy-selection", label: "Copy" } as const] : []),
              { id: "copy-link", label: "Copy Link", icon: "copy" },
            ] as const)),
      ] as const;
      const action = nativeBridge
        ? await nativeBridge.showContextMenu(items, position, source, Boolean(selection))
        : await api.contextMenu.show(items, position, source);
      if (action === "copy-link" || action === "copy-selection") {
        await navigator.clipboard.writeText(action === "copy-link" ? href : selection);
      } else if (action !== null) {
        assignment.onAction(action);
      }
    })().catch((cause) =>
      reportMarkdownActionFailure({ operation: "show-thread-context-menu", target: href }, cause),
    );
  };

  return {
    onContextMenu,
    picker:
      pickerThread === null ? null : (
        <WorkstreamPicker
          controller={controller}
          nameIconProjects={nameIconProjects}
          thread={pickerThread}
          onClose={() => setPickerThread(null)}
        />
      ),
  };
}
