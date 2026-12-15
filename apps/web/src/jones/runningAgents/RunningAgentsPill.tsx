import "./runningAgentsPill.css";
import { useAtomValue } from "@effect/atom-react";
import { resolveJarvisPillState, type JarvisStatusSnapshot } from "@t3tools/contracts";
import { BotIcon, MicIcon } from "lucide-react";
import { part, plural, useGT } from "gt-react";
import type { CSSProperties } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { MachineIcon } from "../remoteAgentLineage/MachineIcon";
import {
  resolveRunningAgentsPillAppearance,
  type ResolvedRunningAgentsPillAppearance,
} from "../sidebarAppearance/threadBoardAppearance";
import { useStoredThreadBoardAppearance } from "../sidebarAppearance/useThreadBoardAppearance";
import { useDesktopJarvisStatus } from "./jarvisStatus";
import {
  runningTotal,
  summarizeRunningAgents,
  type MachineRunningAgentsInput,
  type RunningAgentsSummary,
} from "./model";
import { runningAgentsByEnvironmentAtom } from "./state";

function describeJarvisStatus(
  status: JarvisStatusSnapshot | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (status === null || status.availability !== "connected") return null;
  switch (status.captureState) {
    case "recording":
      return gt`Jarvis: Recording`;
    case "ready":
      return gt`Jarvis: Ready`;
    case "busy":
      return gt`Jarvis: Processing`;
    case "muted":
      return gt`Jarvis: Muted`;
    case "starting":
      return gt`Jarvis: Starting`;
    case "held":
      return gt`Jarvis: Held`;
    case "off":
    case null:
      return null;
  }
}

/** Agents running across every saved machine, with a per-machine breakdown on hover. */
export function SidebarRunningAgentsPill() {
  const countsByEnvironment = useAtomValue(runningAgentsByEnvironmentAtom);
  const { environments } = useEnvironments();
  const jarvisStatus = useDesktopJarvisStatus();
  const storedBoard = useStoredThreadBoardAppearance();
  if (environments.length === 0) return null;
  const summary = summarizeRunningAgents(
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.displayLabel,
      machineKind: environment.serverConfig?.environment.platform.machine,
      enabled: environment.entry.enabled,
      counts: countsByEnvironment.get(environment.environmentId) ?? null,
    })),
  );
  return (
    <RunningAgentsPill
      summary={summary}
      jarvisStatus={jarvisStatus}
      appearance={resolveRunningAgentsPillAppearance(storedBoard)}
    />
  );
}

export function RunningAgentsPill({
  summary,
  jarvisStatus = null,
  appearance,
}: {
  summary: RunningAgentsSummary;
  jarvisStatus?: JarvisStatusSnapshot | null | undefined;
  appearance?: ResolvedRunningAgentsPillAppearance | undefined;
}) {
  const gt = useGT();
  const storedBoard = useStoredThreadBoardAppearance();
  const resolvedAppearance = appearance ?? resolveRunningAgentsPillAppearance(storedBoard);
  const jarvisPillState = resolveJarvisPillState(jarvisStatus);
  const jarvisDetail = describeJarvisStatus(jarvisStatus, gt);
  const useMicMorph =
    jarvisPillState === "recording" && resolvedAppearance.recordingStyle === "mic-morph";

  const known = summary.knownMachineCount > 0;
  const isIdle = !known || summary.total === 0;
  const headline = known
    ? gt`${plural(
        { count: summary.total },
        {
          one: part`${{ count: summary.total }} agent running`,
          other: part`${{ count: summary.total }} agents running`,
        },
      )}`
    : gt`Running agents unavailable: no machine is connected`;
  const unknownNote =
    known && summary.unknownMachineCount > 0
      ? gt`${plural(
          { count: summary.unknownMachineCount },
          {
            one: part`${{ count: summary.unknownMachineCount }} machine is not connected, so its agents are not counted`,
            other: part`${{ count: summary.unknownMachineCount }} machines are not connected, so their agents are not counted`,
          },
        )}`
      : null;

  const ariaLabelParts = [headline, unknownNote ? `${unknownNote}.` : null, jarvisDetail].filter(
    (segment): segment is string => segment !== null,
  );
  const ariaLabel = ariaLabelParts.join(". ").replaceAll("..", ".");

  const pillStyle = {
    "--running-agents-dark-backing": (resolvedAppearance.darkBacking / 100).toFixed(2),
  } as CSSProperties;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={0}
            aria-label={ariaLabel}
            data-running-agents={known ? summary.total : "unknown"}
            data-running-agents-pill=""
            data-running-agents-idle={isIdle ? "true" : "false"}
            data-running-agents-default-style={resolvedAppearance.defaultStyle}
            data-jarvis-state={jarvisPillState}
            data-jarvis-recording-style={resolvedAppearance.recordingStyle}
            style={pillStyle}
            className="relative z-10 inline-flex h-6 shrink-0 cursor-default items-center gap-1 rounded-full px-2 text-xs leading-none font-medium tabular-nums outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset [-webkit-app-region:no-drag]"
          />
        }
      >
        {useMicMorph ? (
          <>
            <span aria-hidden="true" data-jarvis-rec-dot="" />
            <MicIcon aria-hidden="true" className="size-3.5 shrink-0" />
          </>
        ) : (
          <BotIcon aria-hidden="true" className="size-3.5 shrink-0 -translate-y-[0.5px]" />
        )}
        <span aria-hidden="true" className="inline-flex items-center leading-none">
          {unknownNote ? <span className="opacity-85">~</span> : null}
          {known ? summary.total : "–"}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="bottom">
        <div className="flex min-w-48 flex-col gap-1.5 py-0.5">
          <span className="font-medium">{headline}</span>
          <ul className="flex flex-col gap-1">
            {summary.machines.map((machine) => (
              <li key={machine.environmentId} className="flex items-center gap-2">
                <MachineIcon
                  label={machine.label}
                  kind={machine.machineKind}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 flex-1 truncate">{machine.label}</span>
                <MachineDetail machine={machine} />
              </li>
            ))}
          </ul>
          {unknownNote ? <span className="text-muted-foreground">{unknownNote}</span> : null}
          {jarvisDetail ? (
            <span
              data-jarvis-tooltip-status=""
              className={cn(
                "border-t border-border/60 pt-1 text-xs font-medium",
                jarvisPillState === "recording"
                  ? "text-destructive"
                  : jarvisPillState === "ready"
                    ? "text-success-foreground"
                    : "text-muted-foreground",
              )}
            >
              {jarvisDetail}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function MachineDetail({ machine }: { machine: MachineRunningAgentsInput }) {
  const gt = useGT();
  const counts = machine.counts;
  if (counts === null) {
    return (
      <span className="shrink-0 text-muted-foreground">
        {machine.enabled ? gt`Not connected` : gt`Connection disabled`}
      </span>
    );
  }
  const segments = [
    counts.agents > 0
      ? gt`${plural(
          { count: counts.agents },
          {
            one: part`${{ count: counts.agents }} agent`,
            other: part`${{ count: counts.agents }} agents`,
          },
        )}`
      : null,
    counts.subagents > 0
      ? gt`${plural(
          { count: counts.subagents },
          {
            one: part`${{ count: counts.subagents }} subagent`,
            other: part`${{ count: counts.subagents }} subagents`,
          },
        )}`
      : null,
    counts.needsInput > 0
      ? gt`${plural(
          { count: counts.needsInput },
          {
            one: part`${{ count: counts.needsInput }} needs you`,
            other: part`${{ count: counts.needsInput }} need you`,
          },
        )}`
      : null,
    counts.queued > 0
      ? gt`${plural(
          { count: counts.queued },
          {
            one: part`${{ count: counts.queued }} queued`,
            other: part`${{ count: counts.queued }} queued`,
          },
        )}`
      : null,
  ].filter((segment) => segment !== null);
  return (
    <span
      className={cn(
        "shrink-0 tabular-nums",
        runningTotal(counts) > 0 ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {segments.length === 0 ? gt({ context: "no agents running" })`Idle` : segments.join(" · ")}
    </span>
  );
}
