import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { AuthOrchestrationOperateScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { MonitorEnvironmentInput } from "@t3tools/client-runtime/jones/thread-monitor";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import { environmentCatalog } from "../../connection/catalog";
import { environmentShell } from "../../state/shell";
import { environmentSession } from "../../state/session";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { monitorStore } from "./store";

const EMPTY_THREADS: OrchestrationV2ShellSnapshot["threads"] = Object.freeze([]);
const EMPTY_PROJECTS: OrchestrationV2ShellSnapshot["projects"] = Object.freeze([]);

// Keep observing removals even when a hidden monitor with no editor suspends its list.
export const monitorCatalogAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  // The loading fallback is empty too, but cannot prove a registration was removed.
  if (catalog.isReady) monitorStore.observeCatalog(new Set(catalog.entries.keys()));
  return catalog;
}).pipe(Atom.withLabel("jones-thread-monitor-catalog"));

const labelsByProjects = new WeakMap<
  OrchestrationV2ShellSnapshot["projects"],
  MonitorEnvironmentInput["projectLabels"]
>();
function projectLabels(projects: OrchestrationV2ShellSnapshot["projects"]) {
  let labels = labelsByProjects.get(projects);
  if (!labels) {
    labels = new Map(projects.map((project) => [project.id, project.title]));
    labelsByProjects.set(projects, labels);
  }
  return labels;
}

function sameDelegatedAttention(
  left: MonitorEnvironmentInput["delegatedAttention"],
  right: MonitorEnvironmentInput["delegatedAttention"],
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.parentThreadId !== b.parentThreadId || a.request !== b.request) return false;
  }
  return true;
}

function sameMonitorEnvironmentInput(
  left: MonitorEnvironmentInput | null,
  right: MonitorEnvironmentInput | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.environment.publisherGeneration === right.environment.publisherGeneration &&
    left.environment.environmentId === right.environment.environmentId &&
    left.environment.environmentEpoch === right.environment.environmentEpoch &&
    left.environment.label === right.environment.label &&
    left.environment.transport === right.environment.transport &&
    left.environment.freshness === right.environment.freshness &&
    left.environment.reason === right.environment.reason &&
    left.threads === right.threads &&
    left.projectLabels === right.projectLabels &&
    left.canOperate === right.canOperate &&
    left.canQueue === right.canQueue &&
    left.guardedSettleCapability === right.guardedSettleCapability &&
    left.delegatedUnderParent === right.delegatedUnderParent &&
    sameDelegatedAttention(left.delegatedAttention, right.delegatedAttention)
  );
}

const monitorEnvironmentInputAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): MonitorEnvironmentInput | null => {
    const catalog = get(monitorCatalogAtom);
    const entry = catalog.entries.get(environmentId);
    if (!entry) return null;
    const lifetime = monitorStore.register(environmentId);
    if (!lifetime) return null;
    const shell = get(environmentShell.stateValueAtom(environmentId));
    const snapshot = Option.getOrNull(shell.snapshot);
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const session = get(environmentSession.sessionStateValueAtom(environmentId));
    const connected = presentation?.connection.phase === "connected";
    const attention = get(environmentThreadShells.pendingSubagentRequestsAtom(environmentId));
    const suppressed = get(environmentThreadShells.delegatedUnderParentAtom);
    return {
      environment: {
        ...lifetime,
        label: entry.target.label.slice(0, 256),
        transport: connected
          ? "connected"
          : presentation?.connection.phase === "connecting" ||
              presentation?.connection.phase === "reconnecting"
            ? "connecting"
            : "disconnected",
        freshness:
          shell.status === "live" && Option.isNone(shell.error)
            ? "live"
            : shell.status === "cached" || snapshot !== null
              ? "cached"
              : "loading",
        reason: Option.isSome(shell.error)
          ? "Shell data could not synchronize"
          : connected
            ? null
            : "Environment is not connected",
      },
      threads: snapshot?.threads ?? EMPTY_THREADS,
      projectLabels: projectLabels(snapshot?.projects ?? EMPTY_PROJECTS),
      canOperate: session !== null && sessionGrantsScope(session, AuthOrchestrationOperateScope),
      canQueue:
        presentation?.serverConfig?.environment.capabilities.serverResolvedCommandContext ===
          true || presentation?.serverConfig?.environment.capabilities.queuedRunStart === true,
      ...(presentation?.serverConfig?.environment.capabilities.threadMonitorGuardedSettle ===
      undefined
        ? {}
        : {
            guardedSettleCapability:
              presentation.serverConfig.environment.capabilities.threadMonitorGuardedSettle,
          }),
      delegatedUnderParent: suppressed,
      delegatedAttention: [...attention].map(([parentThreadId, request]) => ({
        parentThreadId,
        request,
      })),
    };
  }).pipe(
    Atom.withEquality(sameMonitorEnvironmentInput),
    Atom.setIdleTTL(0),
    Atom.withLabel(`jones-thread-monitor-input:${environmentId}`),
  ),
);

let trackedEnvironmentIds: ReadonlyArray<EnvironmentId> = [];

export const monitorInputsAtom = Atom.readable(
  (get): ReadonlyArray<MonitorEnvironmentInput> => {
    const catalog = get(monitorCatalogAtom);
    const ids = [...enabledEnvironmentIds(catalog)];
    trackedEnvironmentIds = ids;
    const inputs: MonitorEnvironmentInput[] = [];
    for (const environmentId of ids) {
      const input = get(monitorEnvironmentInputAtom(environmentId));
      if (input !== null) inputs.push(input);
    }
    return inputs;
  },
  (refresh) => {
    refresh(monitorCatalogAtom);
    for (const environmentId of trackedEnvironmentIds) {
      refresh(monitorEnvironmentInputAtom(environmentId));
    }
  },
).pipe(
  Atom.withEquality(arrayElementsEqual<MonitorEnvironmentInput>),
  Atom.withLabel("jones-thread-monitor-inputs"),
);

export function monitorInputFor(
  inputs: ReadonlyArray<MonitorEnvironmentInput>,
  environmentId: EnvironmentId,
) {
  return inputs.find((input) => input.environment.environmentId === environmentId);
}
