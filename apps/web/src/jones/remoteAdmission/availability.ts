import type { RemoteAdmissionFailureKind } from "@t3tools/client-runtime/jones/remote-admission";

/** A refusal has its own calm line, see `ReviewedElsewhere`. */
export function ownerLoadMessage(
  failure: Exclude<RemoteAdmissionFailureKind, "unauthorized">,
  receiver: string,
) {
  switch (failure) {
    case "unsupported":
      return `Owner request review is unsupported on ${receiver}. Check the receiving environment's version for support, then Refresh to recheck.`;
    case "transient":
    case "other":
      return `Owner review is unavailable on ${receiver}. Current state is unknown. Retrying automatically while this page is visible, with delays up to five minutes. Refresh to retry now.`;
  }
}
