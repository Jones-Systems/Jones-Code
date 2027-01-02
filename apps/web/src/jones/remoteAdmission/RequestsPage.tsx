import { ReviewPage } from "./ReviewPage";
import {
  retryReviewCapabilities,
  reviewSupportKnownMissing,
  useReviewCapabilitiesProbeState,
  useReviewController,
} from "./reviewRuntime";
import { LAPTOP_RECEIVER, type RequestsSearch } from "./navigation";
import { Link } from "@tanstack/react-router";
import { LaptopIcon, SlidersHorizontalIcon } from "lucide-react";
import { T } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorkspacePageContainer } from "../../components/WorkspacePageContainer";
import { Button } from "../../components/ui/button";
import { useEnvironments } from "../../state/environments";
import { groupAdmissions } from "./presentation";
import { RequestReviewRow } from "./RequestReviewRow";
import { ReviewedElsewhere } from "./ReviewedElsewhere";
import {
  actionableAdmissions,
  admissionBindingKey,
  hasTerminalLoadFailure,
  requestBlockedReason,
} from "./store";
import { useAdmission } from "./useAdmission";
import { ownerLoadMessage } from "./availability";
import { UnavailableControl } from "./UnavailableControl";
import { WorktreePublishSection } from "../worktreePublish/WorktreePublishSection";

export function RequestsPage({ search }: { search?: RequestsSearch | undefined }) {
  const { environments, isReady } = useEnvironments();
  return (
    <main className="h-full overflow-y-auto">
      <WorkspacePageContainer width="expanded" className="pt-14 sm:pt-6">
        <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <div className="min-w-0 space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">Requests</h1>
            <p className="text-sm text-muted-foreground">
              Review incoming requests on each receiving environment.
            </p>
          </div>
          <Link
            to="/settings/connections"
            className="inline-flex items-center gap-1.5 rounded-md text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            <SlidersHorizontalIcon aria-hidden="true" className="size-3.5 shrink-0" />
            Background evaluation settings
          </Link>
        </header>
        {!isReady ? (
          <p role="status" className="text-sm text-muted-foreground">
            <T>Loading environments…</T>
          </p>
        ) : environments.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            <T>Connect a receiving environment to review its requests.</T>
          </p>
        ) : null}
        {!environments.some((environment) => environment.environmentId === LAPTOP_RECEIVER) ? (
          <section
            aria-label="Requests on Laptop"
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg border border-dashed px-4 py-3"
          >
            <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold">
              <LaptopIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <T>Laptop</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              Not connected · Request state unavailable
            </p>
          </section>
        ) : null}
        {[...environments]
          .sort(
            (a, b) =>
              Number(b.environmentId === LAPTOP_RECEIVER) -
              Number(a.environmentId === LAPTOP_RECEIVER),
          )
          .map((environment) => (
            <EnvironmentRequests
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environment.displayLabel}
              search={search?.receiver === environment.environmentId ? search : undefined}
            />
          ))}
      </WorkspacePageContainer>
    </main>
  );
}

export function EnvironmentRequests({
  environmentId,
  label,
  search,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly search?: RequestsSearch | undefined;
}) {
  const controller = useReviewController(environmentId);
  return (
    <div className="min-w-0 space-y-4 border-t pt-6">
      <WorktreePublishSection environmentId={environmentId} label={label} />
      {controller ? (
        <ReviewPage environmentId={environmentId} label={label} search={search} />
      ) : (
        <LegacyEnvironmentRequests environmentId={environmentId} label={label} search={search} />
      )}
    </div>
  );
}

function LegacyEnvironmentRequests({
  environmentId,
  label,
  search,
}: {
  environmentId: EnvironmentId;
  label: string;
  search?: RequestsSearch | undefined;
}) {
  const state = useAdmission(environmentId);
  const probing = useReviewCapabilitiesProbeState(environmentId) === "pending";
  const { snapshot, store, loadFailed, loadFailure, loading, error } = state;
  const terminal = hasTerminalLoadFailure(state);
  const records = snapshot?.pending ?? [];
  // V1 can only recover records present in its bounded owner snapshot.
  const exact =
    search?.request && !search.access
      ? records.filter(
          (record) =>
            record.id === search.request &&
            (search.binding === undefined || record.bindingDigest === search.binding),
        )
      : null;
  const groups = groupAdmissions(
    search?.access ? [] : exact === null ? records : exact.length === 1 ? exact : [],
  );
  const held = actionableAdmissions(state).length;
  return (
    <section className="min-w-0 space-y-3" aria-label={`Requests on ${label}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 text-base font-semibold wrap-anywhere">
          {label}{" "}
          {loadFailure === "unauthorized" ? null : (
            <span className="text-sm font-normal text-muted-foreground">
              ·{" "}
              {terminal
                ? "unsupported"
                : snapshot
                  ? `${held} need review${loadFailed || loading ? " (last known)" : ""}`
                  : loadFailed
                    ? "inaccessible"
                    : "loading"}
            </span>
          )}
        </h2>
        <UnavailableControl
          label="Refresh"
          reason={
            state.busy
              ? "A decision or settings change is in progress."
              : loading || probing
                ? "Loading requests…"
                : null
          }
        >
          <Button
            size="sm"
            variant="outline"
            disabled={loading || probing || state.busy}
            onClick={() => {
              if (!reviewSupportKnownMissing(environmentId)) {
                retryReviewCapabilities(environmentId);
              }
              void store.refresh();
            }}
          >
            Refresh
          </Button>
        </UnavailableControl>
      </div>
      {loadFailure === "unauthorized" ? (
        <ReviewedElsewhere label={label} />
      ) : loadFailed ? (
        <p
          role="alert"
          className="rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-sm dark:bg-warning/12"
        >
          {ownerLoadMessage(loadFailure ?? "other", label)}
          {terminal
            ? " Current requests are unknown for this session."
            : snapshot
              ? " Showing last known state; actions are disabled."
              : ""}
        </p>
      ) : !snapshot || loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading requests…
        </p>
      ) : search?.access ? (
        <p role="status" className="text-sm text-muted-foreground">
          Exact access review is unsupported on this receiver.
        </p>
      ) : exact !== null && exact.length !== 1 ? (
        <p role="status" className="text-sm text-muted-foreground">
          Exact request unavailable in this receiver’s request list.
        </p>
      ) : snapshot.pending.length === 0 ? (
        <p className="rounded-lg border border-dashed px-3 py-3 text-sm text-muted-foreground">
          <T>No pending requests on this environment.</T>
        </p>
      ) : null}
      {!terminal && error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {!terminal && state.atLimit ? (
        <p role="status" className="text-xs text-muted-foreground">
          Showing at most 200 pending requests, oldest first. More may be waiting; resolve these and
          refresh to load later requests.
        </p>
      ) : null}
      {(terminal ? [] : groups).map((group) => (
        <div key={group.key} className="min-w-0 space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground wrap-anywhere">
            {group.source} · {group.category} · {group.records.length}
          </h3>
          {group.category === "Evaluator service failure" ? (
            <p className="text-xs text-muted-foreground">
              Evaluation did not complete. These requests are held; this is not a finding of unsafe
              content.
            </p>
          ) : null}
          {group.records.map((record) => (
            <RequestReviewRow
              key={JSON.stringify([exact !== null, admissionBindingKey(record)])}
              environmentId={environmentId}
              record={record}
              policyRevision={snapshot!.policy.revision}
              blocked={requestBlockedReason(state, admissionBindingKey(record))}
              initiallyExpanded={exact !== null}
              onDecide={(input) => {
                void store.decide(input);
              }}
            />
          ))}
        </div>
      ))}
    </section>
  );
}
