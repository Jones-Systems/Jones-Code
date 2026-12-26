import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect } from "react";
import type {
  PersonalWorkstreamsFailure,
  PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { toastManager } from "../../components/ui/toast";
import { stackedThreadToast } from "../../components/ui/toastHelpers";
import { m } from "../i18n/messages";
import { useEnvironments } from "../../state/environments";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";

const actions = {
  create: "create the Workstream",
  rename: "rename the Workstream",
  recolor: "change the color",
  nameIcon: "change the name icon",
  snooze: "snooze the Workstream",
  unsnooze: "unsnooze the Workstream",
  lifecycle: "change the status",
  reorder: "reorder Workstreams",
  delete: "delete the Workstream",
  assign: "move this thread",
  unassign: "remove this thread",
  alwaysShow: "update always showing",
  cancelOperation: "cancel the close request",
  manageFleet: "change Workstream sync settings",
  resolveOperation: "resolve the Workstream conflict",
};
export function personalFailureMessage(failure: PersonalWorkstreamsFailure, environment: string) {
  const action =
    failure.action === "description" ? m(msg("change the description")) : actions[failure.action];
  switch (failure.reason) {
    case "offline":
      return `Couldn't ${action}. ${environment} is offline.`;
    case "read_only":
      return `Couldn't ${action}. You have read-only access to ${environment}.`;
    case "update_required":
      return `Couldn't ${action}. Update ${environment} to use Workstreams.`;
    case "thread_not_found":
      return "Couldn't move this thread. It no longer exists.";
    case "workstream_deleted":
      return "That Workstream was deleted.";
    case "workstream_closed":
      return "That Workstream is closed. Reopen it before moving threads there.";
    case "unsettled_threads":
      return "Settle or move every assigned thread before closing this Workstream.";
    case "closure_unavailable":
      return "Couldn't verify every environment. Connect and update each environment, then try again.";
    case "changed_elsewhere":
      return failure.action === "assign" || failure.action === "unassign"
        ? "This thread was moved somewhere else. Try again."
        : "This Workstream changed elsewhere. Try again.";
    case "unconfirmed":
      return "Couldn't confirm that change. Check the Workstream and try again.";
    case "failed":
      return `Couldn't ${action}. Try again.`;
  }
}
const toasts = new Map<string, string>();
const dismissed = new Set<string>();
const labels = new Map<string, string>();
// Notices are shown from outside React, so the mounted notifications lend them the app's router.
let router: AnyRouter | null = null;
function openSettings(to: "/settings/connections" | "/settings/jones-code") {
  void router?.navigate({ to });
}
function close(key: string) {
  const id = toasts.get(key);
  toasts.delete(key);
  if (id) toastManager.close(id);
  dismissed.delete(key);
}
export function showPersonalAssignment(workstreamName: string | null, pinned: boolean) {
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title: workstreamName === null ? "Thread is now Unassigned" : `Assigned to ${workstreamName}`,
      timeout: 1_500,
      ...(pinned ? { description: "This thread remains in Pinned." } : {}),
    }),
  );
}
export function showPersonalPositionWaiting() {
  const key = "placement:waiting";
  if (toasts.has(key)) return;
  toasts.set(
    key,
    toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title: m(msg("Still waiting to confirm the thread position")),
      }),
      onClose: () => toasts.delete(key),
    }),
  );
}
export function showPersonalPositionRejected() {
  toastManager.add({
    type: "warning",
    title: m(msg("Thread can't be placed here")),
    description: m(
      msg("This position conflicts with saved thread order. Choose another position."),
    ),
  });
}
// A sequence failure may follow writes that landed, and a lost acknowledgement can hide one.
export function showPersonalPositionUnconfirmed(assignmentSaved: boolean) {
  toastManager.add({
    type: "error",
    title: m(msg("Thread position may not have been saved")),
    description: assignmentSaved
      ? m(
          msg(
            "The Workstream assignment was saved, but the drop position may not have been saved. Refresh before retrying.",
          ),
        )
      : m(msg("The drop position may not have been saved. Refresh before retrying.")),
  });
}
export function showPersonalFailure(failure: PersonalWorkstreamsFailure) {
  const persistent = ["offline", "read_only", "update_required"].includes(failure.reason);
  const key = persistent
    ? `condition:${failure.environmentId}:${failure.reason}`
    : failure.dedupeKey;
  if (dismissed.has(key)) return;
  const options = stackedThreadToast({
    type: "error",
    title: personalFailureMessage(
      failure,
      labels.get(failure.environmentId ?? "") ?? "This environment",
    ),
    ...(persistent
      ? {
          timeout: 0,
          actionProps: {
            children:
              failure.reason === "update_required"
                ? "Open Workstreams settings"
                : "Open Connections",
            onClick: () =>
              openSettings(
                failure.reason === "update_required"
                  ? "/settings/jones-code"
                  : "/settings/connections",
              ),
          },
        }
      : {}),
    data: {
      explicitDismissOnly: persistent,
      onClose: () => {
        toasts.delete(key);
        if (persistent) dismissed.add(key);
      },
    },
  });
  const id = toasts.get(key);
  if (id) toastManager.update(id, options);
  else toasts.set(key, toastManager.add(options));
}
export function reconcilePersonalConditions(state: PersonalWorkstreamsState) {
  for (const entry of state.environments) {
    if (entry.status !== "sync_failed") continue;
    const key = `condition:${entry.environmentId}:sync_failed`;
    if (dismissed.has(key)) continue;
    const options = stackedThreadToast({
      type: "error",
      title: `Couldn't sync Workstreams with ${labels.get(entry.environmentId) ?? "this environment"}. Check the connection and try again.`,
      timeout: 0,
      actionProps: {
        children: "Open Workstreams settings",
        onClick: () => openSettings("/settings/jones-code"),
      },
      data: {
        explicitDismissOnly: true,
        onClose: () => {
          toasts.delete(key);
          dismissed.add(key);
        },
      },
    });
    const id = toasts.get(key);
    if (id) toastManager.update(id, options);
    else toasts.set(key, toastManager.add(options));
  }

  for (const key of new Set([...toasts.keys(), ...dismissed])) {
    if (!key.startsWith("condition:")) continue;
    const active = state.environments.some(
      (entry) => key === `condition:${entry.environmentId}:${entry.status}`,
    );
    if (!active) close(key);
  }
}
export function PersonalWorkstreamsNotifications() {
  const appRouter = useRouter();
  const { state } = usePersonalWorkstreams();
  const { environments } = useEnvironments();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lend the router to notices shown from outside React.
  useEffect(() => {
    router = appRouter;
  }, [appRouter]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile owned notification conditions after authoritative connection changes.
  useEffect(() => {
    for (const environment of environments)
      labels.set(environment.environmentId, environment.label);
    reconcilePersonalConditions(state);
  }, [state, environments]);
  return null;
}
export function showPinnedUnpinFailure(target: string) {
  showPlacementFailure(
    `unpin:${target}`,
    m(msg("Workstream assigned, but the thread could not be unpinned. Try unpinning it again.")),
  );
}
export function showSettledRestoreFailure(target: string, assigned: boolean) {
  showPlacementFailure(
    `unsettle:${target}`,
    assigned
      ? m(
          msg(
            "Workstream assigned, but the thread could not be un-settled. Try un-settling it again.",
          ),
        )
      : m(msg("Failed to un-settle thread")),
  );
}
function showPlacementFailure(key: string, title: string) {
  const options = stackedThreadToast({ type: "error", title });
  const id = toasts.get(key);
  if (id) toastManager.update(id, options);
  else toasts.set(key, toastManager.add(options));
}
