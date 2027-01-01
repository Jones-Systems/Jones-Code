import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { M } from "gt-i18n";
import type { JonesUpdateObservation } from "./jonesUpdates.ts";
import {
  jonesCandidatePresentation,
  jonesStagedAlreadyRunning,
  JONES_STAGED_ALREADY_RUNNING_MESSAGE,
  jonesUpdatePresentation,
  resolveJonesExactSourceAction,
} from "./jonesUpdates.ts";

const checkText = {
  available: "A qualified package is available.",
  "target-already-running": "The requested source is already running.",
  "qualification-pending": "Package qualification is still pending.",
  "qualification-failed": "Package qualification failed.",
  "no-eligible-package-in-window": "No eligible package was found in this search window.",
  "incomplete-discovery": "Discovery was incomplete. Check again for more evidence.",
  failure: "The update check failed. Check the connection or authentication.",
} as const;

function failedCheckText(reason: string | undefined): string {
  if (reason === "target-older-than-installed")
    return "The requested build is older than the build running on this host. Jones Code does not downgrade.";
  if (reason === "unqualified") return "The requested build could not be qualified.";
  return checkText.failure;
}

const checkTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

export function jonesCheckOutcome(state: JonesUpdateState | null) {
  const classification = state?.checkClassification;
  const lastCheck = state?.lastCheck;
  const failed = lastCheck?.outcome === "failed";
  if (
    !failed &&
    (classification === undefined ||
      (lastCheck?.outcome === "succeeded" && classification.kind === "failure"))
  )
    return undefined;
  const kind = failed ? "failure" : classification!.kind;
  const checkedAt = failed ? lastCheck.at : classification!.checkedAt;
  const timestamp = Date.parse(checkedAt);
  const outcome = failed ? failedCheckText(lastCheck.reason) : checkText[kind];
  const cancelled = classification?.cancelledQualificationCount ?? 0;
  const message =
    kind === "no-eligible-package-in-window" && cancelled > 0
      ? `${outcome} ${cancelled} qualification ${cancelled === 1 ? "check was" : "checks were"} cancelled.`
      : outcome;
  return {
    kind,
    text: Number.isFinite(timestamp)
      ? `${message} Checked ${checkTime.format(timestamp)}.`
      : message,
    checkedAt,
    bounded: classification?.discovery?.bounded ?? false,
  };
}

export interface JonesTargetStatusOptions {
  readonly canOperate?: boolean;
  readonly resolve?: M;
  readonly targetSource?: string;
  readonly planId?: string;
  /** Client-observed receipt time; a package check timestamp is not a connection last-seen time. */
  readonly lastObservedAt?: string;
  /** Current negotiated authority overrides cached state, including an explicit downgrade. */
  readonly capability?: JonesUpdateState["capability"] | null;
}

export function jonesTargetStatus(
  observation: JonesUpdateObservation,
  options: JonesTargetStatusOptions = {},
) {
  const state = observation.state;
  const capability = "capability" in options ? options.capability : state?.capability;
  const operation = state?.operation;
  const held = operation?.phase === "held";
  const unknown = operation?.code === "launcher-unconfirmed";
  const fresh = observation.freshness === "fresh" && state !== null;
  const allowed =
    fresh &&
    options.canOperate === true &&
    capability !== undefined &&
    capability !== null &&
    !held &&
    !unknown;
  const alreadyRunning = state !== null && jonesStagedAlreadyRunning(state);
  const reasons: string[] = [];
  if (alreadyRunning) reasons.push(JONES_STAGED_ALREADY_RUNNING_MESSAGE);
  if (!fresh) reasons.push(observation.message ?? "Waiting for fresh host status.");
  if (!options.canOperate) reasons.push("This session cannot change updates.");
  if (capability === undefined || capability === null)
    reasons.push("Update capability is unavailable.");
  if (held || unknown) reasons.push("Read the exact operation outcome before any new work.");
  const pending =
    operation !== undefined &&
    ["accepted", "running", "stop-requested", "adopting", "handed-off", "held"].includes(
      operation.phase,
    );
  let download = false;
  let install = false;
  if (allowed && state !== null && !pending) {
    const effective = { ...state, capability: capability! };
    if (options.targetSource !== undefined && state.environmentId !== undefined) {
      const decision = resolveJonesExactSourceAction({
        environmentId: state.environmentId,
        observation: { ...observation, state: effective },
        canOperate: true,
        targetSource: options.targetSource,
      });
      if (decision.status === "ready") {
        download = decision.step.kind === "download" || decision.step.kind === "download-exact";
        install = !alreadyRunning && decision.step.kind === "install";
      } else reasons.push(decision.message);
    } else if (!jonesUpdatePresentation(effective).busy) {
      download =
        capability!.download &&
        state.stagedHandle === undefined &&
        state.phase === "available" &&
        state.provenance !== undefined;
      install =
        !alreadyRunning &&
        capability!.install &&
        state.stagedHandle !== undefined &&
        state.currentVersion !== undefined;
    }
  }
  const stop =
    allowed &&
    capability?.operations === 1 &&
    operation !== undefined &&
    operation.action.kind !== "install" &&
    ["accepted", "running"].includes(operation.phase);
  const classification = state?.checkClassification;
  const headline = held
    ? `Stop not confirmed · ${operation.code ?? "held"}`
    : unknown
      ? "Not confirmed"
      : operation?.phase === "stop-requested"
        ? "Stop requested…"
        : operation?.phase === "adopting"
          ? "Checking download · can't stop now"
          : operation?.phase === "handed-off"
            ? "Installing · restarting"
            : operation?.phase === "stopped"
              ? operation.action.kind === "install"
                ? "Update stopped"
                : "Download stopped"
              : state === null
                ? observation.freshness === "unsupported"
                  ? "Updates unsupported"
                  : "Waiting for update status"
                : jonesUpdatePresentation(state, options.resolve, {
                    showDownloadProgress: fresh && capability?.downloadProgress === 1,
                  }).message;
  return {
    headline,
    ...(operation?.message === undefined && observation.message === undefined
      ? {}
      : { detail: operation?.message ?? observation.message }),
    tone:
      held || unknown
        ? ("warning" as const)
        : !fresh
          ? ("muted" as const)
          : state?.phase === "error" || state?.phase === "blocked"
            ? ("error" as const)
            : ("neutral" as const),
    freshness: {
      state: observation.freshness,
      ...(options.lastObservedAt === undefined ? {} : { lastObservedAt: options.lastObservedAt }),
    },
    ...(operation === undefined
      ? {}
      : {
          operation: {
            operationId: operation.operationId,
            phase: operation.phase,
            held,
            unknown,
            planCorrelated:
              options.planId !== undefined && operation.correlation?.planId === options.planId,
          },
        }),
    ...(classification === undefined
      ? {}
      : {
          check: {
            kind: classification.kind,
            text: checkText[classification.kind],
            checkedAt: classification.checkedAt,
            bounded: classification.discovery?.bounded ?? false,
          },
        }),
    candidate: state === null ? undefined : jonesCandidatePresentation(state),
    actions: {
      ...(download ? { download: true as const } : {}),
      ...(install ? { install: true as const } : {}),
      ...(stop ? { stop: true as const } : {}),
      reasons,
    },
  };
}
