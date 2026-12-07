import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2TurnItemStatus,
  ProviderDriverKind,
  ProviderInstanceId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { ComponentProps, ReactElement, ReactNode } from "react";

import { EnvironmentMachineIcon } from "../../components/EnvironmentMachineIcon";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../../components/ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "../../components/ui/tooltip";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { resolveMachineIdentity } from "./model";
import {
  buildSubagentGroupBreakdown,
  computeDescendantTreeStats,
  resolveProviderFamilyLabel,
  type SubagentGroupMemberInfo,
} from "./subagentSummary";

export interface SubagentGroupTooltipAgent {
  readonly providerInstanceId: ProviderInstanceId;
  readonly driver?: ProviderDriverKind | undefined;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly childThreadId: ThreadId | null;
  readonly remoteChild?: OrchestrationV2RemoteTaskChild | undefined;
}

export function SubagentGroupHoverTooltip(props: {
  readonly parentEnvironmentId: EnvironmentId;
  readonly agents: ReadonlyArray<SubagentGroupTooltipAgent>;
  readonly label: string;
  readonly statusSummary: string;
  readonly elapsed?: ReactNode;
  readonly anchor?: ComponentProps<typeof ThreadHoverCardPopup>["anchor"];
  readonly side?: ComponentProps<typeof ThreadHoverCardPopup>["side"];
  readonly align?: ComponentProps<typeof ThreadHoverCardPopup>["align"];
  readonly sideOffset?: ComponentProps<typeof ThreadHoverCardPopup>["sideOffset"];
  readonly trigger: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger delay={200} render={props.trigger} />
      <ThreadHoverCardPopup
        anchor={props.anchor}
        side={props.side ?? "right"}
        align={props.align ?? "start"}
        sideOffset={props.sideOffset ?? 4}
      >
        <SubagentGroupHoverCardBody
          parentEnvironmentId={props.parentEnvironmentId}
          agents={props.agents}
          label={props.label}
          statusSummary={props.statusSummary}
          elapsed={props.elapsed}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}

/**
 * Mounted only while the hover popup is open, so subscribing to all thread shells
 * and environments adds zero work to idle timeline renders.
 */
function SubagentGroupHoverCardBody(props: {
  readonly parentEnvironmentId: EnvironmentId;
  readonly agents: ReadonlyArray<SubagentGroupTooltipAgent>;
  readonly label: string;
  readonly statusSummary: string;
  readonly elapsed?: ReactNode;
}) {
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const allShells = useThreadShells();

  const envById = new Map(environments.map((env) => [env.environmentId, env]));

  const roots: ScopedThreadRef[] = [];
  const members: SubagentGroupMemberInfo[] = props.agents.map((agent) => {
    const targetEnvId = agent.remoteChild?.environmentId ?? props.parentEnvironmentId;
    const targetThreadId = agent.remoteChild?.threadId ?? agent.childThreadId;
    if (targetThreadId !== null) {
      roots.push(scopeThreadRef(targetEnvId, targetThreadId));
    }

    const env = envById.get(targetEnvId);
    const rawLabel = env?.label ?? agent.remoteChild?.label ?? null;
    const machineKind = env?.serverConfig?.environment.platform.machine ?? null;
    const machine = resolveMachineIdentity(rawLabel, machineKind);
    const displayLabel = env?.displayLabel ?? agent.remoteChild?.label ?? machine.shortLabel;

    const providers = providersByEnvironment.get(targetEnvId);
    const provider = providers?.find((entry) => entry.instanceId === agent.providerInstanceId);
    const driver = provider?.driver ?? (agent.remoteChild === undefined ? agent.driver : undefined);
    const providerLabel = resolveProviderFamilyLabel(driver, provider?.displayName);

    return {
      environmentId: targetEnvId,
      environmentLabel: displayLabel,
      machineLabel: rawLabel,
      machineKind,
      providerLabel,
      status: agent.status,
    };
  });

  const descendantStats = computeDescendantTreeStats(roots, allShells);
  const breakdown = buildSubagentGroupBreakdown(members, descendantStats);

  const title =
    breakdown.totalDescendantActive !== null
      ? `${props.label} (${breakdown.totalDescendantActive} active)`
      : props.label;

  return (
    <ThreadHoverCard title={title}>
      <div className="flex min-w-0 items-center justify-between gap-4">
        <span className="truncate font-medium text-info">{props.statusSummary}</span>
        {props.elapsed ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">{props.elapsed}</span>
        ) : null}
      </div>
      <div className="h-px bg-border/70" />
      <div className="grid gap-2">
        {breakdown.environments.map((env) => {
          const statusBits: string[] = [];
          if (env.workingCount > 0) statusBits.push(`${env.workingCount} working`);
          if (env.doneCount > 0) statusBits.push(`${env.doneCount} done`);
          if (env.failedCount > 0) statusBits.push(`${env.failedCount} failed`);
          const providerText = env.providers
            .map((entry) => `${entry.count} ${entry.label}`)
            .join(" · ");

          return (
            <div key={env.environmentId} className="grid gap-0.5">
              <div className="flex min-w-0 items-center justify-between gap-3">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  {env.emoji !== null ? (
                    <span aria-hidden="true" className="shrink-0 text-xs leading-none">
                      {env.emoji}
                    </span>
                  ) : (
                    <EnvironmentMachineIcon
                      kind={env.machineKind}
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className="truncate">{env.label}</span>
                </span>
                <span className="shrink-0 font-medium text-foreground tabular-nums">
                  {env.directCount}
                  {env.descendantActiveTotal !== null ? (
                    <span className="font-normal text-muted-foreground">
                      {` (${env.descendantActiveTotal})`}
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="pl-4.5 text-2xs text-muted-foreground">
                <span className="text-foreground/80">{providerText}</span>
                {statusBits.length > 0 ? <span>{` · ${statusBits.join(", ")}`}</span> : null}
              </div>
            </div>
          );
        })}
      </div>
    </ThreadHoverCard>
  );
}
