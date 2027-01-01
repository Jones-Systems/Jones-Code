import {
  prepareReviewedInstall,
  type JonesExecutorHost,
} from "@t3tools/client-runtime/jones/updates/executor";
import {
  canPrepareFollowerMatch,
  executeWebJonesAction,
  unresolvedJonesExecution,
  executeWebJonesReplacement,
  reconcileJonesExecution,
} from "../installStatus/execution";
import { useJonesExecutionJournal, webJonesJournal } from "../installStatus/executionJournal";
import { readLegacyConnectionsAuthority } from "../installStatus/entrypoints";
import {
  jonesDownloadProgressText,
  jonesExactSourceResultError,
  jonesInstallRefusal,
  resolveJonesExactSourceAction,
  resolveJonesAlternativeAction,
  sameJonesReplacementStep,
  shortJonesSource,
  type JonesAction,
  type JonesExactSourceDecision,
  type JonesExactSourceInput,
  type JonesExactSourceStep,
  type JonesUpdateObservation,
} from "@t3tools/client-runtime/jones/updates";
import { type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  JonesUpdateAlternative,
  JonesUpdateInstallInput,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";
import { useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { randomUUID } from "../../lib/utils";

/** The host an exact-source notice acts on: what it shows now and how it asks for changes. */
export interface ExactSourceHost {
  readonly snapshot: ExactSourceSnapshot;
  /** Values at call time: a confirmation or request outlives the render that started it. */
  readonly readLatest: () => ExactSourceSnapshot;
  readonly run: (
    request: JonesAction,
  ) => Promise<AtomCommandResult<JonesUpdateState | null, unknown>>;
  readonly confirm: (message: string) => Promise<boolean>;
  readonly executor?: JonesExecutorHost;
}

interface ExactSourceSnapshot {
  readonly observation: JonesUpdateObservation;
  readonly canOperate: boolean;
}

export interface ExactSourceTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** A verified installed source, or the exact source of the separately captured alternative. */
  readonly targetSource: string;
  readonly alternative?: JonesUpdateAlternative | undefined;
  /** A laptop target must still come from the same fresh, verified local connection. */
  readonly readTargetSource?: (() => string | undefined) | undefined;
  readonly matchRunningGeneration?: string | undefined;
  /** Capture the notice's running Laptop only for replacement, never for follower or install steps. */
  readonly readReplacementMatch?: () =>
    | {
        readonly matchRunningGeneration: string;
        readonly readTargetSource: () => string | undefined;
      }
    | undefined;
  readonly allowReplace?: boolean | undefined;
  readonly allowInstall?: boolean | undefined;
  readonly subject?: "this app" | "this laptop" | undefined;
  readonly buttonLabel?: string | undefined;
  readonly compact?: boolean | undefined;
  /** Keeps reports in a parent that stays mounted when the host withdraws this action. */
  readonly feedback?: ExactSourceFeedback | undefined;
  readonly onAttempt?: (() => void) | undefined;
}

/** An install whose response was lost, bound to the host state it was sent against. */
interface UnresolvedInstall {
  readonly stagedHandle: string;
  readonly revision: number | undefined;
}

type PrepareFollowerMatch = { readonly kind: "prepare-follower-match" };
type ExactSourceStep = JonesExactSourceStep | PrepareFollowerMatch;

function resolveExactSourceTarget(
  input: JonesExactSourceInput & { readonly matchRunningGeneration?: string | undefined },
): JonesExactSourceDecision | { readonly status: "ready"; readonly step: PrepareFollowerMatch } {
  const decision = resolveJonesExactSourceAction(input);
  return input.matchRunningGeneration !== undefined &&
    input.targetSource !== undefined &&
    decision.status === "unavailable" &&
    decision.reason === "follows-laptop" &&
    canPrepareFollowerMatch(input.environmentId, input.targetSource, input)
    ? { status: "ready", step: { kind: "prepare-follower-match" } }
    : decision;
}

type ExactSourceOutcome =
  | { readonly kind: "done"; readonly message: string }
  | { readonly kind: "cancelled" }
  /** The latest state refused the action, or the host reported a refusal or partial failure. */
  | { readonly kind: "refused"; readonly message: string }
  /** A download or replacement with no acknowledged result; the next click resolves fresh state. */
  | { readonly kind: "failed"; readonly message: string }
  /** An install request whose response was lost. It must be reconciled, never re-sent. */
  | {
      readonly kind: "unknown";
      readonly message: string;
      readonly unresolvedInstall: UnresolvedInstall;
    };

function request(step: JonesExactSourceStep, operationId: string): JonesAction {
  switch (step.kind) {
    case "download-exact":
      return { action: "downloadExact", input: { targetSource: step.targetSource } };
    case "replace-exact":
      return {
        action: "downloadExact",
        input: { targetSource: step.targetSource, replace: { ...step.replace, operationId } },
      };
    case "download":
      return { action: "download", input: step.input };
    case "install":
      return { action: "install", input: step.input };
  }
}

function sameStep(left: JonesExactSourceStep, right: ExactSourceStep) {
  if (left.kind !== right.kind) return false;
  if (left.kind === "install" && right.kind === "install")
    return (
      left.input.stagedHandle === right.input.stagedHandle &&
      left.input.environmentId === right.input.environmentId &&
      left.input.currentVersion === right.input.currentVersion
    );
  if (left.kind === "replace-exact" && right.kind === "replace-exact")
    return sameJonesReplacementStep(left, right);
  if (left.kind === "download" && right.kind === "download")
    return left.input.artifactId === right.input.artifactId;
  return true;
}

/**
 * Runs one resolved step. The decision is resolved again after any confirmation, so a host that
 * moved on while the dialog was open is refused rather than acted on from a stale render.
 */
export async function performExactSourceStep({
  environmentId,
  label,
  targetSource,
  alternative,
  readTargetSource,
  matchRunningGeneration,
  allowReplace,
  allowInstall,
  subject,
  step,
  operationId = randomUUID(),
  unresolvedInstall,
  host,
}: ExactSourceTarget & {
  readonly step: ExactSourceStep;
  readonly operationId?: string | undefined;
  readonly unresolvedInstall?: UnresolvedInstall | undefined;
  readonly host: Pick<ExactSourceHost, "readLatest" | "run" | "confirm" | "executor">;
}): Promise<ExactSourceOutcome> {
  if (alternative !== undefined && alternative.provenance.sourceSha !== targetSource)
    return {
      kind: "refused",
      message: "The captured alternative target changed. Nothing was sent.",
    };
  try {
    await webJonesJournal.load();
  } catch {
    return { kind: "refused", message: "Update request history is unavailable. Nothing was sent." };
  }
  if (unresolvedJonesExecution(environmentId) !== undefined)
    return {
      kind: "refused",
      message:
        "The previous request is not confirmed. Read its exact receipt before another action.",
    };
  if (readTargetSource !== undefined && readTargetSource() !== targetSource)
    return {
      kind: "refused",
      message: "Nothing was sent: the laptop's verified installed build changed or is unavailable.",
    };
  if (step.kind === "replace-exact") {
    const authority = await readLegacyConnectionsAuthority(
      targetSource,
      environmentId,
      matchRunningGeneration,
    ).catch(() => "Native plan status is unavailable.");
    if (typeof authority === "string") return { kind: "refused", message: authority };
    if (
      !(await host.confirm(
        `Replace downloaded source ${shortJonesSource(step.replace.sourceSha)} on ${label} with ${shortJonesSource(targetSource)}? The old download is retired; its files are retained. Nothing installs until you choose Install.`,
      ))
    )
      return { kind: "cancelled" };
    const resolve = () =>
      alternative === undefined
        ? resolveJonesExactSourceAction({
            environmentId,
            ...host.readLatest(),
            targetSource,
            allowReplace,
            allowInstall,
            subject,
            unresolvedInstall,
          })
        : resolveJonesAlternativeAction({ environmentId, ...host.readLatest(), alternative });
    const fresh = resolve();
    const targetStillMatches = () =>
      readTargetSource === undefined || readTargetSource() === targetSource;
    if (!targetStillMatches())
      return {
        kind: "refused",
        message:
          "Nothing was sent: the laptop's verified installed build changed or is unavailable.",
      };
    if (fresh.status !== "ready" || !sameStep(step, fresh.step))
      return {
        kind: "refused",
        message: `Nothing was sent: ${label} changed while this was pending.`,
      };
    const reply: { value: Awaited<ReturnType<ExactSourceHost["run"]>> | null } = { value: null };
    let acknowledged;
    try {
      acknowledged = await executeWebJonesReplacement({
        environmentId,
        operationId,
        targetSource,
        stagedHandle: step.replace.stagedHandle,
        authority,
        ...(matchRunningGeneration === undefined ? {} : { matchRunningGeneration }),
        host,
        canDispatch: () => {
          const latest = resolve();
          return targetStillMatches() && latest.status === "ready" && sameStep(step, latest.step);
        },
        send: async () => {
          reply.value = await host.run(request(step, operationId));
          return reply.value._tag === "Success" && reply.value.value !== null;
        },
      });
    } catch (error) {
      return {
        kind: "refused",
        message:
          error instanceof Error ? error.message : "The replacement could not be authorized.",
      };
    }
    const result = reply.value;
    if (!acknowledged || result === null || result._tag === "Failure") {
      const message =
        "The replacement request may have been accepted. Its effect is unknown. Read the exact outcome; nothing is resent automatically.";
      return { kind: "failed", message };
    }
    const problem = jonesExactSourceResultError(step, result, targetSource);
    return problem === null
      ? {
          kind: "done",
          message: `Source ${shortJonesSource(targetSource)} replacement requested on ${label}.`,
        }
      : { kind: "refused", message: problem };
  }
  const executor: JonesExecutorHost = host.executor ?? {
    readLatest: host.readLatest,
    confirm: host.confirm,
    legacy: async (input) => {
      const result = await host.run(input);
      if (result._tag !== "Success") throw new Error("Request not confirmed.");
      return result.value;
    },
    start: async () => {
      throw new Error("This control has no durable operation transport.");
    },
  };
  const reviewed =
    step.kind === "install"
      ? await prepareReviewedInstall({
          environmentId,
          targetSource,
          label,
          host: executor,
          now: Date.now,
        })
      : undefined;
  if (reviewed?.kind === "refused")
    return reviewed.code === "cancelled"
      ? { kind: "cancelled" }
      : { kind: "refused", message: reviewed.message };
  if (readTargetSource !== undefined && readTargetSource() !== targetSource)
    return {
      kind: "refused",
      message: "Nothing was sent: the laptop's verified installed build changed or is unavailable.",
    };
  const action =
    reviewed?.kind === "ready"
      ? reviewed.action
      : step.kind === "download-exact"
        ? { kind: "download-exact" as const, targetSource: step.targetSource }
        : step.kind === "download"
          ? { kind: "download" as const, ...step.input }
          : step.kind === "prepare-follower-match"
            ? { kind: "download-exact" as const, targetSource }
            : undefined;
  if (action === undefined)
    return { kind: "refused", message: "Review the downloaded build again." };
  const result = await executeWebJonesAction({
    environmentId,
    targetSource,
    action,
    operationId,
    host: executor,
    ...(matchRunningGeneration === undefined ? {} : { matchRunningGeneration }),
    ...(step.kind === "prepare-follower-match" ? { prepareFollowerMatch: true as const } : {}),
    ...(readTargetSource === undefined
      ? {}
      : { cancelled: () => readTargetSource() !== targetSource }),
    ...(reviewed?.kind === "ready" ? { review: reviewed.review } : {}),
  });
  if (result.kind === "unknown")
    return {
      kind: "unknown",
      message: result.message,
      unresolvedInstall: {
        stagedHandle: step.kind === "install" ? step.input.stagedHandle : operationId,
        revision: host.readLatest().observation.state?.revision,
      },
    };
  return result.kind === "accepted"
    ? { kind: "done", message: result.message }
    : { kind: "refused", message: result.message };
}

/** Confirms a Connections install and revalidates its host binding before sending. */
export async function performConfirmedInstall({
  input,
  host,
  label,
}: {
  readonly input: JonesUpdateInstallInput;
  readonly label: string;
  readonly host: Pick<ExactSourceHost, "readLatest" | "run" | "confirm" | "executor">;
}): Promise<string | null> {
  const latest = host.readLatest();
  const source = latest.observation.state?.provenance?.sourceSha;
  const refusal = jonesInstallRefusal(input, latest.observation);
  if (refusal !== undefined || !latest.canOperate || source === undefined)
    return `Nothing was sent. ${refusal ?? "Fresh downloaded source and permission are required."}`;
  const outcome = await performExactSourceStep({
    environmentId: input.environmentId,
    label,
    targetSource: source,
    step: { kind: "install", input },
    host,
  });
  return outcome.kind === "cancelled" || outcome.kind === "done"
    ? null
    : `Nothing was sent or confirmed. ${outcome.message}`;
}

interface Report {
  readonly tone: "error" | "info";
  readonly text: string;
  /** The download a failed replacement was meant to retire. */
  readonly retainedHandle?: string | undefined;
}

/** The latest attempt's report for one host. */
export function useExactSourceFeedback(environmentId: EnvironmentId) {
  const latest = useRef(0);
  const [entry, setEntry] = useState<(Report & { readonly host: EnvironmentId }) | null>(null);
  return {
    report: entry?.host === environmentId ? entry : null,
    /** Clears the old report. The returned setter is ignored once another attempt begins. */
    begin: () => {
      const attempt = ++latest.current;
      setEntry(null);
      return (report: Report) => {
        if (latest.current === attempt) setEntry({ ...report, host: environmentId });
      };
    },
  };
}
export type ExactSourceFeedback = ReturnType<typeof useExactSourceFeedback>;

export function ExactSourceStatus({
  tone,
  text,
  announce = true,
}: Pick<Report, "tone" | "text"> & { readonly announce?: boolean }) {
  return (
    <span
      role={announce ? "status" : undefined}
      className={
        tone === "error"
          ? "col-span-full max-w-72 text-end text-destructive text-xs"
          : "col-span-full max-w-72 text-end text-muted-foreground text-xs"
      }
    >
      {text}
    </span>
  );
}

/**
 * Runs `work`, then `release`, whether `work` resolved or threw, so a rejected confirmation or
 * `readLatest` still clears the click latch. The rejection propagates after `release`. This lives
 * outside the component because React Compiler cannot compile `try`/`finally` without `catch`.
 */
async function releaseAfter(work: () => Promise<void>, release: () => void): Promise<void> {
  try {
    await work();
  } finally {
    release();
  }
}

/**
 * An action toward a verified installed source commit. Download and Install are separate
 * explicit steps; the notice stays mounted through every host transition so progress, refusals
 * and lost responses stay visible instead of the action disappearing.
 */
export function ExactSourceUpdateAction({
  environmentId,
  label,
  targetSource,
  alternative,
  readTargetSource,
  matchRunningGeneration,
  readReplacementMatch,
  allowReplace = false,
  allowInstall = true,
  subject,
  buttonLabel,
  compact = false,
  feedback,
  onAttempt,
  host,
}: ExactSourceTarget & { readonly host: ExactSourceHost }) {
  const gt = useGT();
  const messages = useMessages();
  const journal = useJonesExecutionJournal();
  const observedReceipt = host.snapshot.observation.state?.operation;
  const observedFreshness = host.snapshot.observation.freshness;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A fresh exact receipt can settle only its persisted duty; rendering and source changes grant no settlement authority.
  useEffect(() => {
    if (observedFreshness === "fresh" && observedReceipt !== undefined)
      void reconcileJonesExecution(environmentId, observedReceipt).catch(() => undefined);
  }, [environmentId, observedFreshness, observedReceipt]);
  const [working, setWorking] = useState<"download" | "install" | "plan" | null>(null);
  const ownFeedback = useExactSourceFeedback(environmentId);
  const { report, begin } = feedback ?? ownFeedback;
  const inFlight = useRef(false);
  const replacementIds = useRef(new Map<string, string>());
  const decision =
    alternative === undefined
      ? resolveExactSourceTarget({
          environmentId,
          ...host.snapshot,
          targetSource,
          matchRunningGeneration,
          allowReplace,
          allowInstall,
          subject,
        })
      : resolveJonesAlternativeAction({ environmentId, ...host.snapshot, alternative });
  const short = shortJonesSource(targetSource);

  const unresolved = unresolvedJonesExecution(
    environmentId,
    host.snapshot.observation.state?.operation,
    journal,
  );
  const start = async () => {
    if (unresolved !== undefined || decision.status !== "ready" || inFlight.current) return;
    const step = decision.step;
    let operationId: string | undefined;
    if (step.kind === "replace-exact") {
      const key = JSON.stringify([environmentId, step]);
      operationId = replacementIds.current.get(key) ?? randomUUID();
      replacementIds.current.set(key, operationId);
    }
    inFlight.current = true;
    setWorking(
      step.kind === "prepare-follower-match"
        ? "plan"
        : step.kind === "install"
          ? "install"
          : "download",
    );
    onAttempt?.();
    const setReport = begin();
    await releaseAfter(
      async () => {
        const outcome = await performExactSourceStep({
          environmentId,
          label,
          targetSource,
          alternative,
          readTargetSource,
          matchRunningGeneration,
          ...(step.kind === "replace-exact" ? readReplacementMatch?.() : undefined),
          allowReplace,
          allowInstall,
          subject,
          operationId,
          step,
          host,
        });
        // Unknown work is also retained outside the notice, independent of target and revision.
        if (outcome.kind === "unknown") setReport({ tone: "info", text: outcome.message });
        else if (outcome.kind === "done") setReport({ tone: "info", text: outcome.message });
        else if (outcome.kind !== "cancelled")
          setReport({
            tone: "error",
            text: outcome.message,
            retainedHandle: step.kind === "replace-exact" ? step.replace.stagedHandle : undefined,
          });
      },
      () => {
        inFlight.current = false;
        setWorking(null);
      },
    );
  };

  const state = host.snapshot.observation.state;
  const progress =
    observedFreshness === "fresh" ? jonesDownloadProgressText(state, messages) : undefined;
  const transfer =
    working === "download" && state?.provenance?.sourceSha === targetSource ? progress : undefined;
  const observingTransfer =
    alternative === undefined &&
    progress !== undefined &&
    decision.status === "unavailable" &&
    decision.reason === "busy";
  const status: (Pick<Report, "tone" | "text"> & { readonly announce?: boolean }) | null =
    working !== null
      ? null
      : unresolved !== undefined
        ? { tone: "info", text: unresolved.message }
        : report?.tone === "error"
          ? report
          : decision.status === "unavailable"
            ? { tone: "info", text: decision.message, announce: !observingTransfer }
            : report;
  return (
    <>
      {transfer !== undefined ? (
        <ExactSourceStatus tone="info" text={transfer} announce={false} />
      ) : status && (!compact || report !== null) ? (
        <ExactSourceStatus {...status} />
      ) : null}
      {working !== null || decision.status === "ready" || buttonLabel !== undefined ? (
        <ExactActionButton
          reason={
            unresolved !== undefined
              ? unresolved.message
              : working !== null || observingTransfer
                ? "An update request is in progress."
                : decision.status === "unavailable"
                  ? decision.message
                  : undefined
          }
          onClick={() => void start()}
          label={
            working === "install"
              ? "Installing…"
              : working === "download"
                ? "Downloading…"
                : working === "plan"
                  ? gt`Opening plan…`
                  : (buttonLabel ??
                    (decision.status === "ready" && decision.step.kind === "install"
                      ? `Install ${short}`
                      : decision.status === "ready" && decision.step.kind === "replace-exact"
                        ? `Replace with ${short}`
                        : `Download ${short}`))
          }
        />
      ) : null}
    </>
  );
}

function ExactActionButton({
  reason,
  label,
  onClick,
}: {
  readonly reason: string | undefined;
  readonly label: string;
  readonly onClick: () => void;
}) {
  const reasonId = useId();
  return (
    <Tooltip disabled={reason === undefined}>
      <TooltipTrigger
        onClick={() => {
          if (reason === undefined) onClick();
        }}
        render={(triggerProps) => (
          <Button
            {...triggerProps}
            size="xs"
            variant="outline"
            render={(buttonProps) => (
              <button
                {...buttonProps}
                type="button"
                disabled={false}
                tabIndex={0}
                aria-disabled={reason === undefined ? undefined : true}
                aria-describedby={reason === undefined ? undefined : reasonId}
                onClick={(event) => {
                  if (reason !== undefined) {
                    event.preventDefault();
                    return;
                  }
                  buttonProps.onClick?.(event);
                }}
                onKeyDown={(event) => {
                  if (reason !== undefined && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    return;
                  }
                  buttonProps.onKeyDown?.(event);
                }}
              >
                {label}
              </button>
            )}
          />
        )}
      />
      <TooltipPopup side="top" role="tooltip" id={reasonId}>
        {reason}
      </TooltipPopup>
    </Tooltip>
  );
}
