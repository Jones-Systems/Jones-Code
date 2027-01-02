/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  CommandId,
  RuntimeRequestId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ClientLaunch from "../mcp/clientLaunch/ClientLaunchService.ts";
import { makeClientLaunchHarness } from "../mcp/clientLaunch/ClientLaunch.testkit.ts";
import { clientLaunchIds } from "../mcp/clientLaunch/ClientLaunchIdentity.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import type { Caller } from "../../mcp/threadAccess.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import * as NativeOperation from "../workspaceLifecycle/NativeOperation.ts";
import { NativeCheckoutOwner } from "../workspaceLifecycle/NativeCheckoutOwner.ts";
import { LifecycleError, type InventoryEntry } from "../workspaceLifecycle/Protocol.ts";
import * as Registry from "../workspaceLifecycle/RegistryCli.ts";
import * as Store from "../workspaceLifecycle/TransitionStore.ts";
import * as Lifecycle from "../workspaceLifecycle/WorkspaceLifecycle.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Instances from "../../provider/ProviderInstanceRegistry.ts";
import * as Folders from "../../project/ManagedProjectFolders.ts";
import {
  accountIdentityDigest,
  withAccountLaunchBinding,
} from "../accountRouting/accountBinding.ts";
import { registerFamilyAdapter } from "../accountRouting/accountObservation.ts";
import { reactiveAccountLimit } from "../accountRouting/reactiveAccountLimits.ts";
import * as ServerConfig from "../../config.ts";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as Catalog from "../../provider/ProviderRegistry.ts";
import { resolveCodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import * as Settings from "../../serverSettings.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as Evidence from "./CodexFailoverEvidence.ts";
import {
  awaitHeldOn,
  awaitThread,
  describeRuns,
  isIdle,
  makeServer,
  selectionOn,
  provideFailoverTest,
  send,
  threadId,
  type Account,
} from "./CodexFailover.testkit.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ControlAdmission from "../orchestration/ControlAdmission.ts";
import { makeRestartHold } from "../orchestration/RestartHold.testkit.ts";
import { CodexSteerTimeout } from "../orchestration/LateSteer.ts";
import * as ProcessAttribution from "../resourceTelemetry/ProcessAttribution.ts";
import { makeSqlFault } from "../testing/SqlFaults.testkit.ts";

const accounts = ["A", "B", "C", "D", "E"] as const;
const instanceId = (account: string) => ProviderInstanceId.make(`synthetic-codex-${account}`);
const initialSelection: ModelSelection = {
  instanceId: instanceId("A"),
  model: "synthetic-codex-model",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ],
};
const peerPath = NodeURL.fileURLToPath(
  new URL("../../../../../scripts/jones/e2e/codex-failover/peer.mjs", import.meta.url),
);
const Trace = Schema.Struct({
  synthetic: Schema.Literal(true),
  processId: Schema.String,
  instance: Schema.String,
  sequence: Schema.Number,
  method: Schema.String,
  nativeThreadId: Schema.NullOr(Schema.String),
  nativeTurnId: Schema.NullOr(Schema.String),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  effort: Schema.optional(Schema.NullOr(Schema.String)),
  serviceTier: Schema.optional(Schema.NullOr(Schema.String)),
  inputMarker: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
});
const decodeSettings = Schema.decodeEffect(CodexSettings);
const decodeTrace = Schema.decodeUnknownEffect(Schema.fromJsonString(Trace));
const decodeHistory = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexSchema.V2Thread));

const catalogs: ReadonlyArray<ServerProvider> = accounts.map((account): ServerProvider => ({
  instanceId: instanceId(account),
  driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
  enabled: true,
  installed: true,
  version: "synthetic",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-26T00:00:00.000Z",
  models: [
    {
      slug: initialSelection.model,
      name: "Synthetic Codex",
      isCustom: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Effort",
            type: "select",
            options: [{ id: "high", label: "High" }],
          },
          {
            id: "serviceTier",
            label: "Tier",
            type: "select",
            options: [{ id: "priority", label: "Priority" }],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
}));

const awaitMilestone = Effect.fn("CodexFailoverTest.awaitMilestone")(function* (
  threadId: ThreadId,
  predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* Sink.EventSinkV2;
  const worker = yield* Worker.OrchestrationEffectWorkerV2;
  // One drain can commit many events. The snapshot reads its projection and cursor atomically,
  // so replaying events through that cursor cannot reveal a new milestone.
  const read = worker.drain(100).pipe(Effect.andThen(orchestrator.getThreadSnapshot(threadId)));
  const current = yield* read;
  if (predicate(current.projection)) return current.projection;
  const [reached] = yield* sink.stream({ threadId, afterSequence: current.snapshotSequence }).pipe(
    Stream.scanEffect(
      () => current,
      (snapshot, { sequence }) =>
        sequence <= snapshot.snapshotSequence ? Effect.succeed(snapshot) : read,
    ),
    Stream.filter(({ projection }) => predicate(projection)),
    Stream.take(1),
    Stream.runCollect,
    Effect.timeout("10 seconds"),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const sql = yield* SqlClient.SqlClient;
        const decisions =
          yield* sql`SELECT e.run_id, e.provider_thread_id, e.provider_instance_id, d.state, d.decision FROM jones_codex_failover_evidence e LEFT JOIN jones_codex_failover_decisions d USING(provider_turn_id) WHERE e.thread_id = ${threadId}`;
        return yield* Effect.die(
          new Error(
            `Automatic Codex failover milestone missing: ${JSON.stringify({
              runs: projection.runs.map(({ ordinal, status, modelSelection }) => ({
                ordinal,
                status,
                modelSelection,
              })),
              providerTurns: projection.providerTurns.map(({ status }) => status),
              failures: projection.turnItems.flatMap((item) =>
                item.type === "error" ? [item.failure] : [],
              ),
              decisions,
            })}`,
            { cause: error },
          ),
        );
      }),
    ),
  );
  assert.isDefined(reached);
  yield* worker.drain(100);
  return yield* orchestrator.getThreadProjection(threadId);
});

const autoModes = [
  "auto-limit",
  "auto-overload",
  "auto-mismatch",
  "auto-post",
  "auto-stop",
  "auto-both",
  "auto-ensure",
  "auto-native",
  "auto-exit",
  "auto-pin",
  "auto-lost",
  "auto-pending",
  "auto-ensure-mismatch",
  "auto-stale",
  "auto-followup",
  "auto-early-limit",
  "auto-config-exit",
  "auto-prepared",
  "auto-split",
  "auto-pending-after",
  "auto-unbound-after",
  "auto-managed",
  "auto-keyed",
] as const;
const scenario = (mode: "chain" | "all-unavailable" | (typeof autoModes)[number]) =>
  Effect.gen(function* () {
    const auto = mode.startsWith("auto-");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* Effect.acquireRelease(
      Harness.makeReplayServerConfig(`codex-failover-${mode}`),
      (value) =>
        fs.remove(value.baseDir, { recursive: true }).pipe(
          Effect.andThen(fs.exists(value.baseDir)),
          Effect.tap((exists) => Effect.sync(() => assert.isFalse(exists))),
          Effect.orDie,
        ),
    );
    const stateDir = path.join(config.baseDir, "peer-state");
    const homePath = path.join(config.baseDir, "codex-home");
    const cwd = path.join(config.baseDir, "workspace");
    for (const directory of [stateDir, homePath, cwd]) yield* fs.makeDirectory(directory);
    const managed = mode === "auto-managed";
    const postCommit = mode === "auto-pending-after" || mode === "auto-unbound-after";
    const projectRoot = managed ? path.join(config.baseDir, "main") : cwd;
    if (managed) yield* fs.makeDirectory(projectRoot);
    const realNode = yield* fs.realPath(process.execPath);
    const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
    const environment = {
      HOME: homePath,
      PATH: `${path.dirname(realNode)}${delimiter}/usr/bin${delimiter}/bin`,
    };
    const entries = yield* Effect.forEach(accounts, (account) =>
      decodeSettings({
        binaryPath: peerPath,
        homePath,
        launchArgs: `--state-dir ${JSON.stringify(stateDir)} --account ${account} --mode ${mode}${auto && mode !== "auto-native" ? " --outcome success" : ""}${mode === "chain" && account === "A" ? " --hold" : ""}`,
      }).pipe(Effect.map((config) => ({ account, config }))),
    );
    const clientFactory = yield* CodexAdapterSupport.CodexAppServerClientFactory.pipe(
      Effect.provide(
        CodexAdapterSupport.layerAppServerClientFactory.pipe(Layer.provide(PortScanner.layerTest)),
      ),
    );
    const adapterDependencies = yield* Effect.context<
      | SecureRandom.SecureRandom
      | FileSystem.FileSystem
      | Path.Path
      | IdAllocator.IdAllocatorV2
      | ControlAdmission.ControlAdmission
    >();
    const database = SqlitePersistence.layerMemory;
    const registry = Layer.effect(
      Adapters.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const adapters = yield* Effect.forEach(entries, ({ account, config: settings }) =>
          Effect.gen(function* () {
            const adapter = yield* Codex.createCodexAdapter({
              instanceId: instanceId(account),
              displayName: undefined,
              enabled: true,
              environment: [],
              config: settings,
            });
            const layout = yield* resolveCodexHomeLayout(settings);
            return { adapter, continuationKey: layout.continuationKey };
          }),
        );
        assert.equal(new Set(adapters.map(({ continuationKey }) => continuationKey)).size, 1);
        const find = (
          id: ProviderInstanceId,
        ): Effect.Effect<
          (typeof adapters)[number],
          Adapters.ProviderAdapterRegistryLookupError
        > => {
          const entry = adapters.find(({ adapter }) => adapter.instanceId === id);
          return entry === undefined
            ? Effect.fail(new Adapters.ProviderAdapterRegistryLookupError({ instanceId: id }))
            : Effect.succeed(entry);
        };
        return Adapters.ProviderAdapterRegistryV2.of({
          get: (id) => find(id).pipe(Effect.map(({ adapter }) => adapter)),
          list: () => Effect.succeed(adapters.map(({ adapter }) => adapter.instanceId)),
          getMetadata: (id) =>
            find(id).pipe(
              Effect.map(({ adapter, continuationKey }) => ({
                driver: adapter.driver,
                continuationKey,
                enabled: true,
                capabilities: CodexAdapterSupport.CodexProviderCapabilities,
              })),
            ),
        });
      }),
    ).pipe(
      Layer.provide(Layer.provide(Evidence.layer, database)),
      // The adapter reads remembered MCP tool approvals from settings.
      Layer.provide(Settings.layerTest()),
      Layer.provide(Layer.succeed(CodexAdapterSupport.CodexAppServerClientFactory, clientFactory)),
      Layer.provide(Layer.succeedContext(adapterDependencies)),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd })),
      Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homePath)),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(PortScanner.layerTest),
    );
    let duringProbe = Effect.void;
    let probes = 0;
    const providers =
      mode !== "auto-native"
        ? catalogs
        : catalogs.map((row, i) => ({
            ...row,
            auth: { ...row.auth, workspaceId: i < 2 ? "auto-native-A" : "auto-native-C" },
          }));
    const instances = providers.slice(0, 3).map((catalog, index): ProviderInstance => {
      // B is a second login for A. Its healthy probe ranks ahead of C.
      const snapshot = {
        ...catalog,
        models: catalog.models.map((model) => ({ ...model, isCustom: false })),
      };
      const adapter = {} as ProviderInstance["orchestrationAdapter"];
      registerFamilyAdapter(adapter, {
        driverKind: CodexAdapterSupport.CODEX_DRIVER_KIND,
        observe: () =>
          Effect.gen(function* () {
            probes++;
            if (index === 2) yield* duringProbe;
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            return {
              accountIdentity: `${mode}-${index === 2 ? "C" : "A"}`,
              models: snapshot.models,
              allowance: () => ({
                status: "eligible" as const,
                weekly: [
                  {
                    usedPercent: index === 2 ? 30 : 1,
                    resetsAt: now + 86400000,
                    durationMs: 604800000,
                  },
                ],
              }),
            };
          }),
      });
      return {
        instanceId: catalog.instanceId,
        driverKind: catalog.driver,
        enabled: true,
        orchestrationAdapter: adapter,
        displayName: undefined,
        continuationIdentity: { driverKind: catalog.driver, continuationKey: catalog.instanceId },
        textGeneration: {} as ProviderInstance["textGeneration"],
        snapshot: {
          getSnapshot: Effect.succeed(snapshot),
          refresh: Effect.succeed(snapshot),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
          resolveMaintenance: () => Effect.die("Unexpected maintenance"),
        },
      };
    });
    const owner = yield* NativeCheckoutOwner.pipe(Effect.provide(NativeOperation.layer));
    const startClaims: number[] = [];
    const validateOwner = (transition: Lifecycle.NativeTransition) =>
      owner.validate(transition, { id: "synthetic", generation: "one" });
    let view: InventoryEntry = {
      worktree: cwd,
      generation: null,
      binding: null,
      assessment: null,
      disposition: "unknown",
      assessment_status: "absent",
      stored_readiness: null,
      physical_readiness: "unknown",
      binding_evidence: "caller_asserted",
      authority_effect: "none",
    };
    let generation = 0;
    const lifecycle = Lifecycle.layer.pipe(
      Layer.provide(Store.layer),
      Layer.provide(database),
      Layer.provide(
        Layer.succeed(Lifecycle.NativeLifecycleSource, {
          capture: (transition) =>
            validateOwner(transition).pipe(
              Effect.as({
                ownership: "synthetic",
                binding: {
                  thread_id: transition.threadId,
                  environment_id: "test",
                  incarnation_id: "one",
                  repository: projectRoot,
                  worktree: cwd,
                  git_common_dir: path.join(projectRoot, ".git"),
                  git_dir: path.join(projectRoot, ".git/worktrees/test"),
                  branch: "refs/heads/test",
                  head: "a".repeat(40),
                  source_id: "test",
                },
              }),
            ),
          revalidate: validateOwner,
          validateOwnership: validateOwner,
        }),
      ),
      Layer.provide(
        Layer.succeed(Registry.LifecycleRegistry, {
          show: () => Effect.sync(() => view),
          resume: (binding, expected) =>
            Effect.gen(function* () {
              if (expected !== view.generation)
                return yield* new LifecycleError({ reason: "conflict" });
              const next = `cas-${++generation}`;
              view = { ...view, binding, generation: next, assessment_status: "stale" };
              return next;
            }),
        }),
      ),
    );
    let afterCommit: Effect.Effect<void> | undefined;
    const runtime = Harness.layerWithRegistryAndServices(
      { name: `codex-failover-${mode}`, runtimePolicyOverride: { cwd } },
      registry,
      {
        serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd }),
        databaseLayer: database,
        runEffectWorker: true,
        useProductionThreadManagement: mode === "auto-keyed",
        beforeEffectExecution: (effect) =>
          Effect.sync(() => {
            if (effect.request.type === "provider-turn.start")
              startClaims.push(effect.attemptCount);
          }),
        wrapEventSink: (sink) => ({
          ...sink,
          readAutoAccountBinding: (id, instance) =>
            Effect.gen(function* () {
              if (instance === instanceId("C") && afterCommit !== undefined) {
                const race = afterCommit;
                afterCommit = undefined;
                assert.equal(
                  yield* sink.readAutoAccountBinding!(id, instance),
                  accountIdentityDigest("codex", `${mode}-C`),
                );
                yield* race;
              }
              return yield* sink.readAutoAccountBinding!(id, instance);
            }),
        }),
        runContinuationWorker: !auto,
      },
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          managed
            ? Layer.mergeAll(
                Layer.mock(Git.GitVcsDriver)({
                  listWorktreePaths: () => Effect.succeed([projectRoot, cwd]),
                }),
                lifecycle,
              )
            : Layer.empty,
          Layer.mock(Catalog.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
          Layer.mock(Folders.ManagedProjectFolders)({
            namedProjectsRoot: cwd,
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(Instances.ProviderInstanceRegistry, {
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            listInstances: Effect.succeed(instances),
            getInstance: (id) => Effect.succeed(instances.find((row) => row.instanceId === id)),
            getCatalogSource: (id) => instances.find((row) => row.instanceId === id),
          }),
        ),
      ),
    );
    const attribution = yield* ProcessAttribution.ProcessAttribution;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      const settings = yield* Settings.ServerSettingsService;
      const defaults = yield* settings.getSettings;
      for (const id of Object.keys(defaults.providerInstances)) {
        yield* settings.updateProviderInstance({
          operation: "remove",
          instanceId: ProviderInstanceId.make(id),
        });
      }
      for (const { account, config } of entries) {
        yield* settings.updateProviderInstance({
          operation: "create",
          instanceId: instanceId(account),
          instance: { driver: CodexAdapterSupport.CODEX_DRIVER_KIND, enabled: true, config },
        });
      }
      assert.deepEqual(
        Object.keys((yield* settings.getSettings).providerInstances).sort(),
        accounts.map(instanceId),
      );
      const namespace = "synthetic-codex";
      const threadId =
        mode === "auto-keyed"
          ? clientLaunchIds(namespace, mode).threadId
          : ThreadId.make(`synthetic-failover-${mode}`);
      const projectId = ProjectId.make("synthetic-project");
      const commandId = CommandId.make("synthetic:create");
      const digest = (account: string) => accountIdentityDigest("codex", `${mode}-${account}`);
      if (auto) {
        const projects = yield* Projects.make;
        const at = "2026-10-26T00:00:00.000Z";
        yield* projects.apply({
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          sequence: 1,
          eventId: EventId.make("project-created"),
          type: "project.created",
          payload: {
            projectId,
            title: "Synthetic",
            workspaceRoot: projectRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        const requestSink = yield* Sink.EventSinkV2;
        const bindingSql = yield* SqlClient.SqlClient;
        if (mode === "auto-pending" || mode === "auto-pending-after") {
          const pending = Effect.gen(function* () {
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
            const now = yield* DateTime.now;
            yield* requestSink.write({
              events: [
                {
                  id: EventId.make("event:pending-input"),
                  type: "runtime-request.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: RuntimeRequestId.make("request:pending-input"),
                    nodeId: run.rootNodeId!,
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "pending",
                    responseCapability: { type: "message" },
                    createdAt: now,
                    resolvedAt: null,
                  },
                },
              ],
            });
          }).pipe(Effect.orDie);
          if (postCommit) afterCommit = pending;
          else duringProbe = pending;
        }
        if (mode === "auto-unbound-after")
          afterCommit =
            bindingSql`DELETE FROM jones_auto_account_bindings WHERE thread_id = ${threadId}`.pipe(
              Effect.asVoid,
              Effect.orDie,
            );
        if (mode === "auto-stale")
          duringProbe =
            bindingSql`UPDATE jones_auto_account_bindings SET account_digest = ${digest("changed")} WHERE thread_id = ${threadId}`.pipe(
              Effect.asVoid,
              Effect.orDie,
            );
        if (mode === "auto-stop")
          duringProbe = Effect.gen(function* () {
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              threadId,
              runId: run.id,
              commandId: CommandId.make("stop"),
            });
          }).pipe(Effect.orDie);
      }
      const dispatch = (marker: string, modelSelection?: ModelSelection, queued = false) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(marker),
          threadId,
          messageId: MessageId.make(marker),
          text: marker,
          ...(modelSelection === undefined ? {} : { modelSelection, modelSelectionExplicit: true }),
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
        });
      const prepared = mode === "auto-prepared" || mode === "auto-split";
      const initialMessage = {
        messageId: MessageId.make("SYNTHETIC_ORIGINAL"),
        text: "SYNTHETIC_ORIGINAL",
        attachments: [],
      };
      const create = orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("synthetic:create"),
        threadId,
        projectId: ProjectId.make("synthetic-project"),
        title: "Synthetic Codex automatic failover",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: managed ? "test" : null,
        worktreePath: auto && !managed ? null : cwd,
        ...(auto && mode !== "auto-split"
          ? {
              initialMessage: {
                ...initialMessage,
                ...(prepared ? { workspaceStrategy: { type: "root" as const } } : {}),
              },
            }
          : {}),
        createdBy: "user",
        creationSource: "web",
      });
      if (auto) {
        if (mode === "auto-keyed") {
          const sql = yield* SqlClient.SqlClient;
          const projects = yield* Projects.make;
          const services =
            yield* Effect.context<
              Layer.Success<ReturnType<typeof Harness.layerWithRegistry<never>>>
            >();
          const launchHarness = makeClientLaunchHarness({
            execution: {
              database: Layer.succeed(SqlClient.SqlClient, sql),
              orchestrator: Layer.succeedContext(services),
            },
            providers,
            projectRecord: {
              id: projectId,
              title: "Synthetic",
              workspaceRoot: cwd,
              repositoryIdentity: null,
              faviconPath: null,
              defaultModelSelection: initialSelection,
              defaultThreadEnvMode: null,
              scripts: [],
              createdAt: "2026-10-26T00:00:00.000Z",
              updatedAt: "2026-10-26T00:00:00.000Z",
              deletedAt: null,
            },
          });
          const modes = {
            runtimeMode: "full-access",
            interactionMode: "default",
            linkOrigin: undefined,
          } as const;
          const request = {
            clientRequestId: mode,
            projectId,
            title: "Keyed failover",
            message: initialMessage.text,
            accountRouting: { mode: "auto" },
            modelSelection: initialSelection,
            runtimeMode: modes.runtimeMode,
          } as const;
          // Force the replacement to finish before even the first response reads its receipt.
          const delivered = awaitMilestone(
            threadId,
            (p) => p.runs.length === 1 && isIdle(p) && p.runs[0]?.status !== "preparing",
          ).pipe(
            Effect.tap((p) =>
              Effect.sync(() => {
                assert.equal(p.runs[0]?.status, "completed");
                assert.equal(p.runs[0]?.providerInstanceId, instanceId("C"));
              }),
            ),
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provide(services),
            Effect.orDie,
          );
          yield* Effect.gen(function* () {
            const caller: Caller = {
              scope: {
                environmentId: EnvironmentId.make("synthetic"),
                requestNamespace: namespace,
                issuedAt: 0,
                capabilities: new Set(["orchestration"]),
                thread: undefined,
                client: { sessionId: "synthetic", label: "test", access: "full-access" },
              },
              threads: yield* Threads.ThreadManagementService,
              caller: undefined,
              limits: modes,
            };
            const launch = ClientLaunch.launch(request, caller, modes, {
              start: Effect.succeed(modes),
              continueWithin: (_target, operation) => operation.pipe(Effect.tap(() => delivered)),
            });
            const first = yield* launch;
            assert.equal(first.threadId, threadId);
            assert.isFalse(first.replayed);
            assert.deepEqual(first.modelSelection, initialSelection);
            const lookup = yield* ClientLaunch.lookupForCaller(caller, mode);
            assert.deepInclude(lookup, {
              state: "launched",
              runId: first.runId,
              runStatus: "completed",
              initialMessage: "accepted",
            });
            assert.deepEqual(yield* launch, { ...first, replayed: true });
          }).pipe(
            Effect.provideService(Projects.ProjectStoreV2, projects),
            Effect.provideService(Settings.ServerSettingsService, settings),
            Effect.provide(launchHarness.layer),
          );
        } else if (mode === "auto-pin") yield* create;
        else
          yield* withAccountLaunchBinding(
            create,
            commandId,
            {
              instanceId: instanceId("A"),
              digest: digest("A"),
            },
            prepared ? { projectRoot: cwd, worktreePath: null } : undefined,
          );
        if (prepared) {
          if (mode === "auto-split")
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              threadId,
              commandId: CommandId.make("synthetic:create:initial-message"),
              ...initialMessage,
              modelSelection: initialSelection,
              createdBy: "agent",
              creationSource: "web",
              dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } },
            });
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(before.runs[0]!.status, "preparing");
          yield* orchestrator.dispatch({
            type: "prepared-run.release",
            threadId,
            runId: before.runs[0]!.id,
            commandId: CommandId.make("synthetic:create:release"),
          });
        }
        if (mode === "auto-followup") {
          const first = yield* awaitMilestone(threadId, (p) => p.runs.length === 1 && isIdle(p));
          assert.equal(first.runs[0]!.status, "completed");
          yield* dispatch("SYNTHETIC_FOLLOWUP");
        }
        const result = yield* awaitMilestone(
          threadId,
          (projection) =>
            projection.runs.length ===
              (mode === "auto-native" || mode === "auto-followup" ? 2 : 1) && isIdle(projection),
        );
        const success = [
          "auto-limit",
          "auto-overload",
          "auto-ensure",
          "auto-exit",
          "auto-early-limit",
          "auto-config-exit",
          "auto-prepared",
          "auto-split",
          "auto-managed",
          "auto-keyed",
        ].includes(mode);
        const switched = success || mode === "auto-both" || postCommit;
        const target = switched ? "C" : "A";
        const starts = (yield* Effect.forEach(
          (yield* fs.readDirectory(stateDir)).filter((name) => /^trace-.*\.ndjson$/.test(name)),
          (name) =>
            fs
              .readFileString(path.join(stateDir, name))
              .pipe(
                Effect.flatMap((text) =>
                  Effect.forEach(text.trim().split("\n").filter(Boolean), (line) =>
                    decodeTrace(line),
                  ),
                ),
              ),
        ))
          .flat()
          .filter((row) => row.method === "turn/start");
        const observed = DateTime.toEpochMillis(yield* DateTime.now);
        if (mode === "auto-followup") {
          assert.equal(probes, 0);
          assert.equal(result.attempts.length, 2);
          assert.equal(result.runs[1]!.status, "failed");
          assert.equal(result.thread.providerInstanceId, instanceId("A"));
          assert.deepEqual(
            starts.map((row) => row.inputMarker),
            ["SYNTHETIC_ORIGINAL"],
          );
          assert.isDefined(
            reactiveAccountLimit(CodexAdapterSupport.CODEX_DRIVER_KIND, digest("A"), observed),
          );
          return;
        }
        if (mode === "auto-native") {
          assert.deepEqual(starts.map((row) => [row.instance, row.inputMarker]).sort(), [
            ["A", "SYNTHETIC_ORIGINAL"],
            ["C", "SYNTHETIC_CONTINUATION"],
          ]);
          assert.isDefined(
            reactiveAccountLimit(CodexAdapterSupport.CODEX_DRIVER_KIND, digest("A"), observed),
          );
          return;
        }
        assert.deepEqual(
          starts.map((row) => row.instance),
          success ? ["C"] : mode === "auto-post" || mode === "auto-lost" ? ["A"] : [],
        );
        if (postCommit) {
          assert.isUndefined(afterCommit);
          assert.deepEqual(startClaims, [1, 2]);
          assert.equal(result.runs[0]!.status, "failed");
          assert.isFalse(result.turnItems.find((item) => item.type === "error")?.failure.retryable);
          assert.isEmpty(result.providerTurns);
        }
        if (managed) {
          assert.deepEqual(startClaims, [1]);
          const sql = yield* SqlClient.SqlClient;
          const transitions = yield* sql<{
            transition_id: string;
            confirmed_generation: string;
          }>`SELECT transition_id, confirmed_generation FROM jones_workspace_lifecycle_transitions
             WHERE worktree = ${cwd} AND state = 'confirmed' ORDER BY rowid`;
          const original = transitions[0]!.transition_id.replace(/:start$/u, "");
          assert.match(original, /^effect:/u);
          const replacement = `${original}:attempt:${result.runs[0]!.activeAttemptId}`;
          assert.deepEqual(
            transitions.map((row) => [row.transition_id, row.confirmed_generation]),
            [
              [`${original}:start`, "cas-1"],
              [`${original}:resume`, "cas-2"],
              [`${replacement}:start`, "cas-3"],
              [`${replacement}:resume`, "cas-4"],
            ],
          );
        }
        assert.equal(
          probes,
          mode === "auto-keyed"
            ? 6
            : switched || ["auto-stop", "auto-pending", "auto-stale"].includes(mode)
              ? 3
              : 0,
        );
        assert.deepEqual(result.thread.modelSelection, {
          ...initialSelection,
          instanceId: instanceId(target),
        });
        assert.deepEqual(result.runs[0]!.modelSelection, result.thread.modelSelection);
        assert.equal(result.attempts.length, switched ? 2 : 1);
        const sink = yield* Sink.EventSinkV2;
        assert.equal(
          yield* sink.readAutoAccountBinding!(threadId, instanceId(target)),
          mode === "auto-pin" || mode === "auto-unbound-after"
            ? undefined
            : digest(mode === "auto-stale" ? "changed" : target),
        );
        if (switched)
          assert.isUndefined(yield* sink.readAutoAccountBinding!(threadId, instanceId("A")));
        if (success) {
          assert.equal(result.runs[0]!.status, "completed");
          const nativeId = result.providerThreads.find(
            (t) => t.id === result.thread.activeProviderThreadId,
          )?.nativeThreadRef?.nativeId;
          const history = yield* fs
            .readFileString(path.join(stateDir, `thread-${nativeId}.json`))
            .pipe(Effect.flatMap(decodeHistory));
          assert.equal(history.cwd, cwd);
          assert.lengthOf(history.turns, 1);
          assert.deepInclude(starts[0], {
            model: initialSelection.model,
            effort: "high",
            serviceTier: "priority",
            inputMarker: "SYNTHETIC_ORIGINAL",
          });
          assert.deepEqual(
            result.attempts.find((row) => row.id === result.runs[0]!.activeAttemptId)?.startedModes,
            { runtimeMode: "full-access", interactionMode: "default" },
          );
        }
        const limited = reactiveAccountLimit(
          CodexAdapterSupport.CODEX_DRIVER_KIND,
          digest("A"),
          observed,
        );
        if (mode === "auto-limit" || mode === "auto-early-limit")
          assert.isAbove(limited?.resetsAt ?? 0, observed);

        if (mode === "auto-overload" || mode === "auto-mismatch") assert.isUndefined(limited);
        if (["auto-ensure-mismatch", "auto-mismatch", "auto-both", "auto-pin"].includes(mode)) {
          const refusal = result.turnItems.find((row) => row.type === "error");
          assert.include(refusal?.failure.message ?? "", "prompt was not sent");
        }
        assert.notInclude(JSON.stringify(result), "synthetic-private");
        return;
      }
      yield* create;
      const awaitHeldA = Effect.fn("CodexFailoverTest.awaitHeldA")(function* (turnCount: number) {
        const held = yield* awaitMilestone(
          threadId,
          (projection) =>
            projection.providerTurns.length >= turnCount &&
            projection.providerTurns.some(
              (turn) => turn.status === "running" && turn.nativeTurnRef?.nativeId != null,
            ),
        );
        const turn = held.providerTurns.find(
          (turn) => turn.status === "running" && turn.nativeTurnRef?.nativeId != null,
        )!;
        assert.equal(
          held.providerThreads.find((row) => row.id === held.thread.activeProviderThreadId)
            ?.providerInstanceId,
          instanceId("A"),
        );
        assert.isString(turn.nativeTurnRef?.nativeId);
        return { held, turn };
      });
      yield* dispatch("SYNTHETIC_ORIGINAL");
      let queuedProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"] =
        null;
      if (mode === "chain") {
        const { held, turn } = yield* awaitHeldA(1);
        queuedProviderThreadId = held.thread.activeProviderThreadId;
        yield* dispatch("SYNTHETIC_QUEUED_INHERITED", undefined, true);
        const queued = yield* orchestrator.getThreadProjection(threadId);
        const follower = queued.runs.find(
          (run) => run.userMessageId === "SYNTHETIC_QUEUED_INHERITED",
        )!;
        assert.equal(follower.status, "queued");
        assert.equal(follower.providerThreadId, queuedProviderThreadId);
        yield* fs.writeFileString(
          path.join(stateDir, `release-${turn.nativeTurnRef!.nativeId}`),
          "SYNTHETIC_RELEASE\n",
        );
      }
      const expected = mode === "chain" ? ["A", "B", "C"] : [...accounts];
      const first = yield* awaitMilestone(
        threadId,
        (projection) =>
          projection.providerTurns.length >= expected.length + (mode === "chain" ? 1 : 0) &&
          isIdle(projection),
      );
      assert.lengthOf(first.providerTurns, expected.length + (mode === "chain" ? 1 : 0));
      assert.equal(first.runs.at(-1)?.status, mode === "chain" ? "completed" : "failed");
      const providerThread = first.providerThreads.find(
        ({ id }) => id === first.thread.activeProviderThreadId,
      );
      assert.isDefined(providerThread?.nativeThreadRef);
      const nativeRef = providerThread!.nativeThreadRef!;
      assert.deepEqual(
        new Set(first.providerThreads.map(({ nativeThreadRef }) => nativeThreadRef?.nativeId)),
        new Set([nativeRef.nativeId]),
      );
      const historyPath = path.join(stateDir, `thread-${nativeRef.nativeId}.json`);
      const before = yield* fs.readFileString(historyPath).pipe(Effect.flatMap(decodeHistory));
      assert.equal(before.cwd, cwd);
      assert.deepEqual(
        before.turns.map(({ status }) => status),
        mode === "chain"
          ? ["failed", "failed", "completed", "completed"]
          : accounts.map(() => "failed"),
      );
      if (mode === "chain") {
        const follower = first.runs.find(
          (run) => run.userMessageId === "SYNTHETIC_QUEUED_INHERITED",
        )!;
        assert.equal(follower.status, "completed");
        assert.deepEqual(follower.modelSelection, {
          ...initialSelection,
          instanceId: instanceId("C"),
        });
        assert.notEqual(follower.providerThreadId, queuedProviderThreadId);
        const chainRuns = first.runs.filter(
          (run) => run.userMessageId !== "SYNTHETIC_QUEUED_INHERITED",
        );
        assert.equal(new Set(chainRuns.map((run) => run.providerThreadId)).size, 3);
        const sql = yield* SqlClient.SqlClient;
        const acceptances = yield* sql<{
          status: string;
        }>`SELECT r.status FROM jones_codex_failover_steps s JOIN orchestration_command_receipts r ON r.command_id = s.continue_command_id WHERE s.thread_id = ${threadId}`;
        assert.deepEqual(
          acceptances.map((row) => row.status),
          ["accepted", "accepted"],
        );
        const saved = { ...initialSelection, instanceId: instanceId("C") };
        assert.deepEqual(first.thread.modelSelection, saved);
        assert.equal(first.thread.providerInstanceId, saved.instanceId);
        yield* dispatch("SYNTHETIC_FRESH_INHERITED");
        const next = yield* awaitMilestone(
          threadId,
          (projection) => projection.providerTurns.length >= 5 && isIdle(projection),
        );
        assert.lengthOf(next.providerTurns, 5);
        assert.equal(next.runs.at(-1)?.status, "completed");
        assert.deepEqual(next.runs.at(-1)?.modelSelection, saved);
        assert.deepEqual(next.thread.modelSelection, saved);
        assert.deepEqual(
          next.providerThreads.find(({ id }) => id === next.thread.activeProviderThreadId)
            ?.nativeThreadRef,
          nativeRef,
        );
        yield* dispatch("SYNTHETIC_EXPLICIT_RETURN", initialSelection);
        const { turn } = yield* awaitHeldA(6);
        yield* fs.writeFileString(
          path.join(stateDir, `release-${turn.nativeTurnRef!.nativeId}`),
          "SYNTHETIC_RELEASE\n",
        );
        const returned = yield* awaitMilestone(
          threadId,
          (projection) => projection.providerTurns.length >= 8 && isIdle(projection),
        );
        assert.lengthOf(returned.providerTurns, 8);
        assert.equal(returned.runs.at(-1)?.status, "completed");
        assert.deepEqual(returned.thread.modelSelection, saved);
      }
      yield* worker.drain(100);
      const history = yield* fs.readFileString(historyPath).pipe(Effect.flatMap(decodeHistory));
      assert.equal(history.id, nativeRef.nativeId);
      assert.equal(history.cwd, cwd);
      assert.deepEqual(history.turns.slice(0, before.turns.length), before.turns);
      const visited = mode === "chain" ? [...expected, "C", "C", ...expected] : expected;
      assert.lengthOf(history.turns, visited.length);
      const markers = [
        "SYNTHETIC_ORIGINAL",
        ...expected.slice(1).map(() => "SYNTHETIC_CONTINUATION"),
        ...(mode === "chain" ? ["SYNTHETIC_QUEUED_INHERITED", "SYNTHETIC_FRESH_INHERITED"] : []),
        ...(mode === "chain"
          ? ["SYNTHETIC_EXPLICIT_RETURN", "SYNTHETIC_CONTINUATION", "SYNTHETIC_CONTINUATION"]
          : []),
      ];
      assert.deepEqual(
        history.turns.map((turn) =>
          turn.items.flatMap((item) =>
            item.type === "userMessage"
              ? item.content.flatMap((part) =>
                  part.type === "text"
                    ? [
                        part.text === "Continue where you left off."
                          ? "SYNTHETIC_CONTINUATION"
                          : part.text,
                      ]
                    : [],
                )
              : [],
          ),
        ),
        markers.map((marker) => [marker]),
      );
      const traces = (yield* Effect.forEach(
        (yield* fs.readDirectory(stateDir)).filter((name) => /^trace-.*\.ndjson$/.test(name)),
        (name) =>
          fs
            .readFileString(path.join(stateDir, name))
            .pipe(
              Effect.flatMap((text) =>
                Effect.forEach(text.trim().split("\n"), (line) => decodeTrace(line)),
              ),
            ),
      )).flat();
      const starts = traces.filter(({ method }) => method === "turn/start");
      assert.lengthOf(starts, visited.length);
      assert.lengthOf(
        traces.filter(({ method }) => method === "thread/start"),
        1,
      );
      assert.lengthOf(
        traces.filter(({ method }) => method === "synthetic/terminal"),
        visited.length,
      );
      for (const [index, turn] of history.turns.entries()) {
        const matching = starts.filter(({ nativeTurnId }) => nativeTurnId === turn.id);
        assert.lengthOf(matching, 1);
        assert.deepEqual(
          {
            instance: matching[0]!.instance,
            nativeThreadId: matching[0]!.nativeThreadId,
            model: matching[0]!.model,
            effort: matching[0]!.effort,
            serviceTier: matching[0]!.serviceTier,
            inputMarker: matching[0]!.inputMarker,
          },
          {
            instance: visited[index],
            nativeThreadId: nativeRef.nativeId,
            model: initialSelection.model,
            effort: "high",
            serviceTier: "priority",
            inputMarker: markers[index],
          },
        );
      }
      for (const account of expected.slice(1)) {
        assert.isTrue(
          traces.some(
            (entry) =>
              entry.instance === account &&
              entry.method === "thread/resume" &&
              entry.nativeThreadId === nativeRef.nativeId,
          ),
        );
      }
      assert.isFalse(yield* fs.exists(path.join(homePath, "auth.json")));
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.ensuring(
        attribution.snapshot.pipe(
          Effect.tap((entries) => Effect.sync(() => assert.equal(entries.size, 0))),
        ),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        IdAllocator.layer,
        ControlAdmission.layer,
        ProcessAttribution.layer,
      ),
    ),
    Effect.provideService(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  );

describe("Codex automatic account failover through the real server and subprocess adapter", () => {
  it.live.each(autoModes)("preserves delivery and binding through %s", (mode) =>
    scenario(mode).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.live(
    "cascades A → B → C across distinct provider threads and starts an inherited queued follower on C",
    () => scenario("chain").pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.live(
    "exhausts A/B/C/D/E exactly once and terminates failed without duplicate continuation",
    () => scenario("all-unavailable").pipe(Effect.provide(NodeCrypto.layer)),
  );
});

const queued = { type: "queue_after_active" } as const;
const runOf = (projection: OrchestrationV2ThreadProjection, marker: string) =>
  projection.runs.findLast((run) => run.userMessageId === marker);
const finished = (marker: string) => (projection: OrchestrationV2ThreadProjection) =>
  isIdle(projection) && runOf(projection, marker)?.status === "completed";

/** Sends a steer into the running turn, and returns once the server is done offering it. */
const steerInto = Effect.fn("steerInto")(function* (
  account: Account,
  modelSelection?: ModelSelection,
) {
  const { run, projection, nativeTurnId } = yield* awaitHeldOn(account);
  yield* send("SYNTHETIC_STEER", {
    dispatchMode: { type: "steer_active", targetRunId: run.id },
    ...(modelSelection === undefined ? {} : { modelSelection }),
  });
  const turn = projection.providerTurns.find((row) => row.nativeTurnRef?.nativeId === nativeTurnId);
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  yield* outbox.awaitSettled(`effect:send:SYNTHETIC_STEER:provider-turn.steer:${turn!.id}`);
  return { run, nativeTurnId };
});
/** Sends the first queued messages into the running turn, as "Send now" and "Steer all" do. */
const sendNow = Effect.fn("sendNow")(function* (...markers: ReadonlyArray<string>) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { run, projection, nativeTurnId } = yield* awaitHeldOn("A");
  const items = markers.map((marker) => ({
    queuedRunId: runOf(projection, marker)!.id,
    messageId: MessageId.make(marker),
    messageUpdatedAt: DateTime.formatIso(
      projection.messages.find((message) => message.id === marker)!.updatedAt,
    ),
  }));
  const target = {
    commandId: CommandId.make(`owner-send-now:${markers[0]}`),
    threadId,
    targetRunId: run.id,
  };
  yield* orchestrator.dispatch(
    items.length === 1
      ? {
          ...target,
          type: "queued-message.promote-to-steer",
          queuedRunId: items[0]!.queuedRunId,
        }
      : { ...target, type: "queued-message.promote-batch-to-steer", items },
  );
  const turn = projection.providerTurns.find(
    (row) => row.nativeTurnRef?.nativeId === nativeTurnId,
  )!;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const effectType = items.length === 1 ? "steer" : "steer-batch";
  yield* outbox.awaitSettled(`effect:${target.commandId}:provider-turn.${effectType}:${turn.id}`);
  return { run, nativeTurnId };
});

const countOf = (
  rows: ReadonlyArray<{
    readonly method: string;
    readonly inputMarker?: string | null | undefined;
  }>,
  method: string,
) => rows.filter((row) => row.method === method && row.inputMarker === "SYNTHETIC_STEER").length;

describe("Restart after a Codex steer times out", () => {
  it.live.each([
    ["direct", "late"],
    ["single", "before"],
    ["single", "late"],
    ["single", "after"],
    ["batch", "terminal"],
    ["batch", "before"],
    ["batch", "late"],
    ["batch", "after"],
    ["batch", "unreported"],
  ] as const)("never repeats a %s offer (read: %s)", ([size, read]) =>
    Effect.gen(function* () {
      const members = size === "batch" ? ["SYNTHETIC_ONE", "SYNTHETIC_TWO"] : ["SYNTHETIC_ONE"];
      const admission = yield* ControlAdmission.ControlAdmission;
      const acknowledged = yield* Deferred.make<void>();
      const server = yield* makeServer(
        `restart-${size}-${read}`,
        {
          A: `--hold-marker SYNTHETIC_ORIGINAL --outcome success --steer timeout-${read}`,
        },
        ["A"],
      ).pipe(
        Effect.provideService(ControlAdmission.ControlAdmission, {
          ...admission,
          acknowledge: (dispatch, binding) =>
            admission
              .acknowledge(dispatch, binding)
              .pipe(
                Effect.tap((matched) =>
                  matched ? Deferred.succeed(acknowledged, undefined) : Effect.void,
                ),
              ),
        }),
      );
      const after = yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { run, projection, nativeTurnId } = yield* awaitHeldOn("A");
          if (size === "direct") {
            yield* send(members[0]!, {
              dispatchMode: { type: "steer_active", targetRunId: run.id },
            });
            const turn = projection.providerTurns.find(
              (row) => row.nativeTurnRef?.nativeId === nativeTurnId,
            )!;
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            yield* outbox.awaitSettled(`effect:send:${members[0]}:provider-turn.steer:${turn.id}`);
          } else {
            for (const marker of members) yield* send(marker, { dispatchMode: queued });
            yield* sendNow(...members);
          }
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(
            (yield* sql`SELECT native_offer_id FROM jones_discarded_steer_batches`).map(
              (row) => row.native_offer_id,
            ),
            ["unconfirmed"],
          );
          const dispatches = admission.snapshot(instanceId("A"));
          assert.deepEqual(
            (yield* dispatches).map((row) => row.unknown),
            [true],
          );
          if (read !== "after") {
            yield* server.release("steer");
            // A matching RPC acknowledgement unblocks Restart. It is not a read receipt.
            yield* Deferred.await(acknowledged).pipe(Effect.timeout("10 seconds"));
            assert.isEmpty(yield* dispatches);
          }
          if (read === "before")
            yield* awaitThread((p) =>
              p.turnItems.some(
                (item) =>
                  item.type === "user_message" &&
                  item.messageId === members[0] &&
                  item.status === "completed",
              ),
            );
          yield* send("SYNTHETIC_RESTART", {
            dispatchMode: { type: "restart_active", targetRunId: run.id },
          });
          return yield* awaitThread(
            (p) =>
              isIdle(p) &&
              (read !== "unreported" ||
                p.turnItems.some(
                  (item) =>
                    item.type === "system_notice" && item.title === "Steer delivery not confirmed",
                )),
          );
        }),
      );
      assert.isTrue(yield* Deferred.isDone(acknowledged));
      const traces = yield* server.traces;
      const inputs = (method: string) =>
        traces.filter((row) => row.method === method).map((row) => row.inputMarker);
      const offered = size === "batch" ? "SYNTHETIC_BOTH" : "SYNTHETIC_ONE";
      assert.deepEqual(inputs("turn/steer"), [offered]);
      assert.deepEqual(inputs("synthetic/steer-read"), read === "unreported" ? [] : [offered]);
      assert.lengthOf(inputs("turn/interrupt"), 1);
      assert.deepEqual(inputs("turn/start"), ["SYNTHETIC_ORIGINAL", "SYNTHETIC_RESTART"]);
      assert.lengthOf(inputs("synthetic/late-ack"), read === "after" ? 1 : 0);
      assert.lengthOf(inputs("synthetic/late-read"), read === "late" || read === "after" ? 1 : 0);
      const notices = after.turnItems.filter(
        (item) => item.type === "system_notice" && item.title === "Steer delivery not confirmed",
      );
      assert.lengthOf(notices, read === "unreported" ? members.length : 0);
      assert.deepEqual(
        after.turnItems.flatMap((item) =>
          item.type === "user_message" && members.includes(item.messageId) ? [item.status] : [],
        ),
        members.map(() => (read === "unreported" ? "cancelled" : "completed")),
      );
    }).pipe(Effect.provideService(CodexSteerTimeout, 1000), provideFailoverTest),
  );
});

describe("Restart with a sparse Codex interrupt", () => {
  it.live.each([
    ["single", "accept"],
    ["batch", "accept"],
    ["single", "before-start"],
    ["batch", "before-start"],
    ["single", "refuse"],
    ["batch", "refuse"],
    ["single", "late-refuse"],
    ["batch", "late-refuse"],
    ["batch", "unreported"],
    ["none", "clean"],
  ] as const)("keeps the replacement separate (%s, %s)", ([size, reply]) =>
    Effect.gen(function* () {
      const members =
        size === "none"
          ? []
          : size === "batch"
            ? ["SYNTHETIC_ONE", "SYNTHETIC_TWO"]
            : ["SYNTHETIC_ONE"];
      const admission = yield* ControlAdmission.ControlAdmission;
      const refused = yield* Deferred.make<void>();
      const server = yield* makeServer(
        `sparse-${size}-${reply}`,
        {
          A: `--hold-marker SYNTHETIC_ORIGINAL --outcome success --steer sparse-${reply}`,
        },
        ["A"],
      ).pipe(
        Effect.provideService(ControlAdmission.ControlAdmission, {
          ...admission,
          rejectNonApplying: (dispatch) =>
            admission
              .rejectNonApplying(dispatch)
              .pipe(Effect.tap(() => Deferred.succeed(refused, undefined))),
        }),
      );
      const after = yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { run } = yield* awaitHeldOn("A");
          for (const member of members) yield* send(member, { dispatchMode: queued });
          if (members.length > 0) yield* sendNow(...members);
          if (reply === "late-refuse") {
            const sql = yield* SqlClient.SqlClient;
            assert.deepEqual(
              (yield* sql`SELECT native_offer_id FROM jones_discarded_steer_batches`).map(
                (row) => row.native_offer_id,
              ),
              ["unconfirmed"],
            );
            yield* server.release("steer");
          }
          if (reply === "late-refuse" || reply === "refuse") {
            yield* Deferred.await(refused).pipe(Effect.timeout("10 seconds"));
            const sql = yield* SqlClient.SqlClient;
            assert.deepEqual(
              (yield* sql`SELECT native_offer_id FROM jones_discarded_steer_batches`).map(
                (row) => row.native_offer_id,
              ),
              [reply === "late-refuse" ? "unconfirmed" : members[0]],
            );
          }
          yield* send("SYNTHETIC_RESTART", {
            dispatchMode: { type: "restart_active", targetRunId: run.id },
          });
          return yield* awaitThread(
            (p) =>
              isIdle(p) &&
              (reply !== "unreported" ||
                p.turnItems.some(
                  (item) =>
                    item.type === "system_notice" && item.title === "Steer delivery not confirmed",
                )),
          );
        }),
      );
      const traces = yield* server.traces;
      const inputs = (method: string) =>
        traces.filter((row) => row.method === method).map((row) => row.inputMarker);
      const offered =
        size === "none" ? [] : [size === "batch" ? "SYNTHETIC_BOTH" : "SYNTHETIC_ONE"];
      assert.deepEqual(inputs("turn/steer"), offered);
      assert.lengthOf(inputs("turn/interrupt"), 1);
      assert.deepEqual(inputs("synthetic/steer-read"), reply === "unreported" ? [] : offered);
      assert.lengthOf(inputs("synthetic/late-read"), reply === "unreported" ? 0 : offered.length);
      assert.deepEqual(inputs("turn/start"), ["SYNTHETIC_ORIGINAL", "SYNTHETIC_RESTART"]);
      assert.isFalse(after.runs.some((run) => run.status === "queued"));
      const notices = after.turnItems.filter(
        (item) => item.type === "system_notice" && item.title === "Steer delivery not confirmed",
      );
      assert.lengthOf(notices, reply === "unreported" ? members.length : 0);
      assert.deepEqual(
        after.turnItems.flatMap((item) =>
          item.type === "user_message" && members.includes(item.messageId) ? [item.status] : [],
        ),
        members.map(() => (reply === "unreported" ? "cancelled" : "completed")),
      );
    }).pipe(Effect.provideService(CodexSteerTimeout, 1000), provideFailoverTest),
  );
});

describe("a steer Codex reads but also refuses", () => {
  it.live.each([
    ["read-then-refuse", "fails"],
    ["refuse-then-read", "fails"],
    ["read-then-refuse", "completes"],
    ["refuse-then-read", "completes"],
    // Only the turn's closing items name it before the turn is over.
    ["record-refuse-end", "fails"],
    ["record-end-refuse", "fails"],
    ["record-refuse-end", "completes"],
    ["record-end-refuse", "completes"],
  ] as const)("is never sent again (%s, and the turn %s)", ([order, end]) =>
    Effect.gen(function* () {
      const outcome = end === "completes" ? " --outcome success" : "";
      const server = yield* makeServer(`read-${order}-${end}`, {
        A: `--hold --steer ${order}${outcome}`,
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* steerInto("A");
          yield* server.release(nativeTurnId);
          yield* awaitThread(
            (projection) => isIdle(projection) && projection.runs.at(-1)?.status === "completed",
          );
        }),
      );
      yield* server.run(awaitThread(isIdle));
      const traces = yield* server.traces;
      assert.equal(countOf(traces, "synthetic/steer-read"), 1);
      assert.equal(countOf(traces, "turn/steer"), 1);
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
    }).pipe(provideFailoverTest),
  );
});

describe("a steer Codex refuses because its turn just ended", () => {
  const settledAfterSteer = (projection: OrchestrationV2ThreadProjection) =>
    finished("SYNTHETIC_BEHIND")(projection) && runOf(projection, "SYNTHETIC_STEER") !== undefined;
  const holdFirst = "--hold-marker SYNTHETIC_ORIGINAL --steer";
  it.live.each(["refuse-then-end", "end-then-refuse"] as const)(
    "is delivered once after the failed turn (%s)",
    (order) =>
      Effect.gen(function* () {
        const server = yield* makeServer(`refused-${order}`, { A: `${holdFirst} ${order}` }, [
          "A",
          "C",
        ]);
        yield* server.run(
          Effect.gen(function* () {
            yield* send("SYNTHETIC_ORIGINAL");
            const { run } = yield* awaitHeldOn("A");
            yield* send("SYNTHETIC_BEHIND", { dispatchMode: queued });
            yield* send("SYNTHETIC_STEER", {
              dispatchMode: { type: "steer_active", targetRunId: run.id },
            });
            yield* awaitThread(
              (current) => runOf(current, "SYNTHETIC_BEHIND")?.status === "completed",
            );
            yield* awaitThread(settledAfterSteer);
          }),
        );
        // A restart finds nothing left to deliver.
        yield* server.run(awaitThread(isIdle));
        assert.equal(countOf(yield* server.traces, "turn/steer"), 1);
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), ["C"]);
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_BEHIND"), ["C"]);
      }).pipe(provideFailoverTest),
  );

  it.live("is not offered to the running turn when it names another account", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("steer-other-account", { A: `${holdFirst} refuse` });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { run } = yield* awaitHeldOn("A");
          yield* send("SYNTHETIC_STEER", {
            modelSelection: selectionOn("C"),
            dispatchMode: { type: "steer_active", targetRunId: run.id },
          });
          // The message replaces the held turn, so nothing else may end that turn.
          yield* awaitThread(finished("SYNTHETIC_STEER"));
        }),
      );
      assert.equal(countOf(yield* server.traces, "turn/steer"), 0);
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), ["C"]);
    }).pipe(provideFailoverTest),
  );

  it.live("is not delivered after the owner stops the turn, even across a restart", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("refused-stop", { A: "--hold --steer refuse" });
      yield* server.run(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* send("SYNTHETIC_ORIGINAL");
          const { run } = yield* steerInto("A");
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("owner-stop"),
            threadId,
            runId: run.id,
          });
          yield* awaitThread(isIdle);
        }),
      );
      const after = yield* server.run(awaitThread(isIdle));
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
      assert.deepEqual(describeRuns(after), ["ORIGINAL@A interrupted"]);
    }).pipe(provideFailoverTest),
  );

  it.live.each(["after", "before"] as const)(
    "stays open while its refusal cannot be saved, and is sent once (saved %s the turn ends)",
    (saved) =>
      Effect.gen(function* () {
        const server = yield* makeServer(
          `refused-unsaved-${saved}`,
          {
            A: `${holdFirst} refuse`,
          },
          ["A", "C"],
        );
        yield* server.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            yield* sql`CREATE TRIGGER synthetic_refusal_block
              BEFORE INSERT ON jones_discarded_steer_batches
              BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`;
            yield* send("SYNTHETIC_ORIGINAL");
            const { run, projection, nativeTurnId } = yield* awaitHeldOn("A");
            yield* send("SYNTHETIC_BEHIND", { dispatchMode: queued });
            yield* send("SYNTHETIC_STEER", {
              dispatchMode: { type: "steer_active", targetRunId: run.id },
            });
            const turn = projection.providerTurns.find(
              (row) => row.nativeTurnRef?.nativeId === nativeTurnId,
            )!;
            const settled = outbox.awaitSettled(
              `effect:send:SYNTHETIC_STEER:provider-turn.steer:${turn.id}`,
            );
            assert.isTrue(Option.isNone(yield* settled.pipe(Effect.timeoutOption("3 seconds"))));
            const save = sql`DROP TRIGGER synthetic_refusal_block`.pipe(Effect.andThen(settled));
            if (saved === "before") yield* save;
            yield* server.release(nativeTurnId);
            yield* awaitThread(
              (current) => runOf(current, "SYNTHETIC_BEHIND")?.status === "completed",
            );
            yield* awaitThread(settledAfterSteer);
            if (saved === "after") yield* save;
          }),
        );
        yield* server.run(awaitThread(isIdle));
        assert.equal(countOf(yield* server.traces, "turn/steer"), 1);
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), ["C"]);
      }).pipe(provideFailoverTest),
  );
});

describe("a steer Codex refuses without showing whether it was read", () => {
  const uncertain = (projection: OrchestrationV2ThreadProjection) =>
    projection.turnItems.some(
      (item) => item.type === "system_notice" && item.title === "Steer delivery not confirmed",
    );
  it.live.each([
    ["the server restarts first", "record-refuse"],
    ["the server restarts first, unread", "refuse"],
    ["Codex exits first", "record-refuse-exit"],
  ] as const)("is shown as uncertain and not sent again when %s", ([, order]) =>
    Effect.gen(function* () {
      const server = yield* makeServer(`uncertain-${order}`, { A: `--hold --steer ${order}` });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          yield* steerInto("A");
          if (order === "record-refuse-exit") yield* awaitThread(uncertain);
        }),
      );
      yield* server.run(awaitThread((projection) => isIdle(projection) && uncertain(projection)));
      assert.equal(countOf(yield* server.traces, "turn/steer"), 1);
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
    }).pipe(provideFailoverTest),
  );
});

describe("a steer Codex never confirms", () => {
  const fate = (projection: OrchestrationV2ThreadProjection, marker: string) => {
    const item = projection.turnItems.find(
      (row) => row.type === "user_message" && row.messageId === marker,
    );
    const warnings = projection.turnItems.filter(
      (row) =>
        row.type === "system_notice" &&
        row.title === "Steer delivery not confirmed" &&
        row.message.includes(marker),
    );
    return {
      status: item?.status,
      warnings: warnings.length,
      requeued: runOf(projection, marker)?.status === "queued",
    };
  };
  const unclear = { status: "cancelled", warnings: 1, requeued: false } as const;
  const confirmed = { status: "completed", warnings: 0, requeued: false } as const;
  const read = ["SYNTHETIC_READ_A", "SYNTHETIC_READ_B"] as const;
  const moved = (projection: OrchestrationV2ThreadProjection) =>
    isIdle(projection) && projection.runs.at(-1)?.status === "completed";

  it.live("recovers a cancelled Steer all head after cleanup and warns once per message", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("cancelled-head", { A: "--hold --steer mixed" }, ["A"]);
      const members = ["SYNTHETIC_ONE", "SYNTHETIC_TWO"] as const;
      yield* server.run(
        Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* send("SYNTHETIC_ORIGINAL");
          yield* awaitHeldOn("A");
          // Keep a resolved offer in the outbox across both restarts.
          for (const marker of read) yield* send(marker, { dispatchMode: queued });
          yield* sendNow(...read);
          yield* awaitThread((p) => fate(p, read[0]).status === "completed");
          for (const marker of members) yield* send(marker, { dispatchMode: queued });
          const { run } = yield* sendNow(...members);
          const current = yield* awaitThread((p) => fate(p, members[0]).status === "pending");
          const head = current.turnItems.find(
            (row) => row.type === "user_message" && row.messageId === members[0],
          )!;
          // Reproduce the persisted state after Claude cancels the offer and the run
          // ends, before any live subscriber can record the per-message warnings.
          const now = yield* DateTime.now;
          yield* store.apply({
            id: EventId.make("cancel-steer"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...head, status: "cancelled", updatedAt: now, completedAt: now },
          });
          yield* store.apply({
            id: EventId.make("end-run"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "interrupted", completedAt: now },
          });
          const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
          assert.deepEqual(
            yield* store.getRecoveryThreadIds("unread-steers").pipe(
              Effect.provideService(Statement.CurrentTransformer, (statement) => {
                statements.push(statement.compile());
                return Effect.succeed(statement);
              }),
            ),
            [threadId],
          );
          const [query, params] = statements.find(([text]) =>
            text.includes("orchestration_v2_projection_threads"),
          )!;
          const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
          assert.isTrue(
            plan.some((row) =>
              /settled USING INDEX orchestration_v2_effect_outbox_thread_status_idx/.test(
                row.detail,
              ),
            ),
          );
          assert.isTrue(plan.some((row) => row.detail.includes("turn_items_message_ordinal_idx")));
          assert.lengthOf(
            yield* sql`UPDATE orchestration_v2_effect_outbox
            SET completed_at = '2000-01-01T00:00:00.000Z'
            WHERE effect_type = 'provider-turn.steer-batch'
              AND json_extract(payload_json, '$.messageId') = ${members[0]} RETURNING effect_id`,
            1,
          );
          assert.equal(yield* outbox.pruneSettled, 0);
        }),
      );
      for (const restart of [1, 2]) {
        yield* server.run(
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const after = yield* orchestrator.getThreadProjection(threadId);
            for (const marker of read) assert.deepEqual(fate(after, marker), confirmed);
            for (const marker of members) assert.deepEqual(fate(after, marker), unclear);
            assert.isEmpty(yield* store.getRecoveryThreadIds("unread-steers"));
            if (restart === 2)
              assert.equal(yield* (yield* EffectOutbox.EffectOutboxV2).pruneSettled, 1);
          }),
        );
      }
      const traces = yield* server.traces;
      assert.deepEqual(
        traces
          .filter((row) => row.method === "turn/steer" || row.method === "turn/start")
          .map((row) => row.inputMarker),
        ["SYNTHETIC_ORIGINAL", "SYNTHETIC_READ_BATCH", "SYNTHETIC_BOTH"],
      );
    }).pipe(provideFailoverTest),
  );

  it.live.each(["Restart", "Stop", "server restart"] as const)(
    "keeps unread Steer all members through cleanup before %s",
    (end) =>
      Effect.gen(function* () {
        const server = yield* makeServer(
          "prune-batches",
          { A: "--hold-marker SYNTHETIC_ORIGINAL --outcome success --steer mixed" },
          ["A"],
        );
        // Each batch gets one receipt. Only the first offer on this turn is read.
        const unread = ["SYNTHETIC_ONE", "SYNTHETIC_TWO"] as const;
        const prune = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* outbox.pruneSettled;
          return (yield* sql`SELECT json_extract(payload_json, '$.messageId') AS head
            FROM orchestration_v2_effect_outbox WHERE effect_type = 'provider-turn.steer-batch'`).map(
            (row) => row.head,
          );
        });
        const checkRecovery = Effect.gen(function* () {
          const after = yield* awaitThread((p) => isIdle(p) && fate(p, unread[0]).warnings > 0);
          for (const marker of read) assert.deepEqual(fate(after, marker), confirmed);
          for (const marker of unread) assert.deepEqual(fate(after, marker), unclear);
          assert.isEmpty(yield* prune);
        });
        yield* server.run(
          Effect.gen(function* () {
            yield* send("SYNTHETIC_ORIGINAL");
            const { run } = yield* awaitHeldOn("A");
            for (const members of [read, unread]) {
              for (const marker of members) yield* send(marker, { dispatchMode: queued });
              yield* sendNow(...members);
            }
            yield* awaitThread((p) => fate(p, read[0]).status === "completed");
            const sql = yield* SqlClient.SqlClient;
            assert.lengthOf(
              yield* sql`UPDATE orchestration_v2_effect_outbox
              SET completed_at = '2000-01-01T00:00:00.000Z'
              WHERE effect_type = 'provider-turn.steer-batch' AND status = 'succeeded'
              RETURNING effect_id`,
              2,
            );
            assert.deepEqual(yield* prune, [unread[0]]);
            if (end === "server restart") return;
            if (end === "Restart")
              yield* send("SYNTHETIC_RESTART", {
                dispatchMode: { type: "restart_active", targetRunId: run.id },
              });
            else {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("owner-stop"),
                threadId,
                runId: run.id,
              });
            }
            yield* checkRecovery;
          }),
        );
        if (end === "server restart") yield* server.run(checkRecovery);
        const traces = yield* server.traces;
        const inputs = (method: string) =>
          traces.filter((row) => row.method === method).map((row) => row.inputMarker);
        assert.deepEqual(inputs("turn/steer"), ["SYNTHETIC_READ_BATCH", "SYNTHETIC_BOTH"]);
        assert.deepEqual(inputs("synthetic/steer-read"), ["SYNTHETIC_READ_BATCH"]);
        assert.deepEqual(
          inputs("turn/start"),
          end === "Restart" ? ["SYNTHETIC_ORIGINAL", "SYNTHETIC_RESTART"] : ["SYNTHETIC_ORIGINAL"],
        );
      }).pipe(provideFailoverTest),
  );

  it.live.each(["late", "blocked", "promoted"] as const)(
    "does not replay a steer when a usage limit cancels the claim before its %s answer",
    (answer) =>
      Effect.gen(function* () {
        const server = yield* makeServer(
          "cancelled-" + answer,
          {
            A:
              "--hold-marker SYNTHETIC_ORIGINAL --steer " +
              (answer === "blocked" ? "error" : "end-then-error"),
          },
          ["A", "C"],
        );
        const writeBlocked = yield* Deferred.make<void>();
        const observeWrite = Logger.make(({ message }) => {
          if (Array.isArray(message) && message.includes("Retrying unconfirmed steer persistence"))
            Deferred.doneUnsafe(writeBlocked, Effect.void);
        });
        yield* server
          .run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              if (answer === "blocked")
                yield* sql`CREATE TEMP TRIGGER block_uncertain BEFORE INSERT ON jones_discarded_steer_batches
            BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`;
              yield* send("SYNTHETIC_ORIGINAL");
              const { run, nativeTurnId } = yield* awaitHeldOn("A");
              const sink = yield* Sink.EventSinkV2;
              const ended = yield* sink.stream({ threadId }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === run.id &&
                    event.payload.status === "failed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              if (answer === "promoted") {
                yield* send("SYNTHETIC_STEER", { dispatchMode: queued });
                yield* sendNow("SYNTHETIC_STEER");
              } else
                yield* send("SYNTHETIC_STEER", {
                  dispatchMode: { type: "steer_active", targetRunId: run.id },
                });
              if (answer === "blocked") {
                yield* Deferred.await(writeBlocked).pipe(Effect.timeout("10 seconds"));
                yield* server.release(nativeTurnId);
              }
              yield* Fiber.join(ended).pipe(Effect.timeout("10 seconds"));
              if (answer !== "blocked") yield* server.release("steer");
              const after = yield* awaitThread(
                (p) =>
                  moved(p) &&
                  p.runs.some((r) => r.modelSelection.instanceId === selectionOn("C").instanceId),
              );
              if (answer === "blocked") yield* sql`DROP TRIGGER block_uncertain`;
              assert.deepEqual(
                fate(after, "SYNTHETIC_STEER"),
                unclear,
                JSON.stringify(describeRuns(after)),
              );
            }).pipe(Effect.scoped),
          )
          .pipe(Effect.provide(Logger.layer([observeWrite])));
        assert.deepEqual(fate(yield* server.run(awaitThread(isIdle)), "SYNTHETIC_STEER"), unclear);
        assert.equal(countOf(yield* server.traces, "turn/steer"), 1);
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
      }).pipe(provideFailoverTest),
  );

  it.live.each(["error", "acknowledgement"] as const)(
    "is shown as uncertain after an %s without a read",
    (reply) =>
      Effect.gen(function* () {
        const server = yield* makeServer(`steer-${reply}`, {
          A: reply === "error" ? "--hold --steer error" : "--hold",
        });
        yield* server.run(
          Effect.gen(function* () {
            yield* send("SYNTHETIC_ORIGINAL");
            const { nativeTurnId } = yield* steerInto("A");
            yield* server.release(nativeTurnId);
            assert.deepEqual(fate(yield* awaitThread(moved), "SYNTHETIC_STEER"), unclear);
          }),
        );
        assert.deepEqual(fate(yield* server.run(awaitThread(isIdle)), "SYNTHETIC_STEER"), unclear);
        assert.equal(countOf(yield* server.traces, "turn/steer"), 1);
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
      }).pipe(provideFailoverTest),
  );

  it.live("counts as read when Codex reports it after such an error", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("steer-error-read", { A: "--hold --steer error-then-read" });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* steerInto("A");
          yield* server.release(nativeTurnId);
          assert.deepEqual(fate(yield* awaitThread(moved), "SYNTHETIC_STEER"), {
            status: "completed",
            warnings: 0,
            requeued: false,
          });
        }),
      );
      assert.equal(countOf(yield* server.traces, "turn/steer"), 1);
    }).pipe(provideFailoverTest),
  );

  it.live.each([
    ["accept", "the turn fails"],
    ["error", "the turn fails"],
    ["accept", "the server restarts"],
    ["error", "the server restarts"],
    ["accept", "the owner stops it"],
  ] as const)(
    "accounts for every message of a batch (Codex answers: %s, then %s)",
    ([answer, end]) =>
      Effect.gen(function* () {
        const server = yield* makeServer(`batch-unread-${answer}`, {
          A: `--hold${answer === "error" ? " --steer error" : ""}`,
        });
        const members = ["SYNTHETIC_ONE", "SYNTHETIC_TWO", "SYNTHETIC_THREE"];
        yield* server.run(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* send("SYNTHETIC_ORIGINAL");
            yield* awaitHeldOn("A");
            for (const marker of members) yield* send(marker, { dispatchMode: queued });
            const { run, nativeTurnId } = yield* sendNow(...members);
            if (end === "the server restarts") return;
            if (end === "the turn fails") yield* server.release(nativeTurnId);
            else
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("owner-stop"),
                threadId,
                runId: run.id,
              });
            yield* awaitThread(end === "the turn fails" ? moved : isIdle);
          }),
        );
        const everyFate = (projection: OrchestrationV2ThreadProjection) =>
          members.map((marker) => fate(projection, marker));
        const after = yield* server.run(
          awaitThread(
            (current) => isIdle(current) && everyFate(current).every((row) => row.warnings > 0),
          ),
        );
        assert.deepEqual(
          everyFate(after),
          members.map(() => unclear),
        );
        const notices = after.turnItems.filter(
          (row) => row.type === "system_notice" && row.title === "Steer delivery not confirmed",
        );
        assert.lengthOf(notices, members.length);
        for (const marker of members) assert.deepEqual(yield* server.startedOn(marker), []);
      }).pipe(provideFailoverTest),
  );
});

describe("a steer whose turn's first ending reaction failed", () => {
  const senderId = ThreadId.make("synthetic-steer-sender");
  const warning = (projection: OrchestrationV2ThreadProjection) =>
    projection.turnItems.filter(
      (row) => row.type === "system_notice" && row.title === "Steer delivery not confirmed",
    );
  const steerStatus = (projection: OrchestrationV2ThreadProjection) =>
    projection.turnItems.find(
      (row) => row.type === "user_message" && row.messageId === "SYNTHETIC_STEER",
    )?.status;
  const settled = (projection: OrchestrationV2ThreadProjection) =>
    steerStatus(projection) === "cancelled" && warning(projection).length === 1;
  const senderNotices = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { messages } = yield* orchestrator.getThreadProjection(senderId);
    return messages.filter((message) => message.text.includes("may not have been delivered"));
  });
  const stopThread = Effect.gen(function* () {
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.stop",
      commandId: CommandId.make("owner-stop"),
      threadId,
    });
  });
  /**
   * Another thread steers a turn on C, which ends without reporting a read, while the matching
   * reads fail. Returns once they have, before the retry a second later.
   */
  const endWithFailedReads = Effect.fn("endWithFailedReads")(function* (
    server: Effect.Success<ReturnType<typeof makeServer>>,
    fault: Effect.Success<ReturnType<typeof makeSqlFault>>,
    failures: number,
    waiting?: "queued" | "held since an earlier Stop",
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("synthetic:create-sender"),
      threadId: senderId,
      projectId: ProjectId.make("synthetic-project"),
      title: "Synthetic sender",
      modelSelection: selectionOn("D"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    if (waiting === "held since an earlier Stop") {
      yield* send("SYNTHETIC_EARLIER", { modelSelection: selectionOn("C") });
      yield* awaitHeldOn("C");
      yield* send("SYNTHETIC_QUEUED", { dispatchMode: queued });
      yield* stopThread;
      yield* awaitThread((current) => runOf(current, "SYNTHETIC_EARLIER")?.completedAt != null);
    }
    yield* send("SYNTHETIC_ORIGINAL", { modelSelection: selectionOn("C") });
    const { run, projection, nativeTurnId } = yield* awaitHeldOn("C");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:SYNTHETIC_STEER"),
      threadId,
      messageId: MessageId.make("SYNTHETIC_STEER"),
      text: "SYNTHETIC_STEER",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: senderId,
      dispatchMode: { type: "steer_active", targetRunId: run.id },
    });
    const turn = projection.providerTurns.find(
      (row) => row.nativeTurnRef?.nativeId === nativeTurnId,
    )!;
    yield* (yield* EffectOutbox.EffectOutboxV2).awaitSettled(
      `effect:send:SYNTHETIC_STEER:provider-turn.steer:${turn.id}`,
    );
    if (waiting === "queued") yield* send("SYNTHETIC_QUEUED", { dispatchMode: queued });
    fault.state.remaining = failures;
    yield* server.release(nativeTurnId);
    for (let read = 0; read < failures; read++)
      yield* Queue.take(fault.state.failed).pipe(Effect.timeout("10 seconds"));
  });
  // The reaction's own read of the ended run's steers. It runs three times before it gives up.
  const isSteerRead = (_query: string, parameters: ReadonlyArray<unknown>) =>
    parameters.includes('["user_message","notification"]') &&
    parameters.includes('["pending","completed","cancelled"]');

  const isQueueRead = (query: string) => query.includes("SELECT 1 AS ready FROM");
  const heldRun = (projection: OrchestrationV2ThreadProjection, marker: string) => {
    const run = runOf(projection, marker);
    return run?.status === "queued" && run.queueHeld === true;
  };
  const firstNotice = Effect.gen(function* () {
    yield* (yield* Sink.EventSinkV2)
      .stream({ threadId: senderId, afterSequence: 0, eventType: "message.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "message.updated" &&
            event.payload.text.includes("may not have been delivered"),
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("10 seconds"),
      );
    return yield* senderNotices;
  });

  it.live.each(["a held queue", "a newer run"] as const)(
    "is settled by the retry behind %s, and its sender hears once",
    (trigger) =>
      Effect.gen(function* () {
        const fault = yield* makeSqlFault(isSteerRead);
        const server = yield* makeServer(`retried-end-${trigger.replaceAll(" ", "-")}`, {
          C: "--hold",
        });
        yield* server
          .run(
            Effect.gen(function* () {
              yield* endWithFailedReads(
                server,
                fault,
                3,
                trigger === "a held queue" ? "queued" : undefined,
              );
              if (trigger === "a held queue") yield* stopThread;
              else yield* send("SYNTHETIC_NEWER", { modelSelection: selectionOn("C") });
              const after = yield* awaitThread(settled);
              assert.isUndefined(runOf(after, "SYNTHETIC_STEER"));
              if (trigger === "a held queue") assert.isTrue(heldRun(after, "SYNTHETIC_QUEUED"));
              assert.lengthOf(yield* firstNotice, 1);
            }),
          )
          .pipe(Effect.provide(fault.layer));
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
      }).pipe(provideFailoverTest),
  );

  it.live("waits with the held queue when Codex had refused it", () =>
    Effect.gen(function* () {
      const fault = yield* makeSqlFault(isSteerRead);
      const server = yield* makeServer("retried-end-refused", { C: "--hold --steer refuse" });
      yield* server
        .run(
          Effect.gen(function* () {
            yield* endWithFailedReads(server, fault, 3, "held since an earlier Stop");
            const after = yield* awaitThread((current) => heldRun(current, "SYNTHETIC_STEER"));
            assert.isTrue(heldRun(after, "SYNTHETIC_QUEUED"));
            assert.lengthOf(warning(after), 0);
            assert.lengthOf(yield* senderNotices, 0);
          }),
        )
        .pipe(Effect.provide(fault.layer));
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), []);
    }).pipe(provideFailoverTest),
  );

  it.live("is still settled when a newer run's ending reaction fails as well", () =>
    Effect.gen(function* () {
      const fault = yield* makeSqlFault(isSteerRead);
      const server = yield* makeServer("retried-end-twice", { C: "--hold" });
      const bothFailed = yield* Deferred.make<void>();
      let failedEndings = 0;
      const countEndings = Logger.make(({ message }) => {
        if (
          Array.isArray(message) &&
          message.includes("Failed to start the next queued V2 run") &&
          ++failedEndings === 2
        )
          Deferred.doneUnsafe(bothFailed, Effect.void);
      });
      yield* server
        .run(
          Effect.gen(function* () {
            yield* endWithFailedReads(server, fault, 3);
            yield* send("SYNTHETIC_NEWER", { modelSelection: selectionOn("C") });
            fault.state.remaining = Number.POSITIVE_INFINITY;
            const { nativeTurnId } = yield* awaitHeldOn("C");
            yield* server.release(nativeTurnId);
            yield* Deferred.await(bothFailed).pipe(Effect.timeout("10 seconds"));
            fault.state.remaining = 0;
            yield* awaitThread(settled);
          }),
        )
        .pipe(Effect.provide(Layer.merge(fault.layer, Logger.layer([countEndings]))));
    }).pipe(provideFailoverTest),
  );

  it.live("is reported to its sender once when only the next start keeps failing", () =>
    Effect.gen(function* () {
      const fault = yield* makeSqlFault(isQueueRead);
      const server = yield* makeServer("retried-start", { C: "--hold" });
      yield* server
        .run(
          Effect.gen(function* () {
            // The first reaction and the first retry both settle and report before they fail.
            yield* endWithFailedReads(server, fault, 2, "queued");
            const after = yield* awaitThread(
              (current) => runOf(current, "SYNTHETIC_QUEUED")?.status === "running",
            );
            assert.isTrue(settled(after));
            assert.lengthOf(yield* firstNotice, 1);
          }),
        )
        .pipe(Effect.provide(fault.layer));
    }).pipe(provideFailoverTest),
  );
});

describe("messages waiting when Codex moves to another account", () => {
  // The thread is on C with its "continue" turn held open, and these messages still wait.
  const moveToC = Effect.fn("moveToC")(function* <E, R>(
    server: Effect.Success<ReturnType<typeof makeServer>>,
    waiting: Effect.Effect<void, E, R>,
  ) {
    const { nativeTurnId } = yield* awaitHeldOn("A");
    yield* waiting;
    yield* server.release(nativeTurnId);
    return yield* awaitHeldOn("C");
  });
  const holdingC = { A: "--hold", C: "--hold-marker SYNTHETIC_CONTINUATION" };
  // Account and ordering checks need a positive refusal. An acknowledgement
  // with no read leaves the offer uncertain, even after an ordinary failure.
  const refusedOnA = { ...holdingC, A: "--hold --steer refuse" };
  const steerAndFollower = (modelSelection?: ModelSelection) =>
    Effect.gen(function* () {
      yield* steerInto("A", modelSelection);
      yield* send("SYNTHETIC_BEHIND", { dispatchMode: queued });
    });

  it.live("shows a held queue when missing native child evidence defers failover", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("deferred-queue", { B: "--hold" });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { run, nativeTurnId } = yield* awaitHeldOn("B");
          yield* send("SYNTHETIC_BEHIND", { dispatchMode: queued });
          const sink = yield* Sink.EventSinkV2;
          const now = yield* DateTime.now;
          const driver = CodexAdapterSupport.CODEX_DRIVER_KIND;
          yield* sink.write({
            events: [
              {
                id: EventId.make("missing-native"),
                type: "subagent.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("missing-native"),
                  threadId,
                  runId: run.id,
                  parentNodeId: run.rootNodeId!,
                  origin: "provider_native",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: run.providerInstanceId,
                  providerThreadId: ProviderThreadId.make("missing-provider"),
                  childThreadId: ThreadId.make("missing-child"),
                  nativeTaskRef: { driver, nativeId: "native-child", strength: "strong" },
                  prompt: "child",
                  title: "child",
                  model: run.modelSelection.model,
                  status: "completed",
                  result: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* server.release(nativeTurnId);
          yield* awaitThread((p) => p.runs.some((r) => r.id === run.id && r.status === "failed"));
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.resumeQueuedRuns;
          const sql = yield* SqlClient.SqlClient;
          const states = yield* sql`SELECT d.state, d.decision FROM jones_codex_failover_decisions d
          JOIN jones_codex_failover_evidence e USING(provider_turn_id) WHERE e.run_id = ${run.id}`;
          assert.deepEqual(
            states.map((s) => s.state),
            ["deferred"],
            JSON.stringify(states),
          );
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            runOf(after, "SYNTHETIC_BEHIND")?.queueHeld,
            JSON.stringify(describeRuns(after)),
          );
          yield* orchestrator.dispatch({
            type: "queue.resume",
            threadId,
            commandId: CommandId.make("resume"),
          });
          yield* awaitThread((p) => runOf(p, "SYNTHETIC_BEHIND")?.status !== "queued");
        }),
      );
    }).pipe(provideFailoverTest),
  );

  it.live.each(["continue", "Stop, restart and Send now"] as const)(
    "a queued cancellation reacts after a 503 and before failover (%s)",
    (action) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const server = yield* makeServer(
          "cancel-before-switch",
          {
            B: "--hold",
            C: "--hold-marker SYNTHETIC_CONTINUATION",
          },
          undefined,
          Deferred.await(release),
        );
        const first = "SYNTHETIC_BEHIND";
        const second = "SYNTHETIC_SECOND";
        yield* server.run(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* send("SYNTHETIC_ORIGINAL");
            const b = yield* awaitHeldOn("B");
            for (const id of [first, second, "SYNTHETIC_CANCEL"])
              yield* send(id, { dispatchMode: queued });
            const projection = yield* orchestrator.getThreadProjection(threadId);
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("cancel"),
              threadId,
              runId: runOf(projection, "SYNTHETIC_CANCEL")!.id,
            });
            yield* server.release(b.nativeTurnId);
            yield* awaitThread((current) =>
              current.runs.some((run) => run.id === b.run.id && run.status === "failed"),
            );
            yield* Deferred.succeed(release, undefined);
            const c = yield* awaitHeldOn("C");
            for (const id of [first, second]) {
              const waiting = runOf(c.projection, id)!;
              assert.deepEqual(waiting.modelSelection, selectionOn("C"));
              assert.isFalse(waiting.queueHeld === true, JSON.stringify(waiting));
            }
            if (action === "continue") {
              yield* server.release(c.nativeTurnId);
              yield* awaitThread(finished(second));
            } else {
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("stop"),
                threadId,
                runId: c.run.id,
                holdQueue: true,
              });
              yield* awaitThread((p) =>
                p.runs.some((run) => run.id === c.run.id && run.status === "interrupted"),
              );
            }
          }),
        );
        if (action !== "continue") {
          yield* server.run(
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const held = yield* orchestrator.getThreadProjection(threadId);
              for (const id of [first, second]) assert.isTrue(runOf(held, id)?.queueHeld);
              yield* orchestrator.dispatch({
                type: "queued-run.start",
                commandId: CommandId.make("send-now"),
                threadId,
                runId: runOf(held, second)!.id,
              });
              // Send now explicitly resumes the queue with the selected message first.
              yield* awaitThread(finished(first));
            }),
          );
        }
        const starts = (yield* server.traces).filter(
          (row) =>
            row.method === "turn/start" &&
            (row.inputMarker === first || row.inputMarker === second),
        );
        assert.deepEqual(
          starts.map((row) => [row.instance, row.inputMarker]),
          action === "continue"
            ? [
                ["C", first],
                ["C", second],
              ]
            : [
                ["C", second],
                ["C", first],
              ],
        );
      }).pipe(provideFailoverTest),
  );

  it.live.each(["unknown", "known"] as const)(
    "an unread steer follows the thread, first in line (reset time %s)",
    (limit) =>
      Effect.gen(function* () {
        const reset = limit === "known" ? " --limit 3600" : "";
        const server = yield* makeServer(`unread-${limit}`, {
          ...holdingC,
          A: `--hold --steer refuse${reset}`,
        });
        yield* server.run(
          Effect.gen(function* () {
            yield* send("SYNTHETIC_ORIGINAL");
            const { nativeTurnId, projection } = yield* moveToC(server, steerAndFollower());
            assert.deepEqual(
              ["SYNTHETIC_STEER", "SYNTHETIC_BEHIND"].map(
                (marker) => runOf(projection, marker)?.modelSelection,
              ),
              [selectionOn("C"), selectionOn("C")],
            );
            assert.equal(
              projection.turnItems.some(
                (item) => item.type === "error" && item.failure.resetAt != null,
              ),
              limit === "known",
            );
            yield* server.release(nativeTurnId);
            yield* awaitThread(finished("SYNTHETIC_BEHIND"));
          }),
        );
        const starts = (yield* server.traces).filter((row) => row.method === "turn/start");
        assert.deepEqual(
          starts.filter((row) => row.instance === "C").map((row) => row.inputMarker),
          ["SYNTHETIC_CONTINUATION", "SYNTHETIC_STEER", "SYNTHETIC_BEHIND"],
        );
      }).pipe(provideFailoverTest),
  );

  it.live("a steer the owner pointed at another account goes there instead", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("unread-pointed", holdingC);
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          yield* steerAndFollower(selectionOn("D"));
          yield* awaitThread(finished("SYNTHETIC_BEHIND"));
        }),
      );
      yield* server.run(awaitThread(isIdle));
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), ["D"]);
    }).pipe(provideFailoverTest),
  );

  it.live("a restart after the move keeps the account and the order, and sends each once", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("unread-restart", refusedOnA);
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          yield* moveToC(server, steerAndFollower());
        }),
      );
      yield* server.run(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const waiting = yield* orchestrator.getThreadProjection(threadId);
          for (const marker of ["SYNTHETIC_STEER", "SYNTHETIC_BEHIND"])
            assert.deepEqual(runOf(waiting, marker)?.modelSelection, selectionOn("C"));
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("owner-resume"),
            threadId,
          });
          yield* awaitThread(finished("SYNTHETIC_BEHIND"));
        }),
      );
      const onC = (yield* server.traces).filter(
        (row) =>
          row.method === "turn/start" &&
          row.instance === "C" &&
          row.inputMarker !== "SYNTHETIC_CONTINUATION",
      );
      assert.deepEqual(
        onC.map((row) => row.inputMarker),
        ["SYNTHETIC_STEER", "SYNTHETIC_BEHIND"],
      );
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_STEER"), ["C"]);
    }).pipe(provideFailoverTest),
  );

  type Edit = Extract<OrchestrationV2ServerCommand, { readonly type: "queued-run.edit" }>;
  /** Saves an edit of the queued message, as a client that last saw this projection would. */
  const edit = Effect.fn("edit")(function* (
    seen: OrchestrationV2ThreadProjection,
    commandId: string,
    changes: Pick<Edit, "modelSelection" | "modelSelectionExplicit">,
    marker = "SYNTHETIC_QUEUED",
    text = "SYNTHETIC_EDITED",
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const message = seen.messages.find((row) => row.id === marker)!;
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make(commandId),
      threadId,
      runId: runOf(seen, marker)!.id,
      text,
      ...(changes.modelSelectionExplicit === undefined
        ? {}
        : { basedOnUpdatedAt: message.updatedAt }),
      ...changes,
    });
  });
  const resumed = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("owner-resume"),
      threadId,
    });
    return yield* awaitThread(finished("SYNTHETIC_QUEUED"));
  });
  const queueOne = send("SYNTHETIC_QUEUED", { dispatchMode: queued });
  const fewerOptions = (account: Account): ModelSelection => ({
    ...selectionOn(account),
    options: selectionOn(account).options!.slice(0, 1),
  });

  const edits: ReadonlyArray<
    readonly [string, Pick<Edit, "modelSelection" | "modelSelectionExplicit">, ModelSelection]
  > = [
    [
      "picking another account is honoured",
      { modelSelection: selectionOn("D"), modelSelectionExplicit: true },
      selectionOn("D"),
    ],
    [
      "changing only the options keeps the new account",
      { modelSelection: fewerOptions("C"), modelSelectionExplicit: false },
      fewerOptions("C"),
    ],
    ["changing only the text keeps the new account", {}, selectionOn("C")],
    [
      "an older client's save keeps the new account it shows, and its changed options",
      { modelSelection: fewerOptions("C") },
      fewerOptions("C"),
    ],
    [
      "an older client naming another account is honoured",
      { modelSelection: selectionOn("D") },
      selectionOn("D"),
    ],
  ];
  it.live.each(edits)("%s for a queued message, across a restart", ([_title, changes, expected]) =>
    Effect.gen(function* () {
      const server = yield* makeServer("queued-edit", holdingC);
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { projection } = yield* moveToC(server, queueOne);
          assert.deepEqual(runOf(projection, "SYNTHETIC_QUEUED")?.modelSelection, selectionOn("C"));
          yield* edit(projection, "owner-edit", changes);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const shown = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(runOf(shown, "SYNTHETIC_QUEUED")?.modelSelection, expected);
        }),
      );
      const done = yield* server.run(resumed);
      assert.deepEqual(runOf(done, "SYNTHETIC_QUEUED")?.modelSelection, expected);
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_EDITED"), [
        expected.instanceId.slice(-1) as Account,
      ]);
    }).pipe(provideFailoverTest),
  );

  it.live.each(["starts by itself", "waits for Resume after an edit"] as const)(
    "a refused start that inherited its account follows the move, and %s",
    (after) =>
      Effect.gen(function* () {
        const edited = after === "waits for Resume after an edit";
        const hold = yield* makeRestartHold();
        // The ending cannot read its usage-limit evidence, so its retry makes the move later.
        const fault = yield* makeSqlFault((query) =>
          query.includes("(d.state IS NULL OR d.state <> 'decided')"),
        );
        const server = yield* makeServer(
          `parked-${edited ? "edited" : "moved"}`,
          holdingC,
          ["A", "C"],
          undefined,
          hold.layer,
        );
        yield* server
          .run(
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              yield* send("SYNTHETIC_ORIGINAL");
              const { nativeTurnId } = yield* awaitHeldOn("A");
              fault.state.remaining = Number.POSITIVE_INFINITY;
              yield* server.release(nativeTurnId);
              yield* awaitThread(isIdle);
              yield* Queue.take(fault.state.failed).pipe(Effect.timeout("10 seconds"));
              hold.state.closed = true;
              yield* send("SYNTHETIC_QUEUED");
              const parked = yield* awaitThread(
                (current) => runOf(current, "SYNTHETIC_QUEUED")?.queueHeld === true,
              );
              // Refused once to start, and once more when the wait first looked again.
              yield* Queue.take(hold.state.refused);
              yield* Queue.take(hold.state.refused).pipe(Effect.timeout("10 seconds"));
              if (edited)
                yield* edit(parked, "owner-edit", {
                  modelSelection: selectionOn("A"),
                  modelSelectionExplicit: false,
                });
              hold.state.closed = false;
              fault.state.remaining = 0;
              const c = yield* awaitHeldOn("C");
              assert.deepEqual(
                runOf(c.projection, "SYNTHETIC_QUEUED")?.modelSelection,
                selectionOn("C"),
              );
              yield* server.release(c.nativeTurnId);
              yield* awaitThread((current) =>
                current.runs.some((run) => run.id === c.run.id && run.status === "completed"),
              );
              hold.release(threadId);
              if (edited) {
                const sql = yield* SqlClient.SqlClient;
                const sink = yield* Sink.EventSinkV2;
                const reason = sql<{ readonly reason: string }>`SELECT reason FROM jones_queue_holds
                  WHERE run_id = ${runOf(parked, "SYNTHETIC_QUEUED")!.id}`;
                yield* sink.stream({ threadId, afterSequence: 0 }).pipe(
                  Stream.mapEffect(() => reason),
                  Stream.filter((rows) => rows[0]?.reason === "start_held:restart"),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.timeout("10 seconds"),
                );
                assert.deepEqual(yield* server.startedOn("SYNTHETIC_EDITED"), []);
                yield* orchestrator.dispatch({
                  type: "queue.resume",
                  commandId: CommandId.make("owner-resume"),
                  threadId,
                });
              }
              yield* awaitThread(finished("SYNTHETIC_QUEUED"));
            }),
          )
          .pipe(Effect.provide(fault.layer));
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_QUEUED"), edited ? [] : ["C"]);
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_EDITED"), edited ? ["C"] : []);
      }).pipe(provideFailoverTest),
  );

  it.live("a save from before the move is refused, and the next one keeps the new account", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("queued-outdated", holdingC);
      const changes = { modelSelection: fewerOptions("A"), modelSelectionExplicit: false };
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* awaitHeldOn("A");
          yield* queueOne;
          const before = yield* awaitThread(
            (projection) => runOf(projection, "SYNTHETIC_QUEUED") !== undefined,
          );
          yield* server.release(nativeTurnId);
          const { projection } = yield* awaitHeldOn("C");
          const refused = yield* Effect.exit(edit(before, "outdated-edit", changes));
          assert.isTrue(Exit.isFailure(refused));
          yield* edit(projection, "owner-edit", changes);
        }),
      );
      const done = yield* server.run(resumed);
      assert.deepEqual(runOf(done, "SYNTHETIC_QUEUED")?.modelSelection, fewerOptions("C"));
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_EDITED"), ["C"]);
    }).pipe(provideFailoverTest),
  );

  it.live("protects a context-only edit from an unversioned overwrite", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("queued-context", holdingC);
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { projection } = yield* moveToC(server, queueOne);
          const message = projection.messages.find((row) => row.id === "SYNTHETIC_QUEUED")!;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const context = {
            version: 1 as const,
            records: [
              threadContextRecord(
                { threadId, environmentId: EnvironmentId.make("test") },
                "Updated context",
              ),
            ],
          };
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("context-only"),
            threadId,
            runId: message.runId!,
            text: message.text,
            basedOnUpdatedAt: message.updatedAt,
            context,
          });
          const refused = yield* Effect.exit(edit(projection, "older-client", {}));
          assert.isTrue(Exit.isFailure(refused));
          const current = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(current.messages.find((row) => row.id === message.id)?.context, context);
        }),
      );
    }).pipe(provideFailoverTest),
  );

  it.live("an older client can edit repeatedly, but never replaces a versioned edit", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("queued-versionless", holdingC);
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { projection } = yield* moveToC(server, queueOne);
          // The move changed the message too, but not its text, so an older client may save.
          yield* edit(projection, "older-client", { modelSelection: fewerOptions("C") });
          yield* edit(projection, "older-client-again", {}, "SYNTHETIC_QUEUED", "SYNTHETIC_TYPO");
          // A client that names the version it saw goes on editing.
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const current = yield* orchestrator.getThreadProjection(threadId);
          const keep = { modelSelectionExplicit: false } as const;
          yield* edit(current, "newer-client", keep, "SYNTHETIC_QUEUED", "SYNTHETIC_FINAL");
          const refused = yield* Effect.exit(
            edit(projection, "older-client-late", {}, "SYNTHETIC_QUEUED", "SYNTHETIC_OVERWRITE"),
          );
          assert.isTrue(Exit.isFailure(refused));
        }),
      );
      yield* server.run(resumed);
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_FINAL"), ["C"]);
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_OVERWRITE"), []);
    }).pipe(provideFailoverTest),
  );

  it.live("an account picked in an edit survives the next move, also when it was current", () =>
    Effect.gen(function* () {
      // B is unavailable, so the thread goes A, B, C.
      const server = yield* makeServer("queued-picked", {
        A: "--hold",
        B: "--hold-marker SYNTHETIC_CONTINUATION",
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* awaitHeldOn("A");
          yield* queueOne;
          yield* server.release(nativeTurnId);
          const { nativeTurnId: heldOnB, projection } = yield* awaitHeldOn("B");
          assert.deepEqual(runOf(projection, "SYNTHETIC_QUEUED")?.modelSelection, selectionOn("B"));
          yield* edit(projection, "owner-edit", {
            modelSelection: selectionOn("B"),
            modelSelectionExplicit: true,
          });
          yield* server.release(heldOnB);
          const moved = yield* awaitThread(
            (current) => current.thread.modelSelection.instanceId === selectionOn("C").instanceId,
          );
          assert.deepEqual(runOf(moved, "SYNTHETIC_QUEUED")?.modelSelection, selectionOn("B"));
        }),
      );
    }).pipe(provideFailoverTest),
  );

  // Some clients send the thread's account along with a message whose account nobody picked.
  const queueWithAccount = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:SYNTHETIC_QUEUED"),
      threadId,
      messageId: MessageId.make("SYNTHETIC_QUEUED"),
      text: "SYNTHETIC_QUEUED",
      modelSelection: selectionOn("A"),
      modelSelectionExplicit: false,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: queued,
    });
  });
  /** As an older server left it: the message shows A, and C is stored beside it. */
  const showOldAccount = Effect.fn("showOldAccount")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json,
      '$.modelSelection', json(${JSON.stringify(selectionOn("A"))}),
      '$.providerInstanceId', ${selectionOn("A").instanceId})
      WHERE run_id = ${runOf(projection, "SYNTHETIC_QUEUED")!.id}`;
    const older = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(runOf(older, "SYNTHETIC_QUEUED")?.modelSelection, selectionOn("A"));
    return older;
  });
  it.live.each([
    ["can be picked again", true, "A"],
    ["is no pick when an older client saves it unchanged", undefined, "C"],
  ] as const)("an account shown from before an upgrade %s", ([, modelSelectionExplicit, account]) =>
    Effect.gen(function* () {
      const server = yield* makeServer(`queued-upgrade-${account}`, {
        ...holdingC,
        A: "--hold-marker SYNTHETIC_ORIGINAL",
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { projection } = yield* moveToC(server, queueWithAccount);
          yield* edit(yield* showOldAccount(projection), "owner-edit", {
            modelSelection: selectionOn("A"),
            ...(modelSelectionExplicit === undefined ? {} : { modelSelectionExplicit }),
          });
        }),
      );
      yield* server.run(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("owner-resume"),
            threadId,
          });
          yield* awaitThread(
            (current) =>
              !["queued", "starting", "running"].includes(
                runOf(current, "SYNTHETIC_QUEUED")?.status ?? "",
              ),
          );
        }),
      );
      assert.deepEqual(yield* server.startedOn("SYNTHETIC_EDITED"), [account]);
    }).pipe(provideFailoverTest),
  );

  it.live.each([
    ["inherited", "picked"],
    ["picked", "inherited"],
  ] as const)("a refused batch keeps each message's own choice (%s, then %s)", (order) =>
    Effect.gen(function* () {
      // B is unavailable, so the thread goes A, B, C.
      const server = yield* makeServer(`batch-${order[0]}`, {
        A: "--hold --steer refuse",
        C: "--hold-marker SYNTHETIC_CONTINUATION",
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* send("SYNTHETIC_ORIGINAL");
          const { projection } = yield* moveToC(
            server,
            Effect.gen(function* () {
              for (const choice of order)
                yield* send(`SYNTHETIC_${choice.toUpperCase()}`, { dispatchMode: queued });
              yield* edit(
                (yield* awaitHeldOn("A")).projection,
                "owner-edit",
                { modelSelection: selectionOn("B"), modelSelectionExplicit: true },
                "SYNTHETIC_PICKED",
              );
              yield* sendNow(...order.map((choice) => `SYNTHETIC_${choice.toUpperCase()}`));
            }),
          );
          const returned = order.map((choice) =>
            runOf(projection, `SYNTHETIC_${choice.toUpperCase()}`),
          );
          assert.deepEqual(
            returned.map((run) => ({ status: run?.status, on: run?.modelSelection })),
            order.map((choice) => ({
              status: "queued" as const,
              on: selectionOn(choice === "picked" ? "B" : "C"),
            })),
          );
        }),
      );
      assert.equal((yield* server.traces).filter((row) => row.method === "turn/steer").length, 1);
    }).pipe(provideFailoverTest),
  );

  it.live.each([
    ["an account an older client picked", { modelSelection: selectionOn("D") }, selectionOn("D")],
    [
      "edited options, on the new account",
      { modelSelection: fewerOptions("A"), modelSelectionExplicit: false },
      fewerOptions("C"),
    ],
  ] as const)(
    "a queued message edited, sent now and never read returns with %s",
    ([, changes, expected]) =>
      Effect.gen(function* () {
        const server = yield* makeServer("edited-returned", refusedOnA);
        yield* server.run(
          Effect.gen(function* () {
            yield* send("SYNTHETIC_ORIGINAL");
            const { projection } = yield* moveToC(
              server,
              Effect.gen(function* () {
                yield* queueOne;
                yield* edit((yield* awaitHeldOn("A")).projection, "owner-edit", changes);
                yield* sendNow("SYNTHETIC_QUEUED");
              }),
            );
            const returned = runOf(projection, "SYNTHETIC_QUEUED");
            assert.equal(returned?.status, "queued");
            assert.deepEqual(returned?.modelSelection, expected);
          }),
        );
      }).pipe(provideFailoverTest),
  );

  it.live("the choice of a message that waits is never forgotten, however old", () =>
    Effect.gen(function* () {
      const server = yield* makeServer("choice-prune", { A: "--hold" });
      const choices = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly id: string; readonly choice: string }>`
          SELECT message_id AS id, choice FROM jones_message_account_choices ORDER BY message_id`;
      });
      yield* server.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* send("SYNTHETIC_ORIGINAL");
          yield* awaitHeldOn("A");
          yield* queueOne;
          yield* sql`INSERT INTO jones_message_account_choices
            (message_id, thread_id, choice, updated_at)
            VALUES ('SYNTHETIC_GONE', ${threadId}, 'inherited', '')`;
          yield* sql`UPDATE jones_message_account_choices SET updated_at = '2020-01-01T00:00:00.000Z'`;
        }),
      );
      assert.deepEqual(yield* server.run(choices), [
        { id: "SYNTHETIC_QUEUED", choice: "inherited" },
      ]);
    }).pipe(provideFailoverTest),
  );

  it.live.each([
    ["picked", "refused", "A"],
    ["inherited", "refused", "C"],
    ["picked", "acknowledged", null],
    ["inherited", "acknowledged", null],
  ] as const)(
    "a queued message sent now with its %s account is %s before failover",
    ([choice, answer, account]) =>
      Effect.gen(function* () {
        const server = yield* makeServer(
          `promoted-${choice}-${answer}`,
          answer === "refused" ? refusedOnA : holdingC,
        );
        yield* server.run(
          Effect.gen(function* () {
            yield* send("SYNTHETIC_ORIGINAL");
            const { projection } = yield* moveToC(
              server,
              Effect.gen(function* () {
                yield* send("SYNTHETIC_QUEUED", {
                  dispatchMode: queued,
                  ...(choice === "picked" ? { modelSelection: selectionOn("A") } : {}),
                });
                // Wait for the worker to record the offer before failing A.
                // A claim cancelled mid-send has unknown delivery and must warn.
                yield* sendNow("SYNTHETIC_QUEUED");
              }),
            );
            const returned = runOf(projection, "SYNTHETIC_QUEUED");
            if (account === null) {
              assert.equal(returned?.status, "cancelled");
              assert.lengthOf(
                projection.turnItems.filter(
                  (item) =>
                    item.type === "system_notice" &&
                    item.title === "Steer delivery not confirmed" &&
                    item.message.includes("SYNTHETIC_QUEUED"),
                ),
                1,
              );
              return;
            }
            assert.equal(returned?.status, "queued");
            assert.deepEqual(returned?.modelSelection, selectionOn(account));
          }),
        );
        assert.deepEqual(
          (yield* server.traces)
            .filter((row) => row.method === "turn/steer")
            .map((row) => row.inputMarker),
          ["SYNTHETIC_QUEUED"],
        );
        assert.deepEqual(yield* server.startedOn("SYNTHETIC_QUEUED"), []);
      }).pipe(provideFailoverTest),
  );
});
