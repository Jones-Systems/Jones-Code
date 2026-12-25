import type { DispatcherRunUsage } from "@t3tools/contracts/jones/dispatcher";
import type { RuntimeIdentityAttestation } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";

import { observedModel } from "./modelSummary.ts";

const REMEMBERED_RUNS = 4096;
const discovery = new Set([
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_project_list",
  "t3_workstreams_list",
  "t3_thread_workstream_read",
  "list_organization_thread_metadata",
  "t3_routing_index",
]);
const send = "t3_thread_send";
const launch = "t3_thread_launch";

export type RunClass = "owner_route" | "owner_launch" | "worker_callback" | "scheduled" | "other";
type Outcome = "completed" | "failed" | "cancelled" | "interrupted";
type Usage = NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>;
type DiscoveryCount = { calls: number; resultBytes: number | null };
type Origin = Exclude<RunClass, "owner_launch">;
export type ToolObservationResult =
  | { readonly kind: "result"; readonly value: unknown }
  | { readonly kind: "input" | "unavailable" };
type Conversation = {
  readonly usage?: Usage;
  readonly sessionId?: string | null | undefined;
  readonly nativeId?: string | null | undefined;
  readonly identity?: RuntimeIdentityAttestation | undefined;
};
/** One finished run. It carries no message text. */
export interface ObservedDispatcherRun {
  readonly run: OrchestrationV2Run;
  readonly runClass: RunClass;
  readonly outcome: Outcome;
  readonly observedModel: string | null;
  readonly completeObservation: boolean;
  /** Null when nothing watched the run. */
  readonly usage: DispatcherRunUsage | null;
}

export function outcomeOf(status: OrchestrationV2Run["status"]): Outcome | undefined {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
  }
}

export function classifyOrigin(
  origin: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "senderThreadId" | "linkedSender" | "scheduledTaskId"
  >,
): Origin {
  if (origin?.scheduledTaskId !== undefined) return "scheduled";
  if (
    origin?.senderThreadId !== undefined ||
    origin?.linkedSender !== undefined ||
    origin?.createdBy === "agent"
  )
    return "worker_callback";
  if (origin.createdBy === "user") return "owner_route";
  return "other";
}

type RunObservation = {
  run: OrchestrationV2Run;
  origin?: Origin;
  complete: boolean;
  pending: number;
  starting: number | null;
  ending: number | null;
  observedModel: string | null;
  firstSend: number | null;
  firstLaunch: number | null;
  sends: number;
  launches: number;
  discovery: Map<string, DiscoveryCount>;
};

function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  map.set(key, value);
  if (map.size > REMEMBERED_RUNS) map.delete(map.keys().next().value!);
}

export function millisecondsSince(time: number | null, start: DateTime.Utc | null): number | null {
  return time === null || start === null ? null : Math.max(0, time - DateTime.toEpochMillis(start));
}

export function makeDispatcherRunTelemetry() {
  let bound: ThreadId | undefined;
  let active: RunId | undefined;
  const runs = new Map<RunId, RunObservation>();
  const counted = new Map<RunId, true>();
  const conversations = new Map<ProviderThreadId, Conversation>();
  const origins = new Map<OrchestrationV2ConversationMessage["id"], Origin>();

  function publish(observation: RunObservation): ObservedDispatcherRun | undefined {
    const { run } = observation;
    const outcome = outcomeOf(run.status);
    if (!outcome || observation.pending !== 0 || counted.has(run.id)) return;
    remember(counted, run.id, true);
    if (runs.get(run.id) === observation) runs.delete(run.id);
    const counts = [...observation.discovery.values()];
    const discoveryCalls = counts.reduce((total, count) => total + count.calls, 0);
    return {
      run,
      runClass:
        observation.origin === "owner_route" && observation.launches > 0
          ? "owner_launch"
          : (observation.origin ?? "other"),
      outcome,
      observedModel: observation.observedModel,
      completeObservation: observation.complete && observation.origin !== undefined,
      usage: {
        startingContextTokens: observation.starting,
        endingContextTokens: observation.ending,
        discoveryCalls,
        discoveryResultBytes: counts.some((count) => count.resultBytes === null)
          ? null
          : counts.reduce((total, count) => total + (count.resultBytes ?? 0), 0),
        discoveryByTool: Object.fromEntries(observation.discovery),
        sendCalls: observation.sends,
        launchCalls: observation.launches,
        timeToFirstSendMs: millisecondsSince(observation.firstSend, run.startedAt),
        timeToFirstLaunchMs: millisecondsSince(observation.firstLaunch, run.startedAt),
      },
    };
  }

  function observeRun(run: OrchestrationV2Run, created: boolean, seed = false) {
    if (counted.has(run.id)) return;
    let observation = runs.get(run.id);
    if (observation && outcomeOf(observation.run.status)) return;
    const previous = observation?.run;
    if (!observation) {
      observation = {
        run,
        complete: created,
        pending: 0,
        starting: null,
        ending: null,
        observedModel: null,
        firstSend: null,
        firstLaunch: null,
        sends: 0,
        launches: 0,
        discovery: new Map(),
      };
      remember(runs, run.id, observation);
    }
    const origin = origins.get(run.userMessageId);
    if (origin) observation.origin = origin;
    if (
      run.startedAt !== null &&
      (previous?.providerThreadId !== run.providerThreadId || previous.startedAt === null)
    ) {
      observation.starting =
        seed || run.providerThreadId === null
          ? null
          : (conversations.get(run.providerThreadId)?.usage?.usedTokens ?? null);
    }
    observation.run = run;
    if (!outcomeOf(run.status)) {
      if (run.startedAt !== null && run.providerThreadId !== null && run.status !== "rolled_back")
        active = run.id;
      return;
    }
    if (active === run.id) active = undefined;
    const conversation =
      run.providerThreadId === null ? undefined : conversations.get(run.providerThreadId);
    observation.ending = conversation?.usage?.usedTokens ?? null;
    observation.observedModel = observedModel(run.providerInstanceId, conversation?.identity);
    return publish(observation);
  }

  function observeTurn(turn: OrchestrationV2ProviderTurn) {
    if (!turn.tokenUsage) return;
    const snapshot = conversations.get(turn.providerThreadId);
    if (
      turn.nativeThreadRef?.nativeId &&
      snapshot?.nativeId &&
      turn.nativeThreadRef.nativeId !== snapshot.nativeId
    )
      return;
    if (
      snapshot?.usage &&
      Date.parse(snapshot.usage.updatedAt) > Date.parse(turn.tokenUsage.updatedAt)
    )
      return;
    remember(conversations, turn.providerThreadId, { ...snapshot, usage: turn.tokenUsage });
  }

  function observeConversation(thread: OrchestrationV2ProviderThread) {
    const previous = conversations.get(thread.id);
    const nativeId = thread.nativeThreadRef?.nativeId;
    const switched =
      previous?.nativeId != null && nativeId != null && previous.nativeId !== nativeId;
    remember(conversations, thread.id, {
      ...(switched ? {} : previous),
      nativeId,
      sessionId: thread.providerSessionId,
      identity: thread.runtimeIdentity,
    });
    if (switched) {
      for (const observation of runs.values()) {
        if (observation.run.providerThreadId === thread.id && !outcomeOf(observation.run.status)) {
          observation.starting = null;
        }
      }
    }
  }

  function bind(
    threadId?: ThreadId,
    seed?: {
      readonly thread: OrchestrationV2ProviderThread | undefined;
      readonly turn: OrchestrationV2ProviderTurn | undefined;
      readonly run: OrchestrationV2Run | undefined;
    },
  ) {
    for (const observation of runs.values()) {
      if (!outcomeOf(observation.run.status)) observation.complete = false;
    }
    runs.clear();
    conversations.clear();
    origins.clear();
    active = undefined;
    bound = threadId;
    if (seed?.thread) observeConversation(seed.thread);
    if (seed?.turn) observeTurn(seed.turn);
    if (seed?.run) observeRun(seed.run, false, true);
  }

  function observeEvent({ event }: OrchestrationV2StoredEvent) {
    if (event.threadId !== bound) return;
    switch (event.type) {
      case "message.updated": {
        const { id, role, createdBy, senderThreadId, linkedSender, scheduledTaskId } =
          event.payload;
        if (role === "user")
          remember(
            origins,
            id,
            classifyOrigin({ createdBy, senderThreadId, linkedSender, scheduledTaskId }),
          );
        break;
      }
      case "provider-thread.updated":
        observeConversation(event.payload);
        break;
      case "provider-turn.updated":
        observeTurn(event.payload);
        break;
      case "run.created":
      case "run.updated":
        return observeRun(event.payload, event.type === "run.created");
    }
  }

  function beginTool(
    caller: { readonly threadId: ThreadId; readonly providerSessionId: string } | undefined,
    name: string,
    now: number,
  ) {
    if (caller?.threadId !== bound || active === undefined) return;
    const tool = resolveT3McpToolId(name) ?? name;
    if (tool !== send && tool !== launch && !discovery.has(tool)) return;
    const observation = runs.get(active);
    const providerThreadId = observation?.run.providerThreadId;
    if (
      !observation ||
      providerThreadId == null ||
      conversations.get(providerThreadId)?.sessionId !== caller?.providerSessionId
    )
      return;

    observation.pending++;
    let finished = false;
    return (result: ToolObservationResult) => {
      if (finished) return;
      finished = true;
      observation.pending--;
      if (result.kind === "input") return publish(observation);
      if (tool === send) {
        observation.sends++;
        observation.firstSend = Math.min(observation.firstSend ?? now, now);
      } else if (tool === launch) {
        observation.launches++;
        observation.firstLaunch = Math.min(observation.firstLaunch ?? now, now);
      } else {
        const count = observation.discovery.get(tool) ?? { calls: 0, resultBytes: 0 };
        count.calls++;
        if (count.resultBytes !== null) {
          try {
            const encoded = result.kind === "result" ? JSON.stringify(result.value) : undefined;
            count.resultBytes =
              encoded === undefined ? null : count.resultBytes + Buffer.byteLength(encoded, "utf8");
          } catch {
            count.resultBytes = null;
          }
        }
        observation.discovery.set(tool, count);
      }
      return publish(observation);
    };
  }

  return { bind, observeEvent, beginTool };
}
