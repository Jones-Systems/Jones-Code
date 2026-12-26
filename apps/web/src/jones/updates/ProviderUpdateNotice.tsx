import { Toast } from "@base-ui/react/toast";
import { useNavigate } from "@tanstack/react-router";
import {
  isProviderUpdateActive,
  providerUpdateNotificationKey,
} from "@t3tools/client-runtime/jones/provider-updates";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { getProviderUpdateRunOutcome } from "~/components/ProviderUpdateLaunchNotification.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import {
  providerUpdatePresentationAttempt,
  type ProviderUpdateAttempt,
} from "./providerUpdateController";
import {
  createProviderUpdateObservation,
  isProviderUpdateIssueDismissed,
  type CompletedProviderUpdate,
  type ProviderUpdateIssue,
} from "./providerUpdateObservation";
import { providerUpdateNoticeUi, useProviderUpdateNoticeUi } from "./providerUpdateNoticeStore";
import { buildProviderUpdateSidebarPillSnapshot } from "./providerUpdatePillView";
import { useJonesProviderUpdates } from "./useProviderUpdates";

const providerUpdateDismissalsSchema = Schema.Struct({ keys: Schema.Array(Schema.String) });
const PROVIDER_UPDATE_SUCCESS_MS = 3_000;
type NoticePhase = "available" | "installing" | "attention" | "success";
interface ActiveNotice {
  readonly key: string;
  readonly id: string;
  readonly phase: NoticePhase;
  readonly expanded: boolean;
}
interface LatchedSuccess {
  readonly token: number;
  readonly completed: number;
  readonly completedProviders: ReadonlyArray<CompletedProviderUpdate>;
}

function hasRestartInstructions(attempt: ProviderUpdateAttempt) {
  return attempt.runs.some((run) => {
    const outcome = getProviderUpdateRunOutcome(run);
    return outcome.status === "updated" && outcome.message !== null;
  });
}

export function ProviderUpdateEnvironmentRows({
  phase,
  issues = [],
}: {
  phase?: "available" | "installing" | "attention";
  issues?: readonly ProviderUpdateIssue[];
} = {}) {
  const updates = useJonesProviderUpdates();
  const detailsId = useId();
  const [collapsedEnvironments, setCollapsedEnvironments] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  return (
    <div className="flex flex-col gap-3">
      {updates.groups.map((group) => {
        const attempt =
          phase === "available"
            ? undefined
            : providerUpdatePresentationAttempt(group.attempt, group.allCandidates);
        const activeProviders = group.connected
          ? group.providers.filter(isProviderUpdateActive)
          : [];
        const pending = attempt?.phase === "running" || activeProviders.length > 0;
        const groupIssues = issues.filter((issue) => issue.environmentId === group.environmentId);
        const issueInstanceIds = new Set(groupIssues.map((issue) => issue.provider.instanceId));
        const candidates =
          phase === "available"
            ? group.availableCandidates
            : phase === "attention" && !attempt && !pending
              ? group.allCandidates.filter((candidate) =>
                  issueInstanceIds.has(candidate.instanceId),
                )
              : group.allCandidates;
        if (phase === "available" && candidates.length === 0) return null;
        if (phase === "installing" && !pending && !attempt) return null;
        if (phase === "attention" && groupIssues.length === 0) return null;
        const hasManualCandidates = candidates.some(
          (candidate) => !candidate.versionAdvisory.canUpdate,
        );
        const canUpdate = candidates.some((target) => target.versionAdvisory.canUpdate);
        const reason = !group.connected
          ? "Connect this environment before updating providers."
          : !group.canManage
            ? "This connection cannot manage provider accounts."
            : !canUpdate && hasManualCandidates
              ? "Review provider settings for manual update instructions."
              : null;
        const disabledReason = reason ?? (!canUpdate ? "No provider updates available." : null);
        const retry =
          groupIssues.length > 0 ||
          (attempt && attempt.phase !== "running" && attempt.phase !== "succeeded");
        const retrySubsetIds =
          phase === "attention" &&
          !attempt &&
          !pending &&
          candidates.length < group.allCandidates.length
            ? issueInstanceIds
            : undefined;
        const targets = [
          ...new Map(
            [
              ...(attempt?.machine.candidates ??
                (pending ? activeProviders : phase === "attention" ? [] : candidates)),
              ...groupIssues.map((issue) => issue.provider),
            ].map((target) => [target.instanceId, target]),
          ).values(),
        ];
        const expanded = !collapsedEnvironments.has(group.environmentId);
        const environmentDetailsId = `${detailsId}-${group.environmentId}`;
        return (
          <section
            key={group.environmentId}
            aria-label={`Provider updates on ${group.label}`}
            className="space-y-1"
          >
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                aria-label={`Provider updates on ${group.label}`}
                aria-expanded={expanded}
                aria-controls={environmentDetailsId}
                className="flex min-w-0 items-center gap-1 rounded-sm text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  setCollapsedEnvironments((previous) => {
                    const next = new Set(previous);
                    if (next.has(group.environmentId)) next.delete(group.environmentId);
                    else next.add(group.environmentId);
                    return next;
                  });
                }}
              >
                {expanded ? (
                  <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
                )}
                <span className="min-w-0 wrap-break-word">{group.label}</span>
              </button>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      tabIndex={disabledReason ? 0 : undefined}
                      aria-label={disabledReason ?? undefined}
                    />
                  }
                >
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={pending || disabledReason !== null}
                    onClick={() => {
                      if (retrySubsetIds) {
                        void updates.updateEnvironment(group.environmentId, retrySubsetIds);
                      } else {
                        void updates.updateEnvironment(group.environmentId);
                      }
                    }}
                  >
                    {pending ? <Spinner size="sm" /> : retry ? "Retry" : "Update"}
                  </Button>
                </TooltipTrigger>
                <TooltipPopup>
                  {pending
                    ? "Provider updates are still running."
                    : (disabledReason ?? "Update providers on this environment.")}
                </TooltipPopup>
              </Tooltip>
            </div>
            {!expanded ? (
              <p role="status" className="text-xs text-muted-foreground">
                {pending && attempt ? (
                  `${attempt.runs.length}/${targets.length} provider updates finished`
                ) : attempt?.phase === "succeeded" && !hasRestartInstructions(attempt) ? (
                  "Providers updated"
                ) : attempt || groupIssues.length > 0 ? (
                  "Update needs attention"
                ) : pending ? (
                  <T>Installing provider updates</T>
                ) : (
                  `${targets.length} provider ${targets.length === 1 ? "update" : "updates"} available`
                )}
              </p>
            ) : null}
            <div id={environmentDetailsId} hidden={!expanded} className="space-y-1">
              {attempt ? (
                <p
                  role="status"
                  className={
                    attempt.phase === "failed"
                      ? "text-destructive"
                      : attempt.phase === "unchanged" || attempt.phase === "interrupted"
                        ? "text-warning"
                        : "text-muted-foreground"
                  }
                >
                  {pending
                    ? `${attempt.runs.length}/${targets.length} provider updates finished`
                    : attempt.message}
                </p>
              ) : null}
              {reason ? <p className="text-xs text-muted-foreground">{reason}</p> : null}
              <ul className="space-y-1 text-xs">
                {targets.map((target) => {
                  const run = attempt?.runs.find((entry) => entry.instanceId === target.instanceId);
                  const outcome = run ? getProviderUpdateRunOutcome(run) : null;
                  const issue = groupIssues.find(
                    (entry) => entry.provider.instanceId === target.instanceId,
                  );
                  const active = activeProviders.find(
                    (provider) => provider.instanceId === target.instanceId,
                  )?.updateState;
                  return (
                    <li key={target.instanceId}>
                      <span>
                        {PROVIDER_DISPLAY_NAMES[target.driver] ?? target.driver} ·{" "}
                        {target.instanceId}
                        {outcome ? (
                          ` · ${outcome.status === "unchanged" ? "update could not be verified" : outcome.status}`
                        ) : issue ? (
                          ` · ${issue.kind === "restart" ? "restart required" : issue.kind === "unchanged" ? "update could not be verified" : issue.kind}`
                        ) : active?.status === "queued" ? (
                          <>
                            {" "}
                            · <T>queued</T>
                          </>
                        ) : pending ? (
                          " · updating"
                        ) : (
                          ""
                        )}
                      </span>
                      {issue ? (
                        <p
                          className={issue.kind === "failed" ? "text-destructive" : "text-warning"}
                        >
                          {issue.message}
                        </p>
                      ) : null}
                      {!issue && outcome?.status === "updated" && outcome.message ? (
                        <p className="text-warning">{outcome.message}</p>
                      ) : null}
                      {active?.message ? (
                        <p className="text-muted-foreground">{active.message}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {hasManualCandidates ? (
                <p className="text-xs text-muted-foreground">
                  Update manually with the app or tool that installed this provider. Review provider
                  settings for details.
                </p>
              ) : null}
            </div>
          </section>
        );
      })}
      {issues
        .filter(
          (issue) => !updates.groups.some((group) => group.environmentId === issue.environmentId),
        )
        .map((issue) => (
          <div key={issue.key}>
            <p>
              {issue.label} ·{" "}
              {PROVIDER_DISPLAY_NAMES[issue.provider.driver] ?? issue.provider.driver} ·{" "}
              {issue.provider.instanceId}
            </p>
            <p className="text-warning">{issue.message}</p>
          </div>
        ))}
    </div>
  );
}

function ProviderUpdateToastBody({
  phase,
  initiallyExpanded,
  issues,
}: {
  phase: "available" | "installing" | "attention";
  initiallyExpanded: boolean;
  issues: readonly ProviderUpdateIssue[];
}) {
  const updates = useJonesProviderUpdates();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const detailsId = useId();
  const pending = submitting || phase === "installing";
  const canUpdate = updates.machines.some((machine) =>
    updates.groups.some(
      (group) =>
        group.environmentId === machine.environmentId &&
        group.availableCandidates.some((provider) => provider.versionAdvisory.canUpdate),
    ),
  );
  const updateAll = async () => {
    if (inFlight.current || pending || !canUpdate) return;
    inFlight.current = true;
    setSubmitting(true);
    await settlePromise(() => updates.updateAll({ availableOnly: true }));
    inFlight.current = false;
    setSubmitting(false);
  };
  return (
    <div className="min-w-0 w-full">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={detailsId}
        className="flex min-w-0 w-full items-start gap-2 rounded-sm pr-5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setExpanded((previous) => !previous)}
      >
        <span className="flex h-lh w-4 shrink-0 items-center">
          {pending ? (
            <Spinner size="md" aria-hidden />
          ) : (
            <TriangleAlertIcon aria-hidden className="size-4 text-warning" />
          )}
        </span>
        <Toast.Title
          render={<span />}
          className="min-w-0 flex-1 wrap-break-word font-medium"
          data-slot="toast-title"
        />
        {expanded ? (
          <ChevronDownIcon aria-hidden className="h-lh w-3.5 shrink-0" />
        ) : (
          <ChevronRightIcon aria-hidden className="h-lh w-3.5 shrink-0" />
        )}
      </button>
      <span role="status" className="sr-only">
        {pending ? <T>Updating…</T> : null}
      </span>
      <div id={detailsId} hidden={!expanded}>
        <Toast.Description
          render={<div />}
          className="min-w-0 pt-0.5 pr-5 select-text wrap-break-word text-muted-foreground"
          data-slot="toast-description"
        >
          <ProviderUpdateEnvironmentRows phase={phase} issues={issues} />
        </Toast.Description>
        <div className="mt-2 flex items-center justify-between gap-2">
          <Toast.Action render={<Button size="xs" variant="outline" />} data-slot="toast-action">
            Settings
          </Toast.Action>
          {phase !== "attention" ? (
            <Button size="xs" disabled={pending || !canUpdate} onClick={() => void updateAll()}>
              {pending ? "Updating…" : "Update All"}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function ProviderUpdateNotice() {
  const { noticeKey, groups, isAnySettling } = useJonesProviderUpdates();
  const { detailsOpen } = useProviderUpdateNoticeUi();
  const [dismissed, setDismissed] = useLocalStorage(
    "t3code:provider-update-dismissals:v1",
    { keys: [] as string[] },
    providerUpdateDismissalsSchema,
  );
  const [settleGrace, setSettleGrace] = useState({ settling: isAnySettling, elapsed: false });
  if (settleGrace.settling !== isAnySettling) {
    setSettleGrace({ settling: isAnySettling, elapsed: false });
  }
  const settleGraceElapsed = settleGrace.settling === isAnySettling && settleGrace.elapsed;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the settling grace timer and cancel it when the update group stops settling.
  useEffect(() => {
    if (!isAnySettling) return;
    const timer = setTimeout(() => setSettleGrace({ settling: true, elapsed: true }), 30_000);
    return () => clearTimeout(timer);
  }, [isAnySettling]);
  const primaryOnly = groups.filter((group) => group.availableCandidates.length > 0);
  const legacyPrimaryKey =
    primaryOnly.length === 1 && primaryOnly[0]!.isPrimary
      ? providerUpdateNotificationKey(primaryOnly[0]!.availableCandidates)
      : null;
  const [observe] = useState(createProviderUpdateObservation);
  const active = useRef<ActiveNotice | null>(null);
  const dismissSuccess = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const successToken = useRef(0);
  const latchedSuccess = useRef<LatchedSuccess | null>(null);
  const [expiredSuccessToken, setExpiredSuccessToken] = useState<number | null>(null);
  const navigate = useNavigate();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the imperative update toast and clear the sidebar pill when its mounted notice owner retires.
  useEffect(
    () => () => {
      clearTimeout(dismissSuccess.current);
      if (active.current) toastManager.close(active.current.id);
      active.current = null;
      latchedSuccess.current = null;
      providerUpdateNoticeUi.syncPill(null, null);
    },
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the sidebar pill and click-opened details toast with committed update groups and dismissal preferences.
  useEffect(() => {
    const { activeCount, completed, completedProviders, issues } = observe(groups);
    const visibleIssues = issues.filter(
      (issue) => !isProviderUpdateIssueDismissed(issue, dismissed.keys),
    );
    if (
      latchedSuccess.current !== null &&
      (activeCount > 0 || latchedSuccess.current.token === expiredSuccessToken)
    ) {
      clearTimeout(dismissSuccess.current);
      latchedSuccess.current = null;
    }
    if (activeCount === 0 && completed > 0) {
      clearTimeout(dismissSuccess.current);
      const token = ++successToken.current;
      latchedSuccess.current = { token, completed, completedProviders };
      dismissSuccess.current = setTimeout(
        () => setExpiredSuccessToken(token),
        PROVIDER_UPDATE_SUCCESS_MS,
      );
    }
    const successState = latchedSuccess.current;
    const available =
      noticeKey &&
      (!isAnySettling || settleGraceElapsed) &&
      !dismissed.keys.includes(noticeKey) &&
      (legacyPrimaryKey === null || !dismissed.keys.includes(legacyPrimaryKey));
    const phase: NoticePhase | null =
      activeCount > 0
        ? "installing"
        : successState !== null
          ? "success"
          : visibleIssues.length > 0
            ? "attention"
            : available
              ? "available"
              : null;
    const existing = active.current;
    if (phase === null) {
      if (existing) toastManager.close(existing.id);
      active.current = null;
      providerUpdateNoticeUi.syncPill(null, null);
      return;
    }
    const effectiveCompleted = successState?.completed ?? 0;
    const effectiveCompletedProviders = successState?.completedProviders ?? [];
    const dismissKeys =
      phase === "attention"
        ? visibleIssues.map((issue) => issue.key)
        : phase === "available"
          ? [noticeKey]
          : [];
    const key = JSON.stringify([
      phase,
      activeCount,
      effectiveCompleted,
      successState?.token ?? null,
      noticeKey,
      visibleIssues.map((issue) => issue.key),
    ]);
    const pillSnapshot = buildProviderUpdateSidebarPillSnapshot({
      phase,
      key,
      activeCount,
      completed: effectiveCompleted,
      completedProviders: effectiveCompletedProviders,
      groups,
      visibleIssues,
      successDismissMs: PROVIDER_UPDATE_SUCCESS_MS,
    });
    const onDismissNotice = () => {
      if (phase === "success" && successState !== null) {
        clearTimeout(dismissSuccess.current);
        setExpiredSuccessToken(successState.token);
        return;
      }
      if (dismissKeys.length > 0) {
        setDismissed((previous) => ({
          keys: [...new Set([...previous.keys, ...dismissKeys])],
        }));
      }
    };
    providerUpdateNoticeUi.syncPill(pillSnapshot, onDismissNotice);

    if (!detailsOpen) {
      if (existing) {
        toastManager.close(existing.id);
        active.current = null;
      }
      return;
    }

    if (existing?.key === key) return;
    const expanded = true;
    const title =
      phase === "installing"
        ? activeCount === 1
          ? "Installing provider update…"
          : "Installing provider updates…"
        : phase === "success"
          ? effectiveCompleted === 1
            ? "Provider installed successfully"
            : "Providers installed successfully"
          : phase === "attention"
            ? "Provider updates need attention"
            : "Provider updates available";
    const options = stackedThreadToast({
      type:
        phase === "success"
          ? "success"
          : phase === "installing"
            ? "loading"
            : phase === "attention" && visibleIssues.some((issue) => issue.kind === "failed")
              ? "error"
              : "warning",
      title,
      timeout: 0,
      actionProps: {
        children: "Settings",
        onClick: () => {
          providerUpdateNoticeUi.closeDetails();
          void navigate({ to: "/settings/providers" });
        },
      },
      data: {
        bodyContent:
          phase === "success" ? undefined : (
            <ProviderUpdateToastBody
              key={phase === "attention" ? JSON.stringify(dismissKeys) : "update"}
              phase={phase}
              initiallyExpanded={expanded}
              issues={visibleIssues}
            />
          ),
        leadingIcon:
          phase === "success" ? (
            <CircleCheckIcon className="size-4 text-success" aria-hidden />
          ) : undefined,
        explicitDismissOnly: phase !== "success",
        hideCopyButton: true,
        onClose: () => {
          active.current = null;
          providerUpdateNoticeUi.closeDetails();
        },
      },
    });
    const payload = phase === "success" ? { ...options, actionProps: undefined } : options;
    const id = existing?.id ?? toastManager.add(payload);
    if (existing) toastManager.update(id, payload);
    active.current = { key, id, phase, expanded };
  }, [
    noticeKey,
    dismissed,
    groups,
    navigate,
    setDismissed,
    isAnySettling,
    settleGraceElapsed,
    legacyPrimaryKey,
    observe,
    expiredSuccessToken,
    detailsOpen,
  ]);
  return null;
}
