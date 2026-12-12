import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";

import {
  FINISHED_WINDOW_MS,
  finishedAt,
  orchestratorNeedsInput,
  orchestratorThreadRef,
  type OrchestratorQueue,
  type OrchestratorThreadRef,
} from "./queues";

const identity = {
  environmentId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  token: Schema.NonEmptyString,
};

const DurableOrchestratorHide = Schema.Union([
  Schema.Struct({
    ...identity,
    kind: Schema.Literal("done"),
    expiresAt: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({ ...identity, kind: Schema.Literal("input") }),
]);
export type DurableOrchestratorHide = typeof DurableOrchestratorHide.Type;
export type SubagentHide = OrchestratorThreadRef & {
  readonly kind: "subagent";
  readonly token: string;
};
type OrchestratorHide = DurableOrchestratorHide | SubagentHide;

const isDurableOrchestratorHide = Schema.is(DurableOrchestratorHide);

export function readOrchestratorHides(
  value: unknown,
): readonly DurableOrchestratorHide[] | undefined {
  return Array.isArray(value) ? value.filter(isDurableOrchestratorHide) : undefined;
}

export function orchestratorHideFor(
  queue: OrchestratorQueue,
  thread: EnvironmentThreadShell,
): OrchestratorHide | undefined {
  const ref = orchestratorThreadRef(thread);
  if (queue === "done") {
    const runId = thread.source.latestRunId;
    const at = finishedAt(thread);
    return runId != null && at !== null
      ? { ...ref, kind: "done", token: runId, expiresAt: at + FINISHED_WINDOW_MS }
      : undefined;
  }
  if (!orchestratorNeedsInput(thread)) return undefined;
  const request = thread.source.pendingRuntimeRequest;
  if (request && (thread.hasPendingApprovals || thread.hasPendingUserInput)) {
    return { ...ref, kind: "input", token: request.id };
  }
  // The rollup has no request ID. Invalidate it on parent activity and keep it in memory.
  if (thread.pendingSubagentRequest != null) {
    return {
      ...ref,
      kind: "subagent",
      token: `${thread.pendingSubagentRequest}:${thread.updatedAt}`,
    };
  }
  return undefined;
}

function threadKey(ref: OrchestratorThreadRef) {
  return JSON.stringify([ref.environmentId, ref.threadId]);
}

function slotKey(hide: OrchestratorHide) {
  return JSON.stringify([hide.kind, hide.environmentId, hide.threadId]);
}

function hideKey(hide: OrchestratorHide) {
  return JSON.stringify([hide.kind, hide.environmentId, hide.threadId, hide.token]);
}

export function addOrchestratorHide<Hide extends OrchestratorHide>(
  hides: readonly Hide[],
  hide: Hide,
): readonly Hide[] {
  const slot = slotKey(hide);
  return [...hides.filter((item) => slotKey(item) !== slot), hide];
}

export function removeOrchestratorHides<Hide extends OrchestratorHide>(
  hides: readonly Hide[],
  removals: readonly Hide[],
): readonly Hide[] {
  if (removals.length === 0) return hides;
  const keys = new Set(removals.map(hideKey));
  const next = hides.filter((hide) => !keys.has(hideKey(hide)));
  return next.length === hides.length ? hides : next;
}

export function staleOrchestratorHides<Hide extends OrchestratorHide>(
  hides: readonly Hide[],
  observed: readonly EnvironmentThreadShell[],
  now: number,
): readonly Hide[] {
  if (hides.length === 0) return hides;
  const byThread = new Map(
    observed.map((thread) => [threadKey(orchestratorThreadRef(thread)), thread]),
  );
  return hides.filter((hide) => {
    if (hide.kind === "done" && hide.expiresAt <= now) return true;
    const thread = byThread.get(threadKey(hide));
    // Hydration and reduced snapshots can both leave a thread absent.
    if (!thread) return false;
    if (hide.kind === "done") return thread.source.latestRunId !== hide.token;
    const current = orchestratorHideFor("input", thread);
    return current?.kind !== hide.kind || current.token !== hide.token;
  });
}

type QueuePartition = {
  readonly visible: readonly EnvironmentThreadShell[];
  readonly hidden: readonly EnvironmentThreadShell[];
};

export function partitionOrchestratorQueue(
  queue: OrchestratorQueue,
  threads: readonly EnvironmentThreadShell[],
  hides: readonly OrchestratorHide[],
): QueuePartition {
  if (hides.length === 0) return { visible: threads, hidden: [] };
  const keys = new Set(hides.map(hideKey));
  const visible: EnvironmentThreadShell[] = [];
  const hidden: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    const hide = orchestratorHideFor(queue, thread);
    (hide && keys.has(hideKey(hide)) ? hidden : visible).push(thread);
  }
  return { visible, hidden };
}
