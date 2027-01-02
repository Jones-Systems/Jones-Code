import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderTurnStartFixtures from "../../testkit/ProviderTurnStartFixtures.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
// Jones: these cases run on the Jones remote delegation harness: keyed launch intents,
// a receipt-accepting box, its admission receiver and scoped stop and cancel toolkits.
import {
  laptop,
  box,
  olderBox,
  boxProject,
  instanceId,
  driver,
  modelSelection,
  type TimelineEntry,
  makeBoxThread,
  serveBox,
  boxRunId,
  boxLaterRunId,
  boxQueuedRunId,
  continuationOf,
  boxClaude,
  makeLaptopWithFollowHook as makeLaptop,
  makeLaptop as makeObservedLaptop,
  parentThreadId,
  parentRunId,
  parentRootNode,
  parentScope,
  seedParent,
  delegateToBox,
  taskResult,
  captureThreadReads,
  setupDelegation,
} from "../jones/remoteDelegation/RemoteDelegationHarness.testkit.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const sharedFixtureState = vi.hoisted(() => ({
  scratchWorkspaces: new Set<string>(),
  supportContext: undefined as
    | Context.Context<Layer.Success<typeof ProviderTurnStartFixtures.layer>>
    | undefined,
  spawner: undefined as ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined,
  psLstart: undefined as string | undefined,
  advertisedSchemaCache: new WeakMap<object, unknown>(),
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Memoize pure advertised JSON-schema compaction on immutable Tool definitions across the 54 concurrent server/box pairs in this file.
vi.mock("../mcp/advertisedJsonSchema.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp/advertisedJsonSchema.ts")>();
  const advertisedJsonSchema = ((tool: Parameters<typeof actual.advertisedJsonSchema>[0]) => {
    const cached = sharedFixtureState.advertisedSchemaCache.get(tool);
    if (cached !== undefined) return cached as ReturnType<typeof actual.advertisedJsonSchema>;
    const computed = actual.advertisedJsonSchema(tool);
    sharedFixtureState.advertisedSchemaCache.set(tool, computed);
    return computed;
  }) as typeof actual.advertisedJsonSchema;
  return { ...actual, advertisedJsonSchema };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Route real git subprocesses through the proxy launcher on Linux to avoid Vitest fork() page-table overhead.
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

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Share the read-only isolated support services (empty TaskFolders/GitWorkflow/ProjectService store) across tests while keeping BackgroundCompactionService fresh per test.
vi.mock("../../testkit/ProviderTurnStartFixtures.ts", async (importOriginal) => {
  const [actual, EffectMod, LayerMod, BackgroundCompactionMod] = await Promise.all([
    importOriginal<typeof import("../../testkit/ProviderTurnStartFixtures.ts")>(),
    import("effect/Effect"),
    import("effect/Layer"),
    import("../orchestration-v2/BackgroundCompactionService.ts"),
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

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Cache this process's constant `/bin/ps` lstart and short-circuit `git` probes against this file's known non-git scratch dirs without importing Jones-owned modules.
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

// None of these remote delegation tests inspect checkpoints on the laptop's
// synthetic replay workspace; the single worktree-isolation case creates its
// own git repo directly, which stays outside `scratchWorkspaces`.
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
            Effect.catch(() =>
              Layer.build(NodeServices.layer).pipe(
                Effect.map((ctx) => Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner)),
              ),
            ),
          )
        : Context.get(
            yield* Layer.build(NodeServices.layer),
            ChildProcessSpawner.ChildProcessSpawner,
          );
    sharedFixtureState.spawner = spawner;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.spawner = undefined;
      }),
    );
    const original = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("RemoteDelegation.scratchWorkspace")(function* (
      name: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-remote-delegation-${name}-` });
      scratchWorkspaces.add(dir);
      yield* Effect.addFinalizer(() => Effect.sync(() => scratchWorkspaces.delete(dir)));
      return dir;
    }, Effect.provide(NodeServices.layer));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.psLstart = undefined;
      }),
    );
    // Warm up and verify the process migration template before concurrent tests start.
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    sharedFixtureState.supportContext = yield* Layer.build(ProviderTurnStartFixtures.layer);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.supportContext = undefined;
      }),
    );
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
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined ? makeScratchWorkspace(name) : original(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.advertisedSchemaCache = new WeakMap();
      }),
    );
  }),
);

// None of these tests assert on Effect logs; only the first test asserts on SQL query spans.
const layerQuietLogsHttpServer = Layer.mergeAll(
  NodeHttpServer.layerTest,
  Layer.succeed(Logger.CurrentLoggers, new Set()),
  Layer.succeed(References.MinimumLogLevel, "None"),
);

const layerQuietHttpServer = Layer.mergeAll(
  layerQuietLogsHttpServer,
  Layer.succeed(References.TracerEnabled, false),
);

describe.concurrent("remote delegation", () => {
  it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, offers, a } = yield* setupDelegation();

        const delegated = yield* delegateToBox(a);
        expect(delegated).toMatchObject({
          status: "running",
          childThreadId: null,
          remoteChild: { environmentId: box.environmentId, label: "Box" },
        });
        // The box launched it in the project with the same repository.
        expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
        // Its link opens the thread there, so the parent can mention it like any other.
        expect(delegated.link).toBe(
          `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
        );
        // ...naming the parent here, so the thread there links back to it.
        expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
          environmentId: laptop.environmentId,
          threadId: parentThreadId,
          title: "Laptop parent",
        });
        // A retry with the same key launches nothing new and records nothing new.
        const retried = yield* delegateToBox(a);
        expect(retried.taskId).toBe(delegated.taskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        // Its provider there has not started the turn yet.
        yield* Ref.set(thread.status, "starting");
        const starting = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(starting.structuredContent).toMatchObject({
          status: "starting",
          workState: "working",
        });
        yield* Ref.set(thread.status, "running");

        const historyReads: Array<string> = [];
        const historyTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (
                typeof query === "string" &&
                /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                  query,
                )
              ) {
                historyReads.push(query);
              }
            };
            return span;
          },
        });
        const running = yield* a
          .call("task_status", { taskId: delegated.taskId })
          .pipe(Effect.withTracer(historyTracer));
        expect(running.structuredContent).toMatchObject({
          taskId: delegated.taskId,
          childThreadId: null,
          remoteChild: delegated.remoteChild,
          status: "running",
          workState: "working",
          summary: null,
          hasPendingQuestion: false,
          pendingApproval: null,
        });
        // A running task there needs its local row, not the parent's run or transfer history.
        expect(historyReads).toEqual([]);

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const task = yield* taskResult(a, delegated.taskId);
        expect(task).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
        // The parent's live run claims the result, as for a child here.
        const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        );
        expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
        // The wake is offered after the result commits, so the result can be seen first.
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);

        const messageReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (
                typeof query === "string" &&
                /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const status = yield* a
          .call("task_status", { taskId: delegated.taskId })
          .pipe(Effect.withTracer(tracer));
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "All 412 tests pass on the box.",
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
        });
        // Delivery validation still reads messages; choosing the observer does not need another read.
        // Jones: three thin Shell lookups revalidate the caller, then one payload lookup.
        expect(messageReads).toHaveLength(4);
        expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(3);
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(layerQuietLogsHttpServer)),
  );

  it.effect("preserves remote observation guards with no active parent run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, offers, a } = yield* setupDelegation();
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const completedParentRun: OrchestrationV2Run = {
          ...parentRun,
          status: "completed",
          completedAt: now,
        };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: completedParentRun.id,
              providerInstanceId: completedParentRun.providerInstanceId,
              occurredAt: now,
              payload: completedParentRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.isError).toBe(true);
        expect(status.content).toEqual([
          {
            type: "text",
            text: JSON.stringify({
              _tag: "OrchestratorMcpFailure",
              code: "parent_not_active",
              message: "The calling provider no longer owns an active thread run.",
            }),
          },
        ]);
        const unacknowledged = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
        expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a task named only by environment inherits the parent's model, within the link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // An explicit Standard must survive, or a Daybreak default there would replace it.
        const parentModelSelection = {
          ...modelSelection,
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "cyberAccessProgram", value: "standard" },
          ],
        };
        // The parent runs with full access; the link allows less.
        const { thread, a } = yield* setupDelegation({
          access: "auto-accept-edits",
          parentModelSelection,
        });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        // The parent's model and options, and the link's modes rather than the parent's.
        expect(yield* Ref.get(thread.launchedWith)).toEqual({
          modelSelection: parentModelSelection,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          // Jones: the box records the workspace it resolved for the launch.
          workspaceStrategy: { type: "root" },
        });

        // Asking for more than the link allows is still refused there.
        const broader = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
          runtimeMode: "full-access",
          clientRequestId: "broader",
        });
        // Jones: the refusal is the keyed task's failure, so a retry finds it.
        expect(broader.isError, JSON.stringify(broader.content)).toBe(false);
        expect(broader.structuredContent).toMatchObject({
          status: "failed",
          summary: "Child runtime mode full-access is broader than parent mode auto-accept-edits.",
        });
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect.each([
    { access: "auto-accept-edits", keepsMode: false },
    { access: "full-access", keepsMode: true },
  ] as const)(
    "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
    ({ access, keepsMode }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const effort = { id: "reasoningEffort", value: "high" };
          const mode = { id: "_t3/session-mode", value: "yolo" };
          const { thread, a } = yield* setupDelegation({
            access,
            parentModelSelection: { ...modelSelection, options: [effort, mode] },
          });

          const result = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: { environmentId: box.environmentId },
          });
          expect(result.isError, JSON.stringify(result.content)).toBe(false);
          expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
            keepsMode ? [effort, mode] : [effort],
          );
        }),
      ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a task naming another driver there runs on it with the options saved there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, b } = yield* setupDelegation();
        const saved = {
          instanceId: boxClaude.instanceId,
          model: "claude-sonnet-4-6",
          options: [{ id: "effort", value: "high" }],
        };
        yield* b.settings.updateSettings({ defaultModelSelection: saved });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            driverKind: "claudeAgent",
            model: "claude-sonnet-4-6",
          },
        });
        expect(result.isError).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(saved);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("follows an open task again after the laptop restarts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        // The laptop before the restart delegates, then goes away.
        // Jones: a remote task stays bound to the link that launched it; a new link
        // there would replace it, so the laptop keeps its links across the restart.
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            return yield* delegateToBox(before);
          }),
        );
        // The task finishes on the box while the laptop is down.
        yield* Ref.set(thread.reply, "Finished while you were away.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);

        const after = yield* makeLaptop(database, offers, linking);
        yield* after.remote.start();
        const task = yield* taskResult(after, delegated.taskId);
        expect(task).toMatchObject({
          status: "completed",
          result: "Finished while you were away.",
        });
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const retries = yield* steppedRetries;
        const { thread, b, a, offers } = yield* setupDelegation().pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );

        const cancelled = yield* delegateToBox(a);
        const cancel = yield* a.call("task_cancel", {
          taskId: cancelled.taskId,
          reason: "Not needed",
        });
        expect(cancel.structuredContent).toEqual({
          taskId: cancelled.taskId,
          status: "cancel_requested",
        });
        // Jones: the follower sends the Stop there once the cancellation's receipt commits.
        yield* stoppedThere(a, cancelled.taskId, null);
        // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({
          status: "cancelled",
          completionDelivery: { state: "disposed" },
        });

        // Cancelling again, once the result is in, still stops what came after it there.
        const again = yield* a.call("task_cancel", {
          taskId: cancelled.taskId,
          clientRequestId: "cancel-again",
        });
        expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
        yield* stoppedThere(a, cancelled.taskId, 1);
        expect(yield* Ref.get(thread.interrupted)).toBe(2);
        // ...and a retry of that cancel stops nothing new.
        yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
        expect(yield* Ref.get(thread.interrupted)).toBe(2);
        expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);

        // A second task, then the box revokes the link before it ends.
        const revoked = yield* a
          .call("delegate_task", {
            task: "Another one.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            clientRequestId: "second",
          })
          .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
        const [session] = yield* b.linkedSessions;
        yield* b.auth.revokeSession(session!.sessionId);
        yield* Deferred.succeed(thread.finished, undefined);
        // Jones: a revoked link leaves the task open, to follow again once it is linked
        // again; the link carries the reason. A wait the box took before the revoke still
        // answers, so look once more: that call is always refused.
        yield* Queue.take(retries.failed);
        yield* Queue.offer(retries.retry, undefined);
        yield* Queue.take(retries.failed);
        const link = yield* a.links.get(box.environmentId).pipe(Effect.map(Option.getOrThrow));
        expect(link.lastError).toBe(
          "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        );
        const failed = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === revoked.taskId,
        );
        expect(failed?.result).toBeNull();
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();

        const result = yield* a.call("delegate_task", {
          task: "Review the diff.",
          role: "review",
          target: { environmentId: box.environmentId },
          clientRequestId: "review-on-box",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const { taskId } = result.structuredContent as { taskId: NodeId };
        // The role reaches the thread there, as it does a child here.
        expect(yield* Ref.get(thread.message)).toBe(
          "Act as the review sub-agent for this task.\n\nReview the diff.",
        );

        // A reply longer than one read, then a later run's reply on the same thread.
        const long = "x".repeat(45_000);
        yield* Ref.set(thread.reply, long);
        yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
        yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toBe(
          `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
        );
        const status = yield* a.call("task_status", { taskId });
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          executedModel: "gpt-5.4-mini",
        });
        // Every wait was for the run the launch started.
        const waits = yield* Ref.get(thread.waitedFor);
        expect(waits.length).toBeGreaterThan(0);
        expect(waits.every((runId) => runId === boxRunId)).toBe(true);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const delegated = yield* delegateToBox(a);

        // The task's run there ends after delegating a review of its own.
        yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.nested, true);
        yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const first = yield* Effect.raceFirst(
          Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
          taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
        );
        expect(first).toBe("waiting there");

        // The review reports and wakes the thread there, whose next run answers.
        yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
        yield* Deferred.succeed(thread.nestedSettled, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "The review found two issues; both are fixed.",
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          executedModel: null,
        });
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("the same key from another provider session is another task", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupDelegation();

        const first = yield* delegateToBox(a);
        const later = yield* a.call(
          "delegate_task",
          {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
            clientRequestId: "suite-on-box",
          },
          { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
        );
        // Jones: a key belongs to the thread across its provider sessions, so this
        // different request under the same key is refused rather than started again.
        expect(later.isError, JSON.stringify(later.content)).toBe(true);
        expect(JSON.stringify(later.content)).toContain(
          "This remote delegation key was already used with a different request.",
        );
        expect(first.taskId).toBeDefined();
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("reports the failed remote run's error instead of its earlier reply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, offers, a } = yield* setupDelegation();
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Working before the provider failed.");
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalStatus: "failed",
          latestTerminalSummary: null,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
    "reads a failed task through full activity pages (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const { thread, a } = yield* setupDelegation();
            const delegated = yield* delegateToBox(a);
            const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
            const middle = scenario !== "tail-error";
            const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
            const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
              Array.from({ length: count }, (_, index) => ({
                id: TurnItemId.make(`${prefix}:${index}`),
                runId,
                text: "discarded history ".repeat(120),
                type: "assistant_message",
              }));
            const timeline: Array<TimelineEntry> = [
              ...history(middle ? 150 : 300, boxRunId, "before"),
              { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
              ...(middle ? history(200, boxLaterRunId, "later") : []),
              {
                id: TurnItemId.make("other-error"),
                runId: boxLaterRunId,
                text: "Wrong run",
                type: "error",
              },
            ];
            yield* Ref.set(thread.timeline, timeline);
            yield* Ref.set(thread.pageSize, 100);
            yield* Ref.set(thread.status, "failed");
            if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
            yield* Deferred.succeed(thread.finished, undefined);
            if (scenario === "cancel-refill") {
              yield* Deferred.await(thread.readStarted);
              yield* a.threads.stopDelegatedTasks({
                threadId: parentThreadId,
                commandId: CommandId.make("command:stop:mid-refill"),
              });
              yield* Deferred.succeed(thread.releaseRead, undefined);
              expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
                status: "interrupted",
              });
              yield* Deferred.await(thread.interruptedOnce);
              expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
            } else {
              expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
                status: "failed",
                result,
              });
            }
            const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
            expect(pages[0]).toMatchObject({ view: "activity", maxCharsPerItem: 20_000 });
            // Only the newest page carries whole texts; a result further back is read on its own.
            for (const read of pages.slice(1)) expect(read.maxCharsPerItem).toBe(1);
            const cursors = pages.map((read) => read.beforePosition ?? -1);
            expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
            expect(cursors).toEqual([...new Set(cursors)].sort((left, right) => right - left));
            if (scenario === "tail-error") expect(pages).toHaveLength(1);
            const refills = reads.filter((read) => read.itemId !== undefined);
            expect(refills[0]).toMatchObject({
              itemId: "selected",
              textOffset: middle ? 1 : 20_000,
            });
            if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
          }),
        ).pipe(
          Effect.provide(layerQuietHttpServer),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
      }),
  );

  const refusals = {
    "older-peer":
      "Invalid parameters for tool 't3_thread_read': Unknown argument \"beforePosition\". Accepted arguments: threadId, afterPosition.",
    "oldest-peer":
      "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"beforePosition\"]",
  };

  it.effect.each([
    "terminal",
    "long",
    "later-run",
    "late-item",
    "growing",
    "shrinking",
    "cancel",
    "no-run",
    "interrupted",
    "older-peer",
    "oldest-peer",
  ] as const)("reads a task's reply from the newest page back (%s)", (scenario) =>
    Effect.gen(function* () {
      const refusal =
        scenario === "older-peer" || scenario === "oldest-peer" ? refusals[scenario] : undefined;
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch, (input) =>
        input.beforePosition === undefined ? undefined : refusal,
      );
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const result =
            scenario === "long"
              ? `Complete ${"detail ".repeat(12_000)}end.`
              : "Authoritative result.";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "History",
              type: "assistant_message",
            }));
          const last = ["terminal", "long", "no-run", "interrupted"].includes(scenario);
          const timeline: Array<TimelineEntry> = [
            ...history(150, boxRunId, "before"),
            {
              id: TurnItemId.make("selected"),
              runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
              text: result,
              type: "assistant_message",
            },
            // One full page, so the reply is the first item of the next.
            ...(last ? [] : history(scenario === "late-item" ? 10 : 200, boxLaterRunId, "later")),
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, scenario === "late-item" ? 10 : 100);
          const changed =
            scenario === "growing"
              ? [...timeline, ...history(101, boxLaterRunId, "growth")]
              : scenario === "shrinking"
                ? timeline.slice(0, 151)
                : scenario === "late-item"
                  ? [...history(1, boxRunId, "late"), ...timeline]
                  : undefined;
          if (changed !== undefined) {
            yield* Ref.set(thread.beforeNextPage, Ref.set(thread.timeline, changed));
          }
          if (scenario === "cancel") {
            yield* Ref.set(
              thread.beforeNextPage,
              Effect.gen(function* () {
                yield* Deferred.succeed(thread.readStarted, undefined);
                yield* Deferred.await(thread.releaseRead);
              }),
            );
          }
          if (scenario === "no-run") yield* Ref.set(thread.runless, true);
          const delegated = yield* delegateToBox(a);
          if (scenario === "no-run") {
            // Jones: a launch that starts no run there stays pending, unbound to a run
            // whose answer it could attest, so nothing is read for it.
            const pending = (yield* a.orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((task) => task.id === delegated.taskId);
            expect(pending).toMatchObject({ status: "waiting", result: null });
            expect(pending?.remoteChild).toBeUndefined();
            expect(reads).toEqual([]);
            return;
          }
          const status = scenario === "interrupted" ? scenario : "completed";
          const modelNote = scenario === "terminal" || scenario === "long";
          if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
          yield* Ref.set(thread.status, status);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:next-page"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status,
              result: modelNote
                ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
                : result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          const cursors = pages.map((read) => read.beforePosition);
          expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
          if (last) expect(pages).toHaveLength(1);
          if (refusal !== undefined) {
            // Asked once, then scanned from the start with the cursor every peer accepts.
            expect(cursors.slice(1).every((cursor) => cursor === undefined)).toBe(true);
            expect(pages.at(1)?.afterPosition).toBe(0);
          }
          // Positions that moved between two pages start the read over.
          const restarts = cursors.filter((cursor) => cursor === Number.MAX_SAFE_INTEGER).length;
          expect(restarts).toBe(scenario === "late-item" || scenario === "shrinking" ? 2 : 1);
          const refills = reads.filter((read) => read.itemId !== undefined);
          if (scenario === "long")
            expect(refills.map((read) => read.textOffset)).toEqual([
              20_000, 40_000, 60_000, 80_000,
            ]);
        }),
      ).pipe(
        Effect.provide(layerQuietHttpServer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
  );

  it.effect("fails the task when its thread there is gone, or the link here is", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();

        yield* Ref.set(thread.gone, true);
        const gone = yield* delegateToBox(a);
        const failed = yield* taskResult(a, gone.taskId);
        expect(failed?.status).toBe("failed");
        expect(failed?.result).toContain("was not found");

        // The link is forgotten here while the task runs there.
        yield* Ref.set(thread.gone, false);
        const forgotten = yield* a
          .call("delegate_task", {
            task: "Another one.",
            target: { environmentId: box.environmentId },
            clientRequestId: "forgotten",
          })
          .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
        yield* a.links.unlink(box.environmentId);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const unlinked = yield* taskResult(a, forgotten.taskId);
        expect(unlinked?.status).toBe("failed");
        expect(unlinked?.result).toContain("not linked to");
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("cancel ends the task here even when the link is gone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const taskId = yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* makeLaptop(database, offers, linking);
            yield* linkTo(a.links, b, "full-access");
            yield* seedParent(a);
            const delegated = yield* delegateToBox(a);
            // Unlinking before the follower starts would end the task as unlinked first.
            yield* Deferred.await(thread.waitStarted);
            yield* a.links.unlink(box.environmentId);
            const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
            expect(cancel.structuredContent).toEqual({
              taskId: delegated.taskId,
              status: "cancel_requested",
            });
            const task = yield* taskResult(a, delegated.taskId);
            expect(task?.status).toBe("cancelled");
            expect(task?.result).toContain("Stop requested in Box");
            // Jones: dispose the parent wake while the peer's Stop remains independently owed.
            expect(task?.completionDelivery?.state).toBe("disposed");
            expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
              { parentThreadId, taskId: delegated.taskId },
            ]);
            expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);
            expect(yield* Ref.get(thread.interrupted)).toBe(0);
            return delegated.taskId;
          }),
        );
        const after = yield* makeLaptop(database, offers, linking);
        yield* after.orchestrator.recoverDelegatedTasks;
        yield* after.remote.start();
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId },
        ]);
        expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);
        expect(yield* Ref.get(thread.interrupted)).toBe(0);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("stopping the parent stops its task there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();

        const delegated = yield* delegateToBox(a);
        // What the delegated-tasks.stop effect runs once the parent's Stop commits.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent"),
          reason: "User stopped",
        });
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "interrupted",
          result: "Stopped with its parent: User stopped",
        });
        // The follower sees it ended here and stops it there.
        yield* Deferred.await(thread.interruptedOnce);
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("the parent's Stop queues stopping a task that runs only there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, a } = yield* setupDelegation();

        yield* delegateToBox(a);
        yield* a.orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:thread-stop:remote-only"),
          threadId: parentThreadId,
          reason: "User stopped",
        });
        const sql = Context.get(database, SqlClient.SqlClient);
        const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
        expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  /** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
  const steppedRetries = Effect.gen(function* () {
    const failed = yield* Queue.unbounded<void>();
    const retry = yield* Queue.unbounded<void>();
    const schedule = Schedule.forever.pipe(
      Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
    );
    return { failed, retry, schedule };
  });

  it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        // The defect carries internal detail that the task's result must not.
        const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
          Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
        );
        const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* delegateToBox(a);
        const task = yield* taskResult(a, delegated.taskId);
        expect(yield* Ref.get(attempts)).toBe(3);
        expect(task?.status).toBe("failed");
        expect(task?.result).toContain(delegated.remoteChild.threadId);
        expect(task?.result).not.toContain("defect-detail-4f1c9e");
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  /** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
  const stoppedThere = (
    laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
    taskId: NodeId,
    // `null` for a cancel's stop, which carries no count.
    stopCount: number | null = 1,
  ) =>
    laptopEnv.orchestrator
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.remoteChild?.stoppedThere === true &&
            stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
        ),
        Stream.runHead,
        Effect.map((stored) =>
          Option.isSome(stored) && stored.value.event.type === "subagent.updated"
            ? stored.value.event.payload
            : undefined,
        ),
      );

  it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });

        // The parent sends the thread there a follow-up, which starts a run there as a new task.
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          // Jones: a follow-up names a stable key before it is reserved.
          clientRequestId: "slow-suite-follow-up",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
        // Jones: a message sent through a link carries its sender's header there.
        expect(yield* Ref.get(thread.sent)).toEqual([
          expect.stringMatching(/\n\nNow run the slow suite too\.$/),
        ]);
        expect(yield* Ref.get(thread.interrupted)).toBe(0);

        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-after-result"),
        });
        // The thread there is stopped as Stop does, for each task, and the first keeps its result.
        const task = yield* stoppedThere(a, delegated.taskId);
        expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
        expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
          "delegated-tasks",
          "delegated-tasks",
          "thread.stop",
          "thread.stop",
        ]);
        expect(task).toMatchObject({ status: "completed", result: "All green." });
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

        // A second Stop owes a second stop there, not a replay of the first.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-again"),
        });
        expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
        expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
        expect(yield* Ref.get(thread.interrupted)).toBe(4);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect.each([
    { first: "finished", status: "running" },
    { first: "still runs", mode: "queue", status: "pending" },
    { first: "is stopped for it", mode: "restart", status: "running" },
  ] as const)("a parent whose own run ended hears a follow-up to a task that $first", (row) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        const finishFirst = Effect.gen(function* () {
          yield* Ref.set(thread.reply, "All green.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ result: "All green." });
        });
        if (row.first === "finished") yield* finishFirst;

        // The parent's turn ends, while a background agent of its own still holds its credential.
        const now = yield* DateTime.now;
        const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
        yield* a.sink.write({
          commandId: CommandId.make("command:seed:laptop-parent-ended"),
          events: [
            {
              id: EventId.make("event:seed-background-agent:laptop-parent"),
              type: "provider-thread.updated",
              threadId: parentThreadId,
              driver,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...projection.providerThreads[0]!,
                pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:seed-run-ended:laptop-parent"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentRootNode,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });

        const send = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          // Jones: a follow-up names a stable key before it is reserved.
          clientRequestId: "slow-suite-follow-up",
          ...("mode" in row ? { mode: row.mode } : {}),
        });
        const sent = yield* send;
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        const followUp = sent.structuredContent as { taskId?: NodeId };
        expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
        // A restart that joins a run which already has its task makes no second one.
        if (row.first === "is stopped for it") {
          expect((yield* send).structuredContent).toMatchObject({ taskId: followUp.taskId });
        }
        const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
        expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
          runId: parentRunId,
          status: row.status,
        });
        if (row.first !== "finished") {
          yield* finishFirst;
          // The box's fake ends a queued run only as part of a later turn.
          yield* Deferred.succeed(thread.queuedStarted, "promoted");
        }

        // Its run there ends with its own reply, and the parent wakes for it.
        const wakes = (
          seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
        ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
        const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => wakes(seen) > wokenBefore),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
        const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? [])).toEqual([
          delegated.taskId,
          followUp.taskId,
        ]);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a follow-up is still a task when an old run of its parent cannot be read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, database, a } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const now = yield* DateTime.now;
        const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const run = runs.find((candidate) => candidate.id === parentRunId)!;
        const oldRunId = RunId.make("run:laptop-parent:old");
        yield* a.sink.write({
          commandId: CommandId.make("command:seed:laptop-parent-old-run"),
          events: [
            {
              id: EventId.make("event:seed-old-run:laptop-parent"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: oldRunId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...run,
                id: oldRunId,
                ordinal: run.ordinal + 1,
                rootNodeId: null,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${oldRunId}`;

        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          clientRequestId: "follow-up-with-unreadable-old-run",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        expect(sent.structuredContent).toHaveProperty("taskId");
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  /** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
  const followUpsBehindEachOther = Effect.fnUntraced(function* (
    queueBehind = true,
    realRuns = false,
    existing?: Pick<Effect.Success<ReturnType<typeof setupDelegation>>, "thread" | "b" | "a">,
  ) {
    const { thread, b, a } = existing ?? (yield* setupDelegation({ startRemote: true }));
    const delegated = yield* delegateToBox(a);
    yield* Ref.set(thread.reply, "All green.");
    yield* Ref.set(thread.status, "completed");
    yield* Deferred.succeed(thread.finished, undefined);
    yield* taskResult(a, delegated.taskId);
    const remoteThreadId = delegated.remoteChild.threadId;
    if (realRuns) {
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:create:box-follow-ups"),
        createdBy: "user",
        creationSource: "web",
        threadId: remoteThreadId,
        projectId: boxProject,
        title: "Suite on the box",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* Ref.set(thread.real, a.threads);
    }
    const send = (message: string, mode?: "queue") =>
      a
        .call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message,
          ...(mode === undefined ? {} : { mode }),
          // Jones: a follow-up names a stable key before it is reserved.
          clientRequestId: `follow-up:${message}`,
        })
        .pipe(
          Effect.map((sent) => {
            expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
            return (sent.structuredContent as { taskId: NodeId }).taskId;
          }),
        );
    const started = yield* send("Now run the slow suite too.");
    const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
    return { thread, a, b, started, queued, remoteThreadId, send };
  });

  type Laptop = Effect.Success<ReturnType<typeof makeLaptop>>;

  const endedRun = (run: OrchestrationV2Run, now: DateTime.Utc) =>
    ({
      id: EventId.make(`event:ended:${run.id}`),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    }) as const;

  /** Opens a question card on the run there: a `live` one holds its turn, a `message` one does not. */
  const askThere = Effect.fnUntraced(function* (
    laptopEnv: Laptop,
    threadId: ThreadId,
    type: "live" | "message",
    thenEnds = false,
  ) {
    const run = (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    const request = {
      id: RuntimeRequestId.make("request:node-version"),
      nodeId: run.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability:
        type === "live"
          ? { type, providerSessionId: ProviderSessionId.make("session:box") }
          : { type },
      createdAt: now,
      resolvedAt: null,
    } as const;
    const event = {
      id: EventId.make("event:question"),
      type: "runtime-request.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: request,
    } as const;
    yield* laptopEnv.sink.write({
      events: [
        {
          id: EventId.make("event:question-item"),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:node-version"),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1_000,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId: request.id,
            questions: [
              {
                id: "node",
                header: "Node",
                question: "Which Node version?",
                options: [{ label: "24", description: "LTS" }],
              },
            ],
          },
        },
        event,
        ...(thenEnds ? [endedRun(run, now)] : []),
      ],
    });
    return { request, event, now };
  });

  /** Waits until the run that carries this question's notice here has `status`. */
  const noticeRun = (
    laptopEnv: Laptop,
    requestId: RuntimeRequestId,
    status: OrchestrationV2Run["status"],
  ) =>
    laptopEnv.orchestrator
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
      })
      .pipe(
        Stream.filter(
          ({ event }) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.userMessageId?.endsWith(encodeURIComponent(requestId)) === true &&
            event.payload.status === status,
        ),
        Stream.runHead,
      );

  const answerThere = (laptopEnv: Laptop, threadId: ThreadId, requestId: RuntimeRequestId) =>
    laptopEnv.call("t3_pending_request", {
      action: "respond",
      environmentId: box.environmentId,
      threadId,
      requestId,
      answers: { node: "24" },
    });

  it.effect.each(["live", "message"] as const)(
    "a linked %s question wakes its parent once",
    (type) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
          const { request, event, now } = yield* askThere(a, remoteThreadId, type);
          const wakes = a.orchestrator.streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "message.updated",
          });
          const wake = yield* wakes.pipe(
            Stream.filterMap(({ event }) =>
              event.type === "message.updated" && event.payload.text.includes(request.id)
                ? Result.succeed(event.payload)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect(wake.text).toContain(box.environmentId);
          expect(wake.text).toContain(remoteThreadId);
          expect(wake.notification?.sourceRunId).toBe(parentRunId);
          expect(wake.notification?.source).toMatchObject({
            kind: "delegated_task",
            taskIds: [started],
          });
          if (type === "live") {
            yield* a.sink.write({
              events: [
                {
                  ...event,
                  id: EventId.make("event:answered"),
                  payload: { ...request, status: "resolved", resolvedAt: now },
                },
              ],
            });
          } else {
            // Its task is still open and waits for the run the answer queues, so no other task does.
            const answered = yield* answerThere(a, remoteThreadId, request.id);
            expect(answered.isError, JSON.stringify(answered.content)).toBe(false);
            expect(answered.structuredContent).not.toHaveProperty("taskId");
          }
          yield* noticeRun(a, request.id, "cancelled");
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          expect(
            parent.messages.filter((message) => message.text.includes(request.id)),
          ).toHaveLength(1);
          expect(parent.subagents).toHaveLength(2);
          const task = parent.subagents.find((candidate) => candidate.id === started);
          expect(task).not.toHaveProperty("openQuestionRequestIds");
          expect(task?.result).toBeNull();
        }),
      ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a restart between a linked answer and the original result records one follow-up", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        let sends = 0;
        const startLaptop = () =>
          makeObservedLaptop(
            database,
            offers,
            linking,
            undefined,
            undefined,
            undefined,
            (toolName) => {
              if (toolName === "t3_pending_request") sends++;
            },
          );
        const before = yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* startLaptop();
            yield* a.remote.start();
            yield* linkTo(a.links, b, "full-access");
            yield* seedParent(a);
            const { started, remoteThreadId } = yield* followUpsBehindEachOther(false, true, {
              thread,
              a,
              b,
            });
            const decided = yield* Deferred.make<void>();
            const { linkedDelegatedTaskState } = a.orchestrator;
            vi.spyOn(a.orchestrator, "linkedDelegatedTaskState").mockImplementation((...args) =>
              linkedDelegatedTaskState(...args).pipe(
                Effect.tap(({ resultRun }) =>
                  resultRun === undefined || args[0] !== remoteThreadId
                    ? Effect.void
                    : Deferred.succeed(decided, undefined).pipe(Effect.andThen(Effect.never)),
                ),
              ),
            );
            const { request } = yield* askThere(a, remoteThreadId, "message", true);
            yield* Deferred.await(decided);
            const answer = yield* answerThere(a, remoteThreadId, request.id);
            expect(answer.isError, JSON.stringify(answer.content)).toBe(false);
            expect(answer.structuredContent).not.toHaveProperty("taskId");
            const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
            const original = parent.subagents.find((task) => task.id === started)!;
            expect(original.result).toBeNull();
            return { original, request, remoteThreadId };
          }),
        );
        const sql = Context.get(database, SqlClient.SqlClient);
        const pending = sql`SELECT * FROM jones_pending_remote_answers`;
        expect(sends).toBe(1);
        expect(yield* pending).toHaveLength(1);
        // An unreadable row is kept, but must not stop the readable answer from recovering.
        yield* sql`INSERT INTO jones_pending_remote_answers
        SELECT parent_thread_id, environment_id, remote_thread_id, 'run:unreadable', request_id,
          message, queued, 'not json' FROM jones_pending_remote_answers`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* startLaptop();
            yield* Ref.set(thread.real, a.threads);
            // Deliver the original terminal observation after the laptop lost its in-memory follower.
            yield* a.sink.write({
              events: [
                {
                  id: EventId.make("event:late-original"),
                  type: "subagent.updated",
                  threadId: parentThreadId,
                  runId: before.original.runId!,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...before.original,
                    status: "completed",
                    result: "Needs input",
                    openQuestionRequestIds: [before.request.id],
                  },
                },
              ],
            });
            yield* a.remote.start();
            const remote = yield* a.orchestrator.getThreadProjection(before.remoteThreadId);
            expect(remote.runs).toHaveLength(2);
            yield* a.orchestrator
              .streamStoredEventsFrom({
                threadId: parentThreadId,
                afterSequence: 0,
                eventType: "subagent.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "subagent.updated" &&
                    event.payload.remoteChild?.runId === remote.runs[1]?.id,
                ),
                Stream.runHead,
              );
            expect(yield* pending).toEqual([
              expect.objectContaining({ remote_run_id: "run:unreadable" }),
            ]);
          }),
        );
        const after = yield* startLaptop();
        yield* Ref.set(thread.real, after.threads);
        yield* after.remote.start();
        const remote = yield* after.orchestrator.getThreadProjection(before.remoteThreadId);
        expect(remote.runs).toHaveLength(2);
        expect(sends).toBe(1);
        const parent = yield* after.orchestrator.getThreadProjection(parentThreadId);
        expect(
          parent.subagents.filter((task) => task.remoteChild?.runId === remote.runs[1]?.id),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect.each(["busy", "answering just then"] as const)(
    "a card open when its linked task ends goes with the result of a parent that is %s",
    (parentIs) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
          const endRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
            const { runs } = yield* a.orchestrator.getThreadProjection(threadId);
            const now = yield* DateTime.now;
            const run = runs.find((candidate) => candidate.id === runId)!;
            yield* a.sink.write({ events: [endedRun(run, now)] });
          });
          const boxRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
          // The busy parent already has the card's notice queued. The other hears of it only with
          // the result.
          const busy = parentIs === "busy";
          // Answers after the wait there has the result, before that reaches this side.
          const decided = yield* Deferred.make<void>();
          const early = yield* Effect.forkScoped(
            Deferred.await(decided).pipe(
              Effect.andThen(
                answerThere(a, remoteThreadId, RuntimeRequestId.make("request:node-version")),
              ),
            ),
          );
          const { linkedDelegatedTaskState } = a.orchestrator;
          if (!busy)
            vi.spyOn(a.orchestrator, "linkedDelegatedTaskState").mockImplementation((...args) =>
              linkedDelegatedTaskState(...args).pipe(
                Effect.tap(({ resultRun }) =>
                  resultRun === undefined || args[0] !== remoteThreadId
                    ? Effect.void
                    : Deferred.succeed(decided, undefined).pipe(Effect.andThen(Fiber.await(early))),
                ),
              ),
            );
          const { request } = yield* askThere(a, remoteThreadId, "message", !busy);
          if (busy) {
            yield* noticeRun(a, request.id, "queued");
            yield* endRun(remoteThreadId, boxRun.id);
          }
          const asked = yield* taskResult(a, started);
          const notices = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.filter(
            (run) => run.userMessageId?.endsWith(encodeURIComponent(request.id)),
          );
          expect(notices.map((run) => run.status)).toEqual(busy ? ["cancelled"] : []);
          expect(asked).toMatchObject({
            status: "completed",
            openQuestionRequestIds: [request.id],
          });

          // An answer goes once, so a refused write and then a failed read must not lose its task.
          if (busy) {
            const owner = a.orchestrator.followUpCommandOwner;
            const { dispatch } = owner;
            let refused = false;
            vi.spyOn(owner, "dispatch").mockImplementation((command, caller) => {
              if (refused || command.type !== "delegated_task.remote.request")
                return dispatch(command, caller);
              refused = true;
              vi.spyOn(a.orchestrator, "getThreadRecords").mockReturnValueOnce(
                Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
                ),
              );
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The first remote answer reservation failed.",
                }),
              );
            });
          }
          // The answer starts more work there, so it is a new task. It can only be sent once.
          const answered = yield* busy
            ? answerThere(a, remoteThreadId, request.id)
            : Fiber.join(early);
          expect(answered.isError, JSON.stringify(answered.content)).toBe(false);
          expect((yield* answerThere(a, remoteThreadId, request.id)).isError).toBe(true);
          const answerRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs.at(
            -1,
          )!;
          const { id: taskId } = yield* a.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filterMap(({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.remoteChild?.runId === answerRun.id
                  ? Result.succeed(event.payload)
                  : Result.failVoid,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
          // Its task was still open here when that answer came back, so the reply could not name it.
          expect(answered.structuredContent).toEqual({
            sequence: expect.any(Number),
            ...(busy ? { taskId } : {}),
          });
          const { subagents } = yield* a.orchestrator.getThreadProjection(parentThreadId);
          expect(subagents).toHaveLength(3);
          expect(subagents.find((task) => task.id === taskId)).toMatchObject({
            remoteChild: { threadId: remoteThreadId },
            prompt: "Which Node version?\n24",
            status: "running",
          });
          yield* endRun(remoteThreadId, answerRun.id);
          const ended = yield* taskResult(a, taskId);
          expect(ended).toMatchObject({ status: "completed" });
          expect(ended).not.toHaveProperty("openQuestionRequestIds");
          const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const delivered = runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? []);
          for (const owed of [started, taskId]) {
            expect(delivered.filter((id) => id === owed)).toHaveLength(1);
          }
          // A parent that reads the result itself is told of the card too.
          const [left, none] = yield* Effect.forEach([started, taskId], (id) =>
            a.call("task_status", { taskId: id }),
          );
          expect(left?.structuredContent).toMatchObject({
            next: expect.stringContaining(request.id),
          });
          expect(none?.structuredContent).not.toHaveProperty("next");
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.forever),
        Effect.provide(layerQuietHttpServer),
      ),
  );

  it.effect(
    "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
    () =>
      Effect.gen(function* () {
        let statusUnavailable = false;
        const { fetch } = captureThreadReads(
          yield* FetchHttpClient.Fetch,
          (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
            const localMessageId = MessageId.make("message:box-local");
            yield* a.orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("command:send:box-local"),
              createdBy: "user",
              creationSource: "web",
              threadId: remoteThreadId,
              messageId: localMessageId,
              text: "Summarize the suite results afterward.",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
            const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
            const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
              ?.runId;
            expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
            const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
            expect(localRun?.status).toBe("queued");
            expect(localRun?.queueHeld ?? false).toBe(false);
            statusUnavailable = true;
            const cancel = yield* a.call("task_cancel", { taskId: queued });
            expect(cancel.structuredContent).toEqual({
              taskId: queued,
              status: "cancel_requested",
            });

            const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
            expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(
              false,
            );
          }),
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      }).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const target = before.runs.find((run) => run.id === targetId)!;
        const active = before.runs.find((run) => run.status === "starting")!;
        expect(target.status).toBe("queued");
        expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);
        const status = yield* a.call("task_status", { taskId: queued });
        expect(status.structuredContent).toMatchObject({ status: "queued" });

        yield* a.call("task_cancel", { taskId: queued });
        // Jones: the follower sends the Stop there once the cancellation's receipt commits.
        yield* stoppedThere(a, queued!, null);

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          target: runs.find((run) => run.id === targetId)?.status,
          active: runs.find((run) => run.id === active.id)?.status,
          newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
        }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect(
    "cancelling an active remote follow-up beyond the recent runs page stops its thread",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
          for (let i = 0; i < 50; i++) {
            yield* a.orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:newer:${i}`),
              messageId: MessageId.make(`message:newer:${i}`),
              createdBy: "user",
              creationSource: "web",
              threadId: remoteThreadId,
              text: "Newer work",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
          }
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const active = before.runs.find((run) => run.id === activeId)!;
          expect(active.status).toBe("starting");
          expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

          yield* a.call("task_cancel", { taskId: started });
          // Jones: the follower sends the Stop there once the cancellation's receipt commits.
          yield* stoppedThere(a, started, null);

          const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect({
            active: runs.find((run) => run.id === activeId)?.status,
            newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
            // Jones: a linked task's Stop ends only that task's own run, leaving the
            // thread's newer work queued and unheld.
          }).toEqual({ active: "interrupted", newerHeld: 0 });
        }),
      ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a follow-up queued there is pending here until its run starts there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, queued } = yield* followUpsBehindEachOther(true, true);
        const { subagents, nodes, turnItems } =
          yield* a.orchestrator.getThreadProjection(parentThreadId);
        const task = subagents.find((candidate) => candidate.id === queued);
        expect(task?.status).toBe("pending");
        expect(task?.remoteChild?.runId).toBeDefined();
        expect(nodes.find((node) => node.id === queued)?.status).toBe("pending");
        expect(
          turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)?.status,
        ).toBe("pending");
        const status = yield* a.call("task_status", { taskId: queued });
        expect(status.structuredContent).toMatchObject({ status: "queued", workState: "working" });
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a follow-up queued there runs here once its run starts there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, queued } = yield* followUpsBehindEachOther();
        yield* Deferred.succeed(thread.queuedStarted, "started");
        const started = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === queued &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
          );
        expect(Option.isSome(started)).toBe(true);
        const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
        expect(
          projection.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === queued,
          )?.status,
        ).toBe("running");
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a, started, queued } = yield* followUpsBehindEachOther();
          reads.length = 0;
          yield* Ref.set(thread.pageSize, 100);
          // A different turn gave the same answer. It still gets its own delivery.
          yield* Ref.set(thread.laterReply, "All green.");
          yield* Deferred.succeed(thread.queuedStarted, "promoted");
          yield* Deferred.succeed(thread.laterFinished, undefined);
          const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
          for (const task of tasks) {
            expect(task).toMatchObject({ status: "completed", result: "All green." });
          }
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const deliveries = parent.runs.flatMap(
            (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
          );
          expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
          expect(reads).toHaveLength(1);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect(
    "a follow-up ends here when its own run ends there, with another queued behind it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { thread, a, started } = yield* followUpsBehindEachOther();
          yield* Ref.set(thread.laterReply, "The slow suite passes too.");
          yield* Deferred.succeed(thread.laterFinished, undefined);
          expect(yield* taskResult(a, started)).toMatchObject({
            status: "completed",
            result: "The slow suite passes too.",
          });
        }),
      ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
        // The follow-up's run there ends after delegating a review of its own.
        yield* Ref.set(thread.nested, true);
        yield* Ref.set(thread.laterReply, "Started the review.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const first = yield* Effect.raceFirst(
          Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
          taskResult(a, started).pipe(Effect.as("completed here" as const)),
        );
        expect(first).toBe("waiting there");

        // The next send queues while the thread there is answering the review's result.
        yield* send("Then the e2e suite.", "queue");
        yield* Ref.set(thread.nestedReply, "The review found nothing.");
        yield* Deferred.succeed(thread.nestedSettled, undefined);
        expect(yield* taskResult(a, started)).toMatchObject({
          status: "completed",
          result: "The review found nothing.",
        });
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect(
    "a follow-up keeps its own answer when an older box names another's restarted run",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
          yield* Ref.set(b.descriptor, olderBox);
          yield* Ref.set(thread.nested, true);
          yield* Ref.set(thread.laterReply, "The slow suite passes too.");
          yield* Deferred.succeed(thread.laterFinished, undefined);
          yield* Deferred.await(thread.nestedWaiting);

          // The send queued behind it runs and restarts there, and the box names that as the answer.
          yield* send("Then the e2e suite.", "queue");
          yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
          yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
          yield* Deferred.succeed(thread.nestedSettled, undefined);
          expect(yield* taskResult(a, started)).toMatchObject({
            status: "completed",
            result: "The slow suite passes too.",
          });
        }),
      ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // The box sleeps as soon as the task is there, so its follower's first attempt fails.
        yield* Ref.set(
          thread.afterLaunch,
          Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
        );
        const delegated = yield* delegateToBox(a);
        yield* Queue.take(retries.failed);
        // The parent is stopped meanwhile.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-offline"),
        });
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

        // Once the box is back, the follower's next attempt stops the task there.
        yield* Ref.set(b.descriptor, box);
        yield* Queue.offer(retries.retry, undefined);
        yield* Deferred.await(thread.interruptedOnce);
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        // Its links outlive the restart, so the box knows it as the same link session.
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        // The laptop cancels while the box sleeps, then restarts before it wakes.
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            const task = yield* delegateToBox(before);
            yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
            yield* before.call("task_cancel", { taskId: task.taskId });
            expect(yield* taskResult(before, task.taskId)).toMatchObject({
              status: "cancelled",
              completionDelivery: { state: "disposed" },
            });
            expect(yield* before.projections.getOpenRemoteDelegatedTasks).toEqual([
              { parentThreadId, taskId: task.taskId },
            ]);
            expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);
            return task;
          }),
        );
        expect(yield* Ref.get(thread.interrupted)).toBe(0);

        yield* Ref.set(b.descriptor, box);
        const after = yield* makeLaptop(database, offers, linking);
        yield* after.remote.start();
        yield* Deferred.await(thread.interruptedOnce);
        // Once the stop is recorded, nothing is owed there any more.
        yield* stoppedThere(after, delegated.taskId, null);
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        // The result here is still the cancel's.
        expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
        expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(layerQuietHttpServer)),
  );

  it.effect(
    "delegations stay in the peer project root unless worktree isolation is asked for",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const repo = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-remote-delegation-repo-",
          });
          const runGit = (args: ReadonlyArray<string>) =>
            spawner
              .exitCode(ChildProcess.make("git", [...args], { cwd: repo }))
              .pipe(Effect.tap((code) => Effect.sync(() => expect(code).toBe(0))));
          yield* runGit(["init", "-b", "main"]);
          yield* runGit([
            "-c",
            "user.email=test@example.com",
            "-c",
            "user.name=Test",
            "commit",
            "--allow-empty",
            "-m",
            "init",
          ]);
          // The peer defaults new threads to worktrees, which a task without worktree isolation must not inherit.
          const { thread, a } = yield* setupDelegation({
            box: { defaultThreadEnvMode: "worktree", workspaceRoot: repo },
          });
          const target = {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          };

          const shared = yield* a.call("delegate_task", {
            task: "Inspect the repo in place.",
            target,
            isolation: "shared",
            clientRequestId: "shared",
          });
          expect(shared.isError, JSON.stringify(shared.content)).toBe(false);
          expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({
            type: "root",
          });

          const omitted = yield* a.call("delegate_task", {
            task: "Inspect the repo with default isolation.",
            target,
            clientRequestId: "omitted",
          });
          expect(omitted.isError, JSON.stringify(omitted.content)).toBe(false);
          expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({
            type: "root",
          });

          const worktree = yield* a.call("delegate_task", {
            task: "Edit in a separate worktree.",
            target,
            isolation: "worktree",
            clientRequestId: "worktree",
          });
          expect(worktree.isError, JSON.stringify(worktree.content)).toBe(false);
          expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toMatchObject({
            type: "worktree",
            startFromOrigin: true,
          });
        }),
      ).pipe(Effect.provide(Layer.merge(layerQuietHttpServer, NodeServices.layer))),
  );
});
