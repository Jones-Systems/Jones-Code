import type { Item } from "@t3tools/client-runtime/jones/remoteAdmission/controller";

/**
 * Visual emphasis for a request's status label. It only colors the label that
 * `requestOutcomeLabel` already chose; it never decides or renames an outcome.
 */
export type RequestTone = "attention" | "warning" | "error" | "success" | "neutral";

export function requestTone(item: Item, gone = false): RequestTone {
  if (gone) return "neutral";
  if (item.record.status === "held") return item.blocked ? "warning" : "attention";
  const launch = item.launchResult;
  const outcome =
    launch?.outcome ??
    item.outcome ??
    (item.dispatchResult?.outcome === "success"
      ? "succeeded"
      : item.dispatchResult?.outcome === "failure"
        ? "failed"
        : item.dispatchResult?.outcome);
  switch (outcome) {
    case "succeeded":
      return "success";
    case "created": {
      if (launch && launch.stages.creation !== "confirmed") return "warning";
      const availability = launch?.stages.availability ?? item.availability;
      return availability === "available" ? "success" : "warning";
    }
    case "failed":
    case "refused":
    case "not_created":
      return "error";
    case "unknown":
      return "warning";
    default:
      return item.record.status === "dispatching" ? "warning" : "neutral";
  }
}
