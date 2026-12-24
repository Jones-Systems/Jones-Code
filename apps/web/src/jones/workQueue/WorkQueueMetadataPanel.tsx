import { deadlineStore, toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkQueueMetadataResult } from "@t3tools/contracts/jones/workQueueMetadata";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Button } from "../../components/ui/button";
import { queueUnavailableMessage } from "./promptPresentation";
import { usePromptTime } from "./PromptRow";

export type WorkQueueMetadataLoader = (signal: AbortSignal) => Promise<WorkQueueMetadataResult>;

/** Delay before reading again after a stale, failed or unavailable result. */
export const QUEUE_RETRY_MS = 30_000;
/** How long before expiry the automatic re-read starts, at most; a quarter of a short TTL. */
export const QUEUE_REFRESH_LEAD_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

export interface QueueSampleDeadline {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

/**
 * Loads one environment's read-only queue sample; a refresh keeps the previous sample, marked
 * as earlier. While visible it reads again shortly before expiry, a hidden page reads on return, and a
 * stale, failed or unavailable result retries after a fixed delay. Reads never overlap.
 */
export function WorkQueueMetadataPanel({
  environmentId,
  load,
  onResult,
  onFailedChange,
  children,
}: {
  environmentId: EnvironmentId;
  load: WorkQueueMetadataLoader;
  onResult?: (result: WorkQueueMetadataResult | null, expiry: QueueSampleDeadline | null) => void;
  onFailedChange?: (failed: boolean) => void;
  children?: ReactNode;
}) {
  const formatTime = usePromptTime();
  const [observation, setObservation] = useState<{
    readonly result: WorkQueueMetadataResult;
    readonly expiry: QueueSampleDeadline | null;
  } | null>(null);
  const result = observation?.result ?? null;
  const expiry = observation?.expiry ?? null;
  const expiresAt = expiry?.wallMs ?? null;
  const [failed, setFailed] = useState(false);
  const [completedRead, setCompletedRead] = useState<AbortSignal | null>(null);
  const deadline = deadlineStore(expiresAt);
  const expired = useSyncExternalStore(deadline.subscribe, deadline.getSnapshot);
  const loading = completedRead === null;
  const active = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const refresh = async (read: WorkQueueMetadataLoader) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    inFlight.current = true;
    return await (async () => {
      try {
        const next = await read(controller.signal);
        if (!controller.signal.aborted) {
          const transient = next.status === "unavailable" && next.reason === "source_unavailable";
          const receivedAt = Date.now();
          const receivedAtMonotonic = performance.now();
          const serverNow = toServerClock(environmentId, receivedAt);
          setObservation((previous) => {
            if (transient && previous && "snapshot" in previous.result) return previous;
            if (!("snapshot" in next)) return { result: next, expiry: null };
            const ttl = next.expires_at_ms - next.snapshot.observed_at_ms;
            const remaining = Math.max(0, Math.min(ttl, next.expires_at_ms - serverNow));
            const deadline = {
              wallMs: receivedAt + remaining,
              monotonicMs: receivedAtMonotonic + remaining,
            };
            const prior = previous?.result;
            const sameSample =
              prior &&
              "snapshot" in prior &&
              prior.expires_at_ms === next.expires_at_ms &&
              prior.snapshot.observed_at_ms === next.snapshot.observed_at_ms &&
              prior.snapshot.snapshot_token === next.snapshot.snapshot_token &&
              prior.snapshot.source.exporter_instance_id ===
                next.snapshot.source.exporter_instance_id;
            return {
              result: next,
              expiry:
                sameSample && previous?.expiry
                  ? {
                      wallMs: Math.min(deadline.wallMs, previous.expiry.wallMs),
                      monotonicMs: Math.min(deadline.monotonicMs, previous.expiry.monotonicMs),
                    }
                  : deadline,
            };
          });
          setFailed(transient);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })().finally(() => {
      if (active.current === controller) inFlight.current = false;
      // A distinct signal lets the timer effect see completion even when React batches away loading.
      if (!controller.signal.aborted) setCompletedRead(controller.signal);
    });
  };
  const refreshOnMount = useEffectEvent(refresh);
  const [previousLoad, setPreviousLoad] = useState(() => load);
  if (previousLoad !== load) {
    setPreviousLoad(() => load);
    setCompletedRead(null);
    setFailed(false);
    setObservation(null);
  }
  const requestRefresh = () => {
    setCompletedRead(null);
    return refresh(load);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load queue metadata for the mounted environment and abort the active read on unmount.
  useEffect(() => {
    void refreshOnMount(load);
    return () => {
      active.current?.abort();
    };
  }, [load]);
  // The expiry whose early read already started, so a read that returns the same cached sample
  // waits for its expiry instead of reading again at once.
  const earlyReadFor = useRef<number | null>(null);
  const automaticRefresh = useEffectEvent((early?: number) => {
    if (inFlight.current) return;
    if (document.visibilityState !== "visible") return;
    if (early !== undefined) earlyReadFor.current = early;
    setCompletedRead(null);
    void refresh(load);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Share the refresh deadline between the timer and the visibility listener so a hidden page can resume a due read.
  useEffect(() => {
    if (
      completedRead === null ||
      result?.status === "unconfigured" ||
      (result === null && !failed)
    ) {
      return;
    }
    const now = Date.now();
    const current =
      result !== null &&
      "snapshot" in result &&
      !failed &&
      result.status !== "stale" &&
      expiresAt !== null &&
      expiresAt > now;
    // Read a little before expiry so a fresh sample usually lands while the old one is still
    // current. Staleness itself still starts at the real expiry (the timer below).
    const early =
      current && earlyReadFor.current !== result.expires_at_ms ? result.expires_at_ms : undefined;
    const lead =
      current && early !== undefined
        ? Math.min(QUEUE_REFRESH_LEAD_MS, Math.max(0, early - result.snapshot.observed_at_ms) / 4)
        : 0;
    const refreshAt = current ? expiresAt - lead : now + QUEUE_RETRY_MS;
    const delay = Math.max(0, refreshAt - now);
    const timer = window.setTimeout(() => automaticRefresh(early), Math.min(delay, MAX_TIMER_MS));
    const returnToPage = () => {
      if (document.visibilityState === "visible" && (!current || Date.now() >= refreshAt)) {
        window.clearTimeout(timer);
        automaticRefresh(early);
      }
    };
    document.addEventListener("visibilitychange", returnToPage);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", returnToPage);
    };
  }, [result, failed, completedRead, expiresAt]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck the shared deadline even while an early read is still running.
  useEffect(() => {
    const returnToPage = () => {
      if (document.visibilityState === "visible") deadline.refresh();
    };
    document.addEventListener("visibilitychange", returnToPage);
    return () => document.removeEventListener("visibilitychange", returnToPage);
  }, [deadline]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish the result together with its calibrated deadline for the containing queue section.
  useEffect(() => {
    onResult?.(result, expiry);
  }, [result, expiry, onResult]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish a failed refresh so the containing section treats the retained sample as stale.
  useEffect(() => {
    onFailedChange?.(failed);
  }, [failed, onFailedChange]);
  const snapshot = result && "snapshot" in result ? result.snapshot : null;
  const stale = failed || result?.status === "stale" || expired;
  // Announce only failures and the move to stale. Routine loads and refreshes change the
  // visible line, but repeating them on every automatic read would be noise.
  const announcement =
    failed && snapshot
      ? "Refresh failed. The queue sample below is from an earlier read."
      : failed && result?.status !== "unavailable"
        ? "Queue metadata unavailable. Refresh to try again."
        : result?.status === "unavailable"
          ? `Queue metadata unavailable: ${queueUnavailableMessage(result.reason)}.`
          : snapshot && stale
            ? "The queue sample is stale. Current queue may differ."
            : "";
  return (
    <section aria-label="Queue metadata" className="min-w-0 space-y-3">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <p role="status" className="sr-only">
          {announcement}
        </p>
        <div className="min-w-0 flex-1 space-y-1 text-sm text-muted-foreground">
          {loading && !result ? <p>Loading queue metadata…</p> : null}
          {loading && result ? <p>Refreshing the queue sample…</p> : null}
          {failed && !snapshot && result?.status !== "unavailable" ? (
            <p>Queue metadata unavailable. Refresh to try again.</p>
          ) : null}
          {failed && snapshot ? (
            <p>Refresh failed. The queue sample below is from an earlier read.</p>
          ) : null}
          {result?.status === "unconfigured" ? <p>Queue metadata is not configured.</p> : null}
          {result?.status === "unavailable" ? (
            <p>Queue metadata unavailable: {queueUnavailableMessage(result.reason)}.</p>
          ) : null}
          {snapshot ? (
            <p>
              {stale
                ? "Stale sample"
                : result?.status === "partial"
                  ? "Partial sample"
                  : "Ready sample"}
              {` · Sampled ${formatTime(snapshot.observed_at_ms)}`}
              {stale || snapshot.coverage === "partial" || result?.status === "partial"
                ? " · Current queue may differ."
                : null}
            </p>
          ) : null}
        </div>
        <Button
          variant="outline"
          size="compact"
          disabled={loading}
          onClick={() => void requestRefresh()}
        >
          Refresh queue
        </Button>
      </div>
      {children}
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">About this queue sample</summary>
        <div className="mt-2 space-y-2 wrap-anywhere">
          <p>Requests from all supported producers. Prompt text and editing are unavailable.</p>
          <p>
            Accepted dispatch or native command status does not prove a handoff or completed work.
            Historical, held and uncertain states remain here until exact native handoff evidence is
            available.
          </p>
          {snapshot ? (
            <>
              <p>
                Coverage: {snapshot.coverage} · Sampled {formatTime(snapshot.observed_at_ms)} ·{" "}
                {snapshot.items.length} requests in this sample
              </p>
              <p>
                Source: {snapshot.source.queue_id} · Host: {snapshot.source.host_id} · Environment:{" "}
                {snapshot.source.environment_ref} · Exporter: {snapshot.source.exporter_instance_id}
              </p>
            </>
          ) : null}
        </div>
      </details>
    </section>
  );
}
