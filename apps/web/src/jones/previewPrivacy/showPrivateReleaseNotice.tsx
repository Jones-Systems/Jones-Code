import type { PrivateReleaseNotice } from "@t3tools/contracts/jones/privateSignIn";
import { type M, msg } from "gt-react";

import { toastManager } from "../../components/ui/toast";

export function showPrivateReleaseNotice(
  outcome: PrivateReleaseNotice["outcome"],
  m: M,
  onWarningShown?: () => void,
) {
  if (outcome === "cleared") {
    toastManager.add({
      type: "info",
      title: m(msg("Private sign-in ended")),
      description: m(msg("The page changed again, so it was cleared before sharing.")),
    });
    return;
  }
  toastManager.add({
    type: "error",
    title: m(msg("Private sign-in is still on")),
    // Toasts can be queued without a provider. Only acknowledge a rendered warning.
    description:
      outcome === "changed" ? (
        <span
          ref={(node) => {
            if (node) onWarningShown?.();
          }}
        >
          {m(
            msg(
              "The page changed. Check it before ending again. If it changes during the next attempt, it will be cleared.",
            ),
          )}
        </span>
      ) : (
        m(msg("Close any open dialog or pop-up, wait for the page to settle, then try again."))
      ),
  });
}
