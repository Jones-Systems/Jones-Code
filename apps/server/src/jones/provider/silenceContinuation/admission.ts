import {
  latestProviderTurnForAttempt,
  parseGoalCommand,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { latestRootProviderFailureItem } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { isNativeMaintenanceCommand } from "../../../orchestration-v2/CommandPolicy.ts";
import {
  restartContinuationBlocked,
  restartStopRequested,
} from "../../../orchestration-v2/RestartContinuation.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as StartRefusalProbe from "../../startRefusal/Probe.ts";
import { isWorkModeKeepWarm } from "../workModePrompt.ts";
import { failedTurnContinuationDelayMs, isOutageFailure } from "./policy.ts";

// Capture the same GoalContinuity/control probe as native start. Reduced runtimes
// without the probe can settle a turn but must never start one automatically.
export const makeSilenceAdmission = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const probe = yield* Effect.serviceOption(StartRefusalProbe.Probe);
  const settings = yield* ServerSettings.ServerSettingsService;
  return Effect.fn("SilenceContinuation.admit")(
    function* (source: OrchestrationV2Run, stage: "enqueue" | "dispatch") {
      if (Option.isNone(store) || Option.isNone(probe)) return undefined;
      const { getThreadRecords } = store.value;
      const projection = yield* getThreadRecords(
        source.threadId,
        ["runs", "messages", "providerThreads", "providerTurns", "runtimeRequests", "turnItems"],
        {
          messageIds: [source.userMessageId],
          turnItemTypes: ["error", "secret_request"],
        },
      );
      const { thread, runs, providerThreads, providerTurns, turnItems } = projection;
      const delayMs = failedTurnContinuationDelayMs(source, runs, turnItems);
      const current = runs.find((run) => run.id === source.id);
      if (
        !current ||
        current.status !== (stage === "enqueue" ? "running" : "failed") ||
        current.activeAttemptId !== source.activeAttemptId ||
        current.providerThreadId !== source.providerThreadId ||
        thread.activeProviderThreadId !== source.providerThreadId ||
        thread.providerInstanceId !== source.providerInstanceId ||
        thread.settledAt != null ||
        restartContinuationBlocked(projection, source, yield* DateTime.now, true) ||
        delayMs === undefined
      )
        return undefined;
      const turn = latestProviderTurnForAttempt(providerTurns, source.activeAttemptId);
      const failure = latestRootProviderFailureItem(source, turnItems);
      if (
        !turn ||
        turn.status !== "failed" ||
        failure?.providerTurnId !== turn.id ||
        turn.providerThreadId !== source.providerThreadId
      )
        return undefined;
      // Ingestion cancels a live question before run settlement. Cancellation
      // is not an answer, even when its old capability still says "live".
      if (
        projection.runtimeRequests.some(
          (request) =>
            request.kind !== "auth_refresh" &&
            request.kind !== "dynamic_tool_call" &&
            (request.status === "pending" ||
              (request.providerTurnId === turn.id && request.status !== "resolved")),
        )
      )
        return undefined;
      if (
        turnItems.some(
          (item) =>
            item.type === "secret_request" &&
            item.runId === source.id &&
            (item.secretStatus === "pending" || item.secretStatus === "cancelled"),
        )
      )
        return undefined;
      const provider = providerThreads.find((row) => row.id === source.providerThreadId);
      if (
        !provider ||
        provider.ownerNodeId !== null ||
        provider.appThreadId !== thread.id ||
        provider.providerInstanceId !== source.providerInstanceId ||
        provider.status === "closed" ||
        provider.status === "archived" ||
        provider.status === "error" ||
        provider.nativeThreadRef?.nativeId == null ||
        provider.nativeThreadRef.strength !== "strong" ||
        provider.nativeThreadRef.driver !== provider.driver ||
        // Codex outages belong to account failover; other providers report none of these codes.
        (isOutageFailure(source, turnItems) && provider.driver !== "claudeAgent")
      )
        return undefined;
      const message = projection.messages.find((row) => row.id === source.userMessageId);
      if (
        !message ||
        isNativeMaintenanceCommand(message) ||
        parseGoalCommand(message) !== null ||
        isWorkModeKeepWarm(message)
      )
        return undefined;
      if (yield* restartStopRequested(getThreadRecords, thread, source)) return undefined;
      if (
        !resolveProjectProviderInstanceEnabled(
          yield* settings.getSettings,
          thread.projectId,
          source.providerInstanceId,
        )
      )
        return undefined;
      // A transient refusal cannot erase durable intent. Recheck at dispatch.
      return stage === "enqueue" || (yield* probe.value.check(thread.id)) === "open"
        ? { delayMs }
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );
});
