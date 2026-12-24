import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ActiveThreadExpectedPosition,
} from "@t3tools/contracts/jones/activeThreadExpectedPosition";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../../config.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Metadata-only fixture must not open a provider session"),
} as ProviderAdapter.ProviderAdapter["Service"];

const config = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.resolve(import.meta.dirname, "../../../../../..", ".t3");
    yield* fs.makeDirectory(parent, { recursive: true });
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: parent,
      prefix: "guarded-reorder-",
    });
    return ServerConfig.layerTest(process.cwd(), directory);
  }).pipe(Effect.orDie),
).pipe(Layer.provide(NodeServices.layer), Layer.orDie);

const layer = ProviderReplayHarness.layerWithRegistryAndServices(
  { name: "guarded-reorder" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  {
    databaseLayer: Sqlite.layerMemory,
    serverConfigLayer: config,
    runEffectWorker: false,
    runContinuationWorker: false,
  },
);

const threadId = ThreadId.make("guarded-reorder");
const create = {
  type: "thread.create",
  commandId: CommandId.make("create-guarded-reorder"),
  threadId,
  projectId: ProjectId.make("project-guarded-reorder"),
  title: "Guarded reorder",
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
} as const;

const reorder = (
  id: string,
  orderKey: string,
  expectedPosition?: ActiveThreadExpectedPosition,
) => ({
  type: "thread.active.reorder" as const,
  commandId: CommandId.make(id),
  threadId,
  orderKey,
  ...(expectedPosition === undefined ? {} : { expectedPosition }),
});

it.effect("accepts one of two clients with the same starting key and replays the winner", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    yield* orchestrator.dispatch(create);
    yield* orchestrator.dispatch(reorder("legacy-client", "m"));

    const commands = [
      reorder("client-a", "g", { orderKey: "m" }),
      reorder("client-b", "t", { orderKey: "m" }),
    ];
    const outcomes = yield* Effect.forEach(
      commands,
      (command) => orchestrator.dispatch(command).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const winners = outcomes.filter(Result.isSuccess);
    assert.lengthOf(winners, 1);
    const winner = commands[outcomes.findIndex(Result.isSuccess)]!;
    const loser = commands[outcomes.findIndex(Result.isFailure)]!;
    const shell = yield* projection.getThreadShell(threadId);
    assert.equal(shell?.activeOrderKey, winner.orderKey);

    const replay = yield* orchestrator.dispatch(winner);
    assert.deepEqual(replay, { ...winners[0]!.success, replayed: true });
    const acceptedEvents = yield* events
      .readByCommandId({ commandId: winner.commandId })
      .pipe(Stream.runCollect);
    const rejectedEvents = yield* events
      .readByCommandId({ commandId: loser.commandId })
      .pipe(Stream.runCollect);
    assert.lengthOf(acceptedEvents, 1);
    assert.lengthOf(rejectedEvents, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a stale keyless anchor after the thread is unsettled", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch(create);
    const initial = yield* projection.getThread(threadId);
    assert.isNull(initial.activeOrderKey ?? null);
    const anchor = DateTime.toEpochMillis(initial.createdAt);
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle"),
      threadId,
    });
    const newAnchor = anchor + 1_000;
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("unsettle"),
      threadId,
      reason: "user",
      restoreUnsettledAt: DateTime.formatIso(DateTime.makeUnsafe(newAnchor)),
    });
    const rejected = yield* orchestrator
      .dispatch(
        reorder("stale", "g", {
          orderKey: null,
          anchorEpochMs: anchor,
        }),
      )
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(rejected));
    assert.isNull((yield* projection.getThread(threadId)).activeOrderKey ?? null);
    yield* orchestrator.dispatch(
      reorder("fresh", "t", { orderKey: null, anchorEpochMs: newAnchor }),
    );
    assert.equal((yield* projection.getThread(threadId)).activeOrderKey, "t");
  }).pipe(Effect.provide(layer)),
);
