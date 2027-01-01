import type { SidebarProfilesFailureReason } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { msg } from "gt-react";
import { toastManager } from "../../components/ui/toast";
import { stackedThreadToast } from "../../components/ui/toastHelpers";
import { m } from "../i18n/messages";

export function profileFailureMessage(reason: SidebarProfilesFailureReason): string {
  switch (reason) {
    case "offline":
      return m(msg("The environment is offline. Try again when it is connected."));
    case "read_only":
      return m(msg("You have read-only access to this environment."));
    case "update_required":
      return m(msg("Update this environment to use profiles."));
    case "icon_update_required":
      return m(msg("Connect to a writable environment that supports profile icons."));
    case "profile_not_found":
      return m(msg("That profile was deleted."));
    case "thread_not_found":
      return m(msg("The thread no longer exists."));
    case "failed":
      return m(msg("The change was not saved. Try again."));
  }
}

export function showProfileFailure(
  title: string,
  reason: SidebarProfilesFailureReason,
  action?: { readonly label: string; readonly run: () => void },
): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: profileFailureMessage(reason),
      ...(action
        ? { timeout: 0, actionProps: { children: action.label, onClick: action.run } }
        : {}),
    }),
  );
}
