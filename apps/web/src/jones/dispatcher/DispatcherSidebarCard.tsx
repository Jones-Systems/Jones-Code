import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { Link } from "@tanstack/react-router";
import { ArrowDownIcon, ArrowUpIcon, EllipsisIcon, RadioIcon, RotateCwIcon } from "lucide-react";
import { createContext, useContext, useRef, useState, type ReactNode } from "react";

import { FastBolt } from "../../components/chat/EffortGlyph";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import {
  dispatcherPresentation,
  dispatcherReadinessLabel,
  orderDispatcherHosts,
  resolveDispatcherBackingThreadTitle,
  resolveDispatcherSelection,
} from "./model";
import { DispatcherNotificationCoordinator } from "./DispatcherNotificationCoordinator";
import { MainsIndicator } from "./MainsIndicator";
import { retryDispatcherSlot, useDispatcherHosts } from "./useDispatcherHosts";
import { useDispatcherRotation } from "./useDispatcherRotation";

import { useDispatcherFailoverOrder } from "./failoverOrderSync";

const tileColors = {
  ready: "border-success/25 bg-success/10 text-success",
  routing: "border-info/25 bg-info/10 text-info",
  issue: "border-destructive/25 bg-destructive/10 text-destructive",
  unavailable: "border-border bg-muted text-muted-foreground",
};

interface CardProps {
  readonly activeThread: ScopedThreadRef | null;
  readonly onOpenThread: (thread: ScopedThreadRef) => void | Promise<void>;
  readonly threadTitleByKey?: ReadonlyMap<string, string> | undefined;
  readonly interactive?: boolean;
}

function useSidebarDispatcher(onOpenThread: CardProps["onOpenThread"]) {
  const { hosts, isReady } = useDispatcherHosts();
  const primary = usePrimaryEnvironmentId();
  const rotation = useDispatcherRotation(onOpenThread);
  const { order: preference, setOrder: setPreference } = useDispatcherFailoverOrder(hosts);
  return {
    isReady,
    ordered: orderDispatcherHosts(hosts, primary, preference),
    rotation,
    setPreference,
  };
}
const DispatcherContext = createContext<ReturnType<typeof useSidebarDispatcher> | null>(null);

// Profile lists may show the card twice during a swipe. Keep one notification
// cursor, one failover synchronizer and one rotation owner throughout the switch.
export function SidebarDispatcher({
  onOpenThread,
  children,
}: {
  onOpenThread: CardProps["onOpenThread"];
  children: ReactNode;
}) {
  const dispatcher = useSidebarDispatcher(onOpenThread);
  const { ordered, isReady, rotation } = dispatcher;
  return (
    <DispatcherContext value={dispatcher}>
      <DispatcherNotificationCoordinator
        hosts={ordered}
        ready={isReady}
        onOpenThread={onOpenThread}
        onRotate={rotation.start}
      />
      {children}
    </DispatcherContext>
  );
}

export function DispatcherSidebarCard(props: CardProps) {
  const dispatcher = useContext(DispatcherContext);
  return dispatcher ? (
    <Card {...props} dispatcher={dispatcher} />
  ) : (
    <SidebarDispatcher onOpenThread={props.onOpenThread}>
      <DispatcherSidebarCard {...props} />
    </SidebarDispatcher>
  );
}
function Card({
  activeThread,
  onOpenThread,
  threadTitleByKey,
  interactive = true,
  dispatcher,
}: CardProps & { dispatcher: ReturnType<typeof useSidebarDispatcher> }) {
  const { ordered, rotation, setPreference } = dispatcher;
  const providers = useEnvironmentProvidersIgnoringCheckedAt();
  const gt = useGT();
  const messages = useMessages();
  const rowRef = useRef<HTMLDivElement>(null);
  const [inspection, setInspection] = useState<EnvironmentId | null>(null);
  const [hostsOpen, setHostsOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<{
    environmentId: EnvironmentId;
    revision: number;
  } | null>(null);
  const { host, awaiting } = resolveDispatcherSelection(ordered, inspection);
  const { receipt, retries, busy, error } = rotation;
  const slot =
    host &&
    receipt?.environmentId === host.environmentId &&
    receipt.slot.revision > (host.slot?.revision ?? -1)
      ? receipt.slot
      : host?.slot;
  const presentation = dispatcherPresentation(slot, awaiting !== undefined);
  const threadId = slot?.binding?.threadId;
  const canOpen =
    host &&
    threadId &&
    slot &&
    slot.issueReason !== "thread_unavailable" &&
    (slot.status !== "needs_reset" || slot.modelSummary !== null);
  const selected =
    activeThread !== null &&
    ((host !== undefined &&
      threadId !== undefined &&
      activeThread.environmentId === host.environmentId &&
      activeThread.threadId === threadId) ||
      ordered.some(
        (item) =>
          item.slot?.binding?.threadId !== undefined &&
          activeThread.environmentId === item.environmentId &&
          activeThread.threadId === item.slot.binding.threadId,
      ));
  const activeBackingTitle = host
    ? resolveDispatcherBackingThreadTitle(host, threadTitleByKey)
    : null;
  const standbyBoundHosts = ordered.filter(
    (item) =>
      item.environmentId !== host?.environmentId && item.slot?.binding?.threadId !== undefined,
  );
  const showBackingTooltip = Boolean((host && threadId) || standbyBoundHosts.length > 0);
  const healthy = slot?.status === "ready" || slot?.status === "routing";
  // Only this host's unconfirmed rotation holds it; another host stays rotatable.
  const canRotate = Boolean(host?.canRotate && !busy && !rotation.retryFor(host.environmentId));
  const failedHosts = ordered.filter((item) => item.readiness === "failed");
  // With no usable host, the rotate control retries failed subscriptions instead.
  const retryingConnection = host === undefined && failedHosts.length > 0;
  // The card body always explains or recovers; it never silently ignores a click.
  const cardAction = canOpen
    ? "open"
    : (slot?.status === "unbound" || slot?.status === "needs_reset") && canRotate
      ? "rotate"
      : !busy && ordered.length > 0
        ? "hosts"
        : null;
  const confirming = Boolean(
    host &&
    slot &&
    confirmation?.environmentId === host.environmentId &&
    confirmation.revision === slot.revision &&
    canRotate,
  );

  const summary = slot?.modelSummary;
  const provider =
    host && summary
      ? providers
          .get(host.environmentId)
          ?.find((item) => item.instanceId === summary.providerInstanceId)
      : undefined;
  const model = provider?.models.find(
    (item) => item.slug === summary?.model || item.aliases?.includes(summary?.model ?? ""),
  );
  const modelLabel =
    summary &&
    [model?.shortName ?? model?.name ?? summary.model, summary.effort].filter(Boolean).join(" ");
  const ultra = summary?.serviceTier === "ultrafast";
  const speed = ultra
    ? gt`Ultrafast`
    : summary?.serviceTier === "priority" || summary?.fastMode
      ? gt`Fast`
      : null;

  function startRotation() {
    if (!host || !slot || !canRotate) return;
    setConfirmation(null);
    rotation.start(host, slot);
  }

  function retryFailedHosts() {
    for (const item of failedHosts) retryDispatcherSlot(item.environmentId);
  }

  function moveHost(index: number, direction: -1 | 1) {
    const ids = ordered.map((item) => item.environmentId);
    const neighbor = index + direction;
    [ids[neighbor], ids[index]] = [ids[index]!, ids[neighbor]!];
    setPreference(ids);
  }

  const cardButton = (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      aria-haspopup={cardAction === "hosts" ? "dialog" : undefined}
      aria-expanded={cardAction === "hosts" ? hostsOpen : undefined}
      disabled={cardAction === null}
      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default @max-[13.5rem]/dispatcher:gap-1.5 @max-[13.5rem]/dispatcher:px-0.5"
      onClick={() => {
        if (canOpen) void onOpenThread({ environmentId: host.environmentId, threadId });
        else if (cardAction === "rotate") startRotation();
        else if (cardAction === "hosts") setHostsOpen(true);
      }}
    >
      <span
        data-dispatcher-beam={presentation.tone}
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-md border @max-[13.5rem]/dispatcher:size-6",
          tileColors[presentation.tone],
        )}
      >
        <RadioIcon
          aria-hidden="true"
          className={cn("size-4", presentation.tone === "routing" && "motion-safe:animate-pulse")}
        />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-xs font-semibold text-foreground">
          <T>Dispatcher</T>
        </span>
        {(presentation.label || host || awaiting) && (
          <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
            {presentation.label && (
              <span
                className={cn(
                  "truncate font-medium",
                  presentation.tone === "routing" && "text-info",
                  presentation.tone === "issue" && "text-destructive",
                )}
              >
                {messages(presentation.label)}
              </span>
            )}
            {/* A status takes the host's place; it stays in the button's name. */}
            <span className={presentation.label ? "sr-only" : "truncate"}>
              {(host ?? awaiting)?.label}
              {modelLabel ? ` · ${modelLabel}` : ""}
            </span>
            {speed && (
              <span
                role="img"
                aria-label={speed}
                className="inline-flex shrink-0 text-foreground [--chat-composer-glass-surface:var(--card)]"
              >
                <FastBolt ultra={ultra} />
              </span>
            )}
          </span>
        )}
      </span>
    </button>
  );

  return (
    <div className="@container/dispatcher my-1 min-w-0" data-dispatcher-sidebar>
      <div
        ref={rowRef}
        className={cn(
          "flex min-w-0 items-center gap-0.5 rounded-lg border border-border/75 bg-card px-1 shadow-xs transition-colors hover:border-border hover:bg-accent/35 @max-[13.5rem]/dispatcher:gap-0",
          selected && "ring-1 ring-inset ring-primary/65",
        )}
      >
        {showBackingTooltip ? (
          <Tooltip>
            <TooltipTrigger render={cardButton} />
            <TooltipPopup side="right" className="max-w-64">
              <div className="space-y-1 text-xs">
                {host && threadId && (
                  <div>
                    {gt`Backing thread: ${{ title: activeBackingTitle ?? gt`Dispatcher` }}`}
                  </div>
                )}
                {standbyBoundHosts.map((item) => {
                  const standbyTitle =
                    resolveDispatcherBackingThreadTitle(item, threadTitleByKey) ?? gt`Dispatcher`;
                  return (
                    <div key={item.environmentId} className="text-muted-foreground">
                      {gt`Standby (${{ host: item.label }}): ${{ title: standbyTitle }}`}
                    </div>
                  );
                })}
              </div>
            </TooltipPopup>
          </Tooltip>
        ) : (
          cardButton
        )}
        <div className="flex shrink-0 items-center gap-0.5 @max-[13.5rem]/dispatcher:gap-0 @max-[13.5rem]/dispatcher:[&_button]:size-6">
          <MainsIndicator anchor={rowRef} onOpenThread={onOpenThread} />
          {retryingConnection ? (
            <Button
              variant="ghost-muted"
              size="icon-sm-pill"
              aria-label={gt`Retry dispatcher connection`}
              onClick={retryFailedHosts}
            >
              <RotateCwIcon />
            </Button>
          ) : (
            <Popover
              open={interactive && confirming}
              onOpenChange={(open) =>
                setConfirmation(
                  open && canRotate && host && slot
                    ? { environmentId: host.environmentId, revision: slot.revision }
                    : null,
                )
              }
            >
              <PopoverTrigger
                render={<Button variant="ghost-muted" size="icon-sm-pill" />}
                aria-label={gt`Start new dispatcher thread`}
                disabled={!canRotate}
              >
                <RotateCwIcon />
              </PopoverTrigger>
              <PopoverPopup width="sm" align="end" padding="compact">
                <PopoverTitle>
                  <T>Start a fresh Dispatcher thread?</T>
                </PopoverTitle>
                <p className="mt-2 text-xs text-muted-foreground">
                  {slot?.status === "unbound" ? (
                    <T>This computer has no Dispatcher thread yet.</T>
                  ) : healthy ? (
                    <T>Previous history stays in your threads.</T>
                  ) : (
                    <T>
                      The current Dispatcher thread isn't working. A new one takes over, and
                      previous history stays in your threads.
                    </T>
                  )}
                </p>
                <div className="mt-3 flex justify-end gap-2">
                  <Button variant="ghost" size="compact" onClick={() => setConfirmation(null)}>
                    <T>Cancel</T>
                  </Button>
                  <Button size="compact" onClick={startRotation}>
                    <T>Start new thread</T>
                  </Button>
                </div>
              </PopoverPopup>
            </Popover>
          )}
          <Popover open={interactive && hostsOpen} onOpenChange={setHostsOpen}>
            <PopoverTrigger
              render={<Button variant="ghost-muted" size="icon-xs" />}
              aria-label={gt`Dispatcher hosts`}
              disabled={ordered.length === 0}
            >
              <EllipsisIcon />
            </PopoverTrigger>
            <PopoverPopup width="sm" align="end" padding="compact">
              <PopoverTitle>
                <T>Dispatcher failover order</T>
              </PopoverTitle>
              <ul className="my-2 max-h-48 space-y-1 overflow-y-auto">
                {ordered.map((item, index) => {
                  const itemTitle = resolveDispatcherBackingThreadTitle(item, threadTitleByKey);
                  return (
                    <li key={item.environmentId} className="flex min-w-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="compact"
                        className="min-w-0 flex-1 justify-start"
                        disabled={!item.available || !item.slot}
                        aria-pressed={inspection === item.environmentId}
                        onClick={() => setInspection(item.environmentId)}
                      >
                        <span className="min-w-0 text-left">
                          <span className="block truncate">{item.label}</span>
                          <span className="block text-muted-foreground">
                            {messages(dispatcherReadinessLabel(item))}
                          </span>
                          {itemTitle && (
                            <span className="block truncate text-2xs text-muted-foreground">
                              {itemTitle}
                            </span>
                          )}
                        </span>
                        {item.environmentId === host?.environmentId && (
                          <span className="shrink-0 text-muted-foreground">
                            <T>Active</T>
                          </span>
                        )}
                      </Button>
                      {item.readiness === "not_connected" && (
                        <Link to="/settings/connections" className="shrink-0 text-xs underline">
                          <T>Connect</T>
                        </Link>
                      )}
                      {item.readiness === "failed" && (
                        <Button
                          variant="outline"
                          size="compact"
                          aria-label={gt`Retry ${{ host: item.label }}`}
                          onClick={() => retryDispatcherSlot(item.environmentId)}
                        >
                          <T>Retry</T>
                        </Button>
                      )}
                      <Button
                        variant="ghost-muted"
                        size="icon-xs"
                        disabled={index === 0}
                        aria-label={gt`Move ${{ host: item.label }} up`}
                        onClick={() => moveHost(index, -1)}
                      >
                        <ArrowUpIcon />
                      </Button>
                      <Button
                        variant="ghost-muted"
                        size="icon-xs"
                        disabled={index === ordered.length - 1}
                        aria-label={gt`Move ${{ host: item.label }} down`}
                        onClick={() => moveHost(index, 1)}
                      >
                        <ArrowDownIcon />
                      </Button>
                    </li>
                  );
                })}
              </ul>
              <Button
                variant="outline"
                size="compact"
                aria-pressed={inspection === null}
                onClick={() => setInspection(null)}
              >
                <T>Follow failover order</T>
              </Button>
            </PopoverPopup>
          </Popover>
        </div>
      </div>
      {error && (
        <div className="mt-1 px-1 text-xs text-destructive">
          <span role="status">{error}</span>
        </div>
      )}
      {retries.map((pending) => (
        <div
          key={pending.environmentId}
          className="mt-1 flex flex-wrap items-center gap-1 px-1 text-xs text-destructive"
        >
          <span role="status">{rotation.unconfirmedMessage(pending)}</span>
          <Button
            variant="outline"
            size="compact"
            disabled={busy}
            onClick={() => rotation.retryRequest(pending.environmentId)}
          >
            <T>Retry</T>
          </Button>
          <Button
            variant="ghost"
            size="compact"
            aria-label={gt`Dismiss unconfirmed rotation on ${{ host: pending.hostLabel }}`}
            onClick={() => rotation.dismissRetry(pending.environmentId)}
          >
            <T>Dismiss</T>
          </Button>
        </div>
      ))}
    </div>
  );
}
