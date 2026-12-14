// Jones coverage from the Jones version of orchestration-v2/Adapters/AcpAdapterV2.test.ts. Upstream moved that
// suite to AdapterHarness in 597f909ce78f; the cases here assert Jones behavior on the legacy
// session-runtime harness.
/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases ported from a legacy suite upstream
   rewrote; migrate them to AdapterHarness before adding cases. */
import {
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
  makeAcpRegistryAdapterV2,
} from "@t3tools/provider-acp-registry/testing";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
// oxlint-disable effecttsgo/node-builtin-import -- one case serves a real node:http endpoint; fixture paths are joined inline
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DocumentText from "../../provider/DocumentText.ts";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFS from "node:fs";
import { AgentScope } from "@t3tools/shared/AgentScope";

const _DROID_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "factory-droid" });
const CLAUDE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "claude-acp" });
const _DEVIN_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "devin" });
const _OMP_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/omp",
  commandArgs: ["acp"],
});
const _DROID_LOCAL_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/opt/droid/bin/droid",
});
const _OPENCODE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/opencode",
  commandArgs: ["acp"],
});

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
// Node spends ~0.5s loading the agent scripts' TypeScript module graph on every spawn;
// a bundle built once per file starts in ~0.15s. Tests still talk to a real subprocess.
const bundledAgents = Deferred.makeUnsafe<{
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}>();
const bundledMockAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.mock),
);
const _bundledReplayAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.replay),
);
const bundleAgents = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-agents-" });
  const input = {
    mock: yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
    replay: yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    ),
  };
  const { build } = yield* Effect.promise(() => import("vite-plus"));
  yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: "silent",
      root: path.dirname(input.mock),
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir,
        rollupOptions: { input, output: { format: "es", entryFileNames: "[name].mjs" } },
      },
    }),
  );
  yield* Deferred.succeed(bundledAgents, {
    mock: path.join(outDir, "mock.mjs"),
    replay: path.join(outDir, "replay.mjs"),
    compileCache: path.join(outDir, "compile-cache"),
  });
}).pipe(Effect.provide(NodeServices.layer));

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const waitForPublishedProcessIds = (path: string, count: number) =>
  Effect.callback<ReadonlyArray<number>>((resume) => {
    // Subscribe before reading so publication between startup and subscription
    // cannot be missed. Watch the directory to cover both writes and renames.
    const read = () => {
      try {
        const ids = NodeFS.readFileSync(path, "utf8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number);
        if (ids.length === count && ids.every((pid) => Number.isSafeInteger(pid) && pid > 1)) {
          finish(Effect.succeed(ids));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") finish(Effect.die(error));
      }
    };
    const watcher = NodeFS.watch(NodePath.dirname(path), (_event, filename) => {
      if (filename === null || filename.toString() === NodePath.basename(path)) read();
    });
    const close = () => {
      watcher.removeAllListeners();
      watcher.close();
    };
    const finish: typeof resume = (result) => {
      close();
      resume(result);
    };
    watcher.on("error", (error) => finish(Effect.die(error)));
    read();
    return Effect.sync(close);
  }).pipe(Effect.timeoutOption("2 seconds"));

function linuxProcessStart(pid: number): string | undefined {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    return commandEnd < 0
      ? undefined
      : stat
          .slice(commandEnd + 2)
          .trim()
          .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

function cleanupPublishedDetachedFixture(path: string): void {
  let published: Array<number>;
  try {
    published = NodeFS.readFileSync(path, "utf8")
      .trim()
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  } catch {
    return;
  }
  const roots = published.filter((pid) => {
    try {
      return NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path);
    } catch {
      return false;
    }
  });
  const owned = new Map<number, string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const pid = pending.shift();
    if (pid === undefined || owned.has(pid)) continue;
    const start = linuxProcessStart(pid);
    if (start === undefined) continue;
    owned.set(pid, start);
    try {
      pending.push(
        ...NodeFS.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number),
      );
    } catch {}
  }
  for (const [pid, start] of [...owned.entries()].toReversed()) {
    if (linuxProcessStart(pid) !== start) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  // Also opts into replay-idle readiness, which runtimes leave off by default.
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly linuxCgroupController?: AcpSessionRuntime.AcpSessionRuntimeOptions["linuxCgroupController"];
  readonly posixProcessTreeController?: AcpSessionRuntime.AcpSessionRuntimeOptions["posixProcessTreeController"];
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapTermination?: (
    onTermination: AcpAdapterV2RuntimeInput["onTermination"],
  ) => AcpAdapterV2RuntimeInput["onTermination"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterV2Flavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.acceptsUnadvertisedHttpMcp === undefined
            ? {}
            : { acceptsUnadvertisedHttpMcp: input.acceptsUnadvertisedHttpMcp }),
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.sessionLoadReplayIdleGap === undefined
            ? {}
            : {
                sessionLoadReplayIdleGap: input.sessionLoadReplayIdleGap,
                sessionLoadReplayIdleReadiness: true,
              }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          ...(input.linuxCgroupController === undefined
            ? {}
            : { linuxCgroupController: input.linuxCgroupController }),
          ...(input.posixProcessTreeController === undefined
            ? {}
            : { posixProcessTreeController: input.posixProcessTreeController }),
          ...(input.windowsProcessTreeTerminator === undefined
            ? {}
            : { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }),
          protocolLogging,
          onTermination:
            input.wrapTermination?.(runtimeInput.onTermination) ?? runtimeInput.onTermination,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              T3_ACP_SESSION_LIFECYCLE: "1",
              NODE_COMPILE_CACHE: (yield* Deferred.await(bundledAgents)).compileCache,
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const makePromptInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (runtimeOrdinal: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly watchPromptOutcome?: AcpAdapterV2Flavor["watchPromptOutcome"];
  readonly readPromptBackgroundActivity?: AcpAdapterV2Flavor["readPromptBackgroundActivity"];
  /** Ends replies with `usage_update` and verifies a silent prompt this long after one. */
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  readonly wrapPrompt?: (
    prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly wrapTermination?: Parameters<typeof makeMockRuntime>[0]["wrapTermination"];
  readonly wrapRuntime?: Parameters<typeof makeMockRuntime>[0]["wrapRuntime"];
  readonly runtimeLifecycle?: ProviderAdapter.ProviderRuntimeLifecycle;
  readonly cancelled?: Deferred.Deferred<void>;
  readonly followAgentWorkState?: boolean;
  readonly sessionScope?: Scope.Scope;
  /** `null` leaves the flavor's own timeout unset, so it takes the shared default. */
  readonly promptInactivityTimeout?: Duration.Input | null;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const instanceId = ProviderInstanceId.make("acp-prompt-inactivity");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      ...(input.promptInactivityTimeout === null
        ? {}
        : { promptInactivityTimeout: input.promptInactivityTimeout ?? "15 minutes" }),
      ...(input.watchPromptOutcome === undefined
        ? {}
        : { watchPromptOutcome: input.watchPromptOutcome }),
      ...(input.readPromptBackgroundActivity === undefined
        ? {}
        : { readPromptBackgroundActivity: input.readPromptBackgroundActivity }),
      ...(input.unsettledReplyVerifyGrace === undefined
        ? {}
        : {
            replyEndsWithUsageUpdate: true,
            unsettledReplyVerifyGrace: input.unsettledReplyVerifyGrace,
          }),
      ...(input.followAgentWorkState === true ? { followAgentWorkState: true } : {}),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        environment: input.environment,
        ...(input.wrapTermination === undefined ? {} : { wrapTermination: input.wrapTermination }),
        wrapRuntime: (native, ordinal) => {
          const runtime = input.wrapRuntime?.(native, ordinal) ?? native;
          natives.push(runtime);
          return {
            ...runtime,
            prompt: input.wrapPrompt?.(runtime.prompt) ?? runtime.prompt,
            cancel:
              input.cancelled === undefined
                ? runtime.cancel
                : Deferred.succeed(input.cancelled, undefined).pipe(Effect.andThen(runtime.cancel)),
          };
        },
      }),
    },
    selfInvocation: yield* resolveSelfInvocation(),
    ...(input.followAgentWorkState === true
      ? { continuationRequests: { offer: () => Effect.void } }
      : {}),
    testHooks: {
      onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
    },
  });
  const threadId = ThreadId.make("thread-acp-prompt-inactivity");
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const opened = adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-inactivity"),
    ...(input.runtimeLifecycle === undefined ? {} : { runtimeLifecycle: input.runtimeLifecycle }),
    modelSelection,
    runtimePolicy,
  });
  const runtime = yield* input.sessionScope === undefined
    ? opened
    : opened.pipe(Effect.provideService(Scope.Scope, input.sessionScope));
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = (ordinal: number, revalidateStartAdmission?: Effect.Effect<void>) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        runtime.startTurn({
          ...makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          ...(revalidateStartAdmission === undefined ? {} : { revalidateStartAdmission }),
        }),
      ),
    );
  return {
    runtime,
    natives,
    inactivityChecks,
    providerThread,
    startTurn,
    /** A forced new thread reuses its own live process, so only another thread spawns a replacement. */
    replace: (replacementThreadId: ThreadId = threadId) =>
      runtime.ensureThread({
        threadId: replacementThreadId,
        modelSelection,
        runtimePolicy,
        forceNewNativeThread: true,
      }),
    /** A turn still running makes the next start fail, without waiting on time. */
    nextTurnRejected: (ordinal: number) =>
      startTurn(ordinal).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            isProviderAdapterProtocolError(error.cause) &&
            error.cause.reason === "previous_turn_active",
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      natives.at(-1)!.request("_test/emit-update", notification),
    terminals: (count: number) =>
      runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) =>
          Array.from(events, (event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
      ),
  };
});

function rawProtocolMethod(event: EffectAcpProtocol.AcpProtocolLogEvent): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

function rawProtocolPromptTextBlocks(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): Array<{ type: "text"; text: string }> {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
      ? [{ type: "text" as const, text: Reflect.get(block, "text") as string }]
      : [],
  );
}

const _pollProtocolMethods = (events: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>) =>
  Effect.gen(function* () {
    const methods: string[] = [];
    let polled = 0;
    let event = yield* Queue.poll(events);
    while (Option.isSome(event) && polled < 256) {
      polled += 1;
      const method = rawProtocolMethod(event.value);
      if (method !== undefined) methods.push(method);
      event = yield* Queue.poll(events);
    }
    return methods;
  });

const _makeInstructionCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
  prepareAttachments = false,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* bundledMockAgentPath;
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  const instanceId = ProviderInstanceId.make("acp-test-instruction-compaction");
  const threadId = ThreadId.make("thread-acp-instruction-compaction");
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-acp-instruction-compaction"),
    threadId,
    providerSessionId: "mcp-session-acp-instruction-compaction",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer instruction-compaction-token",
    browserToolsAvailable: true,
    capabilities: new Set(["preview"]),
  });
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
  let copilotSessionEvent:
    | ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
    | undefined;
  let duringNextPreparation: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextPromptStopReason: "cancelled" | "refusal" | "error" | undefined;
  let duringNextPrompt: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let afterNextPromptCallback: Effect.Effect<void> = Effect.void;
  let native: Runtime | undefined;
  const prepare = Effect.suspend(() => {
    const during = duringNextPreparation;
    duringNextPreparation = Effect.void;
    return during.pipe(Effect.orDie);
  });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      supportsCompaction: true,
      rewriteUserText: (text) =>
        prepareAttachments ? Effect.succeed(text) : prepare.pipe(Effect.as(text)),
      ...(prepareAttachments
        ? {
            buildAttachmentPrompt: () => prepare.pipe(Effect.as([])),
          }
        : {}),
      registerExtensions: makeCopilotSubagentRouting().registerExtensions,
      // Routes updates tagged with a Devin subagent context to that child session.
      normalizeSessionUpdate: normalizeDevinSessionUpdate,
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
        wrapRuntime: (runtime) => ({
          ...runtime,
          // The captured handlers deliver frames between turns, while no prompt is in flight.
          handleSessionUpdate: (next) =>
            Effect.sync(() => {
              sessionUpdate = next;
              native = runtime;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
          handleExtNotification: (method, payload, next) =>
            Effect.sync(() => {
              if (method === "github.com/copilot/sessionEvent") {
                copilotSessionEvent = next as typeof copilotSessionEvent;
              }
            }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, next))),
          // Make compaction during prompt completion deterministic at the adapter boundary.
          prompt: (payload, options) =>
            runtime.prompt(payload, options).pipe(
              Effect.tap(() => runtime.drainEvents),
              Effect.tap(() => {
                const during = duringNextPrompt;
                duringNextPrompt = Effect.void;
                return during;
              }),
              // Grok's local cancel reports `cancelled` even when the agent never saw the prompt.
              Effect.map((result) => {
                if (nextPromptStopReason === undefined) return result;
                const stopReason = nextPromptStopReason;
                nextPromptStopReason = undefined;
                return { ...result, stopReason };
              }),
            ),
        }),
      }),
    },
    selfInvocation,
    testHooks: {
      afterPromptCallback: () => {
        const after = afterNextPromptCallback;
        afterNextPromptCallback = Effect.void;
        return after;
      },
    },
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  let ordinal = 0;
  const sessionId = "mock-session-1";
  let lastTurnEvents: ReadonlyArray<Stream.Success<typeof runtime.events>> = [];
  return {
    lastTurnEvents: () => lastTurnEvents,
    runTurn: Effect.fnUntraced(function* (messageText: string, expectedStatus = "completed") {
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: ++ordinal,
          messageText,
        }),
      );
      lastTurnEvents = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const terminal = lastTurnEvents.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.status : undefined,
        expectedStatus,
      );
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    }),
    idleSessionUpdate: Effect.fnUntraced(function* (update: EffectAcpSchema.SessionUpdate) {
      assert.isDefined(sessionUpdate);
      yield* sessionUpdate({ sessionId, update });
    }),
    reportNextPromptStopped: (stopReason: "cancelled" | "refusal" | "error") =>
      Effect.sync(() => {
        nextPromptStopReason = stopReason;
      }),
    exitAgentAfterNextPrompt: Effect.sync(() => {
      afterNextPromptCallback = Effect.suspend(() => {
        assert.isDefined(native);
        return native.notify("_test/exit", {});
      }).pipe(Effect.orDie);
    }),
    sessionUpdateDuringNextPrompt: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPrompt = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    sessionUpdateDuringNextPreparation: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPreparation = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    idleCopilotSessionEvent: Effect.fnUntraced(function* (event: {
      readonly type: string;
      readonly agentId?: string;
      readonly data: Record<string, unknown>;
    }) {
      assert.isDefined(copilotSessionEvent);
      yield* copilotSessionEvent({ sessionId, ...event });
    }),
  };
});

function _assertReinjectedInstructions(
  blocks: Array<{ type: "text"; text: string }>,
  request: string,
) {
  const text = blocks[0]?.text ?? "";
  assert.include(text, "Jones Code interaction mode: Default");
  assert.include(text, "## Jones Code collaborative browser");
  assert.include(text, "Jones Code orchestration");
  assert.include(text, `<user_request>\n${request}\n</user_request>`);
  assert.include(blocks[1]?.text ?? "", "<runtime_info>");
}

const _makeAdvertisedCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  // Resolves after the adapter records what the agent advertised, so the refusal is deterministic.
  const commandsPublished = yield* Deferred.make<void>();
  const instanceId = ProviderInstanceId.make("acp-test-advertised-compaction");
  const threadId = ThreadId.make("thread-acp-advertised-compaction");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      compactViaAdvertisedCommand: true,
      onAvailableCommandsUpdate: () => Deferred.succeed(commandsPublished, undefined),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
      }),
    },
    selfInvocation,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-advertised-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  yield* Deferred.await(commandsPublished);
  const now = yield* DateTime.now;
  let ordinal = 0;
  const nextPromptTexts = () =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    });
  return {
    runtime,
    compact: (otherSession = false) =>
      Effect.gen(function* () {
        const compactThread = runtime.compactThread;
        assert.isDefined(compactThread, "compactThread must be wired for compactCommand");
        return yield* Effect.exit(
          compactThread!(
            makeTurnInput({
              threadId,
              providerThread: otherSession
                ? {
                    ...providerThread,
                    nativeThreadRef: {
                      driver: ACP_TEST_DRIVER,
                      nativeId: "other-session",
                      strength: "strong",
                    },
                  }
                : { ...providerThread, contextUsage: { usedTokens: 1234 } },
              instanceId,
              runtimePolicy,
              now,
              ordinal: ++ordinal,
              messageText: "Compact the conversation.",
            }),
          ),
        );
      }),
    nextPromptTexts,
  };
});

const _runFormElicitation = (input: {
  readonly name: string;
  readonly requestedSchema: unknown;
  readonly answer: (
    questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  ) => ProviderUserInputAnswers | undefined;
}) =>
  Effect.gen(function* () {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* bundledMockAgentPath;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-acp-form-elicitation-",
    });
    const responseLog = path.join(directory, "responses.jsonl");
    const instanceId = ProviderInstanceId.make(`acp-test-form-${input.name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: {
            T3_ACP_EMIT_ELICITATION: "1",
            T3_ACP_ELICITATION_SCHEMA: JSON.stringify(input.requestedSchema),
            T3_ACP_ELICITATION_RESPONSE_LOG_PATH: responseLog,
          },
        }),
      },
      selfInvocation: yield* resolveSelfInvocation(),
    });
    const threadId = ThreadId.make(`thread-acp-form-${input.name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-form-${input.name}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
      }),
    );
    const first = Option.getOrThrow(
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
        ),
        Stream.runHead,
      ),
    );
    let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
    if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
      questions = first.turnItem.questions;
      const answers = input.answer(questions);
      yield* runtime.respondToRuntimeRequest({
        requestId: first.turnItem.requestId,
        ...(answers === undefined ? {} : { answers }),
      });
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
    }
    const responses = (yield* fileSystem.readFileString(responseLog))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
    assert.lengthOf(responses, 1);
    return { questions, response: responses[0] };
  });

/** Submits like the web and mobile clients: an option's `value`, else its label. */
const _optionValues = (question: OrchestrationV2UserInputQuestion | undefined) =>
  question?.options.map((option) => option.value ?? option.label);

describe("AcpAdapterV2", () => {
  beforeAll(() => bundleAgents);

  it.live("keeps an ACP wake unconfirmed after its injection deadline", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-wake-steer");
      const threadId = ThreadId.make("thread-acp-wake-steer");
      const finishPrompt = yield* Deferred.make<void>();
      let notify: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steering: {
            send: () => Effect.succeed("steer-1"),
            injectedSteerId: ({ update }) =>
              update.sessionUpdate === "session_info_update"
                ? (update.title ?? undefined)
                : undefined,
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  notify = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Deferred.await(finishPrompt).pipe(Effect.as({ stopReason: "end_turn" as const })),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-wake-steer"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const input = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      });
      const running = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(input);
      const event = Option.getOrThrow(yield* Fiber.join(running));
      if (event.type !== "provider_turn.updated") return assert.fail("expected a running turn");
      const outcomes: Array<readonly [string, string]> = [];
      const result = yield* runtime.steerTurn({
        threadId,
        runId: input.runId,
        providerThread,
        providerTurnId: event.providerTurn.id,
        message: { ...input.message, messageId: MessageId.make("delegated-wake") },
        onNativeSteerOutcome: (outcome, id) => Effect.sync(() => void outcomes.push([outcome, id])),
      });
      assert.equal(result, "awaiting_native_delivery");
      assert.deepEqual(outcomes, []);
      yield* notify!({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "session_info_update", title: "steer-other" },
      });
      assert.deepEqual(outcomes, []);
      for (const _ of [1, 2])
        yield* notify!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "session_info_update", title: "steer-1" },
        });
      assert.deepEqual(outcomes, [["accepted", "steer-1"]]);
      yield* Deferred.succeed(finishPrompt, undefined);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // Droid 0.243.0 and OpenCode 2.1 pair each choice with an optional free-form companion field.
  const droidChoice = {
    type: "string",
    title: "Format",
    description: "Which reply format?",
    oneOf: [
      { const: "option_0", title: "JSON" },
      { const: "option_1", title: "Plain text" },
      { const: "other", title: "Other answer" },
    ],
  };
  const _droidSchema = {
    type: "object",
    properties: {
      question_1: droidChoice,
      question_1_other: { type: "string" },
      question_2: { ...droidChoice, title: "Alternative" },
      question_2_other: { type: "string" },
    },
    required: ["question_1", "question_2"],
  };
  const _droidQuestions = ["question_1", "question_2"].map((id, index) => ({
    id,
    header: index === 0 ? "Format" : "Alternative",
    question: "Which reply format?",
    options: [
      { label: "JSON", description: "JSON", value: "option_0" },
      { label: "Plain text", description: "Plain text", value: "option_1" },
    ],
  }));

  // OpenCode 2.1 pairs each qN choice with a qN_custom free-form companion.
  const _openCodeSchema = {
    type: "object",
    properties: {
      q0: {
        type: "string",
        title: "Color preference",
        description: "Which color do you prefer?",
        oneOf: [
          { const: "red", title: "Red", description: "Choose the color red" },
          { const: "blue", title: "Blue" },
        ],
        default: "red",
      },
      q0_custom: {
        type: "string",
        title: "Color preference (other)",
        description: "Type your own answer",
        minLength: 1,
      },
    },
  };
  const _openCodeQuestions = [
    {
      id: "q0",
      header: "Color preference",
      question: "Which color do you prefer?",
      options: [
        { label: "Red", description: "Choose the color red", value: "red" },
        { label: "Blue", description: "Blue", value: "blue" },
      ],
      allowCustomAnswer: true,
      required: false,
    },
  ];

  // regression: #20417 Droid answers were sent as a cancel; #23505 OMP header and question were swapped

  // A start that cannot reopen its session may be on a session the agent lost. It is not a refusal
  // before the prompt, so the server's recovery for an unusable session still runs.

  // regression: #27646 an agent that leaves its mode itself must not be forced back, but picking
  // the old mode again must reach it, even when a v1 agent reports only the mode update.

  const textChunk = (
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    messageId: string | undefined,
    text: string,
  ) => ({
    sessionUpdate,
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text" as const, text },
  });
  const _answer = (messageId: string | undefined, text: string) =>
    textChunk("agent_message_chunk", messageId, text);
  const _thought = (messageId: string | undefined, text: string) =>
    textChunk("agent_thought_chunk", messageId, text);
  const _agentMessage = (messageId: string, text: string) => ({
    sessionUpdate: "agent_message" as const,
    messageId,
    content: [{ type: "text" as const, text }],
  });
  type ScriptedTextStep = EffectAcpSchema.SessionUpdate | { readonly advance: Duration.Input };

  const _runScriptedTextTurn = Effect.fnUntraced(function* (
    steps: ReadonlyArray<ScriptedTextStep>,
  ) {
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    const instanceId = ProviderInstanceId.make("acp-named-text-resume");
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* bundledMockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                handler = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            prompt: () =>
              Effect.gen(function* () {
                assert.isDefined(handler);
                for (const step of steps) {
                  if ("advance" in step) yield* TestClock.adjust(step.advance);
                  else yield* handler!({ sessionId: "mock-session-1", update: step });
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
    });
    const threadId = ThreadId.make("thread-acp-named-text-resume");
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-acp-named-text-resume"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      }),
    );
    return yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
  });

  it.live(
    "publishes the durable ACP row from its admitted native producer and retires that generation",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-binding");
        const providerSessionId = ProviderSessionId.make("acp-binding-session");
        const instanceId = ProviderInstanceId.make("acp-binding");
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const calls: string[] = [];
        const abandoned = yield* Deferred.make<string>();
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              wrapRuntime: (native) => ({
                ...native,
                start: () =>
                  Effect.sync(() => calls.push("start")).pipe(Effect.andThen(native.start())),
              }),
            }),
          },
          selfInvocation: yield* resolveSelfInvocation(),
        });
        const now = yield* DateTime.now;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const existing: OrchestrationV2ProviderThread = {
          id: idAllocator.derive.providerThread({
            driver: ACP_TEST_DRIVER,
            providerInstanceId: instanceId,
            nativeThreadId: "stored-row",
          }),
          driver: ACP_TEST_DRIVER,
          providerInstanceId: instanceId,
          providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: null,
          nativeMetadata: null,
          createdAt: now,
          updatedAt: now,
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
              runtimeLifecycle: {
                reserve: () =>
                  Effect.sync(() => {
                    calls.push("reserve");
                    return "captured";
                  }),
                admit: ({ runtimeGeneration }) =>
                  Effect.sync(() => {
                    assert.equal(runtimeGeneration, "captured");
                    calls.push("admit");
                  }),
                prepareBindingPublication: (value) =>
                  Effect.sync(() => {
                    calls.push("prepare");
                    assert.equal(value.providerThread.id, existing.id);
                    assert.equal(value.producerOrigin?.runtimeGeneration, "captured");
                    assert.deepEqual(value.observed, ProviderAdapter.unobservedRuntimeIdentity());
                    return {
                      binding: ProviderAdapter.runtimeBinding(
                        value.providerThread,
                        value.runtimeGeneration,
                      )!,
                      complete: Effect.succeed({
                        ...value.providerThread,
                        runtimeIdentity: {
                          runtimeGeneration: value.runtimeGeneration,
                          requested: value.requested,
                          observed: value.observed,
                        },
                      }),
                    };
                  }),
                bind: () => Effect.die("Unexpected legacy binding"),
                abandon: (generation) =>
                  Deferred.succeed(abandoned, generation).pipe(Effect.asVoid),
                invalidate: () => Effect.void,
              },
            });
            const loaded = yield* runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
              existingProviderThread: existing,
            });
            assert.equal(loaded.id, existing.id);
            assert.isString(loaded.nativeThreadRef?.nativeId);
            assert.equal(loaded.runtimeIdentity?.runtimeGeneration, "captured");
            const reused = yield* runtime.resumeThread({
              providerThread: loaded,
              modelSelection,
              runtimePolicy,
            });
            assert.equal(reused.runtimeIdentity?.runtimeGeneration, "captured");
            assert.deepEqual(
              calls.filter((call) => call !== "admit"),
              ["reserve", "start", "prepare", "prepare"],
            );
            assert.equal(calls[calls.indexOf("start") - 1], "admit");
            assert.isFalse(yield* Deferred.isDone(abandoned));
          }),
        );
        assert.equal(
          yield* Deferred.await(abandoned).pipe(Effect.timeout("5 seconds")),
          "captured",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  // The session manager releases an idle runtime after 2 minutes only when it can restore it.

  it.effect("applies the shared inactivity default to a flavor with no timeout of its own", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        promptInactivityTimeout: null,
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {},
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust(Duration.millis(30 * 60_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "30 minutes");
      assert.equal(silent?.failure?.code, "acp_prompt_silent");
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a flavor's stricter timeout over the shared default", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        promptInactivityTimeout: "5 minutes",
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {},
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust(Duration.millis(5 * 60_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "5 minutes");
      assert.equal(next?.status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caps the hold a silent running tool puts on the inactivity timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" } : {},
      });
      yield* harness.startTurn(1);
      yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        ),
        Stream.runHead,
      );
      // The running tool holds the 15 minute window open, but not past the 4 hour cap.
      yield* TestClock.adjust(Duration.millis(4 * 3_600_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "running tool or subagent");
      assert.include(silent?.failure?.message, "4 hours");
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("restarts the silent-work cap when a running tool reports progress", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" } : {},
      });
      yield* harness.startTurn(1);
      yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        ),
        Stream.runHead,
      );
      yield* TestClock.adjust(Duration.millis(3 * 3_600_000 + 7));
      assert.isTrue(yield* harness.nextTurnRejected(2));
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tracked-tool-call",
          status: "in_progress",
        },
      });
      // The first stretch would have ended at 4 hours; the progress began a second one.
      yield* TestClock.adjust(Duration.millis(4 * 3_600_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "running tool or subagent");
      assert.equal(next?.status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #34160 a turn failed as silent right after the computer woke from sleep

  it.effect("never caps the wait on an approval, however long the person takes", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      const pending = Option.getOrThrow(
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending approval");
      }
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-1",
          status: "completed",
        },
      });
      // Well past the silent-work cap, which governs tools and subagents rather than people.
      yield* TestClock.adjust("12 hours");
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "accept",
      });
      const [approved] = yield* harness.terminals(1);
      assert.equal(approved?.status, "completed");
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  const makeFailingSpawner = Effect.fnUntraced(function* (
    side: "reader" | "writer",
    broken: Deferred.Deferred<void>,
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const failure = PlatformError.systemError({
      _tag: "Unknown",
      module: "ChildProcess",
      method: side,
    });
    let first = true;
    return ChildProcessSpawner.make((command) =>
      spawner.spawn(command).pipe(
        Effect.map((child) => {
          if (!first) return child;
          first = false;
          return side === "reader"
            ? {
                ...child,
                stdout: child.stdout.pipe(
                  Stream.mergeEffect(
                    Deferred.await(broken).pipe(Effect.andThen(Effect.fail(failure))),
                  ),
                ),
              }
            : {
                ...child,
                stdin: Sink.mapInputEffect(child.stdin, (chunk: Uint8Array) =>
                  Deferred.isDone(broken).pipe(
                    Effect.flatMap((fail) => (fail ? Effect.fail(failure) : Effect.succeed(chunk))),
                  ),
                ),
              };
        }),
      ),
    );
  });

  it.live("settles Claude idle once when writer teardown interrupts the protocol reader", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const finalizing = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const terminated = yield* Deferred.make<void>();
      const failingSpawner = yield* makeFailingSpawner("writer", finalizing);
      const harness = yield* makePromptInactivityHarness({
        followAgentWorkState: true,
        environment: () => ({ T3_ACP_EMIT_V2_FIDELITY: "1" }),
        wrapTermination: (notify) => (error) =>
          notify(error).pipe(
            Effect.andThen(Deferred.succeed(terminated, undefined)),
            Effect.asVoid,
          ),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner),
        Effect.provideService(McpProviderSessions.McpProviderSessions, {
          ...sessions,
          clearToolResults: (threadId) =>
            Deferred.succeed(finalizing, undefined).pipe(
              Effect.flatMap((claimed) =>
                claimed
                  ? Effect.never.pipe(
                      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                    )
                  : sessions.clearToolResults(threadId),
              ),
            ),
        }),
      );
      yield* harness.startTurn(1);
      yield* Deferred.await(finalizing);
      yield* harness.natives[0]!.notify("_test/write", {});
      yield* Deferred.await(terminated).pipe(Effect.timeout("2 seconds"));
      assert.isTrue(yield* Deferred.isDone(interrupted), "native teardown interrupted the reader");
      const terminal = yield* harness.terminals(1).pipe(Effect.timeoutOption("2 seconds"));
      if (Option.isNone(terminal))
        return assert.fail("termination completed without a turn terminal");
      const [failed] = terminal.value;
      if (failed?.status !== "failed") return assert.fail("expected a failed turn");
      assert.equal(failed.runOrdinal, 1);
      assert.equal(failed.failure.class, "transport_error");
      yield* harness.startTurn(2);
      const [next] = yield* harness.terminals(1);
      assert.equal(next?.runOrdinal, 2);
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["reader", "writer"] as const)(
    "replaces a dead ACP %s while its termination callback is blocked",
    (side) =>
      Effect.gen(function* () {
        const broken = yield* Deferred.make<void>();
        const terminated = yield* Deferred.make<EffectAcpErrors.AcpError>();
        const failingSpawner = yield* makeFailingSpawner(side, broken);
        const harness = yield* makePromptInactivityHarness({
          environment: (ordinal) =>
            ordinal === 1 ? { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" } : {},
          wrapTermination: () => (error) =>
            Deferred.succeed(terminated, error).pipe(Effect.andThen(Effect.never)),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner));
        yield* harness.startTurn(1);
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
          ),
          Stream.runHead,
        );
        yield* Deferred.succeed(broken, undefined);
        if (side === "writer") yield* harness.natives[0]!.notify("_test/write", {});
        assert.equal((yield* Deferred.await(terminated))._tag, "AcpTransportError");
        const [failed] = yield* harness.terminals(1);
        assert.equal(failed?.status, "failed");
        yield* harness.startTurn(2);
        const [recovered] = yield* harness.terminals(1);
        assert.equal(recovered?.status, "completed");
        assert.lengthOf(harness.natives, 2);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([true, false])(
    "restarts after soft Stop only if the ACP process died (exit: %s)",
    (exit) =>
      Effect.gen(function* () {
        const harness = yield* makePromptInactivityHarness({
          environment: (ordinal) =>
            ordinal === 1 ? { T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" } : {},
          wrapTermination: () => () => Effect.never,
          wrapRuntime: (runtime) => ({
            ...runtime,
            cancel: runtime.cancel.pipe(
              Effect.andThen(
                exit
                  ? runtime.notify("_test/exit", { code: 19 })
                  : runtime.request("_test/finish-cancel", {}),
              ),
              Effect.asVoid,
            ),
          }),
        });
        yield* harness.startTurn(1);
        const events = yield* harness.runtime.events.pipe(
          Stream.takeUntil(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "native-cancel-tool",
          ),
          Stream.runCollect,
        );
        const running = events.find((event) => event.type === "provider_turn.updated");
        if (running?.type !== "provider_turn.updated") return assert.fail("expected running turn");
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: running.providerTurn.id,
        });
        const [stopped] = yield* harness.terminals(1);
        assert.equal(stopped?.status, "interrupted");
        yield* harness.startTurn(2);
        assert.lengthOf(harness.natives, exit ? 2 : 1);
        assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "keeps the live ACP session when a replacement dies after startup but before commit",
    () =>
      Effect.gen(function* () {
        const terminated = yield* Deferred.make<void>();
        const harness = yield* makePromptInactivityHarness({
          environment: () => ({}),
          wrapTermination: () => () =>
            Deferred.succeed(terminated, undefined).pipe(Effect.andThen(Effect.never)),
          wrapRuntime: (runtime, ordinal) =>
            ordinal !== 2
              ? runtime
              : {
                  ...runtime,
                  start: () =>
                    runtime.start().pipe(
                      Effect.tap(() => runtime.notify("_test/exit", { code: 19 })),
                      Effect.tap(() => Deferred.await(terminated)),
                    ),
                },
        });
        const replacement = yield* Effect.result(
          harness.replace(ThreadId.make("thread-acp-replacement-candidate")),
        );
        if (replacement._tag !== "Failure") return assert.fail("committed a dead candidate");
        assert.deepInclude(replacement.failure.cause, { _tag: "AcpProcessExitedError", code: 19 });
        yield* harness.startTurn(1);
        assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
        assert.lengthOf(harness.natives, 2);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("replaces a dead ACP session between turns before its callback runs", () =>
    Effect.gen(function* () {
      const terminated = yield* Deferred.make<void>();
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        wrapTermination: () => () =>
          Deferred.succeed(terminated, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* harness.startTurn(1);
      assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
      yield* harness.natives[0]!.notify("_test/exit", { code: 19 });
      yield* Deferred.await(terminated);
      yield* harness.startTurn(2);
      assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("replaces an ACP agent that exits during handler registration", () =>
    Effect.gen(function* () {
      const retired = yield* Queue.unbounded<void>();
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        wrapTermination: (notify) => (error) =>
          notify(error).pipe(Effect.andThen(Queue.offer(retired, undefined)), Effect.asVoid),
        wrapRuntime: (runtime, ordinal) =>
          ordinal !== 2
            ? runtime
            : {
                ...runtime,
                handleSessionUpdate: (handler) =>
                  runtime
                    .handleSessionUpdate(handler)
                    .pipe(
                      Effect.andThen(runtime.notify("_test/exit", { code: 19 })),
                      Effect.orDie,
                      Effect.andThen(Queue.take(retired)),
                    ),
              },
      });
      yield* harness.natives[0]!.notify("_test/exit", { code: 18 });
      yield* Queue.take(retired);
      const failed = yield* Effect.result(harness.startTurn(1));
      assert.equal(failed._tag, "Failure");
      const next = yield* Effect.result(harness.startTurn(2));
      assert.lengthOf(harness.natives, 3);
      assert.equal(next._tag, "Success");
      assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("rejects a turn if its ACP session terminates during start admission", () =>
    Effect.gen(function* () {
      const retired = yield* Deferred.make<void>();
      let generation = 0;
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        runtimeLifecycle: {
          reserve: () => Effect.sync(() => `producer-${++generation}`),
          admit: () => Effect.void,
          bind: ({ providerThread, runtimeGeneration, requested, observed }) =>
            Effect.succeed({
              ...providerThread,
              runtimeIdentity: { runtimeGeneration, requested, observed },
            }),
          abandon: () => Effect.void,
          invalidate: () => Effect.void,
        },
        wrapTermination: (notify) => (error) =>
          notify(error).pipe(Effect.andThen(Deferred.succeed(retired, undefined)), Effect.asVoid),
      });
      const started = yield* harness
        .startTurn(
          1,
          harness.natives[0]!.notify("_test/exit", { code: 19 }).pipe(
            Effect.orDie,
            Effect.andThen(Deferred.await(retired)),
          ),
        )
        .pipe(Effect.result);
      if (started._tag !== "Failure") return assert.fail("admitted a turn on a dead session");
      assert.deepInclude(started.failure.cause, { _tag: "ProviderRuntimeBindingError" });
      yield* harness.startTurn(2);
      assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["exit", "cancel"] as const)(
    "distinguishes ACP %s during blocked prompt-start logging",
    (action) =>
      Effect.gen(function* () {
        const logging = yield* Deferred.make<void>();
        const runtime = yield* AcpSessionRuntime.make({
          spawn: { command: process.execPath, args: [yield* bundledMockAgentPath] },
          cwd: process.cwd(),
          clientInfo: { name: "test", version: "1" },
          authMethodId: "test",
          requestLogger: (event) =>
            event.method === "session/prompt" && event.status === "started"
              ? Deferred.succeed(logging, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        });
        yield* runtime.start();
        const prompt = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "test" }] })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(logging);
        if (action === "exit") yield* runtime.notify("_test/exit", { code: 19 });
        else yield* runtime.cancel;
        const result = yield* Fiber.join(prompt);
        if (action === "exit") {
          assert.deepInclude(result._tag === "Failure" ? result.failure : result.success, {
            _tag: "AcpProcessExitedError",
            code: 19,
          });
        } else {
          assert.equal(
            result._tag === "Success" ? result.success.stopReason : undefined,
            "cancelled",
          );
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("reuses the runtime after a recoverable ACP prompt error", () =>
    Effect.gen(function* () {
      let first = true;
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        wrapPrompt:
          (prompt) =>
          (...args) => {
            if (!first) return prompt(...args);
            first = false;
            return Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method: "session/prompt",
                cause: "local request failure",
              }),
            );
          },
      });
      yield* harness.startTurn(1);
      assert.equal((yield* harness.terminals(1))[0]?.status, "failed");
      yield* harness.startTurn(2);
      assert.equal((yield* harness.terminals(1))[0]?.status, "completed");
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("settles a dead Claude agent's descendants before the failed prompt terminal", () =>
    Effect.gen(function* () {
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const updates = yield* Deferred.make<Parameters<Runtime["handleSessionUpdate"]>[0]>();
      const delayed = yield* Deferred.make<Effect.Effect<void>>();
      const instanceId = ProviderInstanceId.make("acp-claude-termination");
      const threadId = ThreadId.make("thread-claude-termination");
      const natives: Runtime[] = [];
      const adapter = yield* makeAcpRegistryAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        settings: CLAUDE_SETTINGS,
        environment: {},
        continuationRequests: { offer: () => Effect.void },
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* bundledMockAgentPath,
          environment: { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" },
          wrapTermination: (notify) => (error) =>
            Deferred.succeed(delayed, notify(error)).pipe(Effect.andThen(Effect.never)),
          wrapRuntime: (runtime) => {
            natives.push(runtime);
            return {
              ...runtime,
              handleSessionUpdate: (handler) =>
                Deferred.succeed(updates, handler).pipe(
                  Effect.andThen(runtime.handleSessionUpdate(handler)),
                ),
            };
          },
        }),
      }).pipe(
        Effect.provide(
          Layer.mock(AcpRegistryCatalog)({ resolve: () => Effect.die("runtime is injected") }),
        ),
      );
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("claude-termination"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        ),
        Stream.runHead,
      );
      const update = yield* Deferred.await(updates);
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      if (sessionId == null) return assert.fail("expected Claude session id");
      yield* update({ sessionId, update: { sessionUpdate: "state_update", state: "running" } });
      yield* update({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "agent-1",
          name: "Agent",
          title: "Review",
          kind: "think",
          status: "in_progress",
          rawInput: { prompt: "Review", run_in_background: true },
        },
      });
      yield* update({
        sessionId: "child",
        update: {
          sessionUpdate: "_t3_unknown",
          originalSessionUpdate: "session_message",
          raw: {
            messageId: "agent-1",
            senderSessionId: sessionId,
            content: [{ type: "text", text: "Review" }],
          },
        },
      });
      yield* update({
        sessionId: "child",
        update: {
          sessionUpdate: "_t3_unknown",
          originalSessionUpdate: "subagent_update",
          raw: { sessionId: "grandchild", state: { state: "running" } },
        },
      });
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* natives[0]!.notify("_test/exit", { code: 19 });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.at(-1);
      if (terminal?.type !== "turn.terminal" || terminal.status !== "failed")
        return assert.fail("expected failed terminal");
      assert.isUndefined(terminal.childTurnsContinue);
      assert.equal(terminal.failure.class, "transport_error");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
            ? [event.turnItem.status]
            : [],
        ),
        ["failed"],
      );
      assert.lengthOf(
        events.filter(
          (event) => event.type === "subagent.updated" && event.subagent.status === "failed",
        ),
        1,
      );
      const lateTermination = yield* Deferred.await(delayed);
      yield* lateTermination;
      yield* update({ sessionId, update: { sessionUpdate: "state_update", state: "running" } });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([true, false])(
    "replaces an exited ACP producer before its termination callback can run (lifecycle: %s)",
    (withLifecycle) =>
      Effect.gen(function* () {
        const delayed = yield* Deferred.make<Effect.Effect<void>>();
        const interrupted = yield* Deferred.make<void>();
        const abandoned = yield* Deferred.make<string>();
        const bound: string[] = [];
        let generation = 0;
        const runtimeLifecycle: ProviderAdapter.ProviderRuntimeLifecycle = {
          reserve: () => Effect.sync(() => `producer-${++generation}`),
          admit: () => Effect.void,
          bind: ({ providerThread, runtimeGeneration, requested, observed }) =>
            Effect.sync(() => {
              bound.push(runtimeGeneration);
              return {
                ...providerThread,
                runtimeIdentity: { runtimeGeneration, requested, observed },
              };
            }),
          abandon: (generation) => Deferred.succeed(abandoned, generation).pipe(Effect.asVoid),
          invalidate: () => Effect.void,
        };
        const harness = yield* makePromptInactivityHarness({
          environment: (ordinal) => (ordinal === 1 ? { T3_ACP_EMIT_TOOL_CALLS: "1" } : {}),
          runtimeMode: "approval-required",
          ...(withLifecycle ? { runtimeLifecycle } : {}),
          // Hold the notification until replacement interrupts it, then replay it as stale.
          wrapTermination: (notify) => (error) =>
            Deferred.succeed(delayed, notify(error)).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 64));
        yield* harness.startTurn(1);
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        );
        yield* harness.natives[0]!.notify("_test/exit", { code: 19 });
        const [failed] = yield* harness.terminals(1);
        assert.equal(failed?.status, "failed");
        if (withLifecycle) assert.equal(yield* Deferred.await(abandoned), "producer-1");
        const lateTermination = yield* Deferred.await(delayed).pipe(Effect.timeout("2 seconds"));
        yield* harness.startTurn(2);
        assert.isTrue(yield* Deferred.isDone(interrupted));
        const [recovered] = yield* harness.terminals(1);
        assert.equal(recovered?.status, "completed");
        assert.notEqual(recovered?.providerTurnId, failed?.providerTurnId);
        yield* lateTermination;
        yield* harness.startTurn(3);
        const [next] = yield* harness.terminals(1);
        assert.equal(next?.status, "completed");
        assert.lengthOf(harness.natives, 2);
        if (withLifecycle) assert.deepEqual([...new Set(bound)], ["producer-1", "producer-2"]);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const startAutoAcceptEditsTurn = Effect.fn(function* (
    name: string,
    agentEnvironment?: (folders: {
      readonly workspace: string;
      readonly elsewhere: string;
    }) => Readonly<Record<string, string>>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-edit-cwd-" });
    const elsewhere = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-edit-out-" });
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
    let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
    const makeRuntime = makeMockRuntime({
      childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      mockAgentPath: yield* bundledMockAgentPath,
      environment: {
        T3_ACP_HANG_PROMPT_FOREVER: "1",
        ...agentEnvironment?.({ workspace, elsewhere }),
      },
      wrapRuntime: (runtime) => ({
        ...runtime,
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            requestPermission = handler;
          }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
      }),
    });
    const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        interruptPromptOnCancel: true,
        makeRuntime: (input) =>
          Effect.sync(() => {
            runtimeInput = input;
          }).pipe(Effect.andThen(makeRuntime(input))),
      },
      selfInvocation: yield* resolveSelfInvocation(),
      clientTerminals: {},
    });
    const threadId = ThreadId.make(`thread-acp-${name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      cwd: workspace,
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const turnFiber = yield* runtime
      .startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      )
      .pipe(Effect.forkScoped);
    const acknowledge = runtimeInput?.onOutgoingResponse;
    if (
      requestPermission === undefined ||
      sessionUpdate === undefined ||
      acknowledge === undefined
    ) {
      return yield* Effect.die("ACP runtime must register its handlers");
    }
    const handleRequestPermission = requestPermission;
    const options = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ] as const;
    /** Sends an edit permission request and returns the fiber waiting on its answer. */
    const requestEdit = (
      toolCallId: string,
      request: { readonly sessionId?: string; readonly target?: string } = {},
    ) =>
      handleRequestPermission(
        {
          sessionId: request.sessionId ?? "mock-session-1",
          toolCall: {
            toolCallId,
            title: "Edit file",
            kind: "edit",
            ...(request.target === undefined ? {} : { locations: [{ path: request.target }] }),
          },
          options,
        },
        { requestId: `${toolCallId}-request`, method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
    /** Declines the approval the adapter raised and ends the turn. */
    const declinePendingAndStop = Effect.fn(function* (
      requestId: string,
      fiber: Effect.Success<ReturnType<typeof requestEdit>>,
    ) {
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "decline" })
        .pipe(Effect.forkScoped);
      const response = yield* Fiber.join(fiber);
      yield* acknowledge(requestId);
      yield* Fiber.join(responseFiber);
      assert.deepEqual(response.outcome, { outcome: "selected", optionId: "reject-once" });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
    });
    return {
      path,
      workspace,
      elsewhere,
      sessionUpdate,
      acknowledge,
      requestEdit,
      declinePendingAndStop,
      runtime,
      providerThread,
      turnFiber,
    };
  });

  const _editNamedByIdAsks = (
    name: string,
    updates: (turn: {
      readonly inside: string;
      readonly outside: string;
    }) => ReadonlyArray<Record<string, unknown>>,
  ) =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn(name);
      const inside = turn.path.join(turn.workspace, "src", "a.ts");
      // The first request waits for the turn, so the tool call below lands in it.
      const first = yield* turn
        .requestEdit("edit-first", { target: inside })
        .pipe(Effect.flatMap(Fiber.join));
      yield* turn.acknowledge("edit-first-request");
      assert.deepEqual(first.outcome, { outcome: "selected", optionId: "allow-once" });
      for (const update of updates({ inside, outside: turn.path.join(turn.elsewhere, "b.ts") })) {
        yield* turn.sessionUpdate({
          sessionId: "mock-session-1",
          update: { toolCallId: "edit-tracked", ...update },
        } as EffectAcpSchema.SessionNotification);
      }
      const fiber = yield* turn.requestEdit("edit-tracked");
      yield* turn.declinePendingAndStop("edit-tracked-request", fiber);
    }).pipe(Effect.provide(layerTest));

  it.effect("resends T3 notes after rollback when the replaced runtime's prompt settles late", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let firstSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const firstPromptCallbackDone = yield* Deferred.make<void>();
      const replacementPromptText = yield* Deferred.make<string>();
      let prompts = 0;
      const instanceId = ProviderInstanceId.make("acp-test-late-prompt-rollback");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        testHooks: {
          afterPromptCallback: () =>
            Deferred.succeed(firstPromptCallbackDone, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          followAgentWorkState: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            // Rollback opens a fresh native session, on this runtime or a replacement one. Only
            // the first prompt is held; every later prompt is the post-rollback one.
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  firstSessionUpdate ??= handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload, options) =>
                prompts++ === 0
                  ? Deferred.await(firstPromptGate)
                  : Deferred.succeed(
                      replacementPromptText,
                      payload.prompt
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n"),
                    ).pipe(Effect.andThen(runtime.prompt(payload, options))),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-late-prompt-rollback");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-prompt-rollback"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      if (firstSessionUpdate === undefined) {
        return yield* Effect.die("the first runtime's session handler must be wired");
      }
      // The agent goes idle while its prompt RPC is still open, which ends the turn.
      yield* firstSessionUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
      });
      yield* firstSessionUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      });
      while ((yield* Queue.take(events)).type !== "turn.terminal") {}

      const rolledBack = yield* runtime.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-late-prompt-rollback"),
          appRunOrdinal: 0,
        },
      });
      // The replaced runtime's prompt settles late. A successful result would record delivery
      // without the generation check; a cancelled one never records it, so it proves nothing.
      // Its completion callback must finish before the next turn reads delivery state.
      yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      yield* Deferred.await(firstPromptCallbackDone);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: rolledBack.providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const replacementPrompt = yield* Deferred.await(replacementPromptText);
      assert.include(replacementPrompt, "Jones Code interaction mode: Default");
      assert.include(replacementPrompt, "<runtime_info>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("reaps detached native work when the provider exits before explicit teardown", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const scratchRoot = path.join(process.cwd(), "tmp");
      yield* fileSystem.makeDirectory(scratchRoot, { recursive: true });
      const commandPidPath = yield* fileSystem.makeTempFileScoped({
        directory: scratchRoot,
        prefix: "t3-acp-provider-exit-command-",
      });
      const runtimeClosed = yield* Deferred.make<void>();
      const descendantsRecorded = yield* Deferred.make<void>();
      const controller = AcpSessionRuntime.makePosixProcessTreeController("linux");
      const observedPids = new Set<number>();
      let publishedPids: ReadonlyArray<number> = [];
      let captured: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const confirmDescendantsRecorded = () => {
        if (publishedPids.length === 3 && publishedPids.every((pid) => observedPids.has(pid)))
          Deferred.doneUnsafe(descendantsRecorded, Effect.void);
      };
      const observedController: AcpSessionRuntime.AcpPosixProcessTreeController = {
        ...controller,
        identity: (pid) => {
          const identity = controller.identity(pid);
          if (identity !== undefined) observedPids.add(pid);
          confirmDescendantsRecorded();
          return identity;
        },
      };
      // The host decides the containment: a delegated cgroup yields a lease,
      // otherwise the process ledger owns teardown.
      const cgroupController = yield* AcpSessionRuntime.AcpLinuxCgroupControllerRef;
      let cgroupLease: AcpSessionRuntime.AcpLinuxCgroupLease | undefined;
      const observedCgroupController: AcpSessionRuntime.AcpLinuxCgroupController = {
        create: () => (cgroupLease = cgroupController.create()),
      };
      const observedSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = {
        ...childProcessSpawner,
        spawn: (command) =>
          Effect.gen(function* () {
            // Registered first in the runtime's scope, hence run after its
            // process-tree and child-handle finalizers, including automatic exit.
            yield* Effect.addFinalizer(() => Deferred.succeed(runtimeClosed, undefined));
            return yield* childProcessSpawner.spawn(command);
          }),
      };
      const waitForProcessesToExit = (pids: ReadonlyArray<number>) =>
        Deferred.await(runtimeClosed).pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.map((closed) =>
            Option.isSome(closed) && !pids.some(processExists) ? closed : Option.none(),
          ),
        );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => cleanupPublishedDetachedFixture(commandPidPath)),
      );
      const instanceId = ProviderInstanceId.make("acp-test-provider-exit");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: observedSpawner,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
            linuxCgroupController: observedCgroupController,
            posixProcessTreeController: observedController,
            wrapRuntime: (runtime) => {
              captured = runtime;
              return runtime;
            },
            processGroupTerminationGrace: 0,
            environment: {
              T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG: "1",
              T3_ACP_EXIT_AFTER_RUNNING_COMMAND_LAUNCH: "1",
              T3_ACP_RUNNING_COMMAND_PID_PATH: commandPidPath,
              T3_ACP_RUNNING_COMMAND_SEPARATE_SESSION: "1",
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-provider-exit-running-command");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-provider-exit"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.exit, Effect.forkScoped);

      const published = yield* waitForPublishedProcessIds(commandPidPath, 3);
      assert.isTrue(Option.isSome(published), "detached fixture must publish all process IDs");
      const pids = Option.getOrThrow(published);
      publishedPids = pids;
      confirmDescendantsRecorded();
      // The fixture exits only after T3 owns its published descendants, so
      // teardown tests retained ownership. A cgroup lease holds them from fork
      // and owns teardown without sampling the ledger; otherwise the
      // synchronous ownership sampler must have seen them.
      const lease = cgroupLease;
      if (lease === undefined) yield* Deferred.await(descendantsRecorded);
      else
        assert.isTrue(
          pids.every((pid) => lease.contains(pid)),
          "the cgroup lease must contain the detached launcher, Bash, and sleep processes",
        );
      assert.isDefined(captured);
      yield* captured!.notify("_test/exit", { code: 19 });
      assert.isTrue(
        Option.isSome(yield* waitForProcessesToExit(pids)),
        "provider termination must reap the detached launcher, Bash, and sleep processes",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("surfaces reduced guarantee when delegated cgroup containment is unavailable", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let containment:
        | AcpSessionRuntime.AcpSessionRuntime["Service"]["processContainment"]
        | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-cgroup-unavailable");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            linuxCgroupController: null,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
            wrapRuntime: (runtime) => {
              containment = runtime.processContainment;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cgroup-unavailable");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-unavailable"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      assert.equal(containment, "process-ledger-reduced-guarantee");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "uses the controller reference and captured AgentScope cleanup for descendant ownership",
    () => {
      let stopCalls = 0;
      let createCalls = 0;
      return Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "linux") return;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        let captured: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
        let containment:
          | AcpSessionRuntime.AcpSessionRuntime["Service"]["processContainment"]
          | undefined;
        const instanceId = ProviderInstanceId.make("acp-test-cgroup-unavailable");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              ownDescendantProcessGroups: true,
              ownDetachedProcessGroup: true,
              wrapRuntime: (runtime) => {
                captured = runtime;
                containment = runtime.processContainment;
                return runtime;
              },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-cgroup-unavailable");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-unavailable"),
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
        assert.equal(containment, "process-ledger-reduced-guarantee");
        assert.equal(createCalls, 1);
        assert.isDefined(captured?.terminateProcessGroup);
        yield* captured!.terminateProcessGroup!;
        assert.equal(stopCalls, 1);
      }).pipe(
        Effect.provideService(AcpSessionRuntime.AcpLinuxCgroupControllerRef, {
          create: () => {
            createCalls += 1;
            return undefined;
          },
        }),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({
              command,
              args,
              stop: Effect.sync(() => {
                stopCalls += 1;
              }),
            }),
        }),
        Effect.provide(layerTest),
        Effect.scoped,
      );
    },
  );

  it.live("cleans a cgroup lease when the pre-exec join wrapper fails", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let createCalls = 0;
      let cgroupExists = true;
      let killCalls = 0;
      let removeCalls = 0;
      const cgroupController: AcpSessionRuntime.AcpLinuxCgroupController = {
        create: () => {
          createCalls += 1;
          return {
            contains: () => false,
            exists: () => cgroupExists,
            path: "/definitely-missing/t3-acp-cgroup",
            relativePath: "/definitely-missing/t3-acp-cgroup",
            kill: () => {
              killCalls += 1;
            },
            populated: () => false,
            remove: () => {
              removeCalls += 1;
              cgroupExists = false;
            },
          };
        },
      };
      const instanceId = ProviderInstanceId.make("acp-test-cgroup-join-failure");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            linuxCgroupController: cgroupController,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cgroup-join-failure");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const opened = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-join-failure"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.exit);
      assert.isTrue(Exit.isFailure(opened));
      yield* Scope.close(sessionScope, Exit.void);
      assert.equal(createCalls, 1);
      assert.isAtLeast(killCalls, 1);
      assert.isAtLeast(removeCalls, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});

it.live("retires the captured ACP scope on root exit even while the protocol pipe stays open", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const retired = yield* Deferred.make<void>();
    const callbackPermit = yield* Semaphore.make(1);
    yield* callbackPermit.take(1);
    const notified = yield* Deferred.make<EffectAcpErrors.AcpError>();
    const observedSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = {
      ...spawner,
      spawn: (command) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Deferred.succeed(retired, undefined));
          const child = yield* spawner.spawn(command);
          // Model a descendant retaining stdout without launching detached work.
          return { ...child, stdout: Stream.never };
        }),
    };
    yield* AcpSessionRuntime.make({
      spawn: { command: process.execPath, args: ["-e", "setTimeout(() => process.exit(23), 100)"] },
      cwd: process.cwd(),
      clientInfo: { name: "synthetic-root-exit", version: "0" },
      onTermination: (error) =>
        callbackPermit.withPermit(Deferred.succeed(notified, error).pipe(Effect.asVoid)),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));
    const closed = yield* Deferred.await(retired).pipe(Effect.timeoutOption("2 seconds"));
    assert.isTrue(
      Option.isSome(closed),
      "native root exit must retire its scope before parent teardown",
    );
    yield* callbackPermit.release(1);
    const error = yield* Deferred.await(notified).pipe(Effect.timeout("2 seconds"));
    assert.equal(error._tag, "AcpProcessExitedError");
    if (error._tag === "AcpProcessExitedError") assert.equal(error.code, 23);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
