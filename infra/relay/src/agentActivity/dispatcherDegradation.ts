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

export function dispatcherPush(environmentId: string, degradation: DispatcherDegradation) {
  const { threadId, issue } = degradation;
  return {
    id: dispatcherDegradationAlertId(environmentId, degradation),
    title: "Dispatcher needs attention",
    body:
      issue.status === "needs_checkout"
        ? "Restore the Dispatcher checkout before routing work here."
        : "Reset the Dispatcher slot to route work here again.",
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
