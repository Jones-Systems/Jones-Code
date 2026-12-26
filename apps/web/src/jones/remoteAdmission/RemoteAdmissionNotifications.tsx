import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  attentionKey,
  bindingKey,
  type Item,
  type Mutation,
  type ReviewState,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CornerDownRightIcon,
  FolderCodeIcon,
  InfoIcon,
  Maximize2Icon,
  Minimize2Icon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { EnvironmentMachineIcon } from "../../components/EnvironmentMachineIcon";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { m } from "../i18n/messages";
import { cn } from "../../lib/utils";
import { useClientSettings } from "../../hooks/useSettings";
import { useProject, useThreadShell } from "../../state/entities";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { resolveMachineIdentity } from "../remoteAgentLineage/model";
import { SubagentTag } from "../remoteAgentLineage/SubagentTag";
import { requestWorkstreamSidebarFocus } from "../workstreams/workstreamSidebarFocus";
import { WorktreePublishNotifications } from "../worktreePublish/WorktreePublishNotifications";
import {
  approvalHeading,
  approvalReason,
  decidedLabel,
  decidedTone,
  decisionNeedsOwner,
} from "./approvalCard";
import {
  attentionRevision,
  dismissedIncoming,
  dismissedResults,
  receiverAttention,
  subscribeAttention,
} from "./attentionPersistence";
import {
  closeAllDecisions,
  closeDecision,
  forgetDecision,
  lingeringDecisions,
  recordDecision,
  useDecisions,
} from "./decidedRequests";
import { requestLink, threadLink } from "./navigation";
import { notificationResultDetail, resolvedOutcomeDetail } from "./outcomePresentation";
import { admissionPresentation } from "./presentation";
import { RequestReviewRow } from "./RequestReviewRow";
import { RequestStatusBadge } from "./RequestStatusBadge";
import { RequestThreadStatus, RequestThreadTitle } from "./RequestThreadStatus";
import { formatRequestTime } from "./requestTime";
import type { RequestTone } from "./requestTone";
import { ReviewControls } from "./ReviewControls";
import { useDecidedRowHeight, useExpiry, useFrozenRows, useReview } from "./reviewHooks";
import { reviewSupportKnownMissing, useReviewController } from "./reviewRuntime";
import { SenderProjectIcon } from "./SenderProjectIcon";
import { actionableAdmissions, admissionBindingKey } from "./store";
import { useAdmission } from "./useAdmission";

/** How long a healthy start, and the outcome of a decision, stay on screen. */
const STARTED_NOTICE_MS = 8_000;
const DECIDED_NOTICE_MS = 4_000;
/** After a row leaves, ignore a click that was aimed at what used to be under the pointer. */
const SHIFT_GUARD_MS = 700;

const NOTIFICATION_BASE_CLASS =
  "flex max-h-[calc(100dvh-var(--toast-header-offset)-5rem)] min-w-0 flex-1 items-start gap-2.5 overflow-y-auto overscroll-contain";

const NOTIFICATION_CLASS = `@container/notification ${NOTIFICATION_BASE_CLASS}`;

const REQUEST_LINK_CLASS =
  "inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

const canShowOwnerAttention = (state: ReviewState) =>
  state.capabilities?.canDecide === true && !state.loadFailed;

// The explicit external revision invalidates compiler-cached persistence reads even
// when the receiver's controller arrays have not changed (for example, dismissal).
function undismissedResults(
  receiver: EnvironmentId,
  results: readonly Item[],
  _attentionRevision: number,
) {
  return results.filter((item) => !dismissedResults.has(attentionKey(receiver, item)));
}

function receiverAttentionItems(
  receiver: EnvironmentId,
  incoming: readonly Item[],
  results: readonly Item[],
  attention: number,
) {
  return {
    hasIncoming: incoming.some(
      (item) =>
        item.record.status === "held" && !dismissedIncoming.has(attentionKey(receiver, item)),
    ),
    results: undismissedResults(receiver, results, attention),
  };
}

function incomingStackAttention(
  receiver: EnvironmentId,
  incoming: readonly Item[],
  _attentionRevision: number,
) {
  const records: Item[] = [];
  let dismissedCount = 0;
  for (const item of incoming) {
    if (dismissedIncoming.has(attentionKey(receiver, item))) dismissedCount++;
    else if (item.record.status === "held") records.push(item);
  }
  return { records, dismissedCount };
}

export function RemoteAdmissionNotifications() {
  const { environments } = useEnvironments();
  return (
    <>
      <WorktreePublishNotifications />
      {environments.map((environment) => (
        <EnvironmentNotifications
          key={environment.environmentId}
          receiver={environment.environmentId}
          label={environment.displayLabel}
        />
      ))}
    </>
  );
}

function EnvironmentNotifications({ receiver, label }: { receiver: EnvironmentId; label: string }) {
  const controller = useReviewController(receiver);
  return controller ? (
    <ReceiverNotifications receiver={receiver} label={label} />
  ) : (
    <LegacyNotifications receiver={receiver} label={label} />
  );
}

function ReceiverNotifications({ receiver, label }: { receiver: EnvironmentId; label: string }) {
  const state = useReview(receiver);
  const attention = useSyncExternalStore(subscribeAttention, attentionRevision);
  const visible = canShowOwnerAttention(state);
  const decisions = useDecisions(receiver);
  const { hasIncoming: hasHeld, results } = receiverAttentionItems(
    receiver,
    visible ? state.incoming : [],
    visible ? state.results : [],
    attention,
  );
  const hasIncoming =
    hasHeld || (visible && lingeringDecisions(decisions, state, state.incoming).length > 0);
  const incomingId = useRef<string | null>(null);
  const resultId = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the receiver result-feed lease and online/visibility listeners bound to this mounted notification owner; release listeners and stop its feed on unmount.
  useEffect(() => {
    state.controller.setAttentionPersistence(receiverAttention(receiver));
    const reconnect = () => {
      if (document.visibilityState !== "hidden") void state.controller.watchResults();
    };
    reconnect();
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
      state.controller.stopResults();
    };
  }, [state.controller, receiver]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile persistent attention with owned imperative incoming/result toasts; React renders their subscribed content while the toast manager owns their lifetime.
  useEffect(() => {
    if (hasIncoming && !incomingId.current) {
      let id: string | null = null;
      id = toastManager.add({
        timeout: 0,
        onRemove: () => {
          if (incomingId.current === id) incomingId.current = null;
        },
        data: {
          explicitDismissOnly: true,
          hideCopyButton: true,
          onClose: () => {
            const snapshot = state.controller.getSnapshot();
            for (const item of snapshot.incoming)
              dismissedIncoming.add(attentionKey(receiver, item));
            closeAllDecisions(receiver, snapshot);
            incomingId.current = null;
          },
          bodyContent: (
            <IncomingStack
              receiver={receiver}
              label={label}
              dismiss={() => {
                if (id === null || incomingId.current !== id) return;
                incomingId.current = null;
                toastManager.close(id);
              }}
            />
          ),
        },
      });
      incomingId.current = id;
    }
    if (results.length && !resultId.current) {
      let id: string | null = null;
      id = toastManager.add({
        timeout: 0,
        onRemove: () => {
          if (resultId.current === id) resultId.current = null;
        },
        data: {
          explicitDismissOnly: true,
          hideCopyButton: true,
          expandableFitWidth: true,
          onClose: () => {
            for (const item of state.controller.getSnapshot().results)
              dismissedResults.add(attentionKey(receiver, item));
            resultId.current = null;
          },
          bodyContent: (
            <CreatedStack
              receiver={receiver}
              label={label}
              dismiss={() => {
                if (id === null || resultId.current !== id) return;
                resultId.current = null;
                toastManager.close(id);
              }}
            />
          ),
        },
      });
      resultId.current = id;
    }
    if (!visible) {
      if (incomingId.current) toastManager.close(incomingId.current);
      if (resultId.current) toastManager.close(resultId.current);
      incomingId.current = null;
      resultId.current = null;
    }
  }, [visible, hasIncoming, results, state.controller, receiver, label]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close this notification owner's imperative incoming/result toast handles on unmount.
  useEffect(() => {
    const a = incomingId;
    const b = resultId;
    return () => {
      if (a.current) toastManager.close(a.current);
      if (b.current) toastManager.close(b.current);
    };
  }, []);
  return null;
}

function dismissRow(button: HTMLElement, dismiss: () => void) {
  const focused = button.ownerDocument.activeElement;
  // Clear the freeze's focus before the focused control is removed from the DOM.
  if (focused instanceof HTMLElement && button.closest("article")?.contains(focused)) {
    focused.blur();
  }
  dismiss();
}

function NotificationProjectIcon({
  environmentId,
  threadId,
  project,
}: {
  environmentId: EnvironmentId;
  threadId: string | null;
  project: ReturnType<typeof admissionPresentation>["project"];
}) {
  const shell = useThreadShell(
    threadId ? scopeThreadRef(environmentId, ThreadId.make(threadId)) : null,
  );
  const targetProject = useProject(
    shell?.projectId ? scopeProjectRef(environmentId, shell.projectId) : null,
  );
  const projectLabel = targetProject?.title ?? project?.label ?? null;
  const icon = targetProject ? (
    <ProjectFavicon project={targetProject} className="size-3.5 shrink-0" />
  ) : project ? (
    <SenderProjectIcon icon={project.icon} title={project.title} />
  ) : (
    <FolderCodeIcon className="size-3 shrink-0" />
  );
  const frameClass =
    "mt-0.5 inline-flex size-4 shrink-0 @max-[13rem]/notification:hidden items-center justify-center rounded-xs bg-muted/70 text-muted-foreground";
  if (!projectLabel) {
    return (
      <span aria-hidden="true" className={frameClass}>
        {icon}
      </span>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger render={<span data-project-label={projectLabel} className={frameClass} />}>
        <span aria-hidden="true" className="inline-flex items-center justify-center">
          {icon}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{projectLabel}</TooltipPopup>
    </Tooltip>
  );
}

function resolveEnvironmentMachine(
  environments: readonly EnvironmentPresentation[],
  environmentId: string | null | undefined,
  fallbackLabel: string,
): { readonly label: string; readonly kind: EnvironmentMachineKind } {
  const match = environmentId
    ? environments.find((entry) => entry.environmentId === environmentId)
    : undefined;
  if (match) {
    const label = match.displayLabel;
    const kind =
      match.serverConfig?.environment.platform.machine ?? resolveMachineIdentity(label).kind;
    return { label, kind };
  }
  const machine = resolveMachineIdentity(fallbackLabel);
  return { label: machine.shortLabel, kind: machine.kind };
}

function MachineRoute({
  sourceEnvironmentId,
  source,
  targetEnvironmentId,
  target,
  showIcon = true,
}: {
  sourceEnvironmentId?: string | null | undefined;
  source: string;
  targetEnvironmentId?: EnvironmentId | null | undefined;
  target: string;
  showIcon?: boolean;
}) {
  const { environments } = useEnvironments();
  const from = resolveEnvironmentMachine(environments, sourceEnvironmentId, source);
  const to = resolveEnvironmentMachine(environments, targetEnvironmentId, target);
  const same = !source || from.label === to.label;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
      {same ? (
        <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
          {showIcon ? (
            <EnvironmentMachineIcon
              kind={to.kind}
              label={to.label}
              aria-hidden="true"
              className="size-3 shrink-0"
            />
          ) : null}
          <span>{to.label}</span>
        </span>
      ) : (
        <>
          <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
            {showIcon ? (
              <EnvironmentMachineIcon
                kind={from.kind}
                label={from.label}
                aria-hidden="true"
                className="size-3 shrink-0"
              />
            ) : null}
            <span>{from.label}</span>
          </span>
          <ArrowRightIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-55" />
          <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
            {showIcon ? (
              <EnvironmentMachineIcon
                kind={to.kind}
                label={to.label}
                aria-hidden="true"
                className="size-3 shrink-0"
              />
            ) : null}
            <span>{to.label}</span>
          </span>
        </>
      )}
    </span>
  );
}

function ExpandWidthButton({ wide, onToggle }: { wide: boolean; onToggle: () => void }) {
  const gt = useGT();
  const label = wide ? gt`Collapse notification width` : gt`Expand notification width`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            aria-label={label}
            aria-expanded={wide}
            onClick={onToggle}
          />
        }
      >
        {wide ? <Minimize2Icon aria-hidden="true" /> : <Maximize2Icon aria-hidden="true" />}
      </TooltipTrigger>
      <TooltipPopup>{wide ? <T>Collapse</T> : <T>Expand</T>}</TooltipPopup>
    </Tooltip>
  );
}

function NotificationHeader({
  title,
  receiver,
  inboxLink = true,
}: {
  title: string;
  receiver: EnvironmentId;
  inboxLink?: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-0.5">
      <h3 className="min-w-0 text-sm/5 font-medium text-foreground wrap-anywhere">{title}</h3>
      {inboxLink ? (
        <Link
          className={REQUEST_LINK_CLASS}
          aria-label={gt`Open Requests`}
          {...requestLink(receiver)}
        >
          <T>Requests</T>
          <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
        </Link>
      ) : null}
    </div>
  );
}

// Wait until the user leaves a pinned row to move its actions. Keep the last row's
// individual dismiss button available after its siblings have been dismissed.
function useMultiRowLayout(count: number, frozen: boolean) {
  const [multi, setMulti] = useState(count > 1);
  if (!multi && !frozen && count > 1) setMulti(true);
  return multi;
}

function IncomingStatusIcon({
  hasPending,
  hasUncertain,
  resolvedItems,
}: {
  hasPending: boolean;
  hasUncertain: boolean;
  resolvedItems: readonly (Item | null)[];
}) {
  if (hasPending) {
    return (
      <ShieldAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 @max-[13rem]/notification:hidden text-warning"
      />
    );
  }
  const tones = resolvedItems
    .filter((item): item is Item => item !== null)
    .map((item) => decidedTone(item));
  if (tones.includes("error")) {
    return (
      <CircleAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 @max-[13rem]/notification:hidden text-destructive"
      />
    );
  }
  if (hasUncertain || tones.includes("warning")) {
    return (
      <TriangleAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 @max-[13rem]/notification:hidden text-warning"
      />
    );
  }
  if (
    resolvedItems.length > 0 &&
    tones.length === resolvedItems.length &&
    tones.every((tone) => tone === "success")
  ) {
    return (
      <CircleCheckIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 @max-[13rem]/notification:hidden text-success"
      />
    );
  }
  return (
    <InfoIcon
      aria-hidden="true"
      className="mt-0.5 size-4 shrink-0 @max-[13rem]/notification:hidden text-muted-foreground"
    />
  );
}

function IncomingStack({
  receiver,
  label,
  dismiss,
}: {
  receiver: EnvironmentId;
  label: string;
  dismiss: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const state = useReview(receiver);
  const attention = useSyncExternalStore(subscribeAttention, attentionRevision);
  const visible = canShowOwnerAttention(state);
  const decisions = useDecisions(receiver);
  const shiftedAt = useRef(Number.NEGATIVE_INFINITY);
  const { records, dismissedCount } = incomingStackAttention(receiver, state.incoming, attention);
  // Outcomes still being shown sit beside up to three pending requests, never in their place.
  const candidates = [
    ...lingeringDecisions(decisions, state, state.incoming),
    ...[...records].sort(newestFirst).slice(0, 3),
  ].sort(newestFirst);
  const frozen = useFrozenRows(candidates, (item) => bindingKey(item.record));
  const count = Math.max(records.length, state.currentHeldCount - dismissedCount);
  const isMulti = useMultiRowLayout(Math.max(count, candidates.length), frozen.frozen);
  const empty = candidates.length === 0 && frozen.rows.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the owned toast once no active or pinned rows remain.
  useEffect(() => {
    if (visible && empty) dismiss();
  }, [visible, empty, dismiss]);
  const soloItem = !isMulti ? (frozen.rows[0] ?? null) : null;
  const soloThread = useThreadShell(
    soloItem?.threadId ? scopeThreadRef(receiver, ThreadId.make(soloItem.threadId)) : null,
  );
  if (!visible || empty) return null;

  const rows = frozen.rows.map((item) => {
    const key = bindingKey(item.record);
    const held = records.some((entry) => bindingKey(entry.record) === key);
    const resolved = held ? null : (state.resolvedItems[key] ?? null);
    return {
      item,
      key,
      held,
      resolved,
      status: decisionStatus({
        held,
        resolved,
        pending: state.pending.has(key),
        uncertain: state.uncertain.has(key),
        resolve: resolveMessage,
      }),
    };
  });
  const soloStatus = isMulti ? null : (rows[0]?.status ?? null);
  const headerTitle = soloItem
    ? (soloStatus?.label ?? approvalHeading(soloItem, soloThread, resolveMessage))
    : count === 0
      ? rows.some((row) => !row.resolved && row.status?.needsOwner)
        ? gt`Outcome unknown`
        : gt`Requests updated`
      : count === 1
        ? gt`1 approval requested`
        : gt`${{ count }} approvals requested`;
  const receiverMachine = resolveMachineIdentity(label);
  const currentPolicyRevision = state.policyRevision ?? state.page?.policyRevision;
  const blocked = state.loadFailed
    ? gt`Review unavailable; refresh Requests.`
    : state.policyBarrier
      ? gt`Evaluator settings are changing.`
      : null;

  return (
    <section aria-label={`Incoming approval requests on ${label}`} className={NOTIFICATION_CLASS}>
      <IncomingStatusIcon
        hasPending={isMulti ? count > 0 : soloStatus === null}
        hasUncertain={rows.some((row) => !row.resolved && row.status?.needsOwner)}
        resolvedItems={rows.filter((row) => !row.held).map((row) => row.resolved)}
      />
      <div className="min-w-0 flex-1">
        {/* A single request's row links to it beside the thread title. */}
        <NotificationHeader receiver={receiver} inboxLink={!soloItem} title={headerTitle} />
        {isMulti ? (
          <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
            <EnvironmentMachineIcon
              kind={receiverMachine.kind}
              label={label}
              aria-hidden="true"
              className="size-3 shrink-0"
            />
            <span className="wrap-anywhere">{gt`Incoming to ${{ label }}`}</span>
          </p>
        ) : null}
        <div {...frozen.handlers} className="mt-2 divide-y divide-border/70">
          {rows.map(({ item, key, resolved, status }) => (
            <IncomingRow
              key={key}
              item={item}
              resolved={resolved}
              status={status}
              receiver={receiver}
              label={label}
              multi={isMulti}
              disabled={blocked}
              approveDisabled={
                !blocked &&
                currentPolicyRevision !== undefined &&
                item.record.envelope.receiverPolicy.revision !== currentPolicyRevision
                  ? gt`Evaluator settings changed. Review in Requests.`
                  : null
              }
              grants={state.capabilities?.features.has("grants") ?? false}
              dismiss={() => {
                dismissedIncoming.add(attentionKey(receiver, item));
                forgetDecision(receiver, key);
                frozen.evict(key);
              }}
              expire={() => {
                shiftedAt.current = performance.now();
                closeDecision(receiver, key, resolved);
                frozen.evict(key);
              }}
              decide={(input) => {
                if (performance.now() - shiftedAt.current < SHIFT_GUARD_MS) return false;
                if (reviewSupportKnownMissing(receiver)) return false;
                recordDecision(receiver, item);
                void state.controller.mutate(input);
                return true;
              }}
            />
          ))}
        </div>
        {count > 3 ? (
          <div className="mt-2 border-t border-border/70 pt-2">
            <Link
              {...requestLink(receiver)}
              className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <span>{gt`+${{ count: count - 3 }} more in Requests`}</span>
              <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
            </Link>
          </div>
        ) : null}
      </div>
    </section>
  );
}

const newestFirst = (a: Item, b: Item) =>
  b.record.createdAt.localeCompare(a.record.createdAt) || b.record.id.localeCompare(a.record.id);

interface DecisionStatus {
  readonly label: string;
  readonly tone: RequestTone;
  /** The effect failed or is unknown, so the row stays until the owner dismisses it. */
  readonly needsOwner: boolean;
  readonly expires: boolean;
}

/** What replaces a row's controls once it is decided, or null while it still needs a decision. */
function decisionStatus({
  held,
  resolved,
  pending,
  uncertain,
  resolve,
}: {
  held: boolean;
  resolved: Item | null;
  pending: boolean;
  uncertain: boolean;
  resolve: ReturnType<typeof useMessages>;
}): DecisionStatus | null {
  if (held && pending)
    return {
      label: resolve(msg("Recording this decision…")),
      tone: "neutral",
      needsOwner: false,
      expires: false,
    };
  if (held && !uncertain) return null;
  const needsOwner = decisionNeedsOwner(resolved, uncertain);
  if (resolved)
    return {
      label: decidedLabel(resolved, resolve),
      tone: decidedTone(resolved),
      needsOwner,
      expires: !needsOwner,
    };
  return uncertain
    ? {
        label: resolve(msg("Outcome unknown · do not resend")),
        tone: "warning",
        needsOwner,
        expires: false,
      }
    : {
        label: resolve(msg("Resolved · open Request for outcome")),
        tone: "neutral",
        needsOwner,
        expires: true,
      };
}

/** Moves keyboard focus on before a row leaves; a pointer user's focus is simply released. */
function releaseRowFocus(row: HTMLElement | null) {
  const focused = row?.ownerDocument.activeElement;
  if (!row || !(focused instanceof HTMLElement) || !row.contains(focused)) return;
  const next = row.nextElementSibling ?? row.previousElementSibling;
  const link = next?.querySelector<HTMLElement>("a");
  if (link && focused.matches(":focus-visible")) link.focus();
  else focused.blur();
}

/** One fact in a wrapping line. Its separator sits before it, so none is left at a line's end. */
function RowFact({ separated = true, children }: { separated?: boolean; children: ReactNode }) {
  return (
    <span className="relative min-w-0 pl-3 wrap-anywhere">
      {separated ? (
        <span aria-hidden="true" className="absolute left-0 w-3 text-center opacity-50">
          ·
        </span>
      ) : null}
      {children}
    </span>
  );
}

function IncomingRow({
  item,
  resolved,
  status,
  receiver,
  label,
  multi,
  disabled,
  approveDisabled,
  grants,
  dismiss,
  expire,
  decide,
}: {
  item: Item;
  resolved: Item | null;
  status: DecisionStatus | null;
  receiver: EnvironmentId;
  label: string;
  multi: boolean;
  disabled: string | null;
  approveDisabled: string | null;
  grants: boolean;
  dismiss: () => void;
  expire: () => void;
  /** Returns false when the click was not acted on. */
  decide: (input: Mutation) => boolean;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { environments } = useEnvironments();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const row = useRef<HTMLElement>(null);
  const titleLink = useRef<HTMLAnchorElement>(null);
  const activeItem = resolved ?? item;
  const thread = useThreadShell(
    item.threadId ? scopeThreadRef(receiver, ThreadId.make(item.threadId)) : null,
  );
  useDecidedRowHeight(row, status !== null);
  useExpiry(status?.expires ? DECIDED_NOTICE_MS : null, () => {
    releaseRowFocus(row.current);
    expire();
  });
  const view = admissionPresentation(activeItem.record);
  const resolvedSource = resolveEnvironmentMachine(
    environments,
    view.sourceEnvironmentId,
    view.source,
  );
  const failure =
    !status &&
    (item.record.category === "evaluation_unavailable" ||
      item.record.category === "evaluation_interrupted");
  const showRowDismiss = multi && (failure || status?.needsOwner === true);
  const outcomeDetail = resolved ? resolvedOutcomeDetail(resolved, resolveMessage) : null;
  const reason = approvalReason(item, resolveMessage);
  const asked = formatRequestTime(item.record.createdAt, timestampFormat);
  return (
    <article ref={row} className="min-w-0 py-2.5 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-start gap-2">
        <NotificationProjectIcon
          environmentId={receiver}
          threadId={activeItem.threadId}
          project={view.project}
        />
        <div className="min-w-0 flex-1">
          {multi && !status ? (
            <p className="text-xs font-medium text-muted-foreground wrap-anywhere">
              {approvalHeading(item, thread, resolveMessage)}
            </p>
          ) : null}
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-2 gap-y-0.5">
            <Link
              ref={titleLink}
              className="min-w-0 flex-1 basis-32 text-sm/5 font-medium text-foreground underline-offset-2 wrap-anywhere hover:underline"
              {...requestLink(receiver, item.record.id, item.record.bindingDigest)}
            >
              <RequestThreadTitle
                environmentId={receiver}
                threadId={activeItem.threadId}
                fallback={view.title ?? gt`Incoming request`}
              />
            </Link>
            <span className="flex shrink-0 items-center gap-0.5">
              <Link
                className={REQUEST_LINK_CLASS}
                aria-label={gt`Open exact request`}
                {...requestLink(receiver, item.record.id, item.record.bindingDigest)}
              >
                <span>
                  <T>Request</T>
                </span>
                <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
              </Link>
              {showRowDismiss ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-micro"
                        variant="ghost-muted"
                        aria-label={gt`Dismiss request attention`}
                        onClick={(event) => dismissRow(event.currentTarget, dismiss)}
                      />
                    }
                  >
                    <XIcon aria-hidden="true" />
                  </TooltipTrigger>
                  <TooltipPopup>
                    <T>Dismiss</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </span>
          </div>
          {/* Clips the left edge, where the separator of a fact that starts a line falls. */}
          <div className="mt-0.5 min-w-0 text-xs text-muted-foreground [clip-path:inset(0_-100vw_0_0)]">
            <div className="-ml-3 flex flex-wrap gap-y-1">
              <RowFact separated={false}>
                {multi ? (
                  resolvedSource.label
                ) : (
                  <MachineRoute
                    sourceEnvironmentId={view.sourceEnvironmentId}
                    source={view.source}
                    targetEnvironmentId={receiver}
                    target={label}
                  />
                )}
              </RowFact>
              <RowFact>
                {thread
                  ? gt`Started ${{ time: formatRequestTime(thread.createdAt, timestampFormat) }}`
                  : view.operation}
              </RowFact>
              <RowFact>{gt`Asked ${{ time: asked }}`}</RowFact>
            </div>
          </div>
          <p
            data-slot="approval-reason"
            className="mt-1 line-clamp-3 text-xs text-foreground/85 wrap-anywhere"
          >
            {status ? (
              <T>
                <span className="font-medium">Why you were asked:</span> <Var>{reason}</Var>
              </T>
            ) : (
              <T>
                <span className="font-medium">Why you're being asked:</span> <Var>{reason}</Var>
              </T>
            )}
          </p>
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground wrap-anywhere">
            {view.message.slice(0, 280)}
          </p>
        </div>
      </div>
      {/* The outcome takes the controls' place; `useDecidedRowHeight` keeps the row from shrinking. */}
      <div className="mt-2.5 min-h-7">
        {status ? null : (
          <ReviewControls
            item={item}
            disabled={disabled}
            approveDisabled={approveDisabled}
            grantSupported={grants}
            reserveStatusSpace={false}
            mutate={(input) => {
              // The clicked button is about to go, so keep focus in the row that reports the outcome.
              if (decide(input)) titleLink.current?.focus({ preventScroll: true });
            }}
          />
        )}
        <div role="status" className="space-y-1">
          {status ? (
            <>
              {/* A single request's header already shows this label. */}
              <span className={multi ? undefined : "sr-only"}>
                <RequestStatusBadge tone={status.tone}>{status.label}</RequestStatusBadge>
              </span>
              {outcomeDetail ? (
                <p className="text-xs text-muted-foreground wrap-anywhere">{outcomeDetail}</p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function creationTitle(item: Item) {
  if (item.outcome === "created") {
    if (item.availability === "deleted") return m(msg("Remote thread deleted"));
    if (item.availability === "available" && !notificationResultDetail(item))
      return m(msg("Remote thread started"));
    return m(msg("Remote thread created"));
  }
  if (item.outcome === "unknown") return m(msg("Remote thread unconfirmed"));
  return m(msg("Remote thread failed"));
}

function creationSummary(items: readonly Item[]) {
  const created = items.filter((item) => item.outcome === "created").length;
  const failed = items.filter(
    (item) => item.outcome === "failed" || item.outcome === "not_created",
  ).length;
  const unknown = items.filter((item) => item.outcome === "unknown").length;
  return [
    created ? `${created} created` : null,
    failed ? `${failed} failed` : null,
    unknown ? `${unknown} unconfirmed` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function creationOutcomeBadge(item: Item): {
  label: string;
  variant: "error" | "warning" | "secondary";
} | null {
  if (item.outcome === "created") {
    if (item.availability === "available") return null;
    if (item.availability === "deleted") return { label: m(msg("Deleted")), variant: "secondary" };
    return { label: m(msg("Unconfirmed")), variant: "warning" };
  }
  if (item.outcome === "unknown") return { label: m(msg("Unconfirmed")), variant: "warning" };
  if (item.outcome === "not_created") return { label: m(msg("Not created")), variant: "error" };
  return { label: m(msg("Failed")), variant: "error" };
}

function isHealthyStarted(item: Item) {
  return (
    item.outcome === "created" &&
    item.availability === "available" &&
    Boolean(item.threadId) &&
    notificationResultDetail(item) === null
  );
}

function CreationStatusIcon({
  items,
  className = "size-3.5 shrink-0 @max-[13rem]/notification:hidden",
}: {
  items: readonly Item[];
  className?: string;
}) {
  const hasFailure = items.some(
    (item) => item.outcome === "failed" || item.outcome === "not_created",
  );
  if (hasFailure) {
    return <CircleAlertIcon aria-hidden="true" className={cn(className, "text-destructive")} />;
  }
  const hasWarning = items.some(
    (item) =>
      item.outcome === "unknown" ||
      (item.outcome === "created" && notificationResultDetail(item) !== null),
  );
  if (hasWarning) {
    return <TriangleAlertIcon aria-hidden="true" className={cn(className, "text-warning")} />;
  }
  return <CircleCheckIcon aria-hidden="true" className={cn(className, "text-success")} />;
}

function CreatedWorkstream({
  environmentId,
  threadId,
  parentRef,
}: {
  environmentId: EnvironmentId;
  threadId: string;
  parentRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null;
}) {
  const gt = useGT();
  const { state } = usePersonalWorkstreams();
  const ownWorkstreamId = state.assignmentsByThreadKey.get(
    personalThreadKey({ environmentId, id: ThreadId.make(threadId) }),
  )?.workstreamId;
  const parentWorkstreamId =
    ownWorkstreamId === undefined && parentRef !== null
      ? state.assignmentsByThreadKey.get(
          personalThreadKey({ environmentId: parentRef.environmentId, id: parentRef.threadId }),
        )?.workstreamId
      : undefined;
  const workstreamId = ownWorkstreamId ?? parentWorkstreamId;
  const workstream = workstreamId
    ? state.workstreams.find((candidate) => candidate.id === workstreamId)
    : undefined;

  if (!workstream) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full border border-muted-foreground/65"
        />
        <span className="truncate">
          <T>Unassigned</T>
        </span>
      </span>
    );
  }

  const label = gt`Focus workstream ${{ name: workstream.name }} in sidebar`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="remote-toast-workstream"
            aria-label={label}
            className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground/85 outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={(event) => {
              event.stopPropagation();
              requestWorkstreamSidebarFocus(workstream.id);
            }}
          />
        }
      >
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
          style={workstream.color ? { backgroundColor: workstream.color } : undefined}
        />
        <span className="truncate">{workstream.name}</span>
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function CreatedStack({
  receiver,
  label,
  dismiss,
}: {
  receiver: EnvironmentId;
  label: string;
  dismiss: () => void;
}) {
  const gt = useGT();
  const state = useReview(receiver);
  const attention = useSyncExternalStore(subscribeAttention, attentionRevision);
  const [wide, setWide] = useState(false);
  const visible = canShowOwnerAttention(state);
  const rows = undismissedResults(receiver, state.results, attention);
  const frozen = useFrozenRows(rows, (item) => attentionKey(receiver, item));
  const isMulti = useMultiRowLayout(rows.length, frozen.frozen);
  const empty = rows.length === 0 && frozen.rows.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the owned toast once no active or pinned rows remain.
  useEffect(() => {
    if (visible && empty) dismiss();
  }, [visible, empty, dismiss]);
  if (!visible || empty) return null;

  const soloItem = !isMulti ? frozen.rows[0] : null;
  const soloHealthy = soloItem !== null && soloItem !== undefined && isHealthyStarted(soloItem);
  const summarySource = rows.length > 0 ? rows : frozen.rows;
  const toggleWide = () => setWide((current) => !current);
  const expireStarted = (item: Item) => {
    const key = attentionKey(receiver, item);
    // Recorded like a dismissal, so a reload, reconnect or later result cannot raise it again.
    dismissedResults.add(key);
    frozen.evict(key);
  };

  const sectionClass = wide ? NOTIFICATION_BASE_CLASS : NOTIFICATION_CLASS;

  if (soloHealthy) {
    return (
      <section
        aria-label={gt`Remote thread started on ${{ label }}`}
        data-slot={wide ? "toast-expandable-panel" : undefined}
        className={sectionClass}
        {...frozen.handlers}
      >
        <CreatedRow
          receiver={receiver}
          item={soloItem}
          label={label}
          wide={wide}
          inlineRequestLink
          onToggleWide={toggleWide}
          dismiss={null}
          paused={frozen.frozen}
          expire={() => expireStarted(soloItem)}
        />
      </section>
    );
  }

  return (
    <section
      aria-label={`Thread creation results on ${label}`}
      data-slot={wide ? "toast-expandable-panel" : undefined}
      className={cn(sectionClass, "flex-col gap-0")}
    >
      <div className="flex w-full min-w-0 items-center justify-between gap-2 border-b border-border/70 pb-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <CreationStatusIcon items={summarySource} />
          <h3 className="min-w-0 text-xs font-semibold text-foreground wrap-anywhere">
            {soloItem ? creationTitle(soloItem) : creationSummary(summarySource)}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <ExpandWidthButton wide={wide} onToggle={toggleWide} />
          <Link
            className={REQUEST_LINK_CLASS}
            aria-label={soloItem ? gt`Open exact request` : gt`Open Requests`}
            {...requestLink(receiver, soloItem?.record.id, soloItem?.record.bindingDigest)}
          >
            {soloItem ? <T>Request</T> : <T>Requests</T>}
            <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
          </Link>
        </div>
      </div>
      <div {...frozen.handlers} className="mt-1.5 w-full min-w-0 divide-y divide-border/60">
        {frozen.rows.map((item) => {
          const key = attentionKey(receiver, item);
          return (
            <CreatedRow
              key={key}
              receiver={receiver}
              item={item}
              label={label}
              wide={wide}
              inlineRequestLink={isMulti}
              dismiss={
                isMulti
                  ? () => {
                      dismissedResults.add(key);
                      frozen.evict(key);
                    }
                  : null
              }
              paused={frozen.frozen}
              expire={() => expireStarted(item)}
            />
          );
        })}
      </div>
    </section>
  );
}

function CreatedRow({
  receiver,
  item,
  label,
  wide,
  inlineRequestLink,
  onToggleWide,
  dismiss,
  paused,
  expire,
}: {
  receiver: EnvironmentId;
  item: Item;
  label: string;
  wide: boolean;
  inlineRequestLink: boolean;
  onToggleWide?: (() => void) | undefined;
  dismiss: (() => void) | null;
  paused: boolean;
  expire: () => void;
}) {
  const gt = useGT();
  const healthy = isHealthyStarted(item);
  useExpiry(healthy && !paused ? STARTED_NOTICE_MS : null, expire);
  const view = admissionPresentation(item.record);
  const available =
    item.outcome === "created" && item.availability === "available" && item.threadId;
  const shell = useThreadShell(
    available ? scopeThreadRef(receiver, ThreadId.make(available)) : null,
  );
  const delegated = shell?.delegatedFrom ?? view.delegatedFrom;
  const isSubagent = Boolean(delegated || shell?.lineage.relationshipToParent === "subagent");
  const parentRef = delegated
    ? scopeThreadRef(delegated.environmentId, delegated.threadId)
    : shell?.lineage.parentThreadId
      ? scopeThreadRef(receiver, shell.lineage.parentThreadId)
      : null;
  const parentShell = useThreadShell(parentRef);
  const parentTitle = isSubagent
    ? parentShell?.title || delegated?.title || (parentRef ? gt`Parent thread` : null)
    : null;
  const sourceEnvironmentId = view.sourceEnvironmentId ?? delegated?.environmentId ?? null;
  const badge = creationOutcomeBadge(item);
  const detail = notificationResultDetail(item);

  return (
    <article className="w-full min-w-0 py-1.5 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-start gap-2">
        <NotificationProjectIcon
          environmentId={receiver}
          threadId={available || null}
          project={view.project}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center justify-between gap-1.5 @max-[13rem]/notification:flex-wrap">
            <Link
              className={cn(
                "min-w-0 flex-1 font-medium text-foreground underline-offset-2 hover:underline",
                dismiss ? "text-xs/5" : "text-sm/5",
                wide ? "wrap-anywhere" : "truncate",
              )}
              aria-label={available ? gt`Open exact thread` : undefined}
              {...(available
                ? threadLink(receiver, available)
                : requestLink(receiver, item.record.id, item.record.bindingDigest))}
            >
              <RequestThreadTitle
                environmentId={receiver}
                threadId={available || null}
                fallback={view.title ?? gt`Remote thread`}
              />
            </Link>
            {onToggleWide || inlineRequestLink || dismiss ? (
              <div className="flex max-w-full shrink-0 items-center gap-0.5">
                {onToggleWide ? <ExpandWidthButton wide={wide} onToggle={onToggleWide} /> : null}
                {inlineRequestLink ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          aria-label={gt`Open exact request`}
                          render={
                            <Link
                              {...requestLink(receiver, item.record.id, item.record.bindingDigest)}
                            />
                          }
                        />
                      }
                    >
                      <ArrowUpRightIcon aria-hidden="true" />
                    </TooltipTrigger>
                    <TooltipPopup>
                      <T>Open request</T>
                    </TooltipPopup>
                  </Tooltip>
                ) : null}
                {dismiss ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          aria-label={gt`Dismiss result attention`}
                          onClick={(event) => dismissRow(event.currentTarget, dismiss)}
                        />
                      }
                    >
                      <XIcon aria-hidden="true" />
                    </TooltipTrigger>
                    <TooltipPopup>
                      <T>Dismiss</T>
                    </TooltipPopup>
                  </Tooltip>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1 overflow-hidden">
              <MachineRoute
                sourceEnvironmentId={sourceEnvironmentId}
                source={view.source}
                targetEnvironmentId={receiver}
                target={label}
                showIcon={!dismiss}
              />
              {available ? (
                <>
                  <span aria-hidden="true" className="shrink-0 opacity-50">
                    ·
                  </span>
                  <CreatedWorkstream
                    environmentId={receiver}
                    threadId={available}
                    parentRef={parentRef}
                  />
                  {isSubagent ? <SubagentTag /> : null}
                </>
              ) : null}
            </span>
            {available ? (
              <RequestThreadStatus environmentId={receiver} threadId={available} compact />
            ) : badge ? (
              <>
                <span className="shrink-0 @max-[13rem]/notification:hidden">
                  <Badge size="sm" variant={badge.variant}>
                    {badge.label}
                  </Badge>
                </span>
                <span className="hidden shrink-0 font-medium wrap-anywhere @max-[13rem]/notification:inline">
                  {badge.label}
                </span>
              </>
            ) : null}
          </div>
          {isSubagent && parentRef && parentTitle ? (
            <div
              data-slot="remote-toast-parent"
              className="mt-0.5 flex min-w-0 items-center gap-1 text-2xs text-muted-foreground"
            >
              <CornerDownRightIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-60" />
              <Link
                aria-label={gt`Open parent thread`}
                className={cn(
                  "min-w-0 text-foreground/75 underline-offset-2 hover:text-foreground hover:underline",
                  wide ? "wrap-anywhere" : "truncate",
                )}
                {...threadLink(parentRef.environmentId, parentRef.threadId)}
              >
                {parentTitle}
              </Link>
            </div>
          ) : null}
          {healthy ? (
            <p className="mt-0.5 flex items-center gap-1 text-xs text-foreground/85">
              <CircleCheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
              <span className="wrap-anywhere">
                {item.record.resolvedBy ? (
                  <T>Started after you approved it.</T>
                ) : item.attempt === "original" && !item.accessId ? (
                  <T>Started. No approval was needed.</T>
                ) : (
                  <T>Started.</T>
                )}
              </span>
            </p>
          ) : null}
          {detail ? (
            <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">{detail}</p>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function LegacyNotifications({ receiver, label }: { receiver: EnvironmentId; label: string }) {
  const state = useAdmission(receiver);
  const toast = useRef<string | null>(null);
  const records = actionableAdmissions(state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the legacy owner snapshot with its imperative toast handle without changing admission decisions or dismissal keys.
  useEffect(() => {
    const unseen = records.some(
      (record) => !dismissedIncoming.has(JSON.stringify([receiver, admissionBindingKey(record)])),
    );
    if (!state.loadFailed && unseen && !toast.current) {
      let id: string | null = null;
      id = toastManager.add({
        timeout: 0,
        title: `${records.length} incoming approval request${records.length === 1 ? "" : "s"} · ${label}`,
        onRemove: () => {
          if (toast.current === id) toast.current = null;
        },
        data: {
          explicitDismissOnly: true,
          hideCopyButton: true,
          onClose: () => {
            for (const record of records)
              dismissedIncoming.add(JSON.stringify([receiver, admissionBindingKey(record)]));
            toast.current = null;
          },
          bodyContent: <LegacyStack receiver={receiver} label={label} />,
        },
      });
      toast.current = id;
    }
    if ((state.loadFailed || records.length === 0) && toast.current) {
      toastManager.close(toast.current);
      toast.current = null;
    }
  }, [state.loadFailed, records, receiver, label]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the legacy notification owner's imperative toast handle on unmount.
  useEffect(() => {
    const owned = toast;
    return () => {
      if (owned.current) toastManager.close(owned.current);
    };
  }, []);
  return null;
}

function LegacyStack({ receiver, label }: { receiver: EnvironmentId; label: string }) {
  const gt = useGT();
  const state = useAdmission(receiver);
  const rows = actionableAdmissions(state);
  const frozen = useFrozenRows(rows.slice(0, 3), admissionBindingKey);
  const title =
    rows.length === 1
      ? gt`1 approval requested · ${{ label }}`
      : gt`${{ count: rows.length }} approvals requested · ${{ label }}`;
  return (
    <section
      aria-label={gt`Incoming approval requests on ${{ label }}`}
      className={NOTIFICATION_CLASS}
    >
      <ShieldAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 @max-[13rem]/notification:hidden text-warning"
      />
      <div className="min-w-0 flex-1 space-y-2" {...frozen.handlers}>
        <NotificationHeader title={title} receiver={receiver} />
        {frozen.rows.map((record) => (
          <RequestReviewRow
            key={admissionBindingKey(record)}
            environmentId={receiver}
            record={record}
            policyRevision={state.snapshot?.policy.revision ?? ""}
            blocked={
              state.loadFailed || frozen.isGone(record)
                ? "Review unavailable or resolved"
                : state.deciding.has(admissionBindingKey(record))
                  ? "Recording this decision…"
                  : state.unconfirmed.has(admissionBindingKey(record))
                    ? "Outcome unknown"
                    : state.policyBusy
                      ? "Evaluator settings are changing"
                      : null
            }
            onDecide={(input) => {
              void state.store.decide(input);
            }}
          />
        ))}
        <p className="text-xs text-muted-foreground">
          <T>Legacy review · at most 200 records. Access and creation updates unavailable.</T>
        </p>
      </div>
    </section>
  );
}
