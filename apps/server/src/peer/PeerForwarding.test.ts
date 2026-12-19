import { DispatcherSlotService } from "../jones/dispatcher/DispatcherSlotService.ts";
import { legacyCapabilities } from "../jones/remoteAdmissionOrigin/capabilities.testkit.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthMcpClientAccess,
  EnvironmentId,
  EventId,
  managedPolicyDeniedMessage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  type SourceControlCloneRepositoryInput,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as TestClock from "effect/testing/TestClock";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly sendProofs: ReadonlyArray<RemoteTaskSendProof>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  sendProofs: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        getShellSnapshot: () =>
          real
            .getShellSnapshot()
            .pipe(
              Effect.flatMap((snapshot) =>
                Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                  Effect.map((threads) => ({ ...snapshot, threads })),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: idleThreadProjection({
                ...liveThreadShell(input.threadId!, {
                  runtimeMode: input.runtimeMode,
                  interactionMode: input.interactionMode,
                }),
                projectId: input.projectId,
                title: input.title,
                modelSelection: input.modelSelection ?? {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              }),
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerDispatcherToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(layerLaptopCore),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return { links: Context.get(linking, PeerLinks.PeerLinks), call, callAsClient };
});

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("reads and rotates Dispatcher locally and on a versioned linked host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeLaptop;
      const local = yield* a.callAsClient("t3_dispatcher_get", {});
      expect(local.structuredContent).toMatchObject({ status: "unbound", revision: 0 });
      const localArgs = { clientRequestId: "local-rotate", expectedRevision: 0 };
      const refused = yield* a.callAsClient("t3_dispatcher_rotate", localArgs);
      expect(failureOf(refused)).toMatchObject({ code: "capability_denied" });
      const localRotate = yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", localArgs);
      expect(localRotate.structuredContent).toMatchObject({
        revision: 1,
        binding: { threadId: "laptop-dispatcher" },
      });

      const remoteArgs = {
        environmentId: box.environmentId,
        clientRequestId: "linked-rotate",
        expectedRevision: 0,
      };
      const newer = yield* serveBox(yield* Ref.make(nothingSeen), yield* Ref.make(""), true);
      yield* linkTo(a.links, newer, "full-access");
      const advertised = yield* a.callAsClient("orchestrator_capabilities", {
        environmentId: box.environmentId,
      });
      expect(advertised.structuredContent).toMatchObject({
        features: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION },
      });
      const peer = yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", remoteArgs);
      expect(peer.structuredContent).toMatchObject({
        revision: 1,
        binding: { threadId: "box-dispatcher" },
      });
      const replay = yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", remoteArgs);
      expect(replay.structuredContent).toEqual(peer.structuredContent);
      const read = yield* a.callAsClient("t3_dispatcher_get", { environmentId: box.environmentId });
      expect(read.structuredContent).toEqual(peer.structuredContent);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses Dispatcher calls to a linked host without the capability", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeLaptop;
      const older = yield* serveBox(yield* Ref.make(nothingSeen), yield* Ref.make(""));
      yield* linkTo(a.links, older, "full-access");
      const environmentId = box.environmentId;
      for (const result of [
        yield* a.callAsClient("t3_dispatcher_get", { environmentId }),
        yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", {
          environmentId,
          clientRequestId: "linked-unsupported",
        }),
      ]) {
        expect(failureOf(result)).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("Dispatcher slots"),
        });
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("authenticates the origin of a forwarded wait for an accepted SEND", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const receiver = yield* serveBox(seen, linkSession);
      const sender = yield* makeLaptop;
      yield* linkTo(sender.links, receiver, "auto");
      const { sessionId } = (yield* receiver.linkedSessions)[0]!;
      yield* Ref.set(linkSession, sessionId);

      const caller = "thread:laptop-full";
      const sent = yield* sender.call(caller, "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Continue the task.",
        clientRequestId: "original-send",
        expectedThreadCreatedAt: DateTime.formatIso(liveThreadShell(boxThread).createdAt),
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const { sendProofs } = yield* Ref.get(seen);
      expect(sendProofs).toHaveLength(1);
      const proof = sendProofs[0]!;
      const wait = (remoteTaskSend: RemoteTaskSendProof) =>
        sender.call(caller, "t3_thread_wait", {
          environmentId: box.environmentId,
          threadId: boxThread,
          runId: boxRun,
          childProgressForRunId: boxRun,
          untilDelegatedWorkSettled: true,
          remoteTaskSend,
        });
      const waited = yield* wait(proof);
      expect(waited.isError, JSON.stringify(waited.content)).toBe(false);
      expect((yield* Ref.get(seen)).waits.at(-1)?.delegatedResultForSend).toEqual({
        messageId: (sent.structuredContent as { messageId: string }).messageId,
        origin: { sessionId, environmentId: laptop.environmentId, threadId: caller },
      });
      const wrongDigest = proof.requestDigest === "0".repeat(64) ? "f" : "0";
      const refused = yield* wait({ ...proof, requestDigest: wrongDigest.repeat(64) });
      expect(failureOf(refused)).toMatchObject({ code: "request_conflict" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("looks up an ordinary linked SEND by the original caller key without sending again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const session = yield* Ref.make("");
      const receiver = yield* serveBox(seen, session);
      const sender = yield* makeLaptop;
      yield* linkTo(sender.links, receiver, "auto");
      yield* Ref.set(session, (yield* receiver.linkedSessions)[0]!.sessionId);
      const caller = "thread:laptop-full";
      const request = {
        environmentId: box.environmentId,
        threadId: boxThread,
        clientRequestId: "lost-response",
      };
      const lookup = (who: string, input = request) =>
        sender.call(who, "t3_thread_send_receipt", input);
      const original = yield* sender.call(caller, "t3_thread_send", {
        ...request,
        message: "Synthetic message",
      });
      expect(original.isError).toBe(false);
      const before = yield* Ref.get(seen);
      expect(before.sends).toHaveLength(1);
      const recovered = yield* lookup(caller);
      const result = original.structuredContent;
      if (!result || typeof result !== "object" || !("messageId" in result))
        return yield* Effect.die("Expected a send receipt");
      expect(recovered.structuredContent).toEqual({
        outcome: "accepted",
        sent: {
          messageId: result.messageId,
          runId: boxRun,
          status: "running",
          delivery: "started",
        },
      });
      const unknown = { outcome: "unknown", sent: null };
      expect((yield* lookup("thread:laptop-other")).structuredContent).toEqual(unknown);
      expect(
        (yield* lookup(caller, { ...request, threadId: usersThread })).structuredContent,
      ).toEqual(unknown);
      expect(
        (yield* lookup(caller, { ...request, clientRequestId: "absent" })).structuredContent,
      ).toEqual(unknown);
      expect(yield* Ref.get(seen)).toEqual(before);
      const conflict = yield* sender.call(caller, "t3_thread_send", {
        ...request,
        message: "Different message",
      });
      expect(failureOf(conflict)?.code).toBe("request_conflict");
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // An item read names its own page, and `historySource` stays on this side of the link.
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "item-synthetic",
        historySource: "live",
      });
      expect(itemRead.isError).toBe(false);
      // No forwarded newest-page cursor: the box applies its own unbounded item lookup.
      expect((yield* Ref.get(seen)).reads.slice(2)).toEqual([
        { beforePosition: Infinity, itemId: "item-synthetic", limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads an existing thread through a read-only link without permitting a message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const target = { environmentId: box.environmentId, threadId: usersThread };

      const read = yield* a.call("thread:laptop-full", "t3_thread_read", target);
      expect(read.isError).toBe(false);
      expect(read.structuredContent).toMatchObject({ thread: { threadId: usersThread } });

      const send = yield* a.call("thread:laptop-full", "t3_thread_send", {
        ...target,
        message: "This must not be delivered.",
      });
      expect(failureOf(send)).toMatchObject({ code: "capability_denied" });
      expect((yield* Ref.get(seen)).sends).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses sends before mutation on an old receiver while reads and Stop remain available",
  () => {
    let supportsPolicy = false;
    const calls: Array<Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0]> = [];
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: laptop.environmentId,
      requestNamespace: "source-session",
      issuedAt: 1,
      capabilities: new Set(["orchestration"]),
      client: undefined,
      thread: {
        threadId: ThreadId.make("thread:source"),
        providerSessionId: "source-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    };
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const send = () =>
        forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_send, box.environmentId, {
          threadId: boxThread,
          message: "Carry on.",
          clientRequestId: "same-operation",
        });
      const refused = yield* send().pipe(Effect.flip);
      expect(refused.code).toBe("capability_denied");
      expect(calls.map((call) => call.tool)).toEqual(["t3_thread_read"]);
      yield* forwarding.readThread(scope, box.environmentId, { threadId: boxThread });
      yield* forwarding.interruptThread(scope, box.environmentId, {
        threadId: boxThread,
        stop: true,
      });
      expect(calls.map((call) => call.tool)).toEqual([
        "t3_thread_read",
        "t3_thread_read",
        "t3_thread_interrupt",
      ]);
      supportsPolicy = true;
      yield* send();
      yield* send();
      const sent = calls.filter((call) => call.tool === "t3_thread_send");
      expect(sent).toHaveLength(2);
      expect(sent[0]?.arguments.clientRequestId).toBe(sent[1]?.arguments.clientRequestId);
      expect(sent[0]?.origin).toEqual(sent[1]?.origin);
      expect(sent[0]?.origin).toMatchObject({
        environmentId: laptop.environmentId,
        thread: { threadId: "thread:source" },
      });
      const expectedOrigin = {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: laptop.environmentId,
        thread: { threadId: "thread:source", title: "thread:source" },
      };
      expect(sent[0]?.origin).toEqual(expectedOrigin);
      expect(sent[0]?.context).toMatchObject({
        thread: { threadId: "thread:source", title: "thread:source" },
        project: { projectId: "project:mcp-test", title: "Source project" },
      });
      yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, box.environmentId, {
        title: "Remote task",
        message: "Do the work.",
      });
      yield* forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_link, box.environmentId, {
        action: "accept",
        from: { environmentId: laptop.environmentId, threadId: ThreadId.make("thread:source") },
      });
      yield* forwarding.call(scope, OrchestratorToolkit.tools.schedule_task, box.environmentId, {
        prompt: "Check the work.",
        schedule: { type: "interval", everyMs: 3_600_000 },
      });
      yield* forwarding.waitForThread(scope, box.environmentId, { threadId: boxThread });
      const mutations = calls.filter((call) =>
        ["t3_thread_send", "t3_thread_launch", "t3_thread_link", "schedule_task"].includes(
          call.tool,
        ),
      );
      expect(mutations).toHaveLength(5);
      for (const call of mutations) {
        expect(call.context).toMatchObject({
          thread: { threadId: "thread:source", title: "thread:source" },
          project: { projectId: "project:mcp-test", title: "Source project" },
        });
        expect(call.origin).toEqual(call.tool === "schedule_task" ? undefined : expectedOrigin);
      }
      expect(
        calls
          .filter((call) =>
            ["t3_thread_read", "t3_thread_interrupt", "t3_thread_wait"].includes(call.tool),
          )
          .every((call) => call.context === undefined),
      ).toBe(true);
      yield* forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_goal, box.environmentId, {
        threadId: boxThread,
        action: "pause",
      });
      expect(calls.at(-1)?.context).toBeUndefined();
      yield* forwarding.call(
        scope,
        OrchestratorToolkit.tools.schedule_task.annotate(Tool.Readonly, true),
        box.environmentId,
        { prompt: "Read only.", schedule: { type: "interval", everyMs: 3_600_000 } },
      );
      expect(calls.at(-1)?.context).toBeUndefined();
      expect(
        calls
          .filter((call) => call.tool === "t3_thread_read")
          .every((call) => call.origin === undefined),
      ).toBe(true);
    }).pipe(
      Effect.provide(
        PeerForwarding.layer.pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              enabled: Effect.succeed(true),
              currentGeneration: () => Effect.succeedSome("original-link"),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) => Effect.succeedSome({ id, title: "Source project" } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
              getThreadRecords: (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id))),
            }),
          ),
          Layer.provide(
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.sync(() => {
                  calls.push(input);
                  return (
                    input.tool === "orchestrator_capabilities"
                      ? legacyCapabilities
                      : input.tool === "t3_thread_wait"
                        ? { timedOut: false }
                        : input.tool === "t3_thread_read" && supportsPolicy
                          ? {
                              remoteMessagePolicy: {
                                schemaVersion: "t3.linked-message-policy/v1",
                                authenticatedOrigin: true,
                                incomingAcceptance: true,
                              },
                            }
                          : {}
                  ) as never;
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("keeps an older peer's linked task wait independent of unrelated work", () => {
  const version = "t3.remote-task-named-settlement/v1";
  const sendVersion = "jones.remote-task-send-settlement/v1";
  let advertised: string | undefined;
  let advertisedSend: string | undefined;
  const requests: Array<Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0]> = [];
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: laptop.environmentId,
    requestNamespace: "source-session",
    issuedAt: 1,
    capabilities: new Set(["orchestration"]),
    client: undefined,
    thread: {
      threadId: ThreadId.make("thread:source"),
      providerSessionId: "source-session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  };
  const continuation = RunId.make("run:box-continued");
  return Effect.gen(function* () {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    for (advertised of [undefined, "t3.remote-task-named-settlement/v2", version]) {
      const waited = yield* forwarding.waitForThread(
        scope,
        box.environmentId,
        {
          threadId: boxThread,
          runId: boxRun,
          childProgressForRunId: boxRun,
          untilDelegatedWorkSettled: true,
          observeBlockingQuestions: true,
        },
        { namedSettlementOnly: true },
      );
      expect(waited).toMatchObject({ runId: continuation, status: "completed", timedOut: false });
      expect(requests.at(-2)?.tool).toBe("orchestrator_capabilities");
      expect(requests.at(-1)?.arguments).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        observeBlockingQuestions: true,
      });
      expect(requests.at(-1)?.arguments.untilDelegatedWorkSettled).toBe(
        advertised === version ? true : undefined,
      );
    }
    advertised = version;
    const remoteTaskSend = {
      clientRequestId: "restart-send",
      requestDigest: "d".repeat(64),
      threadCreatedAt: "2026-01-01T12:00:00.000Z",
    };
    const waitForRestart = () =>
      forwarding.waitForThread(
        scope,
        box.environmentId,
        {
          threadId: boxThread,
          runId: boxRun,
          childProgressForRunId: boxRun,
          untilDelegatedWorkSettled: true,
          remoteTaskSend,
        },
        { namedSettlementOnly: true, expectedGeneration: "peer-generation" },
      );
    const previousRequests = requests.length;
    const refused = yield* waitForRestart().pipe(Effect.flip);
    expect(refused.code).toBe("orchestration_error");
    expect(requests.slice(previousRequests).map(({ tool }) => tool)).toEqual([
      "orchestrator_capabilities",
    ]);
    advertisedSend = sendVersion;
    yield* waitForRestart();
    expect(requests.at(-1)).toMatchObject({
      tool: "t3_thread_wait",
      expectedGeneration: "peer-generation",
      arguments: { runId: boxRun, untilDelegatedWorkSettled: true, remoteTaskSend },
    });
  }).pipe(
    Effect.provide(
      PeerForwarding.layer.pipe(
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(PeerLinks.PeerLinks)({
            disabled: "Linked environments is turned off by policy.",
            enabled: Effect.succeed(false),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          }),
        ),
        Layer.provide(
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) =>
              Effect.sync(() => {
                requests.push(input);
                if (input.tool === "orchestrator_capabilities")
                  return {
                    ...legacyCapabilities,
                    features: {
                      ...legacyCapabilities.features,
                      remoteTaskNamedSettlementVersion: advertised,
                      remoteTaskSendSettlementVersion: advertisedSend,
                    },
                  } as never;
                return {
                  threadId: boxThread,
                  runId: continuation,
                  status: "completed",
                  // The legacy receiver waits for a newer run that is still blocked on approval.
                  timedOut:
                    advertised !== version && input.arguments.untilDelegatedWorkSettled === true,
                } as never;
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("refuses a launch there above the link's access, naming the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      // A full-access agent here asks for more than the link allows there.
      const launchAboveLink = a.call("thread:laptop-full", "t3_thread_launch", {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Run the suite there",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        message: "Run the suite.",
        runtimeMode: "full-access",
      });
      const { message } = failureOf(yield* launchAboveLink);
      expect(message).toContain('"Box"');
      expect(message).toContain("auto");
      expect(message).toContain("full-access");
      expect(message).not.toContain("parent mode");
      expect((yield* Ref.get(seen)).launches).toEqual([]);

      // Once the link has expired, that is what the agent needs to hear.
      yield* TestClock.adjust(Duration.days(31));
      expect(failureOf(yield* launchAboveLink).message).toContain("expired");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const refusedRead = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const beforePositionRefusal = refusedRead(
  `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: limit, view.`,
);

it("recognizes only a validation refusal of beforePosition", () => {
  const cases: Array<[OrchestratorMcpFailure, boolean]> = [
    [beforePositionRefusal, true],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_read': Unknown arguments "runLimit", "beforePosition". Accepted arguments: limit.`,
      ),
      true,
    ],
    [refusedRead(`Invalid parameters for tool 't3_thread_read': Unknown argument "limit".`), false],
    // A thread id can carry the same words; only the refusal's code and prefix count.
    [
      new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Thread Unknown argument "beforePosition". Accepted arguments: x. is no longer available.`,
      }),
      false,
    ],
  ];
  for (const [failure, expected] of cases) {
    expect(PeerForwarding.refusesBeforePosition(failure)).toBe(expected);
  }
});

it.effect("retries a newest-page read without its cursor when the peer refuses the cursor", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      return "beforePosition" in (args as object)
        ? Effect.fail(beforePositionRefusal)
        : Effect.succeed("forward page");
    };
    const params = { threadId: "thread:box-auto", limit: 35 };
    const newest = { ...params, beforePosition: Number.MAX_SAFE_INTEGER };

    const page = yield* PeerForwarding.readNewestOrRetry(olderPeer, newest, params);

    expect(page).toBe("forward page");
    expect(sent).toEqual([newest, params]);
  }),
);
