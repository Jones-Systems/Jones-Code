import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  attentionKey,
  bindingKey,
  type Item,
  type ReviewState,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { toastManager } from "../../components/ui/toast";
import { Button } from "../../components/ui/button";
import { useEnvironments } from "../../state/environments";
import { admissionBindingKey, actionableAdmissions } from "./store";
import { RequestReviewRow } from "./RequestReviewRow";
import { useAdmission } from "./useAdmission";
import { reviewSupportKnownMissing, useReviewController } from "./reviewRuntime";
import { useFrozenRows, useReview } from "./reviewHooks";
import { requestLink, threadLink } from "./navigation";
import { admissionPresentation } from "./presentation";
import { ReviewControls } from "./ReviewControls";
import { RequestThreadTitle, RequestThreadStatus } from "./RequestThreadStatus";
import { WorktreePublishNotifications } from "../worktreePublish/WorktreePublishNotifications";

import {
  attentionRevision,
  subscribeAttention,
  dismissedIncoming,
  dismissedResults,
  receiverAttention,
} from "./attentionPersistence";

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
    hasIncoming: incoming.some((item) => !dismissedIncoming.has(attentionKey(receiver, item))),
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
  const { hasIncoming, results } = receiverAttentionItems(
    receiver,
    visible ? state.incoming : [],
    visible ? state.results : [],
    attention,
  );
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
            for (const item of state.controller.getSnapshot().incoming)
              dismissedIncoming.add(attentionKey(receiver, item));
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
function StackHeader({
  title,
  receiver,
  collapsed,
  toggle,
}: {
  title: string;
  receiver: string;
  collapsed: boolean;
  toggle: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <Button
        className="min-w-0 flex-1 justify-start whitespace-normal text-left"
        size="sm"
        variant="ghost"
        aria-expanded={!collapsed}
        onClick={toggle}
      >
        {collapsed ? "▸" : "▾"} {title}
      </Button>
      <Link className="p-2 text-3xs" {...requestLink(receiver)} aria-label="Open Requests">
        ↗
      </Link>
    </div>
  );
}

function dismissRow(button: HTMLElement, dismiss: () => void) {
  const focused = button.ownerDocument.activeElement;
  // Clear the freeze's focus before the focused control is removed from the DOM.
  if (focused instanceof HTMLElement && button.closest("article")?.contains(focused)) {
    focused.blur();
  }
  dismiss();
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
  const state = useReview(receiver);
  const attention = useSyncExternalStore(subscribeAttention, attentionRevision);
  const [collapsed, setCollapsed] = useState(false);
  const visible = canShowOwnerAttention(state);
  const { records, dismissedCount } = incomingStackAttention(receiver, state.incoming, attention);
  const sorted = [...records].sort(
    (a, b) =>
      b.record.createdAt.localeCompare(a.record.createdAt) ||
      b.record.id.localeCompare(a.record.id),
  );
  const frozen = useFrozenRows(sorted.slice(0, 3), (item) => bindingKey(item.record));
  const count = Math.max(records.length, state.currentHeldCount - dismissedCount);
  const empty = records.length === 0 && frozen.rows.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the owned toast once no active or pinned rows remain.
  useEffect(() => {
    if (visible && empty) dismiss();
  }, [visible, empty, dismiss]);
  if (!visible || empty) return null;
  return (
    <section aria-label={`Incoming approval requests on ${label}`} className="min-w-0 space-y-2">
      <StackHeader
        title={`${count} incoming approval request${count === 1 ? "" : "s"}`}
        receiver={receiver}
        collapsed={collapsed}
        toggle={() => setCollapsed(!collapsed)}
      />
      {!collapsed ? (
        <div {...frozen.handlers} className="space-y-3">
          <p className="text-xs text-muted-foreground">Incoming to {label}</p>
          {frozen.rows.map((item) => {
            const current = records.find(
              (entry) => bindingKey(entry.record) === bindingKey(item.record),
            );
            const key = bindingKey(item.record);
            const currentPolicyRevision = state.policyRevision ?? state.page?.policyRevision;
            const blocked = !current
              ? "Resolved · controls disabled"
              : state.loadFailed
                ? "Review unavailable; refresh Requests."
                : state.policyBarrier
                  ? "Evaluator settings are changing."
                  : state.pending.has(key)
                    ? "Recording this decision…"
                    : state.uncertain.has(key)
                      ? "Outcome unknown · do not resend"
                      : null;
            const approveBlocked =
              !blocked &&
              currentPolicyRevision !== undefined &&
              item.record.envelope.receiverPolicy.revision !== currentPolicyRevision
                ? "Evaluator settings changed. Review in Requests."
                : null;
            return (
              <IncomingRow
                key={key}
                item={item}
                receiver={receiver}
                disabled={blocked}
                approveDisabled={approveBlocked}
                grants={state.capabilities?.features.has("grants") ?? false}
                dismiss={() => {
                  dismissedIncoming.add(attentionKey(receiver, item));
                  frozen.evict(key);
                }}
                decide={(input) => {
                  if (!reviewSupportKnownMissing(receiver)) void state.controller.mutate(input);
                }}
              />
            );
          })}
          {count > 3 ? (
            <Link {...requestLink(receiver)} className="text-xs underline">
              {count - 3} more in Requests
            </Link>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
function IncomingRow({
  item,
  receiver,
  disabled,
  approveDisabled,
  grants,
  dismiss,
  decide,
}: {
  item: Item;
  receiver: EnvironmentId;
  disabled: string | null;
  approveDisabled?: string | null | undefined;
  grants: boolean;
  dismiss: () => void;
  decide: ComponentProps<typeof ReviewControls>["mutate"];
}) {
  const [collapsed, setCollapsed] = useState(false);
  const view = admissionPresentation(item.record);
  const failure =
    item.record.category === "evaluation_unavailable" ||
    item.record.category === "evaluation_interrupted";
  return (
    <article className="min-w-0 space-y-2 border-t pt-2">
      <div className="flex items-start gap-1">
        <button
          type="button"
          className="min-w-0 flex-1 text-left text-sm font-medium wrap-anywhere"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? "▸" : "▾"}{" "}
          <RequestThreadTitle
            environmentId={receiver}
            threadId={item.threadId}
            fallback={view.title ?? "Incoming request"}
          />
          <span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">
            {view.operation}
          </span>
        </button>
        <Link
          className="shrink-0 p-2 text-3xs"
          aria-label="Open exact request"
          {...requestLink(receiver, item.record.id, item.record.bindingDigest)}
        >
          ↗
        </Link>
      </div>
      {!collapsed ? (
        <>
          <p className="text-xs text-muted-foreground">
            {view.source}
            {view.project ? ` · ${view.project.label}` : ""}
          </p>
          <p className="text-xs wrap-anywhere">{view.message.slice(0, 280)}</p>
          {failure ? (
            <p className="text-xs text-muted-foreground">
              Evaluation did not complete. This is not a finding of unsafe content. Open the exact
              request for supported recovery actions; dismissing only clears attention.
            </p>
          ) : null}
          {failure ? (
            <Button
              size="compact"
              variant="ghost"
              aria-label="Dismiss request attention"
              onClick={(event) => dismissRow(event.currentTarget, dismiss)}
            >
              Dismiss
            </Button>
          ) : null}
          <ReviewControls
            item={item}
            disabled={disabled}
            approveDisabled={approveDisabled}
            grantSupported={grants}
            mutate={decide}
          />
        </>
      ) : null}
    </article>
  );
}
function creationSummary(items: readonly Item[]) {
  const created = items.filter((item) => item.outcome === "created").length;
  const failed = items.filter(
    (item) => item.outcome === "failed" || item.outcome === "not_created",
  ).length;
  const unknown = items.filter((item) => item.outcome === "unknown").length;
  return [
    created ? `${created} thread${created === 1 ? "" : "s"} created` : null,
    failed ? `${failed} failed` : null,
    unknown ? `${unknown} unknown` : null,
  ]
    .filter(Boolean)
    .join(" · ");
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
  const state = useReview(receiver);
  const attention = useSyncExternalStore(subscribeAttention, attentionRevision);
  const [collapsed, setCollapsed] = useState(false);
  const visible = canShowOwnerAttention(state);
  const rows = undismissedResults(receiver, state.results, attention);
  const frozen = useFrozenRows(rows, (item) => attentionKey(receiver, item));
  const empty = rows.length === 0 && frozen.rows.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the owned toast once no active or pinned rows remain.
  useEffect(() => {
    if (visible && empty) dismiss();
  }, [visible, empty, dismiss]);
  if (!visible || empty) return null;
  return (
    <section aria-label={`Thread creation results on ${label}`}>
      <StackHeader
        title={creationSummary(rows) || "Thread creation results"}
        receiver={receiver}
        collapsed={collapsed}
        toggle={() => setCollapsed(!collapsed)}
      />
      {!collapsed ? (
        <div {...frozen.handlers}>
          {frozen.rows.map((item) => {
            const key = attentionKey(receiver, item);
            return (
              <CreatedRow
                key={key}
                receiver={receiver}
                item={item}
                label={label}
                dismiss={() => {
                  dismissedResults.add(key);
                  frozen.evict(key);
                }}
              />
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
function CreatedRow({
  receiver,
  item,
  label,
  dismiss,
}: {
  receiver: EnvironmentId;
  item: Item;
  label: string;
  dismiss: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const view = admissionPresentation(item.record);
  const available =
    item.outcome === "created" && item.availability === "available" && item.threadId;
  const status =
    item.outcome === "created"
      ? item.availability === "available"
        ? "Created"
        : item.availability === "deleted"
          ? "Created then deleted"
          : "Created · availability unknown"
      : item.outcome === "unknown"
        ? "Outcome unknown"
        : item.outcome === "not_created"
          ? "Not created"
          : "Creation failed";
  return (
    <article className="space-y-1 border-t py-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="min-w-0 flex-1 text-left text-xs wrap-anywhere"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? "▸" : "▾"}{" "}
          <RequestThreadTitle
            environmentId={receiver}
            threadId={available ? item.threadId : null}
            fallback={view.title ?? "Thread creation"}
          />
        </button>
        <span className="ml-auto text-right text-xs">{status}</span>
        {available ? (
          <Link
            className="p-2 text-3xs"
            aria-label="Open exact thread"
            {...threadLink(receiver, available)}
          >
            ↗
          </Link>
        ) : (
          <Link
            className="p-2 text-3xs"
            aria-label="Open exact request"
            {...requestLink(receiver, item.record.id, item.record.bindingDigest)}
          >
            ↗
          </Link>
        )}
      </div>
      {!collapsed ? (
        <>
          <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
            <span>
              {label}
              {view.project ? ` · ${view.project.label}` : ""}
            </span>
            <span className="ml-auto text-right">{item.messageStage}</span>
          </div>
          {item.reason ? <p className="text-xs text-muted-foreground">{item.reason}</p> : null}
          {!available ? (
            <p className="text-xs text-muted-foreground">
              Open the exact request for retained evidence and supported recovery actions. This link
              does not authorize or launch a retry.
            </p>
          ) : null}
          <Button
            size="compact"
            variant="ghost"
            aria-label="Dismiss result attention"
            onClick={(event) => dismissRow(event.currentTarget, dismiss)}
          >
            Dismiss
          </Button>
          {available ? (
            <RequestThreadStatus environmentId={receiver} threadId={item.threadId} />
          ) : null}
        </>
      ) : null}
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
          bodyContent: <LegacyStack receiver={receiver} />,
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
function LegacyStack({ receiver }: { receiver: EnvironmentId }) {
  const state = useAdmission(receiver);
  const rows = actionableAdmissions(state);
  const frozen = useFrozenRows(rows.slice(0, 3), admissionBindingKey);
  return (
    <div className="space-y-2" {...frozen.handlers}>
      <Link {...requestLink(receiver)} aria-label="Open Requests" className="text-3xs">
        ↗
      </Link>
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
        Legacy review · at most 200 records. Access and creation updates unavailable.
      </p>
    </div>
  );
}
