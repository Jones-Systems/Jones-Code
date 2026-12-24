import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { ServerIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import type { EnvironmentPresentation } from "../../state/environments";
import { cn } from "../../lib/utils";
import type { VoiceProbeFailure } from "./promptPresentation";

export type SourcePresence = "configured" | "absent" | "unknown";
export type PromptSources = {
  voice: SourcePresence;
  queue: SourcePresence;
  voiceChecking: boolean;
  queueChecking: boolean;
  checking: boolean;
  /** Why the last prompt review check did not find a source, when it did not. */
  voiceFailure: VoiceProbeFailure | null;
  /** The server advertises prompt review routes. */
  voiceFlagged: boolean;
};

export type SourceLineStatus =
  | "ready"
  | "absent"
  | "checking"
  | "not_responding"
  | "failed"
  | "outdated"
  | "offline"
  | "disabled";

export interface PromptSourceStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly voice: SourceLineStatus;
  readonly queue: SourceLineStatus;
}

/** Per-environment status of its two prompt sources, as the last checks found them. */
export function promptSourceStatus(
  environment: EnvironmentPresentation,
  sources: PromptSources | undefined,
): PromptSourceStatus {
  const base = { environmentId: environment.environmentId, label: environment.label };
  if (!environment.entry.enabled) return { ...base, voice: "disabled", queue: "disabled" };
  if (environment.connection.phase !== "connected")
    return { ...base, voice: "offline", queue: "offline" };
  if (!sources) return { ...base, voice: "checking", queue: "checking" };
  const voice: SourceLineStatus = sources.voiceChecking
    ? "checking"
    : sources.voice === "configured"
      ? "ready"
      : sources.voice === "absent"
        ? "absent"
        : sources.voiceFailure === "not_responding"
          ? "not_responding"
          : sources.voiceFlagged
            ? "failed"
            : "outdated";
  const queue: SourceLineStatus = sources.queueChecking
    ? "checking"
    : sources.queue === "configured"
      ? "ready"
      : sources.queue === "absent"
        ? "absent"
        : "failed";
  return { ...base, voice, queue };
}

const actionable = (status: SourceLineStatus) => status === "not_responding" || status === "failed";

/** A source whose check failed on a connected server: the person can retry it. */
export function sourceNeedsAttention(status: PromptSourceStatus) {
  return actionable(status.voice) || actionable(status.queue);
}

/** One sentence per failed check, for the page alert and the empty state. */
export function useSourceProblemMessages() {
  const gt = useGT();
  return (status: PromptSourceStatus) => {
    const label = status.label;
    const lines: string[] = [];
    if (status.voice === "not_responding")
      lines.push(gt`Prompt review on ${{ label }} is not responding.`);
    else if (status.voice === "failed")
      lines.push(gt`Prompt review on ${{ label }} could not be checked.`);
    if (status.queue === "failed")
      lines.push(gt`The work queue on ${{ label }} could not be checked.`);
    return lines;
  };
}

function useLineLabel() {
  const gt = useGT();
  return (status: SourceLineStatus) => {
    switch (status) {
      case "ready":
        return gt`Ready`;
      case "absent":
        return gt`Not set up`;
      case "checking":
        return gt`Checking…`;
      case "not_responding":
        return gt`Not responding`;
      case "failed":
        return gt`Could not check`;
      case "outdated":
        return gt`Not available on this server version`;
      case "offline":
        return gt`Server disconnected`;
      case "disabled":
        return gt`Server disabled`;
    }
  };
}

const lineTone = (status: SourceLineStatus) =>
  status === "ready"
    ? "bg-success"
    : actionable(status)
      ? "bg-warning"
      : status === "checking"
        ? "bg-info"
        : "bg-muted-foreground/40";

/**
 * Compact summary of where prompts come from, with per-server details on demand. Problems the
 * person can act on are also raised on the page; this only adds the detail.
 */
export function PromptSourcesSummary({
  statuses,
  onRetry,
  checking,
}: {
  readonly statuses: readonly PromptSourceStatus[];
  readonly onRetry: () => void;
  readonly checking: boolean;
}) {
  const gt = useGT();
  const lineLabel = useLineLabel();
  const attention = statuses.filter(sourceNeedsAttention).length;
  const ready = statuses.filter(
    (status) => status.voice === "ready" || status.queue === "ready",
  ).length;
  const summary =
    attention === 1
      ? gt`1 needs attention`
      : attention > 1
        ? gt`${{ count: attention }} need attention`
        : checking && ready === 0
          ? gt`Checking…`
          : ready > 0
            ? gt`${{ count: ready }} ready`
            : gt`None set up`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label={gt`Prompt sources: ${{ summary }}`} />
        }
      >
        <ServerIcon aria-hidden />
        <span>{gt`Sources`}</span>
        <span
          aria-hidden
          className={cn(
            "size-1.5 rounded-full",
            attention > 0
              ? "bg-warning"
              : checking && ready === 0
                ? "bg-info"
                : ready > 0
                  ? "bg-success"
                  : "bg-muted-foreground/40",
          )}
        />
        <span className="text-muted-foreground">{summary}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" aria-label={gt`Prompt sources`}>
        <div className="flex w-full flex-col gap-3">
          <div className="space-y-1.5">
            <PopoverTitle>{gt`Prompt sources`}</PopoverTitle>
            <p className="text-xs text-muted-foreground">
              {gt`Prompts are stored on the server they came from and are available from any connected device.`}
            </p>
          </div>
          <ul className="m-0 list-none space-y-3 p-0">
            {statuses.map((status) => (
              <li key={status.environmentId} className="space-y-1">
                <p className="truncate text-sm font-medium">{status.label}</p>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
                  <dt className="text-muted-foreground">{gt`Prompt review`}</dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden
                      className={cn("size-1.5 shrink-0 rounded-full", lineTone(status.voice))}
                    />
                    {lineLabel(status.voice)}
                  </dd>
                  <dt className="text-muted-foreground">{gt`Work queue`}</dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden
                      className={cn("size-1.5 shrink-0 rounded-full", lineTone(status.queue))}
                    />
                    {lineLabel(status.queue)}
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
          <div className="flex justify-end">
            <Button variant="outline" size="sm" disabled={checking} onClick={onRetry}>
              {checking ? gt`Checking…` : gt`Check again`}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
