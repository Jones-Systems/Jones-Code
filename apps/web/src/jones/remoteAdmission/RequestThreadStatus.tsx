import { useEnvironments } from "../../state/environments";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import { useThreadShell } from "../../state/entities";
import { resolveThreadStatusPill, resolveWorkingStartedAt } from "../../components/Sidebar.logic";
import { ThreadStatusLabel } from "../../components/ThreadStatusIndicators";
import { useNowSecond } from "../../hooks/useNowSecond";

/**
 * The target thread's live state. It is never part of a request's historical outcome, so a
 * request detail passes `label` to name it; compact rows keep it as an unlabelled badge.
 */
export function RequestThreadStatus({
  environmentId,
  threadId,
  label,
  compact = false,
}: {
  environmentId: EnvironmentId;
  threadId: string | null;
  label?: string;
  compact?: boolean;
}) {
  const shell = useThreadShell(
    threadId ? scopeThreadRef(environmentId, ThreadId.make(threadId)) : null,
  );
  const now = useNowSecond();
  if (!shell) return null;
  const status = resolveThreadStatusPill({ thread: shell });
  const started = resolveWorkingStartedAt(shell);
  const showWorkingDuration =
    status?.label === "Working" && started && Number.isFinite(Date.parse(started));
  return (
    <span
      className={
        label
          ? "mt-2 flex flex-wrap items-center gap-1.5 text-xs"
          : "ml-auto inline-flex shrink-0 items-center justify-end gap-1 text-right text-xs"
      }
      data-thread-status={label ? "live" : undefined}
    >
      {label ? <span className="text-muted-foreground">{label}</span> : null}
      {status ? (
        <ThreadStatusLabel status={status} compact={compact && Boolean(showWorkingDuration)} />
      ) : null}
      {showWorkingDuration ? (
        <span className="tabular-nums text-muted-foreground">
          {formatWorkingDurationLabel(now - Date.parse(started))}
        </span>
      ) : null}
    </span>
  );
}

export function RequestThreadTitle({
  environmentId,
  threadId,
  fallback,
}: {
  environmentId: EnvironmentId;
  threadId: string | null;
  fallback: string;
}) {
  const shell = useThreadShell(
    threadId ? scopeThreadRef(environmentId, ThreadId.make(threadId)) : null,
  );
  return <>{shell?.title || fallback}</>;
}
export function RequestEnvironmentLabel({ environmentId }: { environmentId: string }) {
  const { environments } = useEnvironments();
  return (
    <>
      {environments.find((entry) => entry.environmentId === environmentId)?.displayLabel ??
        "Linked environment"}
    </>
  );
}
export function AccessExpiry({ expiresAt }: { expiresAt: string }) {
  const timestamp = Date.parse(expiresAt);
  return (
    <span>
      {Number.isFinite(timestamp)
        ? `Access until ${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(timestamp)}`
        : "Access expiry unavailable"}
    </span>
  );
}
