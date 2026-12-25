import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DispatcherDegradation } from "@t3tools/contracts/jones/dispatcher";
import type { RelayAgentAwarenessPreferences } from "@t3tools/contracts/relay";
import {
  buildAgentAwarenessDeepLink,
  dispatcherDegradationAlertId,
} from "@t3tools/shared/agentAwareness";
import * as Schema from "effect/Schema";

export const DispatcherAlert = Schema.Struct({
  environmentId: Schema.String,
  environmentPublicKey: Schema.String,
  degradation: DispatcherDegradation,
});
export type DispatcherAlert = typeof DispatcherAlert.Type;

/** Keeps a queued alert apart from card refreshes and from other alerts, which would replace it. */
export const dispatcherAlertKey = (alert: DispatcherAlert | undefined) =>
  alert ? dispatcherDegradationAlertId(alert.environmentId, alert.degradation) : null;

function failedRunBody(state: string): string {
  switch (state) {
    case "held":
      return "The Dispatcher failed on a request and did not send it again. Open it to check.";
    case "stopped":
      return "The Dispatcher keeps failing and has stopped retrying. Check its account, then reset it.";
    default:
      return "The Dispatcher's last turn failed. It will retry once an account can run it.";
  }
}

export function dispatcherPush(environmentId: string, degradation: DispatcherDegradation) {
  const { threadId, issue, failedRun } = degradation;
  const body = failedRun
    ? failedRunBody(failedRun.state)
    : issue.status === "needs_checkout"
      ? "Restore the Dispatcher checkout before routing work here."
      : "Reset the Dispatcher slot to route work here again.";
  return {
    id: dispatcherDegradationAlertId(environmentId, degradation),
    title: "Dispatcher needs attention",
    body,
    environmentId,
    threadId,
    deepLink: buildAgentAwarenessDeepLink({
      environmentId: EnvironmentId.make(environmentId),
      threadId,
    }),
  };
}

export function dispatcherPushAllowed(
  preferences: RelayAgentAwarenessPreferences | null,
  observedAt: string,
  nowMs: number,
): boolean {
  return (
    preferences?.notificationsEnabled === true &&
    preferences.notifyOnFailure &&
    Math.abs(nowMs - Date.parse(observedAt)) <= 5 * 60_000
  );
}
