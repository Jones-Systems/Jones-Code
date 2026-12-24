import {
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";

/**
 * Checks an agent's scheduled-task save against its gate. The server runs a gate itself, outside
 * every provider sandbox and approval, so only a caller that could already run any command here
 * unattended may set, replace or clear one: full access in default mode, with no administrator
 * ceiling below that. A linked caller's limits are already capped by its link's access.
 */
export const requireGateScriptAllowed = Effect.fn("ScheduledTaskGate.requireGateScriptAllowed")(
  function* (input: {
    readonly gateScript: string | null | undefined;
    /** The schedule this save asks for, if it names one. */
    readonly schedule: { readonly type: ScheduledTask["schedule"]["type"] } | undefined;
    readonly existing: Pick<ScheduledTask, "schedule" | "gateScript"> | undefined;
    readonly limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    };
    readonly runtimeModeCeiling: RuntimeMode | undefined;
  }) {
    const { gateScript, schedule, existing, limits, runtimeModeCeiling } = input;
    if (
      gateScript !== undefined &&
      (limits.runtimeMode !== "full-access" ||
        limits.interactionMode !== "default" ||
        (runtimeModeCeiling ?? "full-access") !== "full-access")
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Only a caller with full access in default mode may change gateScript, because the server runs it outside any sandbox or approval. Nothing was saved. The user can set it in Settings → Scheduled tasks.",
      });
    }
    if ((schedule ?? existing?.schedule)?.type !== "webhook") return;
    if (gateScript != null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "A webhook task does not run a gateScript. Use webhook `filters` to skip requests, or a timed schedule. Nothing was saved.",
      });
    }
    // Only a change of trigger is refused: Settings may have left an unused gate on a webhook task.
    if (
      gateScript === undefined &&
      existing?.gateScript !== undefined &&
      existing.schedule.type !== "webhook"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This task has a gateScript, which a webhook task does not run. Send gateScript: null with the webhook schedule to remove it. Nothing was saved.",
      });
    }
  },
);

/** Whether a call forwarded to a linked environment would change a gate there. */
export const changesGateScript = (toolName: string, params: unknown): boolean =>
  toolName === "schedule_task" &&
  (params as { readonly gateScript?: string | null }).gateScript !== undefined;

/** Refuses before the call is sent, so a server that predates the field cannot save an ungated task. */
export const requireLinkedGateScripts = ({
  features,
}: Pick<OrchestratorMcpCapabilitiesResult, "features">) =>
  features.scheduledTaskGateScripts === true
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This linked environment runs a version whose schedule_task cannot set gateScript. Nothing was saved. Update it, or ask the user to set the gate in its Settings → Scheduled tasks.",
        }),
      );
