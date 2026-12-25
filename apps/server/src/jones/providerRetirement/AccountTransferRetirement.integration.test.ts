/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { WriterRetirementPendingError } from "./admissionWait.ts";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { runtimeBinding } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Digest from "effect/crypto/Digest";
import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as Catalog from "../../provider/ProviderRegistry.ts";
import { resolveCodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import * as Settings from "../../serverSettings.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as Evidence from "../codexFailover/CodexFailoverEvidence.ts";
import * as Option from "effect/Option";
import * as ControlAdmission from "../orchestration/ControlAdmission.ts";
import * as ProcessAttribution from "../resourceTelemetry/ProcessAttribution.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCryptoServices.layerSecureRandom),
);

const isWriterRetirementPending = Schema.is(WriterRetirementPendingError);

type DetachInput = Parameters<Sessions.ProviderSessionManagerV2Shape["detach"]>[0];

const accounts = ["A", "B"] as const;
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
  recoveredContext: Schema.optional(Schema.Boolean),
  historyOverride: Schema.optional(Schema.Boolean),
  requestMethod: Schema.optional(Schema.NullOr(Schema.String)),
  rejectionReason: Schema.optional(Schema.String),
  inputCount: Schema.optional(Schema.NullOr(Schema.Number)),
  textLength: Schema.optional(Schema.NullOr(Schema.Number)),
});
const decodeSettings = Schema.decodeEffect(CodexSettings);
const decodeHolder = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number })),
);
const decodeTrace = Schema.decodeUnknownEffect(Schema.fromJsonString(Trace));
const startFailureLogger = Logger.make<unknown, void>((options) => {
  const { message } = options;
  if (!Array.isArray(message)) return;
  if (message[0] !== "orchestration V2 provider turn start failed") return;
  const detail: unknown = message[1];
  if (typeof detail !== "object" || detail === null || !("cause" in detail)) return;
  if (!Cause.isCause(detail.cause)) return;
  Logger.consoleLogFmt.log({
    ...options,
    message: ["Synthetic provider start cause", Cause.pretty(detail.cause).slice(0, 8000)],
  });
});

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
            options: [
              { id: "default", label: "Standard" },
              { id: "priority", label: "Priority" },
              { id: "ultrafast", label: "Ultrafast" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
}));

const isIdle = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.every(
    (run) => !["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
  );
const failureState = Effect.fn("AccountTransferTest.failureState")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* Outbox.EffectOutboxV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const effects = yield* outbox.listByThreadId(threadId);
  return {
    runs: projection.runs.map(({ ordinal, status, providerInstanceId }) => ({
      ordinal,
      status,
      providerInstanceId,
    })),
    failures: projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure] : [])),
    effects: effects.map(({ id, status, attemptCount, lastError }) => ({
      id,
      status,
      attemptCount,
      lastError,
    })),
  };
});
const awaitProjection = Effect.fn("AccountTransferTest.awaitProjection")(function* (
  threadId: ThreadId,
  afterSequence: number,
  predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
  stage = "projection",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* Sink.EventSinkV2;
  const read = orchestrator.getThreadProjection(threadId);
  const current = yield* read;
  if (predicate(current)) return current;
  return Option.getOrThrow(
    yield* sink.stream({ threadId, afterSequence }).pipe(
      Stream.mapEffect(() => read),
      Stream.filter(predicate),
      Stream.runHead,
      Effect.timeout("45 seconds"),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const state = yield* failureState(threadId);
          return yield* Effect.die(
            new Error(`Account transfer ${stage} missing: ${JSON.stringify(state)}`, {
              cause: Cause.pretty(cause),
            }),
          );
        }),
      ),
    ),
  );
});

const scenario = (
  mode:
    | "selection"
    | "direct"
    | "idle-before-transfer"
    | "idle-during-transfer"
    | "idle-after-fresh-context"
    | "idle-after-rejected-unsubscribe"
    | "queued"
    | "failover"
    | "cancel-return"
    | "exclusive"
    | "foreign"
    | "pending"
    | "speed"
    | "source-released"
    | "launcher-outlived",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* Effect.acquireRelease(
      Harness.makeReplayServerConfig(`account-transfer-${mode}`),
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
    const realNode = yield* fs.realPath(process.execPath);
    const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
    const outlived = mode === "launcher-outlived";
    const held = mode === "queued" || mode === "failover" || outlived;
    const freshContext = mode === "idle-after-fresh-context";
    const rejectedIdle = mode === "idle-after-rejected-unsubscribe";
    const idleTransfer =
      freshContext ||
      rejectedIdle ||
      mode === "idle-before-transfer" ||
      mode === "idle-during-transfer";
    const threadId = ThreadId.make(`synthetic-account-transfer-${mode}`);
    // A launcher that leaves its native child in another session, as a package wrapper can.
    const launcherPath = path.join(config.baseDir, "launcher.cjs");
    yield* fs.writeFileString(
      launcherPath,
      `#!/usr/bin/env node
const child = require("node:child_process").spawn(${JSON.stringify(peerPath)}, process.argv.slice(2), { detached: true, stdio: "inherit" });
child.once("exit", (code) => process.exit(code ?? 1));
process.once("SIGTERM", () => process.exit(0));
`,
      { mode: 0o700 },
    );
    const entries = yield* Effect.forEach(accounts, (account) =>
      decodeSettings({
        binaryPath: outlived && account === "A" ? launcherPath : peerPath,
        homePath,
        launchArgs: `--state-dir ${JSON.stringify(stateDir)} --account ${account} --mode chain${account !== "A" || mode !== "failover" ? " --outcome success" : ""}${account === "A" ? `${held ? " --hold" : ""}${outlived ? " --refuse-stop" : ""}${freshContext ? "" : " --defer-close"}${rejectedIdle ? " --reject-first-unsubscribe" : ""}${idleTransfer ? " --hold-marker SYNTHETIC_SIBLING" : mode === "exclusive" ? "" : " --shared-producer"}` : ""}`,
      }).pipe(Effect.map((settings) => ({ account, settings }))),
    );
    const clientFactory = yield* CodexAdapterSupport.CodexAppServerClientFactory.pipe(
      Effect.provide(
        CodexAdapterSupport.layerAppServerClientFactory.pipe(Layer.provide(PortScanner.layerTest)),
      ),
    );
    const adapterDependencies = yield* Effect.context<
      | SecureRandom.SecureRandom
      | Digest.Digest
      | FileSystem.FileSystem
      | Path.Path
      | IdAllocator.IdAllocatorV2
      | ControlAdmission.ControlAdmission
    >();
    const database = SqlitePersistence.layerMemory;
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
            const layout = yield* resolveCodexHomeLayout(settings);
            return { adapter, continuationKey: layout.continuationKey };
          }),
        );
        const find = (id: ProviderInstanceId) =>
          Effect.gen(function* () {
            const entry = adapters.find(({ adapter }) => adapter.instanceId === id);
            if (entry === undefined)
              return yield* new Adapters.ProviderAdapterRegistryLookupError({ instanceId: id });
            return entry;
          });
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
      Layer.provide(Layer.succeed(CodexAdapterSupport.CodexAppServerClientFactory, clientFactory)),
      Layer.provide(Layer.succeedContext(adapterDependencies)),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd })),
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          HOME: homePath,
          PATH: `${path.dirname(realNode)}${delimiter}/usr/bin${delimiter}/bin`,
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homePath)),
      // The adapter reads remembered MCP tool approvals from settings.
      Layer.provide(Settings.layerTest()),
      Layer.provide(PortScanner.layerTest),
    );
    const firstAttempt = yield* Deferred.make<Outbox.OrchestrationEffectV2>();
    const sourceSnapshot = yield* Deferred.make<void>();
    const captureRead = yield* Deferred.make<void>();
    const continueCapture = yield* Deferred.make<void>();
    let holdCaptureRead = false;
    let sourceRunId: string | undefined;
    const queuedDetach = yield* Deferred.make<DetachInput>();
    const runtime = Harness.layerWithRegistryAndServices(
      { name: `account-transfer-${mode}`, runtimePolicyOverride: { cwd } },
      registry,
      {
        serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd }),
        databaseLayer: database,
        runEffectWorker: true,
        runContinuationWorker: true,
        ...(idleTransfer ? { idleTimeoutMs: 3_000 } : {}),
        ...(mode === "idle-during-transfer"
          ? {
              wrapProjectionStore: (store: ProjectionStoreV2Shape): ProjectionStoreV2Shape => ({
                ...store,
                getThreadRecords: (id, records, options) =>
                  store.getThreadRecords(id, records, options).pipe(
                    Effect.tap(() => {
                      if (id !== threadId) return Effect.void;
                      // The idle path reads the latest run before it clears the load slot.
                      if (
                        records.length === 1 &&
                        records[0] === "runs" &&
                        options?.includeLatestRun === true &&
                        options.runStatuses?.length === 0
                      )
                        return Deferred.await(sourceSnapshot);
                      // Detach reads the live entry before fetching this projection.
                      if (
                        holdCaptureRead &&
                        records.length === 2 &&
                        records[0] === "runs" &&
                        records[1] === "providerThreads" &&
                        options === undefined
                      )
                        return Deferred.succeed(sourceSnapshot, undefined);
                      if (
                        !holdCaptureRead ||
                        records.length !== 2 ||
                        records[0] !== "providerThreads" ||
                        records[1] !== "providerTurns"
                      )
                        return Effect.void;
                      holdCaptureRead = false;
                      return Deferred.succeed(captureRead, undefined).pipe(
                        Effect.andThen(Deferred.await(continueCapture)),
                      );
                    }),
                  ),
              }),
            }
          : {}),
        ...(mode === "queued"
          ? {
              onSessionDetached: (input: DetachInput) =>
                input.requireWriterRetirement === true
                  ? Deferred.succeed(queuedDetach, input).pipe(Effect.asVoid)
                  : Effect.void,
            }
          : {}),
        ...(mode === "pending"
          ? {
              beforeEffectExecution: (effect: Outbox.OrchestrationEffectV2) =>
                effect.request.type === "provider-turn.start" &&
                sourceRunId !== undefined &&
                effect.request.runId !== sourceRunId &&
                effect.attemptCount === 1
                  ? Deferred.succeed(firstAttempt, effect).pipe(Effect.asVoid)
                  : Effect.void,
            }
          : {}),
      },
    ).pipe(
      Layer.provide(
        Layer.mock(Catalog.ProviderRegistry)({ getProviders: Effect.succeed(catalogs) }),
      ),
    );
    const readTraces = Effect.fn("AccountTransferTest.readTraces")(function* () {
      const files = (yield* fs.readDirectory(stateDir)).filter((name) =>
        /^trace-.*\.ndjson$/.test(name),
      );
      return (yield* Effect.forEach(files, (name) =>
        fs
          .readFileString(path.join(stateDir, name))
          .pipe(
            Effect.flatMap((contents) =>
              Effect.forEach(contents.split("\n").slice(0, -1), (line) => decodeTrace(line)),
            ),
          ),
      )).flat();
    });
    const awaitTrace = Effect.fn("AccountTransferTest.awaitTrace")(function* (
      stage: string,
      predicate: (traces: ReadonlyArray<typeof Trace.Type>) => boolean,
    ) {
      // A directory watch can miss appends to an existing peer trace on macOS.
      return yield* Stream.tick("50 millis").pipe(
        Stream.mapEffect(readTraces),
        Stream.filter(predicate),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("45 seconds"),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const traces = (yield* readTraces()).map(
              ({ instance, processId, sequence, method }) => ({
                instance,
                processId,
                sequence,
                method,
              }),
            );
            return yield* Effect.die(
              new Error(`Account transfer trace ${stage} missing: ${JSON.stringify(traces)}`, {
                cause: Cause.pretty(cause),
              }),
            );
          }),
        ),
      );
    });
    const attribution = yield* ProcessAttribution.ProcessAttribution;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* Sink.EventSinkV2;
      const outbox = yield* Outbox.EffectOutboxV2;
      const sessions = yield* Sessions.ProviderSessionManagerV2;
      const settings = yield* Settings.ServerSettingsService;
      for (const id of Object.keys((yield* settings.getSettings).providerInstances))
        yield* settings.updateProviderInstance({
          operation: "remove",
          instanceId: ProviderInstanceId.make(id),
        });
      for (const { account, settings: config } of entries)
        yield* settings.updateProviderInstance({
          operation: "create",
          instanceId: instanceId(account),
          instance: { driver: CodexAdapterSupport.CODEX_DRIVER_KIND, enabled: true, config },
        });
      const create = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`synthetic:create:${threadId}`),
          threadId,
          projectId: ProjectId.make("synthetic-project"),
          title: "Synthetic writer transfer",
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
      yield* create(threadId);
      const after = yield* sink.latestSequence();
      const dispatch = (
        marker: string,
        selection?: ModelSelection,
        queued = false,
        id = threadId,
        fresh = false,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(marker),
          messageId: MessageId.make(marker),
          threadId: id,
          text: marker,
          ...(selection === undefined
            ? {}
            : { modelSelection: selection, modelSelectionExplicit: true }),
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
          ...(fresh ? { freshContext: true } : {}),
        });
      const select = (account: string, key: string) =>
        orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(key),
          threadId,
          modelSelection: { ...initialSelection, instanceId: instanceId(account) },
        });
      yield* dispatch("SYNTHETIC_INITIAL");
      let source = yield* awaitProjection(threadId, after, (projection) =>
        held
          ? projection.providerTurns.some(
              (turn) => turn.status === "running" && turn.nativeTurnRef?.nativeId != null,
            )
          : projection.runs.length === 1 && isIdle(projection),
      );
      sourceRunId = source.runs[0]!.id;
      if (mode === "direct" || idleTransfer) {
        // Dispatch treats the completed source as active until its capture settles.
        yield* outbox.awaitSettled(`effect:checkpoint.capture:${sourceRunId}`);
      }
      const previousContext = source.providerThreads.find(
        (row) => row.id === source.thread.activeProviderThreadId,
      );
      if (freshContext) {
        yield* dispatch("SYNTHETIC_FRESH", undefined, false, threadId, true);
        source = yield* awaitProjection(
          threadId,
          after,
          (projection) => projection.runs.length === 2 && isIdle(projection),
          "fresh context completed",
        );
        sourceRunId = source.runs.at(-1)!.id;
        assert.equal(source.runs.at(-1)?.status, "completed");
        yield* outbox.awaitSettled(`effect:checkpoint.capture:${sourceRunId}`);
      }
      const sourceThread = source.providerThreads.find(
        (row) => row.id === source.thread.activeProviderThreadId,
      )!;
      const nativeId = sourceThread.nativeThreadRef!.nativeId!;
      assert.equal(sourceThread.providerInstanceId, instanceId("A"));
      const sourceProcess = (yield* readTraces()).find(
        (trace) => trace.method === "thread/start" && trace.nativeThreadId === nativeId,
      )!.processId;
      if (mode === "speed") {
        assert.equal(source.runs[0]!.status, "completed");
        for (const [index, tier] of ["ultrafast", "default", "priority"].entries()) {
          const marker = `SYNTHETIC_SPEED_${tier.toUpperCase()}`;
          yield* dispatch(marker, {
            ...initialSelection,
            options: [
              { id: "reasoningEffort", value: "high" },
              { id: "serviceTier", value: tier },
            ],
          });
          const result = yield* awaitProjection(
            threadId,
            after,
            (projection) => projection.runs.length === index + 2 && isIdle(projection),
          );
          assert.equal(
            result.runs.at(-1)?.status,
            "completed",
            JSON.stringify(yield* failureState(threadId)),
          );
          const provider = result.providerThreads.find((row) => row.id === sourceThread.id);
          assert.equal(result.thread.activeProviderThreadId, sourceThread.id);
          assert.equal(provider?.nativeThreadRef?.nativeId, nativeId);
          assert.equal(
            provider?.runtimeIdentity?.runtimeGeneration,
            sourceThread.runtimeIdentity?.runtimeGeneration,
          );
          assert.equal(provider?.runtimeIdentity?.requested.serviceTier, tier);
          const sent = (yield* readTraces()).filter((trace) => trace.inputMarker === marker);
          assert.lengthOf(sent, 1);
          assert.include(sent[0], {
            method: "turn/start",
            processId: sourceProcess,
            nativeThreadId: nativeId,
            serviceTier: tier,
          });
        }
        const loads = (yield* readTraces()).filter(
          ({ method }) => method === "thread/start" || method === "thread/resume",
        );
        assert.deepEqual(
          loads.map(({ method }) => method),
          ["thread/start"],
        );
        return;
      }
      const target = { ...initialSelection, instanceId: instanceId("B") };
      if (outlived) {
        const { pid } = yield* fs
          .readFileString(path.join(stateDir, `lock-${nativeId}`))
          .pipe(Effect.flatMap(decodeHolder));
        const working = Effect.sync(() => process.kill(pid, 0));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => process.kill(pid, "SIGKILL")).pipe(Effect.ignoreCause),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("SYNTHETIC_RESTART"),
          messageId: MessageId.make("SYNTHETIC_RESTART"),
          threadId,
          text: "SYNTHETIC_RESTART",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "restart_active", targetRunId: source.runs[0]!.id },
        });
        yield* awaitProjection(
          threadId,
          after,
          (projection) => projection.runs.at(-1)?.status === "failed",
          "the refused restart",
        );
        yield* sessions.close(sourceThread.providerSessionId!);
        yield* awaitTrace("the closed launcher", (traces) =>
          traces.some((trace) => trace.method === "synthetic/outlived-input"),
        );
        yield* working;
        assert.isFalse(
          yield* sessions.proveThreadWriterEnded!({
            threadId,
            providerSessionId: sourceThread.providerSessionId!,
            runtimeGeneration: sourceThread.runtimeIdentity?.runtimeGeneration,
          }),
        );
        const attempts = (yield* orchestrator.getThreadProjection(threadId)).runs.length;
        yield* dispatch("SYNTHETIC_SECOND", target, false, threadId, true);
        const refused = yield* awaitProjection(
          threadId,
          after,
          (projection) => projection.runs.length > attempts && isIdle(projection),
          "the held second turn",
        );
        assert.equal(refused.runs.at(-1)?.status, "failed");
        assert.isTrue(
          refused.turnItems.some(
            (item) => item.type === "error" && item.title === "Provider restart is held",
          ),
        );
        // The first turn still runs, so it must be the only one any provider received.
        yield* working;
        assert.lengthOf(
          (yield* readTraces()).filter((trace) => trace.method === "turn/start"),
          1,
        );
        return;
      }
      if (mode === "source-released") {
        const providerSessionId = sourceThread.providerSessionId!;
        const runtimeGeneration = sourceThread.runtimeIdentity?.runtimeGeneration;
        assert.isDefined(runtimeGeneration);
        const prove = sessions.proveThreadWriterAbsent!;
        const bystander = ThreadId.make("synthetic-unattached-bystander");
        // A live runtime stays the writer of what it holds and of every generation it issued.
        assert.isFalse(yield* prove({ threadId, providerSessionId, runtimeGeneration }));
        assert.isFalse(yield* prove({ threadId: bystander, providerSessionId, runtimeGeneration }));
        assert.isFalse(
          yield* prove({ threadId: bystander, providerSessionId, runtimeGeneration: undefined }),
        );
        // It cannot be the writer of a generation an earlier server process issued, unless it
        // ever attached that thread itself.
        const earlier = "event:synthetic-earlier-server-process";
        assert.isTrue(
          yield* prove({ threadId: bystander, providerSessionId, runtimeGeneration: earlier }),
        );
        assert.isFalse(yield* prove({ threadId, providerSessionId, runtimeGeneration: earlier }));
        // The source runtime ends before any switch, so no retirement receipt is ever retained.
        yield* sessions.close(providerSessionId);
        yield* awaitTrace("source producer exit", (traces) =>
          traces.some(
            (trace) => trace.method === "synthetic/exit" && trace.processId === sourceProcess,
          ),
        );
        const released = yield* orchestrator.getThreadProjection(threadId);
        const releasedWriter = released.providerThreads.find((row) => row.id === sourceThread.id)!;
        assert.equal(releasedWriter.providerSessionId, providerSessionId);
        assert.isTrue(
          yield* prove({
            threadId,
            providerSessionId,
            runtimeGeneration: releasedWriter.runtimeIdentity?.runtimeGeneration,
          }),
        );
        const generation = runtimeGeneration!;
        assert.isNull(
          yield* sessions.captureThreadRetirement!(runtimeBinding(sourceThread, generation)!),
        );
        yield* dispatch("SYNTHETIC_TARGET", target);
        const finished = yield* awaitProjection(
          threadId,
          after,
          (projection) => projection.runs.length === source.runs.length + 1 && isIdle(projection),
          "switch after the source runtime ended",
        );
        assert.equal(
          finished.runs.at(-1)?.status,
          "completed",
          JSON.stringify(yield* failureState(threadId)),
        );
        assert.equal(finished.runs.at(-1)?.providerInstanceId, instanceId("B"));
        assert.equal(
          finished.providerThreads.find((row) => row.id === finished.thread.activeProviderThreadId)
            ?.nativeThreadRef?.nativeId,
          nativeId,
        );
        const traces = yield* readTraces();
        assert.lengthOf(
          traces.filter((trace) => trace.method === "thread/start"),
          1,
        );
        assert.isFalse(traces.some((trace) => trace.method === "synthetic/writer-refused"));
        const successor = traces.filter((trace) => trace.instance === "B");
        const resumes = successor.filter((trace) => trace.method === "thread/resume");
        assert.lengthOf(resumes, 1);
        assert.include(resumes[0], { nativeThreadId: nativeId });
        const sends = successor.filter((trace) => trace.method === "turn/start");
        assert.lengthOf(sends, 1);
        assert.include(sends[0], { nativeThreadId: nativeId, inputMarker: "SYNTHETIC_TARGET" });
        return;
      }
      if (idleTransfer) {
        const siblingId = ThreadId.make("synthetic-pooled-sibling");
        yield* create(siblingId);
        yield* dispatch("SYNTHETIC_SIBLING", undefined, false, siblingId);
        const sibling = yield* awaitProjection(siblingId, after, (projection) =>
          projection.providerTurns.some(
            (turn) => turn.status === "running" && turn.nativeTurnRef?.nativeId != null,
          ),
        );
        const siblingTurn = sibling.providerTurns.find((turn) => turn.status === "running")!;
        const siblingThread = sibling.providerThreads.find(
          (row) => row.id === siblingTurn.providerThreadId,
        )!;
        assert.equal(siblingThread.providerSessionId, sourceThread.providerSessionId);
        assert.isTrue(
          (yield* readTraces()).some(
            (trace) =>
              trace.inputMarker === "SYNTHETIC_SIBLING" && trace.processId === sourceProcess,
          ),
        );
        const awaitIdleUnsubscribe = awaitTrace("idle unsubscribe", (traces) =>
          traces.some(
            (trace) =>
              trace.method === "synthetic/unsubscribe" &&
              trace.nativeThreadId === nativeId &&
              trace.processId === sourceProcess,
          ),
        );
        if (mode !== "idle-during-transfer") {
          if (freshContext) {
            assert.equal(previousContext?.providerSessionId, sourceThread.providerSessionId);
            assert.notEqual(previousContext?.nativeThreadRef?.nativeId, nativeId);
            yield* awaitTrace("both source contexts closed", (traces) =>
              [previousContext?.nativeThreadRef?.nativeId, nativeId].every((id) =>
                traces.some(
                  (trace) => trace.method === "synthetic/closed" && trace.nativeThreadId === id,
                ),
              ),
            );
          } else if (rejectedIdle) {
            yield* awaitTrace("idle unsubscribe rejected", (traces) =>
              traces.some(
                (trace) =>
                  trace.method === "thread/unsubscribe" && trace.nativeThreadId === nativeId,
              ),
            );
          } else {
            yield* awaitIdleUnsubscribe;
          }
          assert.include(yield* sessions.readCurrentThreadRuntimeAttachment!(threadId), {
            status: "unknown",
            reason: "runtime_not_loaded",
          });
        } else {
          assert.equal(
            (yield* sessions.readCurrentThreadRuntimeAttachment!(threadId)).status,
            "attached",
          );
          holdCaptureRead = true;
        }
        const marker = "SYNTHETIC_IDLE_TRANSFER";
        yield* dispatch(marker, target);
        if (mode === "idle-during-transfer") {
          yield* Deferred.await(captureRead).pipe(Effect.timeout("15 seconds"));
          yield* awaitIdleUnsubscribe;
          yield* Deferred.succeed(continueCapture, undefined);
        }
        const detach = (yield* outbox.listByThreadId(threadId)).find(
          (effect) =>
            effect.request.type === "provider-session.detach" &&
            effect.request.detail === "Provider account changed; continuing the native thread.",
        );
        assert.isDefined(detach);
        yield* outbox.awaitCompletion([detach!.id]);
        assert.equal(Option.getOrThrow(yield* outbox.get(detach!.id)).status, "succeeded");
        const generation = sourceThread.runtimeIdentity?.runtimeGeneration;
        assert.isDefined(generation);
        const binding = runtimeBinding(sourceThread, generation!)!;
        const retirement = yield* sessions.captureThreadRetirement!(binding);
        assert.isNotNull(
          retirement,
          "the idle predecessor must still have an exact retirement fence",
        );
        assert.equal(Option.getOrThrow(yield* outbox.get(detach!.id)).attemptCount, 1);
        if (!freshContext) {
          assert.isFalse(
            (yield* readTraces()).some(
              (trace) => trace.instance === "B" && trace.method === "synthetic/resume-request",
            ),
          );
          if (rejectedIdle) yield* awaitIdleUnsubscribe;
          yield* fs.writeFileString(path.join(stateDir, `close-${nativeId}`), "SYNTHETIC_CLOSE\n");
        }
        assert.deepEqual(yield* retirement!.awaitRetired, { binding, evidence: "thread_closed" });
        const finished = yield* awaitProjection(
          threadId,
          after,
          (projection) => projection.runs.length === source.runs.length + 1 && isIdle(projection),
        );
        assert.equal(
          finished.runs.at(-1)?.status,
          "completed",
          JSON.stringify(yield* failureState(threadId)),
        );
        assert.equal(finished.runs.at(-1)?.providerInstanceId, instanceId("B"));
        assert.equal(
          finished.providerThreads.find((row) => row.id === finished.thread.activeProviderThreadId)
            ?.nativeThreadRef?.nativeId,
          nativeId,
        );
        const traces = yield* readTraces();
        assert.lengthOf(
          traces.filter(
            (trace) => trace.method === "thread/unsubscribe" && trace.nativeThreadId === nativeId,
          ),
          rejectedIdle ? 2 : 1,
        );
        assert.lengthOf(
          traces.filter(
            (trace) => trace.method === "synthetic/closed" && trace.nativeThreadId === nativeId,
          ),
          1,
        );
        const successor = traces.filter((trace) => trace.instance === "B");
        const resumeRequests = successor.filter(
          (trace) => trace.method === "synthetic/resume-request",
        );
        const resumes = successor.filter((trace) => trace.method === "thread/resume");
        const sends = successor.filter((trace) => trace.method === "turn/start");
        assert.lengthOf(resumeRequests, 1);
        assert.include(resumeRequests[0], { nativeThreadId: nativeId, historyOverride: false });
        assert.lengthOf(resumes, 1);
        assert.include(resumes[0], { nativeThreadId: nativeId });
        assert.lengthOf(sends, 1);
        assert.include(sends[0], {
          nativeThreadId: nativeId,
          inputMarker: marker,
          recoveredContext: false,
          textLength: marker.length,
        });
        assert.isFalse(
          successor.some(
            (trace) =>
              trace.method === "thread/start" || trace.method === "synthetic/writer-refused",
          ),
        );
        assert.isFalse(
          traces.some(
            (trace) => trace.processId === sourceProcess && trace.method === "synthetic/exit",
          ),
        );
        assert.equal(
          (yield* orchestrator.getThreadProjection(siblingId)).providerTurns.find(
            (turn) => turn.id === siblingTurn.id,
          )?.status,
          "running",
        );
        yield* fs.writeFileString(
          path.join(stateDir, `release-${siblingTurn.nativeTurnRef!.nativeId}`),
          "SYNTHETIC_RELEASE\n",
        );
        yield* awaitProjection(
          siblingId,
          after,
          (projection) => projection.runs[0]?.status === "completed",
        );
        return;
      }
      if (mode === "foreign") {
        const lockPath = path.join(stateDir, `lock-${nativeId}`);
        yield* select("B", "synthetic:foreign-B");
        yield* awaitTrace("source unsubscribe", (traces) =>
          traces.some(
            (row) => row.processId === sourceProcess && row.method === "synthetic/unsubscribe",
          ),
        );
        yield* fs.writeFileString(path.join(stateDir, `close-${nativeId}`), "SYNTHETIC_CLOSE\n");
        const generation = sourceThread.runtimeIdentity?.runtimeGeneration;
        assert.isDefined(generation);
        const binding = runtimeBinding(sourceThread, generation!)!;
        const proof = yield* sessions.captureThreadRetirement!(binding);
        assert.isNotNull(proof);
        assert.deepEqual((yield* proof!.awaitRetired).binding, binding);
        assert.isFalse(yield* fs.exists(lockPath));

        // An independent synthetic process takes the native lock after the original writer retires.
        const foreign = yield* clientFactory.open({
          instanceId: instanceId("C"),
          threadId,
          providerSessionId: ProviderSessionId.make("synthetic-independent-writer"),
          runtimePolicy: { cwd, runtimeMode: "full-access", interactionMode: "default" },
          settings: yield* decodeSettings({
            binaryPath: peerPath,
            homePath,
            launchArgs: `--state-dir ${JSON.stringify(stateDir)} --account C`,
          }),
          environment: {
            HOME: homePath,
            PATH: `${path.dirname(realNode)}${delimiter}/usr/bin${delimiter}/bin`,
          },
        });
        yield* foreign.raw.request("thread/resume", { threadId: nativeId });
        const foreignTrace = (yield* readTraces()).find(
          (row) =>
            row.instance === "C" &&
            row.method === "thread/resume" &&
            row.nativeThreadId === nativeId,
        )!;
        const holder = yield* fs.readFileString(lockPath);
        assert.equal(JSON.parse(holder).processId, foreignTrace.processId);
        assert.notEqual(foreignTrace.processId, sourceProcess);
        yield* dispatch("SYNTHETIC_FOREIGN");
        yield* awaitProjection(
          threadId,
          after,
          (projection) =>
            projection.runs.some(
              (run) => run.userMessageId === "SYNTHETIC_FOREIGN" && run.status === "failed",
            ) && isIdle(projection),
          "foreign writer refusal",
        );
        assert.equal(yield* fs.readFileString(lockPath), holder);
        assert.isTrue(
          (yield* readTraces()).some(
            (row) =>
              row.instance === "B" &&
              row.method === "synthetic/writer-refused" &&
              row.nativeThreadId === nativeId,
          ),
        );
        yield* foreign.raw.request("thread/unsubscribe", { threadId: nativeId });
        yield* awaitTrace("foreign writer closed", (traces) =>
          traces.some(
            (row) =>
              row.method === "synthetic/closed" &&
              row.processId === foreignTrace.processId &&
              row.nativeThreadId === nativeId,
          ),
        );
        yield* dispatch("SYNTHETIC_RETRY");
        const recovered = yield* awaitProjection(
          threadId,
          after,
          (projection) =>
            projection.runs.some(
              (run) => run.userMessageId === "SYNTHETIC_RETRY" && run.status === "completed",
            ) && isIdle(projection),
          "foreign writer recovery",
        );
        assert.equal(
          recovered.providerThreads.find(
            (row) => row.id === recovered.thread.activeProviderThreadId,
          )!.nativeThreadRef!.nativeId,
          nativeId,
        );
        assert.lengthOf(
          (yield* readTraces()).filter((trace) => trace.method === "thread/start"),
          1,
        );
        assert.isTrue(
          (yield* readTraces()).some(
            (trace) =>
              trace.instance === "B" &&
              trace.method === "turn/start" &&
              trace.inputMarker === "SYNTHETIC_RETRY" &&
              trace.recoveredContext === true,
          ),
        );
        return;
      }
      if (mode === "queued") {
        yield* dispatch("SYNTHETIC_TARGET", target, true);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!.status,
          "queued",
        );
      } else if (mode !== "failover" && mode !== "direct") {
        const selectionCommand = CommandId.make("synthetic:select-B");
        yield* select("B", selectionCommand);
        const effects = (yield* outbox.listByCommandId(selectionCommand)).filter(
          (effect) => effect.request.type === "provider-session.detach",
        );
        assert.lengthOf(effects, 1);
        assert.equal(
          effects[0]!.request.type === "provider-session.detach" && effects[0]!.request.detail,
          "Provider or model selection changed.",
        );
        yield* outbox.awaitCompletion(effects.map((effect) => effect.id));
        assert.equal(Option.getOrThrow(yield* outbox.get(effects[0]!.id)).status, "succeeded");
      }
      if (held) {
        const turn = source.providerTurns.find((turn) => turn.status === "running")!;
        yield* fs.writeFileString(
          path.join(stateDir, `release-${turn.nativeTurnRef!.nativeId}`),
          "SYNTHETIC_RELEASE\n",
        );
      } else yield* dispatch("SYNTHETIC_TARGET", mode === "direct" ? target : undefined);
      if (mode !== "exclusive") {
        yield* awaitTrace("transfer unsubscribe", (traces) =>
          traces.some(
            (trace) =>
              trace.method === "synthetic/unsubscribe" && trace.processId === sourceProcess,
          ),
        );
        const traces = yield* readTraces();
        assert.isFalse(
          traces.some(
            (trace) =>
              trace.instance === "B" && ["thread/resume", "turn/start"].includes(trace.method),
          ),
        );
        assert.isFalse(
          traces.some(
            (trace) => trace.method === "synthetic/closed" && trace.processId === sourceProcess,
          ),
        );
        const detaches = (yield* outbox.listByThreadId(threadId)).filter(
          (effect) => effect.request.type === "provider-session.detach",
        );
        if (mode === "queued") {
          assert.lengthOf(detaches, 0);
          assert.isFalse(yield* Deferred.isDone(queuedDetach));
        } else {
          yield* outbox.awaitCompletion(detaches.map((effect) => effect.id));
          assert.isTrue(detaches.length > 0);
        }
        if (mode === "direct" || mode === "failover")
          assert.isTrue(
            detaches.some(
              (effect) =>
                effect.request.type === "provider-session.detach" &&
                effect.request.detail === "Provider account changed; continuing the native thread.",
            ),
          );
        if (mode === "pending") {
          const attempt = yield* Deferred.await(firstAttempt).pipe(Effect.timeout("45 seconds"));
          const pending = yield* Effect.flip(
            sessions.awaitThreadRetirement!({ threadId, instanceId: instanceId("B") }),
          );
          assert.isTrue(isWriterRetirementPending(pending));
          const current = Option.getOrThrow(yield* outbox.get(attempt.id));
          assert.equal(current.status, "running");
          assert.equal(current.attemptCount, 1);
          assert.isNull(current.lastError);
          const admission = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(admission.runs.at(-1)!.status, "starting");
          assert.isFalse(admission.turnItems.some((item) => item.type === "error"));
          assert.isFalse(
            (yield* readTraces()).some(
              (trace) => trace.instance === "B" && trace.method === "thread/resume",
            ),
          );
        }
        if (mode === "cancel-return") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("synthetic:cancel-B"),
            threadId,
          });
        }
        yield* fs.writeFileString(path.join(stateDir, `close-${nativeId}`), "SYNTHETIC_CLOSE\n");
        yield* sessions.awaitThreadRetirement!({ threadId, instanceId: instanceId("B") });
        if (mode === "queued") {
          const detached = yield* Deferred.await(queuedDetach).pipe(Effect.timeout("45 seconds"));
          assert.equal(detached.providerSessionId, sourceThread.providerSessionId);
          assert.equal(detached.threadId, threadId);
          assert.isTrue(detached.requireWriterRetirement);
          assert.equal(detached.detail, "Selection changed at normal run admission.");
        }
      }
      if (mode === "cancel-return") {
        yield* awaitProjection(
          threadId,
          after,
          (projection) => isIdle(projection),
          "cancelled B idle",
        );
        yield* select("A", "synthetic:return-A");
        yield* dispatch("SYNTHETIC_RETURN");
        const finished = yield* awaitProjection(
          threadId,
          after,
          (projection) =>
            projection.runs.some(
              (run) => run.userMessageId === "SYNTHETIC_RETURN" && run.status === "completed",
            ) && isIdle(projection),
          "cancelled transfer return to A",
        );
        assert.equal(finished.runs.at(-1)!.modelSelection.instanceId, instanceId("A"));
      } else {
        const finished = yield* awaitProjection(
          threadId,
          after,
          (projection) =>
            projection.runs.at(-1)!.modelSelection.instanceId === instanceId("B") &&
            projection.runs.at(-1)!.status === "completed" &&
            isIdle(projection),
          "target B completion",
        );
        if (mode === "queued")
          assert.isFalse(
            finished.providerSessions.some(
              (session) => session.id === sourceThread.providerSessionId,
            ),
          );
        assert.equal(
          finished.providerThreads.find((row) => row.id === finished.thread.activeProviderThreadId)!
            .nativeThreadRef!.nativeId,
          nativeId,
        );
        if (mode === "selection") {
          yield* select("A", "synthetic:return-A");
          yield* dispatch("SYNTHETIC_RETURN");
          yield* awaitProjection(
            threadId,
            after,
            (projection) =>
              projection.runs.some(
                (run) => run.userMessageId === "SYNTHETIC_RETURN" && run.status === "completed",
              ) && isIdle(projection),
            "selection return to A",
          );
        }
      }
      const traces = yield* readTraces();
      assert.lengthOf(
        traces.filter((trace) => trace.method === "thread/start"),
        1,
      );
      assert.isFalse(traces.some((trace) => trace.method === "synthetic/writer-refused"));
      for (const trace of traces.filter((trace) => trace.method === "thread/resume"))
        assert.equal(trace.nativeThreadId, nativeId);
      if (mode === "cancel-return")
        assert.isFalse(
          traces.some((trace) => trace.instance === "B" && trace.method === "thread/resume"),
        );
      else
        assert.isTrue(
          traces.some((trace) => trace.instance === "B" && trace.method === "thread/resume"),
        );
      if (mode === "selection" || mode === "cancel-return")
        assert.isTrue(
          traces.some(
            (trace) =>
              trace.instance === "A" &&
              trace.method === "thread/resume" &&
              trace.processId !== sourceProcess,
          ),
        );
      if (mode === "exclusive")
        assert.isTrue(
          traces.some(
            (trace) => trace.method === "synthetic/exit" && trace.processId === sourceProcess,
          ),
        );
      assert.isFalse(yield* fs.exists(path.join(homePath, "auth.json")));
    }).pipe(
      Effect.onError(() =>
        readTraces().pipe(
          Effect.flatMap((traces) =>
            Effect.logError("Synthetic peer request rejections", {
              rejections: traces.filter((trace) => trace.method === "synthetic/request-rejected"),
            }),
          ),
          Effect.orDie,
        ),
      ),
      Effect.provide(runtime),
      Effect.withLogger(startFailureLogger),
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
        NodeCryptoServices.layer,
        layerIdAllocatorWithRandom,
        ControlAdmission.layer,
        ProcessAttribution.layer,
      ),
    ),
    Effect.provideService(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  );

describe("Codex account transfer with synthetic producers and a shared writer registry", () => {
  it.live.each([
    "idle-before-transfer",
    "idle-during-transfer",
    "idle-after-fresh-context",
    "idle-after-rejected-unsubscribe",
  ] as const)("%s reuses exact idle retirement behind the writer fence", (mode) => scenario(mode));
  it.live("changes Codex speed on the original conversation and producer", () => scenario("speed"));
  it.live("switches accounts after the source runtime ended without a retirement receipt", () =>
    scenario("source-released"),
  );
  it.live("holds the thread while a turn outlives the launcher that started it", () =>
    scenario("launcher-outlived"),
  );
  it.live.each([
    "selection",
    "direct",
    "queued",
    "failover",
    "cancel-return",
    "exclusive",
    "foreign",
    "pending",
  ] as const)("%s preserves native identity behind exact writer release", (mode) => scenario(mode));
});
