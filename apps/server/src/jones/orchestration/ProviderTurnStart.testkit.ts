/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones additions over upstream's testkit/ProviderTurnStartFixtures.ts (the successor of the
// retired ProviderTurnStartService.testkit): Jones durable admission and worker persistence.
import * as ContinuityAdmissionTestkit from "../goals/continuity/admission.testkit.ts";
import * as ControlAdmission from "./ControlAdmission.ts";
import * as RestartPreparation from "./RestartPreparation.ts";
import { EventId, type CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as UpstreamFixtures from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ResourceCleanupService from "../../orchestration-v2/ResourceCleanupService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";

// Jones fixtures keep projects in their own stores, so a real task-folder service would not
// find them. A project without a task folder plans and finds none, as before upstream's change.
export const layerNoTaskFolders = Layer.mock(TaskFolders.TaskFolders)({
  plan: () => Effect.succeed(null),
  find: () => Effect.succeed(null),
});
export const layerRealGit = UpstreamFixtures.layerRealGit;

// Replay composition supplies real durable admission; only workspace setup is synthetic.
export const layerWorkspace = Layer.mergeAll(
  UpstreamFixtures.layer,
  // Memoized with the event sink's copy, so viewers share one registry.
  ThreadViewers.layer,
);

export const layer = Layer.mergeAll(
  layerWorkspace,
  ContinuityAdmissionTestkit.layerAbsent,
  ControlAdmission.layer,
  Layer.mock(RestartPreparation.RestartPreparation)({
    assertThreadOpen: () => Effect.void,
    releasedProviderThreads: () => Effect.succeed(new Set()),
  }),
);

// One SQLite graph owns command acceptance, event lineage, projections and outbox leases.
export const layerWorkerPersistence = EventSink.layerFromStores.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      EventStore.layer,
      ProjectionStore.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
      ThreadViewers.layer,
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

// These cases own no external resources. An unexpected cleanup call must fail at its port.
export const layerWorkerCleanup = ResourceCleanupService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(TerminalManager.TerminalManager)({}),
      Layer.mock(PreviewManager.PreviewManager)({}),
      Layer.mock(DeviceService.DeviceService)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      FileSystem.layerNoop({}),
      // The real config owner derives every path in its own scoped directory; only
      // that derivation sees a real filesystem, and cleanup keeps the noop port above.
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-worker-cleanup-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

export const makeWorkerPersistence = Effect.fn("ProviderTurnStartTestkit.makeWorkerPersistence")(
  function* (input: {
    readonly projection: () => OrchestrationV2ThreadProjection;
    readonly acceptEvents: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void;
  }) {
    const durableSink = yield* EventSink.EventSinkV2;
    let baseline: OrchestrationV2ThreadProjection | undefined;
    let sequence = 0;
    const synchronize = Effect.fn("ProviderTurnStartTestkit.synchronize")(function* () {
      const current = input.projection();
      if (current === baseline) return;
      const events: Array<OrchestrationV2DomainEvent> = [];
      const common = () => ({
        id: EventId.make(`worker-fixture:${++sequence}`),
        threadId: current.thread.id,
        occurredAt: current.updatedAt,
      });
      if (current.thread !== baseline?.thread) {
        const run = current.runs.at(-1)!;
        events.push({
          ...common(),
          type: baseline === undefined ? "thread.created" : "thread.metadata-updated",
          payload: Object.assign(
            {
              title: "Provider start worker fixture",
              createdBy: "user",
              creationSource: "web",
              providerInstanceId: run.providerInstanceId,
              modelSelection: run.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              forkedFrom: null,
              createdAt: current.updatedAt,
              updatedAt: current.updatedAt,
              settledOverride: null,
              snoozedUntil: null,
              snoozedAt: null,
              lastVisitedAt: null,
            },
            current.thread,
          ),
        });
      }
      for (const row of current.providerThreads) {
        if (baseline?.providerThreads.find((old) => old.id === row.id) === row) continue;
        events.push({ ...common(), type: "provider-thread.updated", payload: row });
      }
      for (const row of current.runs) {
        if (baseline?.runs.find((old) => old.id === row.id) === row) continue;
        events.push({ ...common(), type: "run.updated", payload: row });
      }
      for (const row of current.attempts) {
        const old = baseline?.attempts.find((old) => old.id === row.id);
        if (old === row) continue;
        events.push({
          ...common(),
          type: old === undefined ? "run-attempt.created" : "run-attempt.updated",
          payload: row,
        });
      }
      for (const row of current.nodes) {
        if (baseline?.nodes.find((old) => old.id === row.id) === row) continue;
        events.push({ ...common(), type: "node.updated", payload: row });
      }
      for (const row of current.messages) {
        if (baseline?.messages.find((old) => old.id === row.id) === row) continue;
        events.push({ ...common(), type: "message.updated", payload: row });
      }
      for (const row of current.checkpointScopes) {
        if (baseline?.checkpointScopes.find((old) => old.id === row.id) === row) continue;
        events.push({ ...common(), type: "checkpoint-scope.created", payload: row });
      }
      for (const row of current.providerTurns) {
        if (baseline?.providerTurns.find((old) => old.id === row.id) === row) continue;
        events.push({ ...common(), type: "provider-turn.updated", payload: row });
      }
      if (events.length > 0) yield* durableSink.write({ events });
      baseline = current;
    });
    const accept = (events: ReadonlyArray<OrchestrationV2DomainEvent>) => {
      input.acceptEvents(events);
      baseline = input.projection();
    };
    const sink: EventSink.EventSinkV2["Service"] = {
      ...durableSink,
      write: (write) =>
        synchronize().pipe(
          Effect.andThen(durableSink.write(write)),
          Effect.tap((stored) => Effect.sync(() => accept(stored.map(({ event }) => event)))),
        ),
      writeIfRunCurrent: (write) =>
        synchronize().pipe(
          Effect.andThen(durableSink.writeIfRunCurrent(write)),
          Effect.tap((result) =>
            Effect.sync(() => accept(result.storedEvents.map(({ event }) => event))),
          ),
        ),
    };
    const commitEffect = Effect.fn("ProviderTurnStartTestkit.commitEffect")(function* (effect: {
      readonly id: string;
      readonly commandId: CommandId;
      readonly request: EffectOutbox.OrchestrationEffectRequestV2;
    }) {
      yield* synchronize();
      const projection = input.projection();
      const run = projection.runs.at(-1)!;
      const attempt = projection.attempts.find((row) => row.id === run.activeAttemptId)!;
      const node = projection.nodes.find((row) => row.id === run.rootNodeId)!;
      const common = { threadId: run.threadId, occurredAt: projection.updatedAt };
      return yield* durableSink.commitCommand({
        commandId: effect.commandId,
        commandType:
          effect.request.type === "provider-turn.restart" ? "message.steer" : "message.dispatch",
        threadId: run.threadId,
        acceptedAt: projection.updatedAt,
        events: [
          { ...common, id: EventId.make(`${effect.id}:run`), type: "run.updated", payload: run },
          {
            ...common,
            id: EventId.make(`${effect.id}:attempt`),
            type: "run-attempt.created",
            payload: attempt,
          },
          { ...common, id: EventId.make(`${effect.id}:node`), type: "node.updated", payload: node },
        ],
        effects: [{ ...effect, threadId: run.threadId }],
      });
    });
    yield* synchronize();
    return { sink, synchronize, commitEffect };
  },
);
