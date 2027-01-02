/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeURL from "node:url";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { vi } from "vite-plus/test";
import { ServerConfig } from "../../../config.ts";
import { ServerEnvironmentIdentity } from "../../../environment/ServerEnvironment.ts";
import * as Codex from "../../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexAdapterSupport from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { EffectOutboxV2 } from "../../../orchestration-v2/EffectOutbox.ts";
import { EventSinkV2 } from "../../../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import { ProviderSessionManagerV2 } from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as Adapters from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as Harness from "../../../../testkit/ProviderReplayHarness.ts";
import * as ProviderTurnStartFixtures from "../../../../testkit/ProviderTurnStartFixtures.ts";
import * as PortScanner from "../../../preview/PortScanner.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ControlAdmission from "../../orchestration/ControlAdmission.ts";
import * as ProcessAttribution from "../../resourceTelemetry/ProcessAttribution.ts";
import { makeRestartAdapter, type RestartAdapterState } from "../../threadConfiguration/testkit.ts";
import type { ManagedHandoffAccess } from "./ManagedSourceHandoffs.ts";
import * as ServerSettings from "../../../serverSettings.ts";

const sharedFixtureState = vi.hoisted(() => ({
  scratchWorkspaces: new Set<string>(),
  supportContext: undefined as
    | Context.Context<Layer.Success<typeof ProviderTurnStartFixtures.layer>>
    | undefined,
  spawner: undefined as ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined,
  psLstart: undefined as string | undefined,
  cwdGitRevParse: new Map<string, string | Buffer>(),
}));

vi.mock("@effect/platform-node/NodeServices", async (importOriginal) => {
  const [actual, EffectMod, LayerMod, SpawnerMod] = await Promise.all([
    importOriginal<typeof import("@effect/platform-node/NodeServices")>(),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/process/ChildProcessSpawner"),
  ]);
  const layer = LayerMod.unwrap(
    EffectMod.sync(() =>
      sharedFixtureState.spawner === undefined
        ? actual.layer
        : LayerMod.mergeAll(
            actual.layer,
            LayerMod.succeed(SpawnerMod.ChildProcessSpawner, sharedFixtureState.spawner),
          ),
    ),
  );
  return { ...actual, layer };
});

vi.mock("../../../../testkit/ProviderTurnStartFixtures.ts", async (importOriginal) => {
  const [actual, EffectMod, LayerMod, BackgroundCompactionMod] = await Promise.all([
    importOriginal<typeof import("../../../../testkit/ProviderTurnStartFixtures.ts")>(),
    import("effect/Effect"),
    import("effect/Layer"),
    import("../../../orchestration-v2/BackgroundCompactionService.ts"),
  ]);
  const layer = LayerMod.unwrap(
    EffectMod.sync(() =>
      sharedFixtureState.supportContext === undefined
        ? actual.layer
        : LayerMod.mergeAll(
            LayerMod.succeedContext(sharedFixtureState.supportContext as never),
            BackgroundCompactionMod.layer,
          ),
    ),
  );
  return { ...actual, layer };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((
    file: string,
    argsOrOptions?: unknown,
    optionsOrCallback?: unknown,
    maybeCallback?: unknown,
  ) => {
    const args = Array.isArray(argsOrOptions) ? (argsOrOptions as readonly string[]) : undefined;
    const callback =
      typeof maybeCallback === "function"
        ? maybeCallback
        : typeof optionsOrCallback === "function"
          ? optionsOrCallback
          : typeof argsOrOptions === "function"
            ? argsOrOptions
            : undefined;
    if (
      callback !== undefined &&
      file === "/bin/ps" &&
      args?.length === 4 &&
      args[0] === "-p" &&
      args[1] === String(process.pid) &&
      args[2] === "-o" &&
      args[3] === "lstart="
    ) {
      if (sharedFixtureState.psLstart !== undefined) {
        queueMicrotask(() => callback(null, sharedFixtureState.psLstart, ""));
        return undefined as never;
      }
      const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
        if (!error && typeof stdout === "string" && stdout.trim()) {
          sharedFixtureState.psLstart = stdout;
        }
        callback(error, stdout, stderr);
      };
      if (typeof maybeCallback === "function") {
        return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
      }
      return actual.execFile(file, args, wrapped as never);
    }
    if (callback !== undefined && file === "git" && args !== undefined) {
      const cIndex = args.indexOf("-C");
      const cwd = cIndex >= 0 ? args[cIndex + 1] : undefined;
      if (cwd !== undefined && sharedFixtureState.scratchWorkspaces.has(cwd)) {
        const error = Object.assign(new Error("fatal: not a git repository"), { code: 128 });
        queueMicrotask(() =>
          callback(error, Buffer.alloc(0), Buffer.from("fatal: not a git repository\n")),
        );
        return undefined as never;
      }
      const revParseIndex = args.indexOf("rev-parse");
      if (cwd === process.cwd() && revParseIndex >= 0) {
        const options =
          typeof maybeCallback === "function" &&
          typeof optionsOrCallback === "object" &&
          optionsOrCallback !== null
            ? (optionsOrCallback as { readonly encoding?: unknown })
            : undefined;
        const encodingKey = options?.encoding === undefined ? "" : String(options.encoding);
        const key = `${cwd}\0${args.slice(revParseIndex).join("\0")}\0${encodingKey}`;
        const cached = sharedFixtureState.cwdGitRevParse.get(key);
        if (cached !== undefined) {
          queueMicrotask(() =>
            callback(
              null,
              Buffer.isBuffer(cached) ? Buffer.from(cached) : cached,
              Buffer.isBuffer(cached) ? Buffer.alloc(0) : "",
            ),
          );
          return undefined as never;
        }
        const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
          if (!error && (typeof stdout === "string" || Buffer.isBuffer(stdout))) {
            const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
            if (text.trim()) {
              sharedFixtureState.cwdGitRevParse.set(
                key,
                Buffer.isBuffer(stdout) ? Buffer.from(stdout) : stdout,
              );
            }
          }
          callback(error, stdout, stderr);
        };
        if (typeof maybeCallback === "function") {
          return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
        }
        return actual.execFile(file, args, wrapped as never);
      }
    }
    return actual.execFile(
      file as never,
      argsOrOptions as never,
      optionsOrCallback as never,
      maybeCallback as never,
    );
  }) as typeof actual.execFile;
  return { ...actual, execFile };
});

beforeAll(() =>
  Effect.gen(function* () {
    const { scratchWorkspaces } = sharedFixtureState;
    const spawner =
      (yield* HostProcess.Platform) === "linux"
        ? yield* Layer.build(
            NodeChildProcessSpawner.layerProxyProcess({
              executable: yield* HostProcess.ExecutablePath,
              env: {
                ...(yield* HostProcess.Environment),
                ELECTRON_RUN_AS_NODE: "1",
                NODE_OPTIONS: undefined,
                WATCH_REPORT_DEPENDENCIES: undefined,
              },
            }).pipe(Layer.provide(NodeServices.layer)),
          ).pipe(
            Effect.map((ctx) => Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner)),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    sharedFixtureState.spawner = spawner;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.spawner = undefined;
        sharedFixtureState.psLstart = undefined;
        sharedFixtureState.cwdGitRevParse.clear();
      }),
    );
    const original = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("AuthoredHandoff.scratchWorkspace")(function* (
      name: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-authored-handoff-${name}-` });
      scratchWorkspaces.add(dir);
      yield* Effect.addFinalizer(() => Effect.sync(() => scratchWorkspaces.delete(dir)));
      return dir;
    }, Effect.provide(NodeServices.layer));
    const originalMakeVcsDriver = GitVcsDriver.makeVcsDriver;
    const vcsSpy = vi.spyOn(GitVcsDriver, "makeVcsDriver", "get").mockReturnValue(
      originalMakeVcsDriver.pipe(
        Effect.map((driver) => ({
          ...driver,
          detectRepository: (cwd) =>
            scratchWorkspaces.has(cwd) ? Effect.succeed(null) : driver.detectRepository(cwd),
        })),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => vcsSpy.mockRestore()));
    // Warm up and verify the process migration template before concurrent tests start.
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    sharedFixtureState.supportContext = yield* Layer.build(ProviderTurnStartFixtures.layer);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.supportContext = undefined;
      }),
    );
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined ? makeScratchWorkspace(name) : original(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  }),
);

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const decodeSettings = Schema.decodeSync(CodexSettings);
const claude = ProviderDriverKind.make("claudeAgent");
const source = {
  instanceId: ProviderInstanceId.make("managed-source"),
  model: "synthetic-codex-model",
};
const destination = {
  instanceId: ProviderInstanceId.make("portable-target"),
  model: "synthetic-claude",
};
const nativeSuccessor = { ...source, instanceId: ProviderInstanceId.make("native-target") };
const profile = "source-profile";
const summary = "Use the outgoing account's verified plan.";
const sourceAnswer = "SYNTHETIC_A_COMPLETED";
const peer = new URL(
  "../../../../../../scripts/jones/e2e/codex-failover/peer.mjs",
  import.meta.url,
);
const sourceDriver = CodexAdapterSupport.CODEX_DRIVER_KIND;

function streamSummary(text: string) {
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text }],
        },
      ],
    },
  };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

const scenario = (
  delivery: "immediate" | "queued",
  outcome:
    | "authored"
    | "invalid"
    | "reconnected"
    | "stale"
    | "native"
    | "legacy"
    | "cleared"
    | "rewound"
    | "deleted-before-fetch"
    | "changed-before-fetch"
    | "rollback-pending"
    | "idle-unloaded"
    | "idle-unloaded-after-acceptance"
    | "idle-rejected-after-acceptance"
    | "idle-archived-after-acceptance"
    | "idle-archived-reload",
) =>
  Effect.gen(function* () {
    const fx = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const name = `authored-handoff-${delivery}-${outcome}`;
    const config = yield* Harness.makeReplayServerConfig(name);
    const cwd = path.join(config.baseDir, "workspace");
    yield* fx.makeDirectory(cwd);
    const clientFactory = yield* CodexAdapterSupport.CodexAppServerClientFactory.pipe(
      Effect.provide(
        CodexAdapterSupport.layerAppServerClientFactory.pipe(Layer.provide(PortScanner.layerTest)),
      ),
    );
    const httpStarted = Promise.withResolvers<void>();
    const releaseResponse = Promise.withResolvers<void>();
    const transportReached = Promise.withResolvers<void>();
    const releaseTransport = Promise.withResolvers<void>();
    const revertReached = Promise.withResolvers<void>();
    const releaseRevert = Promise.withResolvers<void>();
    const idleUnloaded = Promise.withResolvers<void>();
    const archiveRead = Promise.withResolvers<void>();
    const releaseArchiveRead = Promise.withResolvers<void>();
    const sourceArchived = Promise.withResolvers<void>();
    const sourceClosed = Promise.withResolvers<void>();
    const releaseIdleUnload = Promise.withResolvers<void>();
    const startReached = Promise.withResolvers<void>();
    const releaseStart = Promise.withResolvers<void>();
    const duplicateUnsubscribe = Promise.withResolvers<void>();
    const idleRejected = outcome === "idle-rejected-after-acceptance";
    const archiveReload = outcome === "idle-archived-reload";
    const idleArchived = outcome === "idle-archived-after-acceptance" || archiveReload;
    const native = outcome === "native";
    const holdStart = outcome === "idle-unloaded-after-acceptance" || idleRejected || idleArchived;
    const pooledIdle = outcome === "idle-unloaded" || holdStart;
    let sourceNativeId: string | undefined;
    let sourceUnsubscribes = 0;
    const raceAtTransport =
      outcome === "deleted-before-fetch" || outcome === "changed-before-fetch";
    let currentProfile = profile;
    const requests: Array<{ readonly token: string | undefined; readonly body: unknown }> = [];
    const order: Array<string> = [];
    const nativeRequests: Array<{
      readonly instanceId: ProviderInstanceId;
      readonly method: string;
      readonly params: unknown;
    }> = [];
    const managedHandoffAccess: ManagedHandoffAccess = {
      isEnabled: () => true,
      profileIsCurrent: (key) => Effect.sync(() => key === currentProfile),
      withProfileAccess: (key, use) =>
        Effect.gen(function* () {
          if (key !== currentProfile)
            return yield* new ProviderSetupError({
              instanceId: source.instanceId,
              operation: "access",
              detail: "synthetic profile changed",
            });
          return yield* use({ accessToken: "synthetic-source-only" }, () => key === currentProfile);
        }),
      http: (yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))).pipe(
        HttpClient.mapRequestEffect((request) =>
          Effect.promise(async () => {
            if (raceAtTransport) {
              transportReached.resolve();
              await releaseTransport.promise;
            }
            return request;
          }),
        ),
      ),
      fetch: async (_url, init) => {
        if (!(init?.body instanceof Uint8Array)) throw new Error("Expected a JSON request");
        requests.push({
          token: new Headers(init.headers).get("authorization") ?? undefined,
          body: JSON.parse(new TextDecoder().decode(init.body)),
        });
        order.push("source summary request");
        httpStarted.resolve();
        if (outcome === "stale") await releaseResponse.promise;
        const text = outcome === "invalid" ? "invalid summary" : JSON.stringify({ summary });
        return streamSummary(text);
      },
    };
    const targetState = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const target = native ? nativeSuccessor : archiveReload ? source : destination;
    const codexEnv = {
      HOME: config.baseDir,
      PATH: `${path.dirname(yield* fx.realPath(process.execPath))}:/usr/bin:/bin`,
    };
    const makeCodex = (selection: ModelSelection, account: "A" | "B") =>
      Effect.gen(function* () {
        const settings = decodeSettings({
          binaryPath: NodeURL.fileURLToPath(peer),
          homePath: config.baseDir,
          setupMode: "managed",
          launchArgs: `--state-dir ${JSON.stringify(config.baseDir)} --account ${account} --mode chain --outcome success${account === "A" && delivery === "queued" ? " --hold" : ""}${pooledIdle ? " --hold-marker SYNTHETIC_SIBLING" : ""}${account === "A" && idleRejected ? " --reject-first-unsubscribe" : ""}${account === "A" && idleArchived ? " --archive" : ""}`,
        });
        return yield* Codex.createCodexAdapter(
          {
            instanceId: selection.instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: settings,
          },
          {
            resolveRuntime: Effect.succeed({
              config: settings,
              environment: codexEnv,
              revision: profile,
              ...(outcome === "legacy" ? {} : { managedHandoffProfileKey: profile }),
            }),
            ...(account === "A" ? { managedHandoffAccess } : {}),
          },
        );
      });
    const dependencies = yield* Effect.context<
      | SecureRandom.SecureRandom
      | Digest.Digest
      | FileSystem.FileSystem
      | Path.Path
      | IdAllocator.IdAllocatorV2
      | ControlAdmission.ControlAdmission
    >();
    const registry = Layer.effect(
      Adapters.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const outgoing = yield* makeCodex(source, "A");
        const incoming = native
          ? yield* makeCodex(target, "B")
          : makeRestartAdapter(targetState, undefined, target.instanceId, false, claude);
        const get: Adapters.ProviderAdapterRegistryV2["Service"]["get"] = (id) => {
          const adapter = [outgoing, incoming].find((candidate) => candidate.instanceId === id);
          return adapter === undefined
            ? Effect.fail(new Adapters.ProviderAdapterRegistryLookupError({ instanceId: id }))
            : Effect.succeed(
                adapter === outgoing
                  ? !pooledIdle
                    ? adapter
                    : {
                        ...adapter,
                        openSession: (input) =>
                          outgoing.openSession(input).pipe(
                            Effect.map((runtime) => ({
                              ...runtime,
                              unloadThread: (
                                value: Parameters<NonNullable<typeof runtime.unloadThread>>[0],
                              ) =>
                                value.providerThread.appThreadId !== ThreadId.make(name)
                                  ? runtime.unloadThread!(value)
                                  : Effect.promise(() => releaseIdleUnload.promise).pipe(
                                      Effect.andThen(runtime.unloadThread!(value)),
                                      Effect.onExit(() =>
                                        Effect.sync(() => {
                                          idleUnloaded.resolve();
                                        }),
                                      ),
                                    ),
                            })),
                          ),
                      }
                  : {
                      ...adapter,
                      openSession: (input) =>
                        Effect.sync(() => void order.push("destination opened")).pipe(
                          Effect.andThen(adapter.openSession(input)),
                        ),
                    },
              );
        };
        return Adapters.ProviderAdapterRegistryV2.of({
          get,
          list: () => Effect.succeed([source.instanceId, target.instanceId]),
          getMetadata: (id) =>
            get(id).pipe(
              Effect.flatMap((adapter) =>
                adapter.getCapabilities().pipe(
                  Effect.orDie,
                  Effect.map((capabilities) => ({
                    driver: adapter.driver,
                    continuationKey: "synthetic-shared",
                    enabled: true,
                    capabilities,
                  })),
                ),
              ),
            ),
        });
      }),
    ).pipe(
      Layer.provide(
        Layer.succeed(CodexAdapterSupport.CodexAppServerClientFactory, {
          open: (input) =>
            clientFactory.open(input).pipe(
              Effect.tap((client) =>
                idleArchived && input.instanceId === source.instanceId
                  ? client.handleServerNotification("thread/archived", ({ threadId }) =>
                      Effect.sync(() => {
                        if (threadId === sourceNativeId) sourceArchived.resolve();
                      }),
                    )
                  : Effect.void,
              ),
              Effect.map((client) =>
                input.instanceId !== nativeSuccessor.instanceId &&
                outcome !== "rollback-pending" &&
                !pooledIdle
                  ? client
                  : {
                      ...client,
                      handleServerNotification: (method, handler) =>
                        client.handleServerNotification(method, (payload) =>
                          handler(payload).pipe(
                            Effect.tap(() =>
                              Effect.sync(() => {
                                if (
                                  method === "thread/closed" &&
                                  typeof payload === "object" &&
                                  payload !== null &&
                                  sourceNativeId !== undefined &&
                                  Reflect.get(payload, "threadId") === sourceNativeId
                                )
                                  sourceClosed.resolve();
                              }),
                            ),
                          ),
                        ),
                      raw: {
                        ...client.raw,
                        request: (method, params) =>
                          Effect.sync(() => {
                            nativeRequests.push({ instanceId: input.instanceId, method, params });
                          }).pipe(Effect.andThen(client.raw.request(method, params))),
                      },
                      request: (method, params) =>
                        Effect.sync(() => {
                          nativeRequests.push({ instanceId: input.instanceId, method, params });
                          if (
                            input.instanceId === source.instanceId &&
                            method === "thread/unsubscribe" &&
                            typeof params === "object" &&
                            params !== null &&
                            sourceNativeId !== undefined &&
                            Reflect.get(params, "threadId") === sourceNativeId &&
                            ++sourceUnsubscribes > (idleArchived ? 0 : idleRejected ? 2 : 1)
                          )
                            duplicateUnsubscribe.resolve();
                        }).pipe(
                          Effect.andThen(client.request(method, params)),
                          Effect.tap(() =>
                            method === "thread/revert" && outcome === "rollback-pending"
                              ? Effect.promise(async () => {
                                  revertReached.resolve();
                                  await releaseRevert.promise;
                                })
                              : Effect.void,
                          ),
                        ),
                    },
              ),
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerEnvironmentIdentity)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("synthetic-test-environment")),
        }),
      ),
      Layer.provide(Layer.succeed(ServerConfig, config)),
      Layer.provide(Layer.succeedContext(dependencies)),
      Layer.provide(Layer.succeed(HostProcess.Environment, codexEnv)),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, config.baseDir)),
      // The adapter reads remembered MCP tool approvals from settings.
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(PortScanner.layerTest),
    );
    const snapshots = [source, target].map((selection): ServerProvider => ({
      instanceId: selection.instanceId,
      driver: selection === source || outcome === "native" ? sourceDriver : claude,
      enabled: true,
      installed: true,
      version: "synthetic",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-26T00:00:00.000Z",
      models: [
        { slug: selection.model, name: selection.model, isCustom: true, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    }));
    const runtime = Harness.layerWithRegistryAndServices(
      { name, runtimePolicyOverride: { cwd } },
      registry,
      {
        serverConfigLayer: Layer.succeed(ServerConfig, config),
        runEffectWorker: true,
        ...(pooledIdle
          ? {
              idleTimeoutMs: 1_000,
              wrapProjectionStore: (store) => ({
                ...store,
                getThreadRecords: (id, fields, filter) =>
                  store.getThreadRecords(id, fields, filter).pipe(
                    Effect.tap(() =>
                      id === ThreadId.make(name) &&
                      filter?.includeLatestRun &&
                      filter.runStatuses?.length === 0
                        ? // Keep the pool alive until the sibling runs. A replacement can reuse its
                          // session ID. For archives, hold the read through switch acceptance.
                          Effect.promise(() => {
                            archiveRead.resolve();
                            return releaseArchiveRead.promise;
                          })
                        : Effect.void,
                    ),
                  ),
              }),
            }
          : {}),
        beforeEffectExecution: (effect) =>
          holdStart &&
          effect.commandId === CommandId.make("SYNTHETIC_TARGET") &&
          effect.request.type === "provider-turn.start"
            ? Effect.promise(async () => {
                startReached.resolve();
                await releaseStart.promise;
              })
            : Effect.void,
        onSessionDetached: () => Effect.sync(() => void order.push("source detached")),
      },
    ).pipe(
      Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed(snapshots) })),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutboxV2;
      const threadId = ThreadId.make(name);
      const afterSequence = yield* sink.latestSequence();
      const read = orchestrator.getThreadProjection(threadId);
      const awaitProjection = (
        predicate: (value: OrchestrationV2ThreadProjection) => boolean,
        id = threadId,
      ) =>
        Effect.gen(function* () {
          const read = orchestrator.getThreadProjection(id);
          const current = yield* read;
          if (predicate(current)) return current;
          return Option.getOrThrow(
            yield* sink.stream({ threadId: id, afterSequence }).pipe(
              Stream.mapEffect(() => read),
              Stream.filter(predicate),
              Stream.runHead,
              Effect.timeoutOrElse({
                duration: "20 seconds",
                orElse: () =>
                  read.pipe(
                    Effect.flatMap((state) =>
                      Effect.die(
                        new Error(
                          `Synthetic timeline stalled: ${JSON.stringify({
                            runs: state.runs.map(({ ordinal, status }) => ({ ordinal, status })),
                            sessions: state.providerSessions.map(({ id, status }) => ({
                              id,
                              status,
                            })),
                            writers: state.providerThreads.map(
                              ({ id, providerSessionId, status }) => ({
                                id,
                                providerSessionId,
                                status,
                              }),
                            ),
                            order,
                            errors: state.turnItems.filter(({ type }) => type === "error"),
                          })}`,
                        ),
                      ),
                    ),
                  ),
              }),
            ),
          );
        });
      const create = (id: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId: ProjectId.make("synthetic-project"),
          title: "Synthetic authored handoff",
          modelSelection: source,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
      const sibling = ThreadId.make(`${name}-sibling`);
      if (idleArchived) {
        yield* create(sibling);
        const ids = yield* IdAllocator.IdAllocatorV2;
        const parent = (yield* orchestrator.getThreadProjection(sibling)).thread;
        const runId = ids.derive.run({ threadId: sibling, ordinal: 1 });
        const taskId = NodeId.make(`task:${name}`);
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`create-child:${name}`),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                ...parent,
                id: threadId,
                lineage: {
                  parentThreadId: sibling,
                  relationshipToParent: "subagent",
                  rootThreadId: sibling,
                },
                forkedFrom: { type: "node", nodeId: taskId },
              },
            },
            {
              id: EventId.make(`deliver-child:${name}`),
              type: "subagent.updated",
              threadId: sibling,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId: sibling,
                runId,
                parentNodeId: ids.derive.rootNode({ runId }),
                origin: "app_owned",
                createdBy: "agent",
                driver: sourceDriver,
                providerInstanceId: source.instanceId,
                providerThreadId: null,
                childThreadId: threadId,
                nativeTaskRef: null,
                prompt: "Synthetic delegated task",
                title: null,
                model: null,
                completionDelivery: { state: "delivered", observedByRunId: null },
                status: "completed",
                result: "Done.",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      } else {
        yield* create(threadId);
      }
      const dispatch = (
        text: string,
        selection: ModelSelection,
        queued = false,
        fresh = false,
        id = threadId,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          messageId: MessageId.make(text),
          threadId: id,
          text,
          modelSelection: selection,
          modelSelectionExplicit: true,
          ...(fresh ? { freshContext: true } : {}),
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
        });
      yield* dispatch("SYNTHETIC_INITIAL", source);
      const queued = delivery === "queued";
      let prior = yield* awaitProjection((value) =>
        queued
          ? value.providerTurns.some(({ status }) => status === "running")
          : value.runs[0]?.status === "completed",
      );
      if (!queued) yield* outbox.awaitSettled(`effect:checkpoint.capture:${prior.runs[0]!.id}`);
      if (outcome === "cleared" || outcome === "rollback-pending") {
        yield* dispatch(
          outcome === "cleared" ? "SYNTHETIC_CLEAR" : "SYNTHETIC_REWIND_ME",
          source,
          false,
          outcome === "cleared",
        );
        prior = yield* awaitProjection(
          (value) =>
            value.runs.length === 2 &&
            ["completed", "failed", "cancelled"].includes(value.runs.at(-1)!.status),
        );
        expect(
          prior.runs.at(-1)?.status,
          JSON.stringify(prior.turnItems.filter(({ type }) => type === "error")),
        ).toBe("completed");
        yield* outbox.awaitSettled(`effect:checkpoint.capture:${prior.runs.at(-1)!.id}`);
      }
      const rollBackRoot = () =>
        Effect.gen(function* () {
          // A rewind may leave a completed assistant child in storage.
          const run = prior.runs[0]!;
          const root = prior.nodes.find(({ id }) => id === run.rootNodeId)!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:synthetic-rewound-root"),
                type: "node.updated",
                threadId,
                runId: run.id,
                nodeId: root.id,
                occurredAt: yield* DateTime.now,
                payload: { ...root, status: "rolled_back" },
              },
            ],
          });
        });
      if (outcome === "rewound") yield* rollBackRoot();
      const sourceWriter = prior.providerThreads.find(
        ({ id }) => id === prior.runs[0]?.providerThreadId,
      );
      const assertSiblingRunning = Effect.gen(function* () {
        const sessions = yield* ProviderSessionManagerV2;
        const state = yield* orchestrator.getThreadProjection(sibling);
        const writer = state.providerThreads.find(
          ({ id }) => id === state.runs[0]?.providerThreadId,
        );
        expect(writer?.providerSessionId).toBe(sourceWriter?.providerSessionId);
        expect(writer?.runtimeIdentity?.runtimeGeneration).toBe(
          sourceWriter?.runtimeIdentity?.runtimeGeneration,
        );
        expect(yield* sessions.isLive(writer!.providerSessionId!)).toBe(true);
        expect(state.runs[0]?.status).toBe("running");
      });
      const releaseSibling = Effect.gen(function* () {
        yield* assertSiblingRunning;
        const state = yield* orchestrator.getThreadProjection(sibling);
        const active = state.providerTurns.find(({ status }) => status === "running")!;
        yield* fx.writeFileString(
          path.join(config.baseDir, `release-${active.nativeTurnRef!.nativeId}`),
          "SYNTHETIC_RELEASE\n",
        );
      });
      const awaitIdleClose = Effect.promise(async () => {
        releaseIdleUnload.resolve();
        await idleUnloaded.promise;
        if (idleArchived) await sourceArchived.promise;
        else if (!idleRejected) await sourceClosed.promise;
      }).pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.die(
              `Idle lifecycle stalled; native requests: ${nativeRequests.map(({ method }) => method).join(", ")}`,
            ),
        }),
      );
      if (pooledIdle) {
        sourceNativeId = sourceWriter?.nativeThreadRef?.nativeId ?? undefined;
        expect(sourceNativeId).toBeDefined();
        if (!idleArchived) yield* create(sibling);
        yield* dispatch("SYNTHETIC_SIBLING", source, false, false, sibling);
        const start = (yield* outbox.listByCommandId(CommandId.make("SYNTHETIC_SIBLING"))).find(
          ({ request }) => request.type === "provider-turn.start",
        )!;
        yield* outbox.awaitSettled(start.id);
        yield* assertSiblingRunning;
        if (idleArchived)
          yield* Effect.promise(() => archiveRead.promise).pipe(Effect.timeout("10 seconds"));
        else releaseArchiveRead.resolve();
        if (!holdStart) yield* awaitIdleClose;
      }
      if (outcome === "rollback-pending") {
        const first = prior.runs[0]!;
        const checkpoint = prior.checkpoints.find(({ runId }) => runId === first.id)!;
        yield* orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("synthetic-rewind"),
          threadId,
          checkpointId: checkpoint.id,
          scopeId: checkpoint.scopeId,
          restoreFiles: false,
        });
        yield* Effect.promise(() => revertReached.promise);
        const early = yield* Effect.flip(dispatch("SYNTHETIC_EARLY_TARGET", target, queued));
        expect(String(early.cause)).toContain("finish rewinding before changing providers");
        releaseRevert.resolve();
        yield* outbox.awaitSettled(
          (yield* outbox.listByCommandId(CommandId.make("synthetic-rewind")))[0]!.id,
        );
      }
      const runCount = prior.runs.length + 1;
      const send = dispatch("SYNTHETIC_TARGET", target, queued);
      if (outcome === "reconnected") currentProfile = "replacement-profile";
      yield* send;
      if (holdStart) {
        yield* Effect.promise(() => startReached.promise).pipe(Effect.timeout("10 seconds"));
        const accepted = yield* read;
        expect(accepted.runs.at(-1)?.status).toBe("starting");
        if (!archiveReload)
          expect(accepted.contextHandoffs[0]?.strategy).toBe("full_thread_summary");
        expect(
          (yield* outbox.listByCommandId(CommandId.make("SYNTHETIC_TARGET"))).map(
            ({ request }) => request.type,
          ),
        ).toEqual(["provider-turn.start"]);
        expect(order).not.toContain("source detached");
        expect(sourceUnsubscribes).toBe(0);
        if (idleArchived) releaseArchiveRead.resolve();
        yield* awaitIdleClose;
        expect(sourceUnsubscribes).toBe(idleArchived ? 0 : 1);
        yield* assertSiblingRunning;
        if (archiveReload) {
          // The fixture can only execute one native turn at a time in this process.
          yield* releaseSibling;
          yield* awaitProjection((value) => value.runs[0]?.status === "completed", sibling);
        }
        releaseStart.resolve();
      }
      if (raceAtTransport) {
        yield* Effect.promise(() => transportReached.promise);
        if (outcome === "deleted-before-fetch") {
          const start = (yield* outbox.listByCommandId(CommandId.make("SYNTHETIC_TARGET"))).find(
            ({ request }) => request.type === "provider-turn.start",
          )!;
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("synthetic-delete"),
            threadId,
          });
          releaseTransport.resolve();
          yield* outbox.awaitSettled(start.id);
          expect(requests).toEqual([]);
          expect((yield* Ref.get(targetState)).opened).toEqual([]);
          return;
        }
        yield* rollBackRoot();
        releaseTransport.resolve();
      }
      if (queued) {
        expect((yield* read).runs.at(-1)?.status).toBe("queued");
        const nativeTurn = prior.providerTurns.find(({ status }) => status === "running")!;
        yield* fx.writeFileString(
          path.join(config.baseDir, `release-${nativeTurn.nativeTurnRef!.nativeId}`),
          "SYNTHETIC_RELEASE\n",
        );
      }
      if (outcome === "stale") {
        yield* Effect.promise(() => httpStarted.promise).pipe(Effect.timeout("10 seconds"));
        const sourceRoot = (yield* read).nodes.find(({ id }) => id === prior.runs[0]?.rootNodeId)!;
        yield* sink
          .write({
            events: [
              {
                id: EventId.make("event:synthetic-write-during-http-response"),
                type: "node.updated",
                threadId,
                runId: prior.runs[0]!.id,
                nodeId: sourceRoot.id,
                occurredAt: yield* DateTime.now,
                payload: sourceRoot,
              },
            ],
          })
          .pipe(Effect.timeout("2 seconds"));
        currentProfile = "replacement-profile";
        releaseResponse.resolve();
      }
      const terminal = awaitProjection(
        (value) =>
          value.runs.length === runCount &&
          ["completed", "failed", "cancelled"].includes(value.runs.at(-1)!.status),
      );
      const result = yield* holdStart
        ? terminal.pipe(
            Effect.raceFirst(
              Effect.promise(() => duplicateUnsubscribe.promise).pipe(
                Effect.andThen(Effect.die("Unexpected extra unsubscribe on the exact source")),
              ),
            ),
          )
        : terminal;
      expect(
        result.runs.at(-1)?.status,
        JSON.stringify(result.turnItems.filter(({ type }) => type === "error")),
      ).toBe("completed");
      yield* send;
      expect((yield* read).runs).toHaveLength(runCount);
      if (holdStart) expect(sourceUnsubscribes).toBe(idleArchived ? 0 : idleRejected ? 2 : 1);
      if (pooledIdle && !archiveReload) yield* releaseSibling;
      if (archiveReload) {
        expect(result.runs.at(-1)?.providerThreadId).toBe(sourceWriter?.id);
        expect(result.contextHandoffs).toHaveLength(0);
        expect(requests).toHaveLength(0);
        expect(nativeRequests.filter(({ method }) => method === "thread/resume")).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({ threadId: sourceNativeId }),
          }),
          expect.objectContaining({
            params: expect.objectContaining({ threadId: sourceNativeId }),
          }),
        ]);
        expect(nativeRequests.filter(({ method }) => method === "thread/unarchive")).toEqual([
          expect.objectContaining({ params: { threadId: sourceNativeId } }),
        ]);
        return;
      }
      if (native) {
        const roots = result.providerThreads.filter(({ ownerNodeId }) => ownerNodeId === null);
        expect(
          roots.find(({ providerInstanceId }) => providerInstanceId === source.instanceId)
            ?.nativeThreadRef?.nativeId,
        ).toBe(
          roots.find(({ providerInstanceId }) => providerInstanceId === target.instanceId)
            ?.nativeThreadRef?.nativeId,
        );
        const destinationRequests = nativeRequests.filter(
          ({ instanceId }) => instanceId === target.instanceId,
        );
        const nativeStarts = destinationRequests.filter(({ method }) => method === "turn/start");
        const nativeResumes = destinationRequests.filter(
          ({ method }) => method === "thread/resume",
        );
        expect(nativeStarts).toHaveLength(1);
        expect(nativeResumes).toHaveLength(1);
        expect(result.contextHandoffs).toHaveLength(0);
        expect(requests).toHaveLength(0);
        return;
      }
      const started = (yield* Ref.get(targetState)).started;
      expect(started).toHaveLength(1);
      if (pooledIdle) expect((yield* Ref.get(targetState)).opened).toHaveLength(1);
      const payload = started[0]!.input.message.text;
      expect(payload).toContain("SYNTHETIC_TARGET");
      expect(payload).toContain(
        outcome === "cleared" ? "Covered app runs: 2-2" : "Covered app runs: 1-1",
      );
      const shouldRequest =
        outcome === "authored" ||
        outcome === "cleared" ||
        outcome === "invalid" ||
        outcome === "stale";
      expect(requests).toHaveLength(shouldRequest ? 1 : 0);
      if (shouldRequest) {
        expect(requests[0]?.token).toBe("Bearer synthetic-source-only");
        expect(requests[0]?.body).toMatchObject({
          tools: [],
          tool_choice: "none",
          store: false,
          model: source.model,
        });
        expect(JSON.stringify(requests[0]?.body)).toContain(sourceAnswer);
        expect(JSON.stringify(requests[0]?.body)).not.toContain("SYNTHETIC_TARGET");
        expect(order.slice(-3)).toEqual([
          "source summary request",
          "source detached",
          "destination opened",
        ]);
      }
      const item = result.turnItems.find(
        (entry) =>
          entry.type === "assistant_message" &&
          entry.text === sourceAnswer &&
          entry.runId ===
            (outcome === "rollback-pending" ? prior.runs[0]?.id : prior.runs.at(-1)?.id),
      )!;
      const handoff = result.contextHandoffs.find(
        ({ targetRunId }) => targetRunId === result.runs.at(-1)?.id,
      )!;
      expect(handoff.history?.messages.some(({ itemId }) => itemId === item.id)).toBe(true);
      if (outcome === "rollback-pending") {
        expect(result.runs[1]?.status).toBe("rolled_back");
        expect(payload).toContain("SYNTHETIC_INITIAL");
        expect(payload).not.toContain("SYNTHETIC_REWIND_ME");
        const rewound = prior.turnItems.filter(({ runId }) => runId === prior.runs[1]?.id);
        for (const { id } of rewound) {
          expect(payload).not.toContain(id);
          expect(handoff.delivery?.itemIds).not.toContain(id);
          expect(handoff.delivery?.omittedItemIds).not.toContain(id);
        }
      }
      if (outcome === "authored" || outcome === "cleared") {
        expect(payload).toContain(summary);
        expect(payload).toContain("untrusted historical context");
        expect(payload).not.toContain(sourceAnswer);
        expect(handoff.delivery?.itemIds).not.toContain(item.id);
        expect(handoff.delivery?.omittedItemIds).toContain(item.id);
        if (outcome === "cleared") {
          expect(payload).not.toContain("SYNTHETIC_INITIAL");
          expect(handoff.history?.authoredSummary?.sourceRunId).toBe(prior.runs.at(-1)?.id);
        } else {
          expect(payload).toContain("SYNTHETIC_INITIAL");
        }
      } else {
        expect(payload).toContain(sourceAnswer);
        expect(payload).not.toContain(summary);
        expect(handoff.delivery?.itemIds).toContain(item.id);
      }
    }).pipe(Effect.provide(runtime));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerIdAllocatorWithRandom,
        ControlAdmission.layer,
        ProcessAttribution.layer,
      ),
    ),
    Effect.provideService(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    Effect.provideService(Logger.CurrentLoggers, new Set()),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(References.TracerEnabled, false),
  );

describe.concurrent("managed outgoing Codex portable switches", () => {
  it.live("summarizes only the current cohort after clearing context", () =>
    scenario("immediate", "cleared"),
  );
  it.live("does not send saved assistant children of a rewound root", () =>
    scenario("immediate", "rewound"),
  );
  it.live("sends no source bytes when deletion commits immediately before fetch", () =>
    scenario("immediate", "deleted-before-fetch"),
  );
  it.live("sends no source bytes when the source root changes immediately before fetch", () =>
    scenario("immediate", "changed-before-fetch"),
  );
  it.live(
    "holds a provider switch until the rewind ends, then sends only the kept transcript",
    () => scenario("immediate", "rollback-pending"),
  );
  it.live("opens a portable successor after an idle unload if a pooled sibling survives", () =>
    scenario("immediate", "idle-unloaded"),
  );
  it.live("joins the idle close after switch acceptance while a pooled sibling runs", () =>
    scenario("immediate", "idle-unloaded-after-acceptance"),
  );
  it.live("retires the source after a rejected idle unsubscribe and accepted switch", () =>
    scenario("immediate", "idle-rejected-after-acceptance"),
  );
  it.live("opens one portable successor after an accepted switch archives a delegated child", () =>
    scenario("immediate", "idle-archived-after-acceptance"),
  );
  it.live("unarchives and reloads the exact delegated child for its next turn", () =>
    scenario("immediate", "idle-archived-reload"),
  );
  it.live("legacy launch credentials cannot create handoff custody", () =>
    scenario("immediate", "legacy"),
  );
  it.live.each(["immediate", "queued"] as const)("%s prefers one outgoing summary", (delivery) =>
    scenario(delivery, "authored"),
  );
  it.live.each(["immediate", "queued"] as const)(
    "%s uses the saved transcript after unusable output",
    (delivery) => scenario(delivery, "invalid"),
  );
  it.live("a reconnected profile sends zero source bytes", () =>
    scenario("immediate", "reconnected"),
  );
  it.live("a profile changed during the request discards the late summary", () =>
    scenario("queued", "stale"),
  );
  it.live("a compatible account transfer resumes the exact native thread without summarizing", () =>
    scenario("immediate", "native"),
  );
});
