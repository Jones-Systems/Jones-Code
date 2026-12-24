import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, EventId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";

/**
 * One thread on the real decider, SQL projection, receipts and run-end reactions. No provider
 * opens and no effect runs, so a test writes what the start service or a provider would record.
 */
const fixture = workModeFixture();
export const threadId = fixture.thread.id;
export const instanceId = fixture.thread.providerInstanceId;
export const providerTurn = fixture.providerTurns[0]!;

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process runs in this harness"),
} as ProviderAdapter.ProviderAdapter["Service"];

export const harness = (name: string) =>
  Layer.mergeAll(
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
    ProviderReplayHarness.layerWithRegistryAndServices(
      { name },
      ProviderAdapterRegistry.layerSingle(adapter),
      { runEffectWorker: false, recoverOnStartup: false },
    ),
  );

export type RecordedEvent = OrchestrationV2DomainEvent extends infer Event
  ? Event extends { readonly type: infer Type; readonly payload: infer Payload }
    ? { readonly type: Type; readonly payload: Payload }
    : never
  : never;
let recorded = 0;
/** Writes events as their producer would, outside any command. */
export const record = (events: ReadonlyArray<RecordedEvent>, runId?: RunId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const occurredAt = yield* DateTime.now;
    yield* sink.write({
      events: events.map((event) => {
        recorded += 1;
        return {
          ...event,
          id: EventId.make(`recorded:${recorded}`),
          threadId,
          occurredAt,
          ...(runId === undefined ? {} : { runId }),
        } as OrchestrationV2DomainEvent;
      }),
    });
  });

export const seedThread = (extra: Partial<OrchestrationV2AppThread> = {}) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* record([
      {
        type: "thread.created",
        payload: {
          ...fixture.thread,
          ...extra,
          activeProviderThreadId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    ]);
  });

export const read = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.getThreadProjection(threadId);
});
export const readRun = (runId: RunId) =>
  Effect.gen(function* () {
    const run = (yield* read).runs.find((candidate) => candidate.id === runId);
    return run ?? (yield* Effect.die(`No run ${runId}`));
  });
export const dispatch = (command: OrchestrationV2ServerCommand) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) => orchestrator.dispatch(command));

/** Sends a message and returns the run recorded for it. */
export const send = (name: string, from: "another thread" | "the owner" = "another thread") =>
  Effect.gen(function* () {
    const messageId = MessageId.make(name);
    yield* dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}`),
      threadId,
      messageId,
      text: name,
      attachments: [],
      ...(from === "the owner"
        ? { createdBy: "user" as const, creationSource: "web" as const }
        : {
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            senderThreadId: threadId,
          }),
      dispatchMode: { type: "queue_after_active" },
    });
    const run = (yield* read).runs.find((candidate) => candidate.userMessageId === messageId);
    return run ?? (yield* Effect.die(`No run was recorded for ${name}`));
  });

/** What a provider's finished turn records, as far as the queue reads it. */
export const complete = (runId: RunId) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const run = yield* readRun(runId);
    yield* record(
      [
        {
          type: "run.updated",
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ],
      runId,
    );
  });
