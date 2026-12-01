import type { WorkQueueMetadataResult } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { queueUnavailableMessage } from "./promptPresentation";
import { usePromptTime } from "./PromptRow";

export type WorkQueueMetadataLoader = (signal: AbortSignal) => Promise<WorkQueueMetadataResult>;

/** Delay before reading again after a stale, failed or unavailable result. */
export const QUEUE_RETRY_MS = 30_000;
/** How long before expiry the automatic re-read starts, at most; a quarter of a short TTL. */
export const QUEUE_REFRESH_LEAD_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Loads one environment's read-only queue sample; a refresh keeps the previous sample, marked
 * as earlier. While visible it reads again shortly before expiry, a hidden page reads on return, and a
 * stale, failed or unavailable result retries after a fixed delay. Reads never overlap.
 */
export function WorkQueueMetadataPanel({
  load,
  onResult,
  onFailedChange,
  children,
}: {
  load: WorkQueueMetadataLoader;
  onResult?: (result: WorkQueueMetadataResult | null) => void;
  onFailedChange?: (failed: boolean) => void;
  children?: ReactNode;
}) {
  const formatTime = usePromptTime();
  const [result, setResult] = useState<WorkQueueMetadataResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [observedAt, setObservedAt] = useState(Date.now);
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
          setObservedAt(Date.now());
          setResult((previous) =>
            transient && previous && "snapshot" in previous ? previous : next,
          );
          setFailed(transient);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })().finally(() => {
      if (active.current === controller) inFlight.current = false;
      if (!controller.signal.aborted) setLoading(false);
    });
  };
  const refreshOnMount = useEffectEvent(refresh);
  const [previousLoad, setPreviousLoad] = useState(() => load);
  if (previousLoad !== load) {
    setPreviousLoad(() => load);
    setLoading(true);
    setFailed(false);
    setResult(null);
  }
  const requestRefresh = () => {
    setLoading(true);
    return refresh(load);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load queue metadata for the mounted environment and abort the active read on unmount.
  useEffect(() => {
    void refreshOnMount(load);
    return () => {
      active.current?.abort();
    };
  }, [load]);
  const needsRead = () =>
    result === null
      ? failed
      : result.status !== "unconfigured" &&
        (failed ||
          !("snapshot" in result) ||
          result.status === "stale" ||
          result.expires_at_ms <= Date.now());
  // The expiry whose early read already started, so a read that returns the same cached sample
  // waits for its expiry instead of reading again at once.
  const earlyReadFor = useRef<number | null>(null);
  const automaticRefresh = useEffectEvent((early?: number) => {
    if (inFlight.current) return;
    if (document.visibilityState !== "visible") {
      // Present the sample as stale now; the visibility listener reads on return.
      setObservedAt(Date.now());
      return;
    }
    if (early !== undefined) earlyReadFor.current = early;
    setLoading(true);
    void refresh(load);
  });
  const returnToPage = useEffectEvent(() => {
    if (document.visibilityState === "visible" && needsRead()) automaticRefresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the automatic re-read timer: at sample expiry while current, otherwise after a fixed retry delay.
  useEffect(() => {
    if (loading || result?.status === "unconfigured" || (result === null && !failed)) return;
    const now = Date.now();
    const current =
      result !== null &&
      "snapshot" in result &&
      !failed &&
      result.status !== "stale" &&
      result.expires_at_ms > now;
    // Read a little before expiry so a fresh sample usually lands while the old one is still
    // current. Staleness itself still starts at the real expiry (the timer below).
    const early =
      current && earlyReadFor.current !== result.expires_at_ms ? result.expires_at_ms : undefined;
    const lead =
      current && early !== undefined
        ? Math.min(QUEUE_REFRESH_LEAD_MS, Math.max(0, early - result.snapshot.observed_at_ms) / 4)
        : 0;
    const delay = current ? Math.max(0, result.expires_at_ms - lead - now) : QUEUE_RETRY_MS;
    const timer = window.setTimeout(() => automaticRefresh(early), Math.min(delay, MAX_TIMER_MS));
    return () => window.clearTimeout(timer);
  }, [result, failed, loading]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the visibility listener so a sample that expired while hidden is read on return.
  useEffect(() => {
    document.addEventListener("visibilitychange", returnToPage);
    return () => document.removeEventListener("visibilitychange", returnToPage);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the metadata-expiry timer so a formerly current snapshot is marked stale at its deadline.
  useEffect(() => {
    if (!result || !("snapshot" in result) || result.expires_at_ms <= observedAt) return;
    const remaining = result.expires_at_ms - Date.now();
    const timer = window.setTimeout(
      () => setObservedAt(Date.now()),
      Math.max(0, Math.min(remaining, MAX_TIMER_MS)),
    );
    return () => window.clearTimeout(timer);
  }, [result, observedAt]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish committed asynchronous metadata results to the containing queue section.
  useEffect(() => {
    onResult?.(result);
  }, [result, onResult]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish a failed refresh so the containing section treats the retained sample as stale.
  useEffect(() => {
    onFailedChange?.(failed);
  }, [failed, onFailedChange]);
  const snapshot = result && "snapshot" in result ? result.snapshot : null;
  const stale =
    failed ||
    result?.status === "stale" ||
    (result !== null && "snapshot" in result && result.expires_at_ms <= observedAt);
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
