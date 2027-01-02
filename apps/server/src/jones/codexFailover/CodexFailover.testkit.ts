/* oxlint-disable t3code/no-mock-soup-in-tests -- the real catalog probes installed provider CLIs */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../../config.ts";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as Folders from "../../project/ManagedProjectFolders.ts";
import { resolveCodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import * as Catalog from "../../provider/ProviderRegistry.ts";
import * as Settings from "../../serverSettings.ts";
import * as ControlAdmission from "../orchestration/ControlAdmission.ts";
import * as ProcessAttribution from "../resourceTelemetry/ProcessAttribution.ts";
import * as Evidence from "./CodexFailoverEvidence.ts";

/** A reaches its usage limit, B is unavailable, C and D work, so a failed turn on A continues on C. */
const accounts = ["A", "B", "C", "D"] as const;
export type Account = (typeof accounts)[number];
const instanceId = (account: Account) => ProviderInstanceId.make(`synthetic-codex-${account}`);
export const selectionOn = (account: Account): ModelSelection => ({
  instanceId: instanceId(account),
  model: "synthetic-codex-model",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ],
});
export const threadId = ThreadId.make("synthetic-failover-thread");
const CONTINUATION = "Continue where you left off.";

const peerPath = NodeURL.fileURLToPath(
  new URL("../../../../../scripts/jones/e2e/codex-failover/peer.mjs", import.meta.url),
);
const decodeSettings = Schema.decodeEffect(CodexSettings);
const decodeTrace = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      instance: Schema.String,
      method: Schema.String,
      inputMarker: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.optional(Schema.String),
    }),
  ),
);

const select = (id: string, value: string) => ({
  id,
  label: id,
  type: "select" as const,
  options: [{ id: value, label: value }],
});
const catalogsOf = (enabled: ReadonlyArray<Account>) =>
  enabled.map((account): ServerProvider => ({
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
        slug: "synthetic-codex-model",
        name: "Synthetic Codex",
        isCustom: true,
        capabilities: {
          optionDescriptors: [select("reasoningEffort", "high"), select("serviceTier", "priority")],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  }));

export const isIdle = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.every(
    (run) => !["queued", "starting", "running", "waiting"].includes(run.status),
  );
/** What each run carried, the account it is bound to and its state, in creation order. */
export const describeRuns = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.map((run) => {
    const text = projection.messages.find((message) => message.id === run.userMessageId)?.text;
    const marker = text === CONTINUATION ? "CONTINUE" : text?.replace("SYNTHETIC_", "");
    return `${marker}@${String(run.modelSelection.instanceId).slice(-1)} ${run.status}`;
  });

export const awaitThread = Effect.fn("CodexFailoverTestkit.awaitThread")(function* (
  predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* Sink.EventSinkV2;
  const worker = yield* Worker.OrchestrationEffectWorkerV2;
  const read = worker.drain(100).pipe(Effect.andThen(orchestrator.getThreadSnapshot(threadId)));
  const current = yield* read;
  if (predicate(current.projection)) return current.projection;
  yield* sink.stream({ threadId, afterSequence: current.snapshotSequence }).pipe(
    Stream.scanEffect(
      () => current,
      (snapshot, { sequence }) =>
        sequence <= snapshot.snapshotSequence ? Effect.succeed(snapshot) : read,
    ),
    Stream.filter(({ projection }) => predicate(projection)),
    Stream.take(1),
    Stream.runDrain,
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.flatMap((projection) =>
              Effect.die(new Error(`Milestone missing: ${describeRuns(projection).join(" | ")}`)),
            ),
          ),
    }),
  );
  yield* worker.drain(100);
  return yield* orchestrator.getThreadProjection(threadId);
});

/** The turn now held open on this account, once Codex has named it. */
export const awaitHeldOn = Effect.fn("CodexFailoverTestkit.awaitHeldOn")(function* (
  account: Account,
) {
  const heldTurn = (projection: OrchestrationV2ThreadProjection) =>
    projection.providerTurns.find(
      (turn) =>
        turn.status === "running" &&
        turn.nativeTurnRef?.nativeId != null &&
        projection.providerThreads.find((row) => row.id === turn.providerThreadId)
          ?.providerInstanceId === instanceId(account),
    );
  const projection = yield* awaitThread((current) => heldTurn(current) !== undefined);
  return {
    projection,
    run: projection.runs.find((run) => run.status === "running")!,
    nativeTurnId: heldTurn(projection)!.nativeTurnRef!.nativeId!,
  };
});

export const send = Effect.fn("CodexFailoverTestkit.send")(function* (
  marker: string,
  options?: {
    readonly modelSelection?: ModelSelection;
    readonly dispatchMode?:
      | { readonly type: "queue_after_active" }
      | {
          readonly type: "steer_active" | "restart_active";
          readonly targetRunId: OrchestrationV2ThreadProjection["runs"][number]["id"];
        };
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${marker}`),
    threadId,
    messageId: MessageId.make(marker),
    text: marker,
    ...(options?.modelSelection === undefined
      ? {}
      : { modelSelection: options.modelSelection, modelSelectionExplicit: true }),
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: options?.dispatchMode ?? { type: "start_immediately" },
  });
});

/**
 * One server data directory that several server runs share, so a test can restart the server
 * between two steps. Codex is the synthetic peer; the adapter, orchestrator and store are real.
 */
export const makeServer = Effect.fn("CodexFailoverTestkit.makeServer")(function* (
  name: string,
  peerArgs: Partial<Record<Account, string>>,
  enabled: ReadonlyArray<Account> = accounts,
  delayCancellation?: Effect.Effect<void>,
  restartPreparationLayer?: Harness.ProviderReplayLayerOptions["restartPreparationLayer"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* Harness.makeReplayServerConfig(`codex-failover-${name}`);
  const stateDir = path.join(config.baseDir, "peer-state");
  const homePath = path.join(config.baseDir, "codex-home");
  const cwd = path.join(config.baseDir, "workspace");
  for (const directory of [stateDir, homePath, cwd]) yield* fs.makeDirectory(directory);
  const realNode = yield* fs.realPath(process.execPath);
  const environment = {
    HOME: homePath,
    PATH: [path.dirname(realNode), "/usr/bin", "/bin"].join(
      (yield* HostProcess.Platform) === "win32" ? ";" : ":",
    ),
  };
  const entries = yield* Effect.forEach(enabled, (account) =>
    decodeSettings({
      binaryPath: peerPath,
      homePath,
      launchArgs: `--state-dir ${JSON.stringify(stateDir)} --account ${account} --mode chain ${peerArgs[account] ?? ""}`,
    }).pipe(Effect.map((settings) => ({ account, settings }))),
  );
  const clientFactory = yield* CodexAdapterSupport.CodexAppServerClientFactory.pipe(
    Effect.provide(
      CodexAdapterSupport.layerAppServerClientFactory.pipe(Layer.provide(PortScanner.layerTest)),
    ),
  );
  const dependencies = yield* Effect.context<
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | IdAllocator.IdAllocatorV2
    | ControlAdmission.ControlAdmission
  >();
  const database = SqlitePersistence.layerFromPath(path.join(config.baseDir, "state.sqlite")).pipe(
    Layer.provide(NodeServices.layer),
  );
  const registry = Layer.effect(
    Adapters.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const adapters = yield* Effect.forEach(entries, ({ account, settings }) =>
        Effect.gen(function* () {
          const adapter = yield* Codex.createCodexAdapter({
            instanceId: instanceId(account),
            displayName: undefined,
            enabled: true,
            environment: [],
            config: settings,
          });
          const { continuationKey } = yield* resolveCodexHomeLayout(settings);
          return { adapter, continuationKey };
        }),
      );
      const find = (
        id: ProviderInstanceId,
      ): Effect.Effect<(typeof adapters)[number], Adapters.ProviderAdapterRegistryLookupError> => {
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
    Layer.provide(Settings.layerTest()),
    Layer.provide(Layer.succeed(CodexAdapterSupport.CodexAppServerClientFactory, clientFactory)),
    Layer.provide(Layer.succeedContext(dependencies)),
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd })),
    Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homePath)),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(PortScanner.layerTest),
  );
  const runtime = (restarted: boolean) =>
    Harness.layerWithRegistryAndServices(
      { name: `codex-failover-${name}`, runtimePolicyOverride: { cwd } },
      registry,
      {
        serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd }),
        databaseLayer: database,
        ...(restartPreparationLayer === undefined ? {} : { restartPreparationLayer }),
        runEffectWorker: true,
        wrapEventSink: (sink) => ({
          ...sink,
          stream: (input) => {
            const events = sink.stream(input);
            if (delayCancellation === undefined || restarted || input?.eventType !== "run.updated")
              return events;
            return events.pipe(
              Stream.tap(({ event }) =>
                event.type === "run.updated" && event.payload.status === "cancelled"
                  ? delayCancellation
                  : Effect.void,
              ),
            );
          },
        }),
        runContinuationWorker: true,
        recoverOnStartup: restarted,
      },
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(Catalog.ProviderRegistry)({
            getProviders: Effect.succeed(catalogsOf(enabled)),
          }),
          Layer.mock(Folders.ManagedProjectFolders)({
            namedProjectsRoot: cwd,
            isScratchProject: () => Effect.succeed(false),
          }),
        ),
      ),
    );
  let runs = 0;
  /** Runs one server from start to exit. Every run after the first recovers like a restart. */
  const run = <A, E>(body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof runtime>>>) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* Settings.ServerSettingsService;
      for (const id of Object.keys((yield* settings.getSettings).providerInstances))
        yield* settings.updateProviderInstance({
          operation: "remove",
          instanceId: ProviderInstanceId.make(id),
        });
      for (const { account, settings: codex } of entries)
        yield* settings.updateProviderInstance({
          operation: "create",
          instanceId: instanceId(account),
          instance: { driver: CodexAdapterSupport.CODEX_DRIVER_KIND, enabled: true, config: codex },
        });
      if (runs++ === 0)
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("synthetic:create"),
          threadId,
          projectId: ProjectId.make("synthetic-project"),
          title: "Synthetic Codex failover",
          modelSelection: selectionOn("A"),
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
      else yield* orchestrator.recoverCodexFailover;
      return yield* body;
    }).pipe(Effect.provide(runtime(runs > 0)), Effect.scoped);
  const release = (nativeTurnId: string) =>
    fs.writeFileString(path.join(stateDir, `release-${nativeTurnId}`), "SYNTHETIC_RELEASE\n");
  /** Everything Codex was asked to do, so a test can count real deliveries. */
  const traces = Effect.gen(function* () {
    const files = (yield* fs.readDirectory(stateDir)).filter((file) =>
      /^trace-.*\.ndjson$/u.test(file),
    );
    return (yield* Effect.forEach(files, (file) =>
      fs
        .readFileString(path.join(stateDir, file))
        .pipe(
          Effect.flatMap((text) =>
            Effect.forEach(text.trim().split("\n").filter(Boolean), (line) => decodeTrace(line)),
          ),
        ),
    )).flat();
  });
  /** The accounts whose turns started with this message. */
  const startedOn = (marker: string) =>
    traces.pipe(
      Effect.map((rows) =>
        rows.flatMap((row) =>
          row.method === "turn/start" && row.inputMarker === marker ? [row.instance] : [],
        ),
      ),
    );
  return { run, release, traces, startedOn };
});

export const provideFailoverTest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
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
    Effect.provide(NodeCrypto.layer),
  );
