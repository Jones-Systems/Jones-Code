import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useLinkProps } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  InboxIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { randomUUID } from "../../lib/utils";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  bindingKey,
  itemHomeView,
  type Access,
  type BulkDecisionResult,
  type ClearOlderResult,
  type Duration,
  type Item,
  type Mutation,
  type RecheckNotice,
  type View,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { Button } from "../../components/ui/button";
import { useClientSettings } from "../../hooks/useSettings";
import { admissionCategory, admissionPresentation } from "./presentation";
import { screeningFinding } from "./approvalCard";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  hasRecoveryDetails,
  recoveryDetailsText,
  requestOutcomeLabel,
  requestOutcomeReasonText,
  unresolvedExplanation,
} from "./outcomePresentation";
import { RequestMarkdown } from "./RequestMarkdown";
import { DurationSelect, ReviewControls } from "./ReviewControls";
import { RequestContextMenu } from "./RequestContextMenu";
import { ClearOlderRequestsPopover } from "./ClearOlderRequestsPopover";
import { formatRequestTime } from "./requestTime";
import { useFrozenRows, useReview } from "./reviewHooks";
import {
  retryReviewCapabilities,
  reviewSupportKnownMissing,
  useReviewCapabilitiesProbeState,
  useReviewSupportKnownMissing,
} from "./reviewRuntime";
import { requestLink, threadLink, type RequestsSearch } from "./navigation";
import {
  AccessExpiry,
  RequestEnvironmentLabel,
  RequestThreadTitle,
  RequestThreadStatus,
} from "./RequestThreadStatus";
import { MachineIcon } from "../remoteAgentLineage/MachineIcon";
import { ReviewedElsewhere } from "./ReviewedElsewhere";
import { RequestStatusBadge } from "./RequestStatusBadge";
import { requestTone } from "./requestTone";
import { useRequestTarget } from "./requestTarget";

const requestViews = [
  ["current", "Current", "currentHeldAdmissions"],
  ["blocked", "Blocked", "blockedHeldAdmissions"],
  ["inflight", "In flight", "inFlightAdmissions"],
  ["unresolved", "Unresolved", "unresolvedAdmissions"],
  ["access", "Access", "activeAccessScopes"],
  ["done", "Done", null],
] as const;

const viewTitle = (view: View) => requestViews.find(([id]) => id === view)?.[1] ?? view;

interface RequestSelection {
  id: string;
  digest?: string | null;
  fromLink?: true;
}
type ExactLookup = "loading" | "unavailable" | { digest: string };

const lookupExactRequest = (
  controller: ReturnType<typeof useReview>["controller"],
  selection: RequestSelection,
): Promise<ExactLookup> =>
  selection.digest === null
    ? Promise.resolve("unavailable")
    : controller.lookup(selection.id, selection.digest).then(
        (item) => (item ? { digest: item.record.bindingDigest } : "unavailable"),
        () => "unavailable",
      );

export function ReviewPage({
  environmentId,
  label,
  search,
}: {
  environmentId: EnvironmentId;
  label: string;
  search?: RequestsSearch | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = useReview(environmentId);
  const { page, capabilities, controller } = state;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const supportMissing = useReviewSupportKnownMissing(environmentId);
  const probeState = useReviewCapabilitiesProbeState(environmentId);
  const requestedAccess = search?.access;
  const requested = requestedAccess ? undefined : search?.request;
  const digest = requested ? search?.binding : undefined;
  const routeKey = JSON.stringify({ request: requested, binding: digest, access: requestedAccess });
  const [previousRouteKey, setPreviousRouteKey] = useState(routeKey);
  const linkedSelection: RequestSelection | null = requested
    ? { id: requested, ...(digest === undefined ? {} : { digest }), fromLink: true }
    : null;
  const [selection, setSelection] = useState(linkedSelection);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [selectionAnchorKey, setSelectionAnchorKey] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    targets: readonly Item[];
  } | null>(null);
  const [bulkStatus, setBulkStatus] = useState<string | null>(null);
  const [lookupRevision, setLookupRevision] = useState(0);
  const [requestRead, setRequestRead] = useState<{ revision: string; result: ExactLookup }>();
  const [linkedAccess, setLinkedAccess] = useState(requestedAccess);
  const [accessRead, setAccessRead] = useState<{ revision: string; loaded: boolean }>();
  const [accessSelection, setAccessSelection] = useState({
    id: requestedAccess ?? null,
    revision: state.accessSelectionRevision,
  });
  const [reviewBlocked, setReviewBlocked] = useState(false);
  if (routeKey !== previousRouteKey) {
    // Fence the old selection before this render can expose any decision controls.
    setPreviousRouteKey(routeKey);
    setSelection(linkedSelection);
    setSelectedKeys(new Set());
    setSelectionAnchorKey(null);
    setContextMenu(null);
    setBulkStatus(null);
    setLookupRevision(lookupRevision + 1);
    setLinkedAccess(requestedAccess);
    setAccessSelection({ id: requestedAccess ?? null, revision: state.accessSelectionRevision });
    setReviewBlocked(false);
  }
  const exactReadRevision = `${state.authorityRevision}:${lookupRevision}`;
  const canDecide = capabilities?.canDecide === true;
  const exactLookup =
    capabilities?.canDecide === false
      ? "unavailable"
      : requestRead?.revision === exactReadRevision
        ? requestRead.result
        : "loading";
  const exactAccess = accessRead?.revision === exactReadRevision ? accessRead.loaded : undefined;
  const accessId =
    state.selectedAccess &&
    accessSelection.revision !== state.accessSelectionRevision &&
    accessSelection.id === state.selectedAccessFromId
      ? state.selectedAccess.id
      : accessSelection.id;
  // A restore/readback can replace the selected predecessor with its successor.
  // Reconcile this component's selection before commit, without a second effect render.
  if (accessSelection.revision !== state.accessSelectionRevision) {
    setAccessSelection({ id: accessId, revision: state.accessSelectionRevision });
  }
  const setAccessId = (id: string | null) => {
    setLinkedAccess(undefined);
    setAccessSelection({ id, revision: state.accessSelectionRevision });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- An exact route must finish its own lookup before it can show a cached request or expose decisions.
  useEffect(() => {
    if (!selection?.fromLink || !canDecide) return;
    let current = true;
    void lookupExactRequest(controller, selection).then((readback) => {
      if (current) setRequestRead({ revision: exactReadRevision, result: readback });
    });
    return () => {
      current = false;
    };
  }, [controller, selection, exactReadRevision, canDecide]);
  const openAccess = (id: string) => {
    setAccessId(id);
    void controller.lookupAccess(id).catch(() => undefined);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Exact access must complete readback before a route can expose editing controls.
  useEffect(() => {
    if (!linkedAccess || !canDecide) return;
    let current = true;
    void controller.lookupAccess(linkedAccess).then(
      () => {
        if (current) setAccessRead({ revision: exactReadRevision, loaded: true });
      },
      () => {
        if (current) setAccessRead({ revision: exactReadRevision, loaded: false });
      },
    );
    return () => {
      current = false;
    };
  }, [controller, linkedAccess, exactReadRevision, canDecide]);
  const selectedDigest = selection?.fromLink
    ? typeof exactLookup === "object"
      ? exactLookup.digest
      : undefined
    : selection?.digest;
  const matchesSelection = (entry: Item) =>
    entry.record.id === selection?.id && entry.record.bindingDigest === selectedDigest;
  const lookedUpItem =
    state.selectedItem && matchesSelection(state.selectedItem) ? state.selectedItem : null;
  const listedItem = page?.records.find(matchesSelection);
  const unavailableItem = state.unavailableItem;
  const selectionUnavailable =
    unavailableItem !== null &&
    unavailableItem.id === selection?.id &&
    (unavailableItem.digest === undefined || unavailableItem.digest === selectedDigest);
  const item = canDecide && !selectionUnavailable ? (listedItem ?? lookedUpItem) : null;
  const itemView = item ? admissionPresentation(item.record) : null;
  const finding = item ? screeningFinding(item) : null;
  // A row that left the active view (for example Recheck moved Unresolved to Done) is no longer
  // refreshed by the page, so its exact record is read again and its new home is named.
  const needsExactRefresh =
    canDecide &&
    selection !== null &&
    typeof selectedDigest === "string" &&
    page !== null &&
    !state.loading &&
    !selectionUnavailable &&
    state.view !== "access" &&
    listedItem === undefined;
  const refreshId = selection?.id;
  const refreshRevision = page?.revision;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The exact read of an unlisted selection runs once per receiver snapshot; the controller fences superseded reads and the page only shows a result that still matches the current selection.
  useEffect(() => {
    if (
      !needsExactRefresh ||
      refreshId === undefined ||
      refreshRevision === undefined ||
      typeof selectedDigest !== "string"
    )
      return;
    void controller.lookup(refreshId, selectedDigest).catch(() => undefined);
  }, [controller, needsExactRefresh, refreshId, selectedDigest, refreshRevision]);
  const homeView = item ? itemHomeView(item) : null;
  const movedTo =
    item && listedItem === undefined && homeView !== null && homeView !== state.view
      ? homeView
      : null;
  const selectedAccess = state.selectedAccess?.id === accessId ? state.selectedAccess : null;
  const access = capabilities?.canDecide
    ? linkedAccess
      ? exactAccess && state.selectedAccessFromId === linkedAccess
        ? selectedAccess
        : null
      : (selectedAccess ?? page?.access.find((entry) => entry.id === accessId) ?? null)
    : null;
  const activePolicyRevision = state.policyRevision ?? page?.policyRevision;
  const disabled = item
    ? state.policyBarrier
      ? "Evaluator settings are changing."
      : state.pending.has(bindingKey(item.record))
        ? "Recording this decision…"
        : state.uncertain.has(bindingKey(item.record))
          ? "Outcome unknown. Do not resend."
          : supportMissing
            ? "Request review V2 is unsupported on this receiver."
            : state.loading || state.loadFailed
              ? "Refresh server state before deciding."
              : null
    : null;
  const approveDisabled =
    item &&
    !disabled &&
    activePolicyRevision !== undefined &&
    item.record.envelope.receiverPolicy.revision !== activePolicyRevision
      ? "Evaluator settings changed. Refresh this request before approving."
      : null;
  const mutate = (input: Mutation) => {
    if (!reviewSupportKnownMissing(environmentId)) void controller.mutate(input);
  };
  const formatBulkSummary = (
    verb: "Approved" | "Denied",
    result: BulkDecisionResult,
    suffix = "",
  ) => {
    const parts: string[] = [];
    if (result.succeeded > 0) {
      const noun = result.succeeded === 1 ? "request" : "requests";
      parts.push(`${verb} ${result.succeeded} ${noun}${suffix}`);
    }
    if (result.skipped > 0) {
      parts.push(`${result.skipped} skipped`);
    }
    if (result.failed > 0) {
      parts.push(`${result.failed} failed`);
    }
    if (parts.length > 0) return `${parts.join(" · ")}.`;
    return verb === "Approved"
      ? gt`No eligible requests to approve.`
      : gt`No eligible requests to deny.`;
  };
  const runBulkDecision = async (
    targets: readonly Item[],
    decision: "approve" | "deny",
    duration?: Duration | "once",
  ) => {
    if (reviewSupportKnownMissing(environmentId)) return;
    setBulkStatus(null);
    const result = await controller.decideMany(targets, decision, duration);
    setSelectedKeys(new Set());
    setSelectionAnchorKey(null);
    setBulkStatus(formatBulkSummary(decision === "approve" ? "Approved" : "Denied", result));
  };
  const runClearOlder = async (cutoffMs: number, ageLabel: string): Promise<ClearOlderResult> => {
    if (reviewSupportKnownMissing(environmentId)) {
      return { matched: 0, succeeded: 0, skipped: 0, failed: 0, incomplete: true };
    }
    setBulkStatus(null);
    const targetView = state.view === "blocked" ? "blocked" : "current";
    const result = await controller.denyOlderThan(cutoffMs, targetView);
    setSelectedKeys(new Set());
    setSelectionAnchorKey(null);
    if (result.matched > 0) {
      const summary = formatBulkSummary("Denied", result, ` older than ${ageLabel}`);
      setBulkStatus(
        result.incomplete
          ? `${summary} ${gt`Not every request could be checked. Try again.`}`
          : summary,
      );
    } else {
      setBulkStatus(
        result.incomplete
          ? gt`No request denied. Not every request could be checked. Try again.`
          : gt`No held requests older than ${{ ageLabel }}.`,
      );
    }
    return result;
  };
  const choose = (entry: Item) => {
    const { id, bindingDigest } = entry.record;
    const key = bindingKey(entry.record);
    setSelection({ id, digest: bindingDigest });
    setSelectedKeys(new Set([key]));
    setSelectionAnchorKey(key);
    setAccessId(null);
    setReviewBlocked(false);
    void controller.lookup(id, bindingDigest).catch(() => undefined);
  };
  const handleSelectRow = (
    entry: Item,
    visibleRows: readonly Item[],
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    const key = bindingKey(entry.record);
    if (event.shiftKey) {
      event.preventDefault();
      const anchorKey = selectionAnchorKey ?? (item ? bindingKey(item.record) : null);
      const anchorIndex = anchorKey
        ? visibleRows.findIndex((row) => bindingKey(row.record) === anchorKey)
        : -1;
      const clickedIndex = visibleRows.findIndex((row) => bindingKey(row.record) === key);
      if (anchorIndex !== -1 && clickedIndex !== -1) {
        const start = Math.min(anchorIndex, clickedIndex);
        const end = Math.max(anchorIndex, clickedIndex);
        const rangeKeys = new Set(
          visibleRows.slice(start, end + 1).map((row) => bindingKey(row.record)),
        );
        setSelectedKeys(rangeKeys);
        setSelection({ id: entry.record.id, digest: entry.record.bindingDigest });
        setAccessId(null);
        setReviewBlocked(false);
        return;
      }
    }
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      const next = new Set(selectedKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setSelectedKeys(next);
      setSelectionAnchorKey(key);
      setSelection({ id: entry.record.id, digest: entry.record.bindingDigest });
      setAccessId(null);
      setReviewBlocked(false);
      return;
    }
    choose(entry);
  };
  const handleRowContextMenu = (
    entry: Item,
    visibleRows: readonly Item[],
    isGone: (row: Item) => boolean,
    event: MouseEvent<HTMLElement>,
  ) => {
    if (!capabilities?.canDecide || supportMissing) return;
    const key = bindingKey(entry.record);
    let candidateRows: Item[];
    if (selectedKeys.has(key) && selectedKeys.size > 0) {
      candidateRows = visibleRows.filter(
        (row) => selectedKeys.has(bindingKey(row.record)) && !isGone(row),
      );
    } else {
      setSelectedKeys(new Set([key]));
      setSelectionAnchorKey(key);
      candidateRows = isGone(entry) ? [] : [entry];
    }
    const actionable = candidateRows.filter((row) => row.record.status === "held");
    if (actionable.length === 0) return;
    event.preventDefault();
    setContextMenu({ x: event.clientX, y: event.clientY, targets: actionable });
  };
  const clearSelection = () => {
    setSelection(null);
    setSelectedKeys(new Set());
    setSelectionAnchorKey(null);
    setContextMenu(null);
    setAccessId(null);
    setReviewBlocked(false);
  };
  const changeView = (view: View) => {
    if (view === state.view) return;
    clearSelection();
    setBulkStatus(null);
    void controller.load(view);
  };
  // Opens another tab while keeping the exact request selected, so its detail never disappears.
  const showView = (view: View) => {
    if (view === state.view) return;
    setBulkStatus(null);
    setSelectedKeys(new Set());
    setSelectionAnchorKey(null);
    setContextMenu(null);
    void controller.load(view);
  };
  const busy = state.policyBarrier || state.pending.size > 0;
  const hasSelection = accessId !== null || selection !== null;
  const viewsRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- When the narrow list is hidden, move DOM focus into its replacement panel.
  useEffect(() => {
    if (hasSelection && backRef.current?.getClientRects().length) detailRef.current?.focus();
  }, [hasSelection]);
  // The detail pane only earns its column when there is something to select or show. An empty
  // or failed inbox keeps one full-width message instead of a contradictory "select" prompt.
  const listedCount =
    (page?.records.length ?? 0) +
    (page?.access.length ?? 0) +
    (state.view === "blocked" ? (page?.diagnostics?.length ?? 0) : 0);
  const showDetail = hasSelection || (canDecide && listedCount > 0);
  // This session can never review here, so the views, Refresh and warnings would lead nowhere.
  const reviewedElsewhere = capabilities?.canDecide === false && !supportMissing;
  return (
    <section className="@container min-w-0 space-y-3" aria-label={`Requests on ${label}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold wrap-anywhere">
          <MachineIcon
            label={label}
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0">{label}</span>
        </h2>
        <div className="flex items-center gap-2">
          {capabilities?.canDecide &&
          !supportMissing &&
          (state.view === "current" || state.view === "blocked") ? (
            <ClearOlderRequestsPopover
              disabled={busy || state.loading || state.loadFailed}
              loadedRecords={page?.records ?? []}
              hasMorePages={Boolean(page?.nextCursor)}
              onClearOlder={runClearOlder}
            />
          ) : null}
          {reviewedElsewhere ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || state.loading || probeState === "pending"}
              onClick={() => {
                if (probeState === "failed" && !supportMissing) {
                  retryReviewCapabilities(environmentId);
                  return;
                }
                void controller.load();
              }}
            >
              <T>Refresh</T>
            </Button>
          )}
        </div>
      </div>
      {reviewedElsewhere ? (
        <ReviewedElsewhere label={label} />
      ) : (
        <nav
          ref={viewsRef}
          aria-label="Request views"
          className="flex flex-wrap items-center gap-0.5 rounded-lg bg-muted/50 p-0.5"
        >
          {requestViews.map(([view, title, count]) => {
            const active = state.view === view;
            const value = page && count ? page.counts[count] : null;
            // Held work that still needs an owner draws the eye; other counts stay quiet.
            const needsOwner = (view === "current" || view === "blocked") && (value ?? 0) > 0;
            return (
              <Button
                key={view}
                aria-pressed={active}
                variant={active ? "outline" : "ghost-muted"}
                size="sm"
                disabled={busy}
                onClick={() => changeView(view)}
              >
                {title}
                {value !== null && (
                  <span
                    className={`rounded-sm px-1 text-xs tabular-nums ${
                      needsOwner
                        ? "bg-info/12 font-medium text-info-foreground dark:bg-info/20"
                        : "text-muted-foreground"
                    }`}
                  >
                    {value}
                    {view === "access" ? " active" : ""}
                  </span>
                )}
              </Button>
            );
          })}
        </nav>
      )}
      {!reviewedElsewhere && (supportMissing || state.error) ? (
        <div
          role="alert"
          className="flex min-w-0 items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-sm dark:bg-warning/12"
        >
          <TriangleAlertIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-warning-foreground"
          />
          <p className="min-w-0 wrap-anywhere">
            {supportMissing ? "Request review V2 is unsupported on this receiver." : state.error}
          </p>
        </div>
      ) : null}
      {bulkStatus ? (
        <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-xs">
          {bulkStatus}
        </p>
      ) : null}
      {state.loading && !reviewedElsewhere ? (
        <p role="status" className="text-xs text-muted-foreground">
          Loading requests…
        </p>
      ) : null}
      {state.view === "done" && page ? (
        <p className="text-xs text-muted-foreground">
          {page.recordCount} completed {page.recordCount === 1 ? "request" : "requests"}
        </p>
      ) : null}
      <div
        className={`grid min-w-0 items-start gap-4 ${showDetail ? "@min-[46rem]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" : ""}`}
      >
        <div className={hasSelection ? "hidden min-w-0 @min-[46rem]:block" : "min-w-0"}>
          {selectedKeys.size > 1 ? (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-1.5 text-xs">
              <span className="text-muted-foreground">
                <T>
                  <Var>{selectedKeys.size}</Var> requests selected · Right-click for bulk actions
                </T>
              </span>
              <Button
                size="compact"
                variant="ghost"
                onClick={() => {
                  setSelectedKeys(new Set());
                  setSelectionAnchorKey(null);
                }}
              >
                <T>Clear</T>
              </Button>
            </div>
          ) : null}
          {capabilities?.canDecide ? (
            <ReviewRows
              key={state.view}
              environmentId={environmentId}
              state={state}
              supportMissing={supportMissing}
              timestampFormat={timestampFormat}
              selectedItem={item}
              selectedKeys={selectedKeys}
              accessId={accessId}
              onSelectRow={handleSelectRow}
              onRowContextMenu={handleRowContextMenu}
              chooseAccess={(id) => {
                openAccess(id);
                setSelection(null);
                setSelectedKeys(new Set());
                setSelectionAnchorKey(null);
              }}
            />
          ) : null}
        </div>
        <section
          ref={detailRef}
          tabIndex={-1}
          aria-label="Request details"
          className={`min-w-0 flex-col rounded-lg border bg-card p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @min-[46rem]:sticky @min-[46rem]:top-4 @min-[46rem]:max-h-[calc(100dvh-5rem)] @min-[46rem]:overflow-y-auto ${hasSelection ? "flex" : showDetail ? "hidden @min-[46rem]:flex" : "hidden"}`}
        >
          {hasSelection ? (
            <div ref={backRef} className="mb-4 @min-[46rem]:hidden">
              <Button
                size="compact"
                variant="outline"
                onClick={() => {
                  clearSelection();
                  viewsRef.current
                    ?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
                    ?.focus();
                }}
              >
                <ArrowLeftIcon aria-hidden="true" />
                Back to requests
              </Button>
            </div>
          ) : null}
          {access ? (
            <AccessDetail
              key={`${access.id}:${access.generation}:${access.state}:${state.accessSelectionRevision}`}
              environmentId={environmentId}
              access={access}
              uncertain={state.uncertain.has(`access:${access.id}`)}
              reviewAccessReadback={() => controller.lookupAccess(access.id).catch(() => undefined)}
              disabled={
                supportMissing ||
                state.policyBarrier ||
                state.loading ||
                state.loadFailed ||
                state.pending.has(`access:${access.id}`) ||
                state.uncertain.has(`access:${access.id}`)
              }
              canRestore={capabilities?.features.has("grantRestore") ?? false}
              canEdit={capabilities?.features.has("grants") ?? false}
              mutate={mutate}
            />
          ) : accessId ? (
            <div>
              {linkedAccess && exactAccess === undefined ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Loading exact access…
                </p>
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">
                    Exact access record unavailable. Refresh its current state before editing.
                  </p>
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={() => {
                      if (linkedAccess) {
                        setLookupRevision((revision) => revision + 1);
                      } else {
                        openAccess(accessId);
                      }
                    }}
                  >
                    Refresh access
                  </Button>
                </>
              )}
            </div>
          ) : item && itemView ? (
            <>
              {movedTo ? (
                <div
                  role="status"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs"
                >
                  <span>
                    {selection?.fromLink
                      ? gt`Listed under ${{ view: viewTitle(movedTo) }}`
                      : gt`Moved to ${{ view: viewTitle(movedTo) }}`}
                  </span>
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={busy}
                    onClick={() => showView(movedTo)}
                  >
                    {gt`Show ${{ view: viewTitle(movedTo) }}`}
                  </Button>
                </div>
              ) : null}
              <header className="space-y-3 border-b pb-4">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
                  <h3 className="min-w-0 flex-1 basis-48 text-base/6 font-semibold wrap-anywhere">
                    <RequestThreadTitle
                      environmentId={environmentId}
                      threadId={item.threadId}
                      fallback={itemView.title ?? "Incoming request"}
                    />
                  </h3>
                  {item.record.status === "held" ? (
                    <RequestStatusBadge tone={requestTone(item)}>
                      {requestOutcomeLabel(item, m)}
                    </RequestStatusBadge>
                  ) : null}
                </div>
                <RequestFacts environmentId={environmentId} item={item} view={itemView}>
                  <time dateTime={item.record.createdAt} className="tabular-nums">
                    {formatRequestTime(item.record.createdAt, timestampFormat)}
                  </time>
                </RequestFacts>
              </header>
              <section aria-label={gt`Message`} className="mt-4 space-y-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
                  <span className="font-medium">
                    <T>Message</T>
                  </span>
                  <span className="text-muted-foreground">
                    <T>Sender-provided · links and HTML are not active</T>
                  </span>
                </div>
                <div className="rounded-md border bg-muted/30 px-3 py-2.5 text-sm">
                  <RequestMarkdown className="max-h-96">{itemView.message}</RequestMarkdown>
                </div>
              </section>
              {item.record.status === "held" ? (
                requestOutcomeReasonText(item) ||
                finding ||
                admissionCategory(item.record) === "Evaluator service failure" ? (
                  <div className="mt-3 space-y-1 rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground wrap-anywhere">
                    {requestOutcomeReasonText(item) ? (
                      <p>
                        <T>
                          Reason: <Var>{requestOutcomeReasonText(item)}</Var>
                        </T>
                      </p>
                    ) : null}
                    {finding && finding !== requestOutcomeReasonText(item) ? (
                      <p>
                        <T>
                          Screening: <Var>{finding}</Var>
                        </T>
                      </p>
                    ) : null}
                    {admissionCategory(item.record) === "Evaluator service failure" ? (
                      <p>
                        <T>
                          Evaluation did not complete. This request is held; this is not a finding
                          of unsafe content.
                        </T>
                      </p>
                    ) : null}
                  </div>
                ) : null
              ) : (
                <section
                  className="mt-3 space-y-1 rounded-md bg-muted/50 px-3 py-2 text-xs wrap-anywhere"
                  aria-label={gt`Request outcome`}
                >
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-muted-foreground">
                      <T>Request outcome:</T>{" "}
                    </span>
                    <RequestStatusBadge tone={requestTone(item)}>
                      {requestOutcomeLabel(item, m)}
                    </RequestStatusBadge>
                  </p>
                  {requestOutcomeReasonText(item) ? (
                    <p className="text-muted-foreground">
                      <T>
                        Reason: <Var>{requestOutcomeReasonText(item)}</Var>
                      </T>
                    </p>
                  ) : null}
                </section>
              )}
              <RequestThreadStatus
                environmentId={environmentId}
                threadId={item.threadId}
                label={gt`Target thread now`}
              />
              {item.blocked && !reviewBlocked ? (
                <div className="mt-4 flex flex-wrap justify-between gap-2 border-t pt-4">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!capabilities?.features.has("blockedReview")}
                    onClick={() => setReviewBlocked(true)}
                  >
                    Review This Message
                  </Button>
                  <Button
                    size="sm"
                    disabled={!item.accessId || !capabilities?.features.has("managedAccess")}
                    onClick={() => {
                      if (item.accessId) openAccess(item.accessId);
                    }}
                  >
                    Manage Access
                  </Button>
                </div>
              ) : item.record.status === "held" ? (
                <div className="mt-4 border-t pt-4">
                  <ReviewControls
                    key={bindingKey(item.record)}
                    item={item}
                    disabled={disabled}
                    approveDisabled={approveDisabled}
                    grantSupported={capabilities?.features.has("grants") ?? false}
                    mutate={mutate}
                  />
                </div>
              ) : null}
              <LaunchEvidence item={item} />
              <DispatchEvidence item={item} />
              <WhyUnresolved
                item={item}
                notice={
                  state.recheckNotices[bindingKey(item.record)]?.attempt === item.attempt
                    ? (state.recheckNotices[bindingKey(item.record)] ?? null)
                    : null
                }
              />
              {hasRecoveryDetails(item) ? (
                <RecoveryDetails
                  key={`${bindingKey(item.record)}:${item.attempt}`}
                  receiver={environmentId}
                  item={item}
                />
              ) : null}
              {item.canRecheck || item.canRetry ? (
                <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-4">
                  {item.canRecheck ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!capabilities?.features.has("recoveredResult") || Boolean(disabled)}
                      onClick={() =>
                        mutate({
                          action: "recheck",
                          id: item.record.id,
                          bindingDigest: item.record.bindingDigest,
                          commandId: randomUUID(),
                        })
                      }
                    >
                      <T>Recheck</T>
                    </Button>
                  ) : null}
                  {item.canRetry ? (
                    <RetryControls
                      key={`${bindingKey(item.record)}:${item.attempt}`}
                      item={item}
                      disabled={!capabilities?.features.has("launchRetry") || Boolean(disabled)}
                      grants={capabilities?.features.has("grants") ?? false}
                      mutate={mutate}
                    />
                  ) : null}
                </div>
              ) : null}
              <details className="group/bound mt-4 rounded-md border text-xs">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-3 py-2 font-medium text-muted-foreground select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 transition-transform group-open/bound:rotate-90"
                  />
                  <T>Bound request details</T>
                </summary>
                <p className="border-t px-3 pt-2 wrap-anywhere">
                  Source thread (reported): {itemView.thread?.label ?? "Not reported"}
                </p>
                <pre className="mx-3 mt-2 mb-3 max-h-72 overflow-auto rounded bg-muted/50 p-2 font-mono text-2xs/4 whitespace-pre-wrap wrap-anywhere">
                  {JSON.stringify(
                    {
                      record: item.record,
                      launchResult: item.launchResult ?? null,
                      originalLaunchResult: item.originalLaunchResult ?? null,
                      ...(item.dispatchResult ? { dispatchResult: item.dispatchResult } : {}),
                      ...(item.launchDiagnosis ? { launchDiagnosis: item.launchDiagnosis } : {}),
                    },
                    null,
                    2,
                  )}
                </pre>
              </details>
            </>
          ) : selection ? (
            <div className="space-y-2">
              {selection.fromLink && exactLookup === "loading" ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Loading exact request…
                </p>
              ) : (
                <>
                  <p role="status" className="text-sm text-muted-foreground">
                    <T>Exact request unavailable.</T>
                  </p>
                  {selection.fromLink ? (
                    <Button
                      size="compact"
                      variant="outline"
                      onClick={() => setLookupRevision((revision) => revision + 1)}
                    >
                      Refresh request
                    </Button>
                  ) : null}
                </>
              )}
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 px-4 py-10 text-center">
              <InboxIcon aria-hidden="true" className="mb-1 size-5 text-muted-foreground" />
              <h3 className="text-sm font-medium">Request details</h3>
              <p className="text-sm text-muted-foreground">
                <T>Select a request or access record.</T>
              </p>
              {state.view === "current" || state.view === "blocked" ? (
                <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                  <T>
                    Shift-click or Ctrl/⌘-click to select several, then right-click for bulk
                    actions.
                  </T>
                </p>
              ) : null}
            </div>
          )}
        </section>
      </div>
      {contextMenu ? (
        <RequestContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          count={contextMenu.targets.length}
          canApprove={
            !busy &&
            !state.loading &&
            !state.loadFailed &&
            contextMenu.targets.some(
              (entry) =>
                activePolicyRevision === undefined ||
                entry.record.envelope.receiverPolicy.revision === activePolicyRevision,
            )
          }
          canGrant={
            (capabilities?.features.has("grants") ?? false) &&
            contextMenu.targets.every((entry) => entry.grantEligible)
          }
          canDeny={!busy && !state.loading && !state.loadFailed}
          onApprove={(duration) => {
            void runBulkDecision(contextMenu.targets, "approve", duration);
          }}
          onDeny={() => {
            void runBulkDecision(contextMenu.targets, "deny");
          }}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </section>
  );
}
function ReviewRows({
  environmentId,
  state,
  supportMissing,
  timestampFormat,
  selectedItem,
  selectedKeys,
  accessId,
  onSelectRow,
  onRowContextMenu,
  chooseAccess,
}: {
  environmentId: EnvironmentId;
  state: ReturnType<typeof useReview>;
  supportMissing: boolean;
  timestampFormat: TimestampFormat;
  selectedItem: Item | null;
  selectedKeys: ReadonlySet<string>;
  accessId: string | null;
  onSelectRow: (
    item: Item,
    visibleRows: readonly Item[],
    event: MouseEvent<HTMLButtonElement>,
  ) => void;
  onRowContextMenu: (
    item: Item,
    visibleRows: readonly Item[],
    isGone: (row: Item) => boolean,
    event: MouseEvent<HTMLElement>,
  ) => void;
  chooseAccess: (id: string) => void;
}) {
  const { page, view, controller } = state;
  const records = useFrozenRows(page?.records ?? [], (item) => bindingKey(item.record), {
    refresh: true,
  });
  const access = useFrozenRows(page?.access ?? [], (entry) => entry.id, { refresh: true });
  const diagnostics = useFrozenRows(page?.diagnostics ?? [], (entry) => entry.id, {
    refresh: true,
  });
  const frozen = view === "access" ? access : records;
  const showDiagnostics = view === "blocked" && diagnostics.rows.length > 0;
  return (
    <div className="min-w-0 space-y-2">
      <div className="space-y-2" {...frozen.handlers}>
        {records.rows.map((entry) => {
          const key = bindingKey(entry.record);
          const isPrimary = selectedItem !== null && bindingKey(selectedItem.record) === key;
          const isMultiSelected = selectedKeys.has(key);
          const isGone = records.isGone(entry);
          const resolved = isGone ? (state.resolvedItems[key] ?? null) : null;
          return (
            <CompactRequest
              key={key}
              environmentId={environmentId}
              item={resolved ?? entry}
              timestampFormat={timestampFormat}
              selected={isPrimary || isMultiSelected}
              multiSelected={isMultiSelected && selectedKeys.size > 1}
              disabled={isGone}
              outcomeKnown={!isGone || resolved !== null}
              onSelect={(event) => onSelectRow(entry, records.rows, event)}
              onContextMenu={(event) =>
                onRowContextMenu(entry, records.rows, records.isGone, event)
              }
            />
          );
        })}
        {access.rows.map((entry) => (
          <CompactAccess
            key={entry.id}
            environmentId={environmentId}
            access={entry}
            selected={entry.id === accessId}
            disabled={access.isGone(entry)}
            onSelect={() => chooseAccess(entry.id)}
          />
        ))}
      </div>
      {page &&
      !supportMissing &&
      !state.loadFailed &&
      records.rows.length === 0 &&
      access.rows.length === 0 &&
      !showDiagnostics ? (
        <div className="flex min-w-0 items-center gap-2.5 rounded-lg border border-dashed px-3 py-3 text-sm text-muted-foreground">
          <InboxIcon aria-hidden="true" className="size-4 shrink-0" />
          <p className="min-w-0">
            {view === "current"
              ? "No requests need review."
              : view === "access"
                ? "No access records."
                : "No requests in this view."}
          </p>
        </div>
      ) : null}
      {showDiagnostics ? (
        <div className="space-y-2" {...diagnostics.handlers}>
          {page?.diagnosticCounts ? (
            <p className="text-xs text-muted-foreground">
              {page.diagnosticCounts.logicalEvents} blocked events ·{" "}
              {page.diagnosticCounts.repeatArrivals} repeat arrivals ·{" "}
              {page.diagnosticCounts.summaryRows} summaries
            </p>
          ) : null}
          {diagnostics.rows.map((event) => (
            <div key={event.id} className="rounded-lg border p-3 text-xs wrap-anywhere">
              <p>
                {event.reason} · {event.repeats} repeats
              </p>
              {event.requestId ? (
                <Link
                  className="inline-flex items-center gap-1 underline underline-offset-2"
                  aria-disabled={diagnostics.isGone(event)}
                  onClick={(action) => {
                    if (diagnostics.isGone(event)) action.preventDefault();
                  }}
                  {...requestLink(environmentId, event.requestId)}
                >
                  <span>
                    <T>Review exact held message</T>
                  </span>
                  <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
                </Link>
              ) : (
                <p className="text-muted-foreground">Retained message unavailable</p>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {page?.nextCursor ? (
        <Button
          variant="outline"
          size="sm"
          disabled={state.loading || state.policyBarrier || state.pending.size > 0}
          onClick={() => {
            void controller.load(view, true);
          }}
        >
          Load older records
        </Button>
      ) : null}
    </div>
  );
}
function CompactRequest({
  environmentId,
  item,
  timestampFormat,
  selected,
  multiSelected,
  disabled,
  outcomeKnown,
  onSelect,
  onContextMenu,
}: {
  environmentId: EnvironmentId;
  item: Item;
  timestampFormat: TimestampFormat;
  selected: boolean;
  multiSelected: boolean;
  disabled: boolean;
  outcomeKnown: boolean;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
  const view = admissionPresentation(item.record);
  const m = useMessages();
  const outcome =
    disabled && !outcomeKnown
      ? "Resolved · refresh for current state"
      : requestOutcomeLabel(item, m);
  return (
    <article
      data-selected={selected ? "true" : undefined}
      className={`relative flex min-w-0 items-start rounded-lg border transition-colors ${selected ? "border-ring bg-accent" : "bg-card hover:bg-muted/40"}`}
      onContextMenu={onContextMenu}
    >
      <button
        type="button"
        className="min-w-0 flex-1 rounded-lg px-3 py-2.5 text-left select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        aria-current={selected && !multiSelected ? true : undefined}
        aria-pressed={multiSelected || undefined}
        aria-disabled={disabled}
        onClick={(event) => {
          if (!disabled) onSelect(event);
        }}
      >
        <span className="line-clamp-2 pr-7 text-sm/5 font-medium wrap-anywhere">
          <RequestThreadTitle
            environmentId={environmentId}
            threadId={item.threadId}
            fallback={view.title ?? "Incoming request"}
          />
        </span>
        <span className="mt-1 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {view.source}
            {view.project ? ` · ${view.project.label}` : ""}
          </span>
          <time dateTime={item.record.createdAt} className="shrink-0 tabular-nums">
            {formatRequestTime(item.record.createdAt, timestampFormat)}
          </time>
        </span>
        <span className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <RequestStatusBadge tone={requestTone(item, disabled && !outcomeKnown)}>
            {outcome}
          </RequestStatusBadge>
          <span className="min-w-0 truncate text-muted-foreground">{view.operation}</span>
          <RequestThreadStatus environmentId={environmentId} threadId={item.threadId} />
        </span>
      </button>
      <Link
        {...requestLink(environmentId, item.record.id, item.record.bindingDigest)}
        aria-label="Open exact request"
        className="absolute top-1 right-1 grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
      </Link>
    </article>
  );
}
/**
 * Who sent the request, where it will act and when it arrived. Sender context is as reported;
 * the destination resolves only the receiver's own envelope IDs.
 */
function RequestFacts({
  environmentId,
  item,
  view,
  children: received,
}: {
  environmentId: EnvironmentId;
  item: Item;
  view: ReturnType<typeof admissionPresentation>;
  children: ReactNode;
}) {
  const target = useRequestTarget(environmentId, item.record);
  return (
    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs [&_dd]:min-w-0 [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
      <dt>
        <T>From</T>
      </dt>
      <dd className="flex min-w-0 items-center gap-1.5">
        <MachineIcon label={view.source} aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0">
          <bdi>{view.source}</bdi>
          {view.project ? (
            <>
              {" · "}
              <bdi>{view.project.label}</bdi>
            </>
          ) : null}
        </span>
      </dd>
      <dt>
        <T>To</T>
      </dt>
      <dd>
        {target.projectName ? (
          <>
            <bdi>{target.projectName}</bdi>
            {target.projectState ? ` (${target.projectState})` : ""}
          </>
        ) : null}
        {target.projectName && target.threadName ? " / " : null}
        {target.threadName ? (
          <>
            <bdi>{target.threadName}</bdi>
            {target.threadState ? ` (${target.threadState})` : ""}
          </>
        ) : null}
        {!target.projectName && !target.threadName ? <T>This environment</T> : null}
      </dd>
      <dt>
        <T>Operation</T>
      </dt>
      <dd>{view.operation}</dd>
      <dt>
        <T>Received</T>
      </dt>
      <dd>{received}</dd>
    </dl>
  );
}
function CompactAccess({
  environmentId,
  access,
  selected,
  disabled,
  onSelect,
}: {
  environmentId: EnvironmentId;
  access: Access;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <article
      className={`flex min-w-0 items-start rounded-lg border ${selected ? "border-ring bg-accent" : "hover:bg-muted/40"}`}
    >
      <button
        type="button"
        className="min-w-0 flex-1 rounded-lg px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        aria-current={selected || undefined}
        aria-disabled={disabled}
        onClick={() => {
          if (!disabled) onSelect();
        }}
      >
        <span className="line-clamp-2 text-sm/5 font-medium wrap-anywhere">
          <RequestThreadTitle
            environmentId={environmentId}
            threadId={access.destinationThreadId}
            fallback={access.title}
          />
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground wrap-anywhere">
          <RequestEnvironmentLabel environmentId={access.origin} /> ·{" "}
          <AccessExpiry expiresAt={access.expiresAt} />
        </span>
        <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="text-muted-foreground">
            {disabled
              ? "Changed · refresh for current state"
              : access.state === "pending"
                ? "Awaiting confirmation"
                : access.state === "revoked"
                  ? "Access revoked"
                  : "Active access"}
          </span>
          <RequestThreadStatus
            environmentId={environmentId}
            threadId={access.destinationThreadId}
          />
        </span>
      </button>
      {access.destinationThreadId ? (
        <Link
          aria-label="Open exact thread"
          className="m-1 grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          {...threadLink(environmentId, access.destinationThreadId)}
        >
          <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
        </Link>
      ) : null}
    </article>
  );
}
function AccessDetail({
  environmentId,
  access,
  disabled,
  canRestore,
  canEdit,
  mutate,
  reviewAccessReadback,
  uncertain,
}: {
  uncertain: boolean;
  reviewAccessReadback: () => Promise<unknown>;
  environmentId: EnvironmentId;
  access: Access;
  disabled: boolean;
  canRestore: boolean;
  canEdit: boolean;
  mutate: (input: Mutation) => void;
}) {
  const [duration, setDuration] = useState("");
  return (
    <>
      <h3 className="text-sm font-medium wrap-anywhere">
        <RequestThreadTitle
          environmentId={environmentId}
          threadId={access.destinationThreadId}
          fallback={access.title}
        />
      </h3>
      <RequestThreadStatus environmentId={environmentId} threadId={access.destinationThreadId} />
      <p className="mt-1 text-xs text-muted-foreground">
        <RequestEnvironmentLabel environmentId={access.origin} />
      </p>
      <p className="my-4 text-xs">
        {access.state === "revoked"
          ? "Access revoked · "
          : access.state === "pending"
            ? "Awaiting confirmation · "
            : ""}
        <AccessExpiry expiresAt={access.expiresAt} />
      </p>
      {access.destinationThreadId ? (
        <div className="flex flex-wrap items-center gap-2">
          <DurationSelect value={duration} onChange={setDuration} disabled={disabled || !canEdit} />
          <Button
            size="sm"
            disabled={
              disabled || !duration || !canEdit || (access.state === "revoked" && !canRestore)
            }
            onClick={() =>
              mutate({
                action: access.state === "revoked" ? "restore" : "update",
                id: access.id,
                expectedGeneration: access.generation,
                durationSeconds: Number(duration) as Duration,
                commandId: randomUUID(),
              })
            }
          >
            {access.state === "revoked" ? "Restore access" : "Update access"}
          </Button>
        </div>
      ) : null}
      {uncertain ? (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          Outcome unknown. Do not repeat this access action. Refresh access to read the original
          command’s current successor. Missing or pruned evidence remains uncertain.
        </p>
      ) : null}
      {disabled ? (
        <Button
          size="compact"
          variant="outline"
          onClick={() => {
            void reviewAccessReadback();
          }}
        >
          Refresh access
        </Button>
      ) : null}
      <p className="mt-3 text-xs text-muted-foreground">
        {!canEdit
          ? "Access editing is unavailable on this receiver. "
          : access.state === "revoked" && !canRestore
            ? "Restore is unavailable on this receiver. "
            : ""}
        Choose a duration, then apply it. Restoring access does not release held messages.
      </p>
      <div className="mt-auto flex justify-end pt-6">
        <Button
          size="sm"
          variant="destructive"
          disabled={disabled || !canEdit || access.state === "revoked"}
          onClick={() =>
            mutate({
              action: "revoke",
              id: access.id,
              expectedGeneration: access.generation,
              commandId: randomUUID(),
            })
          }
        >
          Revoke access
        </Button>
      </div>
    </>
  );
}

function RetryControls({
  item,
  disabled,
  grants,
  mutate,
}: {
  item: Item;
  disabled: boolean;
  grants: boolean;
  mutate: (input: Mutation) => void;
}) {
  const [duration, setDuration] = useState(grants && item.grantEligible ? "" : "once");
  return (
    <div className="flex flex-wrap gap-2">
      {grants && item.grantEligible ? (
        <DurationSelect value={duration} onChange={setDuration} once disabled={disabled} />
      ) : null}
      <Button
        size="compact"
        variant="outline"
        disabled={disabled || !duration}
        onClick={() =>
          mutate({
            action: "retry",
            id: item.record.id,
            bindingDigest: item.record.bindingDigest,
            commandId: randomUUID(),
            ...(grants && item.grantEligible && duration !== "once"
              ? { durationSeconds: Number(duration) as Duration }
              : {}),
          })
        }
      >
        Retry launch
      </Button>
    </div>
  );
}

function LaunchEvidence({ item }: { item: Item }) {
  const gt = useGT();
  const result = item.launchResult;
  if (!result) return null;
  // Preparation and provider progress are not observed again after the launch receipt, so they
  // can differ from the thread now. Only an unrecorded value is called "not observed".
  const stage = (value: string) => (value === "unknown" ? gt`Not observed` : value);
  return (
    <div className="mt-4 space-y-2 rounded-md border p-3 text-xs">
      <dl
        className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&_dt]:text-muted-foreground"
        aria-label="Recorded launch stages"
      >
        <dt>Creation</dt>
        <dd>{result.stages.creation}</dd>
        <dt>Availability</dt>
        <dd>{result.stages.availability}</dd>
        <dt>Preparation</dt>
        <dd>{stage(result.stages.preparation)}</dd>
        <dt>Initial message</dt>
        <dd>{result.stages.initialMessage}</dd>
        <dt>Provider progress</dt>
        <dd>{stage(result.stages.providerProgress)}</dd>
        <dt>Recorded at</dt>
        <dd className="wrap-anywhere">{result.recordedAt}</dd>
      </dl>
      <p className="text-muted-foreground">
        {item.threadId
          ? gt`These stages are as recorded in the launch receipt. Preparation and provider progress are not observed again; see Target thread now for the live state.`
          : gt`These stages are as recorded in the launch receipt. Preparation and provider progress are not observed again.`}
      </p>
      {result.outcome === "not_created" ? (
        <p className="text-muted-foreground">Preparatory work may have occurred.</p>
      ) : null}
    </div>
  );
}
function DispatchEvidence({ item }: { item: Item }) {
  const gt = useGT();
  const result = item.dispatchResult;
  if (!result || result.outcome === "success") return null;
  return (
    <dl
      className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md border p-3 text-xs [&_dt]:text-muted-foreground"
      aria-label={gt`Recorded dispatch result`}
    >
      <dt>
        <T>Result</T>
      </dt>
      <dd>{result.outcome === "failure" ? gt`Failed` : gt`Unknown`}</dd>
      <dt>
        <T>Reason code</T>
      </dt>
      <dd className="wrap-anywhere">{result.reasonCode}</dd>
      {result.errorCode ? (
        <>
          <dt>
            <T>Error code</T>
          </dt>
          <dd className="wrap-anywhere">{result.errorCode}</dd>
        </>
      ) : null}
    </dl>
  );
}
/** Why a dispatched request is still unresolved, and what an inconclusive Recheck said. */
function WhyUnresolved({ item, notice }: { item: Item; notice: RecheckNotice | null }) {
  const gt = useGT();
  const m = useMessages();
  if (itemHomeView(item) !== "unresolved") return null;
  const lines = unresolvedExplanation(notice?.diagnosis ?? item.launchDiagnosis, m);
  if (lines.length === 0 && !notice) return null;
  return (
    <section
      aria-label={gt`Why unresolved`}
      className="mt-4 space-y-1 rounded-md border border-warning/30 bg-warning/6 p-3 text-xs"
    >
      <p className="font-medium">
        <T>Why unresolved</T>
      </p>
      {notice ? (
        <p role="status">
          {gt`Recheck read the current evidence and it is still not conclusive. Nothing was sent, created or changed, and you can recheck again.`}
        </p>
      ) : null}
      {lines.length ? (
        <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground wrap-anywhere">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
function RecoveryDetails({ receiver, item }: { receiver: EnvironmentId; item: Item }) {
  const [error, setError] = useState<string | null>(null);
  const { href } = useLinkProps(requestLink(receiver, item.record.id, item.record.bindingDigest));
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("recovery details"),
    onCopy: () => setError(null),
    onError: () => setError("Could not copy recovery details. Try again."),
  });
  return (
    <div className="mt-3 space-y-1">
      <Button
        size="compact"
        variant="outline"
        onClick={() => {
          if (href)
            copyToClipboard(
              recoveryDetailsText(receiver, item, new URL(href, window.location.href).href),
              undefined,
            );
        }}
      >
        {isCopied ? "Recovery details copied" : "Copy recovery details"}
      </Button>
      {error ? (
        <p role="alert" className="text-xs text-muted-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}
