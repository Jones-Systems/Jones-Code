import * as LaunchNotices from "../../../mcp/LaunchNotices.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as Conversation from "../../conversationWorkspace/ConversationPolicy.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ServerConfig from "../../../config.ts";
import * as Launch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Receipts from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../../orchestration/SupersededTerminalTrace.ts";
import { DispatchModeLimit } from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ManagedFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as Git from "../../../vcs/GitVcsDriver.ts";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import * as Handlers from "../../../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../../../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { makeClientLaunchHarness } from "./ClientLaunch.testkit.ts";
import migration from "../../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import autoAccountMigration from "../../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import originMigration from "../../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import { clientLaunchDigest, clientLaunchIds } from "./ClientLaunchIdentity.ts";
import { forwardedRequestId } from "../callerKeyNamespace.ts";
import { encodeIntent, encodeReturnBinding } from "../../remoteAdmissionOrigin/OriginStore.ts";

const projectId = ProjectId.make("synthetic-project");
const modelSelection = {
  instanceId: ProviderInstanceId.make("synthetic-provider"),
  model: "synthetic-model",
};
const requestWithoutProject = { clientRequestId: "key", title: "New", message: "Task" };
const request = { ...requestWithoutProject, projectId };
const ids = clientLaunchIds("synthetic-handlers", "key");
const full = { runtimeMode: "full-access", interactionMode: "default" } as const;
const baseScope: Invocation.McpInvocationScope = {
  environmentId: EnvironmentId.make("synthetic"),
  issuedAt: 0,
  requestNamespace: "synthetic-handlers",
  capabilities: new Set(["orchestration"]),
  thread: undefined,
  client: { sessionId: "synthetic", label: "Test", access: "full-access" },
};
const shell = {
  id: ids.threadId,
  projectId,
  modelSelection,
  ...full,
  branch: null,
  worktreePath: null,
  deletedAt: null,
} as OrchestrationV2ThreadShell;

function harness(
  options: {
    scope?: Invocation.McpInvocationScope;
    accepted?: boolean;
    pending?: boolean;
    midDispatch?: boolean;
    callerShell?: OrchestrationV2ThreadShell | null;
  } = {},
) {
  const state = { reads: 0, dispatches: 0, baseChecks: 0 };
  const scope = options.scope ?? baseScope;
  const receipts = new Map<CommandId, Receipts.CommandReceiptV2>();
  const receipt = (
    commandId: CommandId,
    status: "accepted" | "rejected",
    error: string | null = null,
  ): Receipts.CommandReceiptV2 => ({
    commandId,
    threadId: ids.threadId,
    commandType: "thread.create",
    acceptedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    resultSequence: 0,
    status,
    error,
  });
  if (options.accepted) {
    receipts.set(ids.commandId, receipt(ids.commandId, "accepted"));
    if (!options.pending)
      receipts.set(
        CommandId.make(`${ids.commandId}:initial-message`),
        receipt(CommandId.make(`${ids.commandId}:initial-message`), "accepted"),
      );
  }
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* migration;
      yield* autoAccountMigration;
      if (options.accepted) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO jones_mcp_client_launch_requests
          (command_id, thread_id, request_digest, request_version, message_requested, recorded_at)
          VALUES (${ids.commandId}, ${ids.threadId}, ${clientLaunchDigest(request, projectId)}, 1, 1, 'synthetic')`;
      }
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  const dependencies = Layer.mergeAll(
    Layer.mock(LaunchNotices.LaunchNotices)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    database,
    NodeCrypto.layer,
    NodeServices.layer,
    Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
    ServerSettings.layerTest(),
    ServerConfig.layerTest(process.cwd(), { prefix: "jones-client-launch-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    Layer.succeed(Invocation.McpInvocationContext, scope),
    Layer.mock(ManagedFolders.ManagedProjectFolders)({ namedProjectsRoot: "/synthetic" }),
    Layer.mock(Git.GitVcsDriver)({}),
    // The project toolkit's clone tools are never called by these launch cases.
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(Repositories.SourceControlRepositoryService)({}),
    Layer.mock(Receipts.CommandReceiptStoreV2)({
      getByCommandId: (command) =>
        Effect.sync(() => {
          state.reads++;
          return Option.fromNullishOr(receipts.get(command));
        }),
    }),
    Layer.mock(EventSink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
      withProviderBatch: (effect) => effect,
      commitRejectedCommand: (input) =>
        Effect.sync(() => {
          const existing = receipts.get(input.commandId);
          if (existing) return existing;
          const value = receipt(input.commandId, "rejected", input.error);
          receipts.set(input.commandId, value);
          return value;
        }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: () =>
        Effect.succeedSome({
          id: projectId,
          title: "Project",
          workspaceRoot: "/synthetic",
          repositoryIdentity: null,
          faviconPath: null,
          defaultModelSelection: modelSelection,
          defaultThreadEnvMode: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          deletedAt: null,
        }),
    }),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.sync(() => {
          if (id === scope.thread?.threadId) return options.callerShell ?? null;
          state.reads++;
          return options.accepted ? shell : null;
        }),
      getThreadProjection: () =>
        Effect.succeed({
          thread: shell,
          runs: options.pending
            ? []
            : [{ id: RunId.make("bound"), userMessageId: ids.messageId, status: "starting" }],
        } as unknown as Launch.ThreadLaunchResult["projection"]),
    }),
    Layer.mock(Launch.ThreadLaunchService)({
      getDeliveryEvidence: (input) =>
        Effect.sync(() => {
          assert.deepEqual(input, {
            commandId: ids.commandId,
            threadId: ids.threadId,
            projectId,
            initialMessage: { messageId: ids.messageId },
          });
          // This fixture records only the thread claim while the message is pending.
          return {
            kind: "launch",
            commandId: ids.commandId,
            projectId,
            creation: { status: "accepted", threadId: ids.threadId },
            initialMessage: {
              status: "unknown",
              commandId: CommandId.make(`${ids.commandId}:initial-message`),
              messageId: ids.messageId,
            },
          } as const;
        }),
      preparationActive: () => Effect.succeed(false),
      checkWorktreeBase: (input) =>
        Effect.gen(function* () {
          state.baseChecks++;
          return yield* new Launch.ThreadLaunchBaseRefError({
            projectId: input.projectId,
            projectTitle: "Synthetic",
            workspaceRoot: "/synthetic",
            baseRef: "missing",
          });
        }),
      launch: (input) =>
        Effect.gen(function* () {
          if (options.midDispatch) {
            const guard = yield* DispatchModeLimit;
            if (guard?.refused === undefined)
              return yield* Effect.die("Continuation dispatch guard missing");
            yield* Ref.set(guard.refused, { mode: "runtime", threadId: ids.threadId, ...full });
            return yield* new Launch.ThreadLaunchError({
              operation: "dispatch-message",
              commandId: input.commandId,
              projectId,
              cause: "synthetic dispatch refusal",
            });
          }
          state.dispatches++;
          return {
            threadId: input.threadId!,
            projection: { thread: { ...shell, id: input.threadId! }, runs: [] },
            resumed: false,
          } as unknown as Launch.ThreadLaunchResult;
        }),
    }),
  );
  return { state, dependencies };
}

const execute = <A, E, R>(h: ReturnType<typeof harness>, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(h.dependencies));
const tool = ProjectToolkit.pipe(Effect.provide(Access.HandlersLayer.layer(Handlers.layer)));
const code = (result: ReadonlyArray<{ readonly result: unknown }>) =>
  (result.at(-1)!.result as { code?: string }).code;

it.effect("local keyed launches retain Jones replay and reject a changed request", () => {
  const h = harness({ accepted: true });
  return execute(
    h,
    Effect.gen(function* () {
      const toolkit = yield* tool;
      const replay = yield* toolkit
        .handle("t3_thread_launch", request)
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal((replay.at(-1)!.result as { threadId: ThreadId }).threadId, ids.threadId);
      assert.isTrue((replay.at(-1)!.result as { replayed: boolean }).replayed);
      const conflict = yield* toolkit
        .handle("t3_thread_launch", { ...request, message: "Different task" })
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(code(conflict), "request_conflict");
      assert.equal(h.state.dispatches, 0);
    }),
  );
});

it.effect.each(["client", "thread"] as const)(
  "linked %s callers cannot consult or fence the unrelated Jones launch receipts",
  (kind) => {
    const threadId = ThreadId.make("linked-caller");
    const h = harness({
      scope:
        kind === "client"
          ? { ...baseScope, client: { ...baseScope.client!, linked: true } }
          : {
              ...baseScope,
              client: undefined,
              thread: {
                threadId,
                providerSessionId: "linked-session",
                providerInstanceId: modelSelection.instanceId,
              },
            },
      callerShell: {
        ...liveThreadShell(threadId),
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        linkOrigin: { sessionId: "peer", label: "Laptop", access: "full-access" },
      },
    });
    return execute(
      h,
      Effect.gen(function* () {
        const toolkit = yield* tool;
        for (const name of ["t3_thread_launch_lookup", "t3_thread_launch_fence"] as const) {
          const result = yield* toolkit
            .handle(name, { clientRequestId: "key" })
            .pipe(Stream.unwrap, Stream.runCollect);
          assert.equal(code(result), "capability_denied");
          assert.include(
            (result.at(-1)!.result as { message: string }).message,
            "unavailable for linked-environment work",
          );
        }
        assert.equal(h.state.reads, 0);
        assert.equal(h.state.dispatches, 0);
      }),
    );
  },
);

it.effect(
  "external lookup and fence guard a retained origin launch before reading local receipts",
  () => {
    const threadId = ThreadId.make("origin-caller");
    const key = "key";
    const h = harness({
      scope: {
        ...baseScope,
        registryIssued: true,
        client: undefined,
        thread: {
          threadId,
          providerSessionId: "rotated",
          providerInstanceId: modelSelection.instanceId,
        },
      },
      callerShell: {
        ...liveThreadShell(threadId, full),
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
      },
    });
    return execute(
      h,
      Effect.gen(function* () {
        yield* originMigration;
        const sql = yield* SqlClient.SqlClient;
        const wireId = forwardedRequestId(`thread:${threadId}:subagent`, key);
        const root = `origin:removed-peer:${wireId}`;
        const binding = encodeReturnBinding({
          rootObservationKey: root,
          originThreadId: threadId,
          returnRouteKey: root,
          waiterGeneration: 0,
          waiterRunId: null,
        });
        const intent = encodeIntent({
          phase: "sent_unknown",
          fingerprint: "digest",
          registered: true,
          acknowledged: false,
        });
        yield* sql`INSERT INTO jones_remote_origin_observations (
      observation_key, peer_environment_id, link_generation, session_id, client_request_id,
      receiver_namespace, kind, root_observation_key, return_binding_json, intent_json, state,
      created_at, updated_at
    ) VALUES (${root}, 'removed-peer', 'generation', 'receiver-session', ${wireId},
      'client:receiver-session', 'launch', ${root}, ${binding}, ${intent}, 'pending', 'then', 'then')`;
        const toolkit = yield* tool;
        for (const name of ["t3_thread_launch_lookup", "t3_thread_launch_fence"] as const) {
          const result = yield* toolkit
            .handle(name, { clientRequestId: key })
            .pipe(Stream.unwrap, Stream.runCollect);
          assert.equal(code(result), "request_conflict");
        }
        assert.equal(h.state.reads, 0);
      }),
    );
  },
);

it.effect.each(["t3_thread_launch", "t3_thread_launch_lookup", "t3_thread_launch_fence"] as const)(
  "T14: %s checks orchestration before launch state",
  (name) => {
    const h = harness({
      scope: {
        ...baseScope,
        capabilities: new Set(),
        client: { ...baseScope.client!, access: "approval-required" },
      },
    });
    return execute(
      h,
      Effect.gen(function* () {
        const toolkit = yield* tool;
        const result =
          name === "t3_thread_launch"
            ? yield* toolkit
                .handle(name, { ...request, runtimeMode: "full-access" })
                .pipe(Stream.unwrap, Stream.runCollect)
            : yield* toolkit
                .handle(name, { clientRequestId: "key" })
                .pipe(Stream.unwrap, Stream.runCollect);
        assert.equal(code(result), "capability_denied");
        assert.equal(h.state.reads, 0);
        assert.equal(h.state.dispatches, 0);
      }),
    );
  },
);
it.effect.each(["t3_thread_launch", "t3_thread_launch_fence"] as const)(
  "T14: read-only client cannot call %s",
  (name) => {
    const h = harness({
      scope: { ...baseScope, client: { ...baseScope.client!, access: "read-only" } },
    });
    return execute(
      h,
      Effect.gen(function* () {
        const toolkit = yield* tool;
        const result =
          name === "t3_thread_launch"
            ? yield* toolkit.handle(name, request).pipe(Stream.unwrap, Stream.runCollect)
            : yield* toolkit
                .handle(name, { clientRequestId: "key" })
                .pipe(Stream.unwrap, Stream.runCollect);
        assert.equal(code(result), "capability_denied");
        assert.equal(h.state.reads, 0);
        const lookup = yield* toolkit
          .handle("t3_thread_launch_lookup", { clientRequestId: "key" })
          .pipe(Stream.unwrap, Stream.runCollect);
        assert.equal((lookup.at(-1)!.result as { state: string }).state, "absent");
      }),
    );
  },
);
const unsupportedKeyedRequests: ReadonlyArray<Schema.JsonObject> = [
  { ...request, scratch: false },
  { ...request, accountRouting: { mode: "auto" } },
  {
    ...request,
    modelSelection,
    accountRouting: { mode: "auto" },
    workspaceStrategy: { type: "auto" },
  },
  {
    ...request,
    attachments: [
      {
        type: "file",
        id: "pending_synthetic",
        name: "synthetic.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
      },
    ],
  },
  { ...request, workspaceStrategy: { type: "worktree" }, message: "" },
  requestWithoutProject,
];
it.effect.each(unsupportedKeyedRequests)(
  "T3: refuses keyed unsupported input %j before claiming",
  (input) => {
    const h = harness();
    return execute(
      h,
      Effect.gen(function* () {
        const toolkit = yield* tool;
        const result = yield* toolkit
          .handle("t3_thread_launch", input)
          .pipe(Stream.unwrap, Stream.runCollect);
        assert.equal(code(result), "invalid_request");
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(yield* sql`SELECT * FROM jones_mcp_client_launch_requests`, []);
        assert.equal(h.state.dispatches, 0);
      }),
    );
  },
);
it.effect("T11: a narrower caller cannot continue, but may read a completed replay", () =>
  Effect.gen(function* () {
    for (const pending of [true, false]) {
      const h = harness({
        accepted: true,
        pending,
        scope: { ...baseScope, client: { ...baseScope.client!, access: "approval-required" } },
      });
      yield* execute(
        h,
        Effect.gen(function* () {
          const toolkit = yield* tool;
          const result = yield* toolkit
            .handle("t3_thread_launch", request)
            .pipe(Stream.unwrap, Stream.runCollect);
          if (pending) assert.equal(code(result), "runtime_mode_escalation_denied");
          else assert.isTrue((result.at(-1)!.result as { replayed: boolean }).replayed);
          assert.equal(h.state.dispatches, 0);
        }),
      );
    }
  }),
);
it.effect("T11: a mid-dispatch refusal uses the continuation guard and commits nothing", () => {
  const h = harness({ accepted: true, pending: true, midDispatch: true });
  return execute(
    h,
    Effect.gen(function* () {
      const toolkit = yield* tool;
      const result = yield* toolkit
        .handle("t3_thread_launch", request)
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(code(result), "runtime_mode_escalation_denied");
      assert.equal(h.state.dispatches, 0);
    }),
  );
});
it.effect("T10: unkeyed mode refusal retains precedence over missing orchestration", () => {
  const h = harness({
    scope: {
      ...baseScope,
      capabilities: new Set(),
      client: { ...baseScope.client!, access: "approval-required" },
    },
  });
  return execute(
    h,
    Effect.gen(function* () {
      const toolkit = yield* tool;
      const result = yield* toolkit
        .handle("t3_thread_launch", { title: "Unkeyed", projectId, runtimeMode: "full-access" })
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(code(result), "runtime_mode_escalation_denied");
      assert.equal(h.state.reads, 0);
    }),
  );
});

it.effect("T3: base preflight and mode refusals leave no claim", () =>
  Effect.gen(function* () {
    for (const ceiling of ["full-access", "approval-required"] as const) {
      const h = harness({
        scope: { ...baseScope, client: { ...baseScope.client!, access: ceiling } },
      });
      yield* execute(
        h,
        Effect.gen(function* () {
          const toolkit = yield* tool;
          const result = yield* toolkit
            .handle("t3_thread_launch", {
              ...request,
              runtimeMode: "full-access",
              workspaceStrategy: { type: "worktree", baseRef: "missing" },
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          assert.equal(
            code(result),
            ceiling === "full-access" ? "invalid_request" : "runtime_mode_escalation_denied",
          );
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT * FROM jones_mcp_client_launch_requests`, []);
          assert.equal(h.state.dispatches, 0);
        }),
      );
    }
  }),
);
it.effect.each([
  { access: "read-only" as const, callerShell: null, expected: "capability_denied" },
  { access: "full-access" as const, callerShell: null, expected: "thread_not_found" },
  {
    access: "full-access" as const,
    callerShell: { ...shell, activeRunId: null, archivedAt: null } as OrchestrationV2ThreadShell,
    expected: "parent_not_active",
  },
])(
  "T10: unkeyed wrapper failures keep their original precedence",
  ({ access, callerShell, expected }) => {
    const h = harness({
      callerShell,
      scope: {
        ...baseScope,
        capabilities: new Set(),
        client: { ...baseScope.client!, access },
        thread: {
          threadId: ThreadId.make("synthetic-caller"),
          providerSessionId: "synthetic",
          providerInstanceId: modelSelection.instanceId,
        },
      },
    });
    return execute(
      h,
      Effect.gen(function* () {
        const toolkit = yield* tool;
        const result = yield* toolkit
          .handle("t3_thread_launch", { title: "Unkeyed", projectId, runtimeMode: "full-access" })
          .pipe(Stream.unwrap, Stream.runCollect);
        assert.equal(code(result), expected);
        assert.equal(h.state.reads, 0);
        assert.equal(h.state.dispatches, 0);
      }),
    );
  },
);

const peerId = EnvironmentId.make("peer");
const launchedAtPeer = {
  threadId: ThreadId.make("thread:at-peer"),
  link: "<t3-thread://v2/peer/thread%3Aat-peer>",
  projectId,
  modelSelection,
  runId: RunId.make("run:at-peer"),
  status: "running",
};

/**
 * An agent in a thread launches through the real handler, launch service and orchestrator.
 * The linked environment is a stub that accepts every launch, reports it completed and never
 * answers a group join.
 */
const launchingAgent = Effect.fn("test.launchingAgent")(function* (
  peerRefuses: () => boolean = () => false,
  unattached = false,
) {
  const h = makeClientLaunchHarness({ serverSettings: { threadGroupsEnabled: true } });
  const notices = yield* Queue.unbounded<{ readonly text: string; readonly replayed: boolean }>();
  const groupClaims = yield* Queue.unbounded<{ readonly replayed: boolean }>();
  const groupJoins = yield* Queue.unbounded<unknown>();
  const waits: Array<ThreadId> = [];
  const observed = Layer.effect(
    Threads.ThreadManagementService,
    Effect.map(Threads.ThreadManagementService, (threads) => ({
      ...threads,
      waitForThread: (input) =>
        Effect.suspend(() => {
          waits.push(input.threadId);
          return threads.waitForThread(input);
        }),
      dispatch: (command, preparation) =>
        threads
          .dispatch(command, preparation)
          .pipe(
            Effect.tap(({ replayed }) =>
              command.type === "message.dispatch" &&
              command.commandId.startsWith("server:launch-notice:")
                ? Queue.offer(notices, { text: command.text, replayed: replayed === true })
                : command.type === "thread.group.set" &&
                    command.commandId.startsWith("spawn-group:launch:")
                  ? Queue.offer(groupClaims, { replayed: replayed === true })
                  : Effect.void,
            ),
          ),
    })),
  ).pipe(Layer.provideMerge(h.layer));
  const peers = Layer.mock(PeerForwarding.PeerForwarding)({
    call: (_scope, called, _environmentId, params) =>
      Effect.suspend(() =>
        called.name === "t3_thread_group"
          ? Queue.offer(groupJoins, params).pipe(Effect.andThen(Effect.never))
          : peerRefuses()
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "remote_admission_pending",
                  message: "The receiving owner has not decided.",
                }),
              )
            : Effect.succeed(launchedAtPeer as never),
      ),
    waitForThread: (_scope, _environmentId, input) =>
      Effect.sync(() => {
        waits.push(input.threadId);
        return { status: "completed", timedOut: false } as never;
      }),
  });
  const services = yield* Layer.build(
    Layer.mergeAll(
      LaunchNotices.layer.pipe(
        Layer.provideMerge(observed),
        Layer.provide(peers),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(baseScope.environmentId),
          }),
        ),
      ),
      ...(unattached
        ? [
            Layer.mock(Conversation.ConversationPolicy)({
              ownsPath: () => false,
              assertAttached: (threadId) =>
                Effect.fail(
                  new Conversation.ConversationWorkspaceError({
                    threadId,
                    reason: "attach_required",
                  }),
                ),
              readHandoff: () => Effect.succeed(null),
            }),
            Layer.mock(Git.GitVcsDriver)({
              listWorktreePaths: () => Effect.succeed(["/linked"]),
              findWorktreePath: (_root, path) => Effect.succeed(path),
            }),
          ]
        : []),
      Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
      ServerConfig.layerTest(process.cwd(), { prefix: "jones-launch-notice-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeCrypto.layer,
    ),
  );
  // As in production, only the handlers hold the links to other environments.
  const toolkit = yield* tool.pipe(Effect.provide(peers), Effect.provide(services));
  const launchAs = (scope: Invocation.McpInvocationScope, input: Schema.JsonObject) =>
    toolkit
      .handle("t3_thread_launch", { projectId: "project:launch-test", title: "Worker", ...input })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)!.result as Record<string, unknown>),
        Effect.provideService(Invocation.McpInvocationContext, scope),
        Effect.provide(services),
      );
  const parent = yield* launchAs(baseScope, { title: "Dispatcher", message: "Split it" });
  const callerId = parent.threadId as ThreadId;
  const scope = {
    ...baseScope,
    client: undefined,
    threadGroups: true,
    thread: {
      threadId: callerId,
      providerSessionId: "caller-session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  };
  const threads = Context.get(services, Threads.ThreadManagementService);
  const next = <A, B>(queue: Queue.Dequeue<A>, none: B) =>
    Queue.take(queue).pipe(
      Effect.timeoutOption("5 seconds"),
      TestClock.withLive,
      Effect.map(Option.getOrElse(() => none)),
    );
  return {
    threads,
    launch: (input: Schema.JsonObject) => launchAs(scope, input),
    /** The next notice to the caller, as the orchestrator answered it. */
    nextNotice: next(notices, { text: "no notice", replayed: false }),
    /** The next time a linked launch claimed the caller's group, and the next join it asked for. */
    nextGroupClaim: next(groupClaims, "no claim"),
    nextGroupJoin: next(groupJoins, "no join"),
    otherGroupJoins: Queue.size(groupJoins),
    callerNotices: threads
      .getThreadProjection(callerId)
      .pipe(
        Effect.map(({ messages }) =>
          messages.filter((message) => message.id.startsWith("message:launch-notice:")),
        ),
      ),
    callerGroup: threads
      .getThreadShell(callerId)
      .pipe(Effect.map((caller) => caller?.group ?? null)),
    waits,
  };
});

it.effect("an unattached agent can launch remotely or in a separate worktree only", () =>
  Effect.gen(function* () {
    const agent = yield* launchingAgent(() => false, true);
    const message = "Isolated task";
    for (const request of [
      {},
      { environmentId: baseScope.environmentId },
      { workspaceStrategy: { type: "root" } },
      { workspaceStrategy: { type: "auto" } },
      { workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" } },
    ]) {
      assert.equal((yield* agent.launch({ ...request, message })).code, "attach_required");
    }
    assert.equal(
      (yield* agent.launch({ environmentId: peerId, message })).threadId,
      launchedAtPeer.threadId,
    );
    for (const workspaceStrategy of [
      { type: "worktree", baseRef: "main" },
      { type: "existing_worktree", worktreePath: "/linked" },
    ]) {
      const result = yield* agent.launch({ workspaceStrategy, message });
      assert.isString(result.threadId, JSON.stringify(result));
    }
  }),
);

it.effect("a keyed launch wakes its caller once when it ends, also after a retry", () =>
  Effect.gen(function* () {
    const agent = yield* launchingAgent();
    const input = { message: "Do it", clientRequestId: "follow", notifyOnCompletion: true };
    const first = yield* agent.launch(input);
    yield* agent.threads.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("command:test:stop-worker"),
      threadId: first.threadId as ThreadId,
      runId: first.runId as RunId,
      holdQueue: true,
    });
    const notice = yield* agent.nextNotice;
    assert.include(notice.text, "ended: interrupted");
    assert.include(String(first.link), `t3-thread://v2/synthetic/${first.threadId}`);
    assert.include(notice.text, String(first.link));
    assert.isFalse(notice.replayed);
    const retry = yield* agent.launch(input);
    assert.isTrue(retry.replayed);
    assert.equal(retry.threadId, first.threadId);
    assert.equal(retry.link, first.link);
    assert.isTrue((yield* agent.nextNotice).replayed);
    assert.lengthOf(yield* agent.callerNotices, 1);
  }),
);

it.effect("a launch on a linked environment wakes its caller once and joins its group", () =>
  Effect.gen(function* () {
    const agent = yield* launchingAgent();
    const input = {
      environmentId: peerId,
      message: "Do it",
      clientRequestId: "follow",
      notifyOnCompletion: true,
    };
    assert.equal((yield* agent.launch(input)).link, launchedAtPeer.link);
    const notice = yield* agent.nextNotice;
    assert.include(notice.text, "ended: completed");
    assert.include(notice.text, `environmentId ${peerId}`);
    assert.isFalse(notice.replayed);
    const join = yield* agent.nextGroupJoin;
    const group = yield* agent.callerGroup;
    assert.equal(group?.name, "Dispatcher");
    assert.deepEqual(join, { threadId: launchedAtPeer.threadId, action: "group", group });
    assert.deepEqual(yield* agent.nextGroupClaim, { replayed: false });
    yield* agent.launch(input);
    assert.isTrue((yield* agent.nextNotice).replayed);
    assert.lengthOf(yield* agent.callerNotices, 1);
    // The retry leaves the group to the user.
    assert.deepEqual(yield* agent.nextGroupClaim, { replayed: true });
    assert.equal(yield* agent.otherGroupJoins, 0);
  }),
);

it.effect("a launch that is refused or starts no run promises no notice", () =>
  Effect.gen(function* () {
    let refuses = true;
    const agent = yield* launchingAgent(() => refuses);
    const followed = { message: "Do it", notifyOnCompletion: true };
    const held = yield* agent.launch({ ...followed, environmentId: peerId });
    assert.equal(held.code, "remote_admission_pending");
    assert.isNull(yield* agent.callerGroup);
    yield* agent.launch({ message: "Another task", clientRequestId: "used" });
    const conflict = yield* agent.launch({ ...followed, clientRequestId: "used" });
    assert.equal(conflict.code, "request_conflict");
    const idle = yield* agent.launch({ clientRequestId: "idle", notifyOnCompletion: true });
    assert.isNull(idle.runId);
    // Waits start in order, so the accepted launch's notice shows no other wait came first.
    refuses = false;
    yield* agent.launch({ ...followed, environmentId: peerId });
    assert.include((yield* agent.nextNotice).text, "ended: completed");
    assert.deepEqual(agent.waits, [launchedAtPeer.threadId]);
  }),
);
