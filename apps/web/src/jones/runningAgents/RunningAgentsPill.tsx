import { useAtomValue } from "@effect/atom-react";
import { BotIcon } from "lucide-react";
import { useGT } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { MachineIcon } from "../remoteAgentLineage/MachineIcon";
import {
  runningTotal,
  summarizeRunningAgents,
  type MachineRunningAgentsInput,
  type RunningAgentsSummary,
} from "./model";
import { runningAgentsByEnvironmentAtom } from "./state";

/** Agents running across every saved machine, with a per-machine breakdown on hover. */
export function SidebarRunningAgentsPill() {
  const countsByEnvironment = useAtomValue(runningAgentsByEnvironmentAtom);
  const { environments } = useEnvironments();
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
  return <RunningAgentsPill summary={summary} />;
}

export function RunningAgentsPill({ summary }: { summary: RunningAgentsSummary }) {
  const gt = useGT();
  const known = summary.knownMachineCount > 0;
  const headline = known
    ? gt("{count, plural, one {{count} agent running} other {{count} agents running}}", {
        count: summary.total,
      })
    : gt("Running agents unavailable: no machine is connected");
  const unknownNote =
    known && summary.unknownMachineCount > 0
      ? gt(
          "{count, plural, one {{count} machine is not connected, so its agents are not counted} other {{count} machines are not connected, so their agents are not counted}}",
          { count: summary.unknownMachineCount },
        )
      : null;
  const tone =
    known && summary.total > 0 ? "text-sky-600 dark:text-sky-300/80" : "text-muted-foreground/60";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={0}
            aria-label={unknownNote ? `${headline}. ${unknownNote}.` : headline}
            data-running-agents={known ? summary.total : "unknown"}
            className="relative z-10 inline-flex h-6 shrink-0 cursor-default items-center gap-1 rounded-full bg-muted/30 px-2 text-xs font-medium tabular-nums outline-hidden ring-ring hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset [-webkit-app-region:no-drag]"
          />
        }
      >
        <BotIcon aria-hidden="true" className={cn("size-3.5 shrink-0", tone)} />
        <span aria-hidden="true" className={tone}>
          {known ? summary.total : "–"}
          {unknownNote ? <span className="text-muted-foreground/60">?</span> : null}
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
        {machine.enabled ? gt("Not connected") : gt("Connection disabled")}
      </span>
    );
  }
  const segments = [
    counts.agents > 0
      ? gt("{count, plural, one {{count} agent} other {{count} agents}}", { count: counts.agents })
      : null,
    counts.subagents > 0
      ? gt("{count, plural, one {{count} subagent} other {{count} subagents}}", {
          count: counts.subagents,
        })
      : null,
    counts.needsInput > 0
      ? gt("{count, plural, one {{count} needs you} other {{count} need you}}", {
          count: counts.needsInput,
        })
      : null,
    counts.queued > 0
      ? gt("{count, plural, one {{count} queued} other {{count} queued}}", { count: counts.queued })
      : null,
  ].filter((segment) => segment !== null);
  return (
    <span
      className={cn(
        "shrink-0 tabular-nums",
        runningTotal(counts) > 0 ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {segments.length === 0 ? gt("Idle", { $context: "no agents running" }) : segments.join(" · ")}
    </span>
  );
}
