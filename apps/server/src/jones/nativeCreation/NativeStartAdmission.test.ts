/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  WORKSPACE_MISSING_ERROR_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { runtimeBinding } from "@t3tools/provider-core/server/ProviderAdapter";
import * as StartAdmission from "../provider/StartAdmission.ts";
import * as Admission from "./NativeStartAdmission.ts";
import { CurrentEffectClaim, EffectClaimLost } from "../workspaceLifecycle/ActiveEffectClaim.ts";
import { PreparedStartCheckout } from "../workspaceLifecycle/PreparedStartCheckout.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Control from "../orchestration/ControlAdmission.ts";
import * as Refusals from "../startRefusal/Store.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { countSqlReads } from "../testing/SqlReads.testkit.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";

const threadId = ThreadId.make("thread:admission");
const runId = RunId.make("run:admission");
const attemptId = RunAttemptId.make("attempt:admission");
const providerThreadId = ProviderThreadId.make("provider:admission");
const instanceId = ProviderInstanceId.make("codex");
const sourceId = RunId.make("run:source");
const sourceAttemptId = RunAttemptId.make("attempt:source");
const provider = {
  id: providerThreadId,
  providerInstanceId: instanceId,
  driver: ProviderDriverKind.make("codex"),
  providerSessionId: ProviderSessionId.make("session:admission"),
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "original-native",
    strength: "strong",
  },
} as OrchestrationV2ProviderThread;
const run = {
  id: runId,
  threadId,
  providerThreadId,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "synthetic" },
  activeAttemptId: attemptId,
  status: "starting",
  userMessageId: MessageId.make("message:admission"),
  manualContinuationOfRunId: sourceId,
} as OrchestrationV2Run;

function fixture(
  options: {
    originalNativeId?: string;
    prefix?: "refused" | "crossed" | "unknown";
    unclaimed?: number;
    /** Settles the source start instead of cancelling it, with this failure code. */
    settledCode?: string | null;
    pruned?: boolean;
    generation?: string;
    chained?: boolean;
    recovery?: "exact" | "wrong-anchor" | "wrong-attempt" | "missing-checkout";
    delegation?:
      | "exact"
      | "wrong-type"
      | "missing-task"
      | "wrong-parent"
      | "wrong-child"
      | "wrong-run"
      | "wrong-attempt"
      | "wrong-sequence";
    /** A real store with the start's records, in place of the mocked ones. */
    store?: Projections.ProjectionStoreV2["Service"];
  } = {},
) {
  let lost = false;
  let stopped = false;
  let crosses = 0;
  const initialProvider = {
    ...provider,
    appThreadId: threadId,
    ...(options.generation === undefined
      ? {}
      : { runtimeIdentity: { runtimeGeneration: options.generation } }),
  } as OrchestrationV2ProviderThread;
  let currentProvider = initialProvider;
  const now = DateTime.makeUnsafe("2026-11-16T20:00:00Z");
  const reconciliation = CommandId.make(
    `command:runtime-reconcile:startup:${threadId}:${DateTime.formatIso(now)}`,
  );
  const ordinaryCommandId = CommandId.make("command:admission");
  const effect: Outbox.OrchestrationEffectV2 = {
    id:
      options.recovery !== undefined
        ? `effect:restart-resend:${runId}:${options.recovery === "wrong-anchor" ? ordinaryCommandId : reconciliation}`
        : options.delegation === undefined
          ? "effect:admission"
          : `effect:command:admission:provider-turn.start:${runId}`,
    commandId:
      options.recovery === undefined
        ? ordinaryCommandId
        : CommandId.make(`command:restart-resend:${runId}`),
    threadId,
    request: { type: "provider-turn.start", runId },
    status: "running",
    attemptCount: 1,
    availableAt: DateTime.formatIso(now),
    createdAt: DateTime.formatIso(now),
    updatedAt: DateTime.formatIso(now),
    leaseOwner: "original-worker",
    completedAt: null,
    lastError: null,
    payloadIdentity: JSON.stringify({ type: "provider-turn.start", runId }),
  };
  const source = {
    ...run,
    id: sourceId,
    activeAttemptId: sourceAttemptId,
    manualContinuationOfRunId: options.chained ? RunId.make("run:earlier-source") : undefined,
    status: "failed",
    startedAt: null,
  } as OrchestrationV2Run;
  const sourceAttempt = {
    id: sourceAttemptId,
    runId: sourceId,
    providerThreadId,
    nativeThreadId: options.originalNativeId,
    providerTurnId: "turn:source",
    reason: "initial",
    attemptOrdinal: 1,
    providerSettlement:
      options.unclaimed === undefined
        ? {
            runAttemptId: sourceAttemptId,
            providerTurnId: "turn:source",
            status: "failed",
            completedAt: now,
          }
        : null,
  };
  const sourceCommandId = CommandId.make("command:source");
  const sourceEffect = {
    ...effect,
    commandId: sourceCommandId,
    id: `effect:${sourceCommandId}:provider-turn.start:${sourceId}`,
    request: { type: "provider-turn.start" as const, runId: sourceId },
    status: options.settledCode === undefined ? ("cancelled" as const) : ("succeeded" as const),
    leaseOwner: null,
    attemptCount: options.unclaimed ?? 0,
    payloadIdentity: JSON.stringify({ type: "provider-turn.start", runId: sourceId }),
  };
  const sourceEvents = [
    {
      sequence: 1,
      commandId: sourceCommandId,
      event: {
        id: EventId.make("event:source-born"),
        type: "run.created",
        threadId,
        payload: { ...source, activeAttemptId: sourceAttemptId },
      },
    },
    {
      sequence: 2,
      commandId: sourceCommandId,
      event: {
        id: EventId.make("event:source-attempt"),
        type: "run-attempt.created",
        threadId,
        payload: { ...sourceAttempt, startedAt: null },
      },
    },
  ] as unknown as ReadonlyArray<
    import("@t3tools/contracts/orchestrationV2").OrchestrationV2StoredEvent
  >;
  const parentThreadId = ThreadId.make("thread:delegating-parent");
  const taskId = "node:delegated-start";
  let delegationPruned = false;
  const delegationEvents = [
    {
      type: "thread.created",
      threadId,
      payload: {
        id: threadId,
        lineage: {
          parentThreadId: options.delegation === "wrong-parent" ? threadId : parentThreadId,
          relationshipToParent: "subagent",
        },
        forkedFrom: { type: "node", nodeId: taskId },
      },
    },
    {
      type: "subagent.updated",
      threadId: parentThreadId,
      payload: {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId: options.delegation === "wrong-child" ? parentThreadId : threadId,
      },
    },
    {
      type: "run.created",
      threadId,
      payload: { ...run, id: options.delegation === "wrong-run" ? sourceId : runId },
    },
    {
      type: "run-attempt.created",
      threadId,
      payload: {
        id: options.delegation === "wrong-attempt" ? sourceAttemptId : attemptId,
        runId,
        providerThreadId,
      },
    },
  ]
    .filter((event) => options.delegation !== "missing-task" || event.type !== "subagent.updated")
    .map((event, index) => ({
      sequence: index + 1,
      commandId: effect.commandId,
      event,
    })) as unknown as ReadonlyArray<
    import("@t3tools/contracts/orchestrationV2").OrchestrationV2StoredEvent
  >;
  const check = Effect.suspend(() =>
    lost ? Effect.fail(new EffectClaimLost({ effectId: effect.id })) : Effect.void,
  );
  const dependencies = Layer.mergeAll(
    Layer.mock(Outbox.EffectOutboxV2)({
      allowsClaimedRecoveryStart: () => Effect.succeed(true),
      allowsClaimedContinuationStart: () => Effect.succeed(true),
      allowsClaimedTaskStart: () => Effect.succeed(true),
      listByThreadId: () => Effect.succeed(options.unclaimed === undefined ? [] : [sourceEffect]),
      get: () => Effect.succeedSome(sourceEffect),
    }),
    Layer.mock(Receipts.CommandReceiptStoreV2)({
      getByCommandId: (commandId) =>
        Effect.succeedSome({
          commandId,
          threadId: options.delegation === undefined ? threadId : parentThreadId,
          commandType:
            commandId === reconciliation
              ? "provider-runtime.reconcile"
              : options.delegation === undefined || options.delegation === "wrong-type"
                ? "message.dispatch"
                : "delegated_task.request",
          acceptedAt: now,
          resultSequence:
            commandId === sourceCommandId
              ? 2
              : options.delegation === undefined
                ? 1
                : options.delegation === "wrong-sequence"
                  ? 99
                  : delegationEvents.length,
          status: "accepted",
          error: null,
        }),
    }),
    Layer.mock(Sink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
      assertRuntimeStopStartAllowed: () =>
        Effect.suspend(() =>
          stopped ? Effect.fail(new Sink.EventSinkWriteError({ eventCount: 0 })) : Effect.void,
        ),
      readByCommandId: ({ commandId }) =>
        Stream.fromArray(
          commandId === reconciliation
            ? [
                {
                  sequence: 1,
                  commandId,
                  event: {
                    id: EventId.make("event:reconciled-run"),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: now,
                    payload: {
                      ...run,
                      startedAt: null,
                      activeAttemptId:
                        options.recovery === "wrong-attempt" ? sourceAttemptId : attemptId,
                    },
                  },
                },
              ]
            : commandId === effect.commandId && options.delegation !== undefined
              ? delegationPruned
                ? []
                : delegationEvents
              : options.pruned
                ? []
                : sourceEvents,
        ),
    }),
    options.store === undefined
      ? Layer.mock(Projections.ProjectionStoreV2)({
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                // The re-check names the attempt it admitted; the resume check reads the source.
                (filter?.attemptIds?.includes(attemptId) === true
                  ? {
                      thread: { archivedAt: null, deletedAt: null },
                      runs: [run],
                      attempts: [{ id: attemptId, runId, providerThreadId }],
                      providerThreads: [currentProvider],
                    }
                  : {
                      runs: [source],
                      attempts: [sourceAttempt],
                      providerThreads: [provider],
                      turnItems: [
                        { type: "error", failure: { code: options.settledCode ?? null } },
                      ],
                    }) as never,
            ),
        })
      : Layer.succeed(Projections.ProjectionStoreV2, options.store),
    Layer.mock(PreparedStartCheckout)({
      forClaim: () =>
        Effect.succeed(
          options.recovery === "missing-checkout"
            ? undefined
            : { matches: () => Effect.succeed(true), revalidate: () => Effect.void },
        ),
    }),
    Layer.mock(Control.ControlAdmission)({ assertOpen: () => Effect.void }),
    Layer.mock(Refusals.StartRefusals)({
      readPrefix: () => Effect.succeed({ state: options.prefix ?? "unknown" } as never),
      cross: () =>
        Effect.sync(() => {
          crosses++;
        }),
    }),
  );
  const claim = Layer.mock(CurrentEffectClaim)({
    nativeCustody: false,
    check,
    use: (operation) => check.pipe(Effect.andThen(Effect.suspend(() => operation(effect)))),
  });
  return {
    layer: Admission.layer.pipe(Layer.provide(dependencies), Layer.provideMerge(claim)),
    provider: initialProvider,
    replace: (generation: string, nativeId = "original-native") => {
      currentProvider = {
        ...initialProvider,
        runtimeIdentity: { ...initialProvider.runtimeIdentity, runtimeGeneration: generation },
        nativeThreadRef: { ...initialProvider.nativeThreadRef!, nativeId },
      } as OrchestrationV2ProviderThread;
      return runtimeBinding(currentProvider, generation)!;
    },
    pruneDelegation: () => {
      delegationPruned = true;
    },
    stop: () => {
      stopped = true;
    },
    lose: () => {
      lost = true;
    },
    crosses: () => crosses,
  };
}

it.effect("capture and repeated validation do not cross a prefix and observe a later Stop", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const owner = yield* StartAdmission.StartAdmission;
    const capture = yield* owner.capture({ threadId, run, attemptId, providerThread: provider });
    yield* capture.revalidate;
    assert.equal(f.crosses(), 0);
    f.stop();
    assert.isTrue(Exit.isFailure(yield* capture.revalidate.pipe(Effect.exit)));
  }).pipe(Effect.provide(f.layer));
});

it.effect.each(["missing", "stale", "exact", "replacement-native"] as const)(
  "runtime generation adoption requires the manager's exact successor: %s",
  (boundary) => {
    const f = fixture({ generation: "generation:original" });
    return Effect.gen(function* () {
      const owner = yield* StartAdmission.StartAdmission;
      const capture = yield* owner.capture({
        threadId,
        run,
        attemptId,
        providerThread: f.provider,
      });
      const binding = f.replace(
        "generation:successor",
        boundary === "replacement-native" ? "other-native" : undefined,
      );
      const result = yield* capture.revalidate.pipe(
        Effect.provideService(
          StartAdmission.CurrentBindingPublication,
          boundary === "missing"
            ? undefined
            : {
                previousGeneration:
                  boundary === "stale" ? "generation:unrelated" : "generation:original",
                binding,
              },
        ),
        Effect.exit,
      );
      assert.equal(Exit.isSuccess(result), boundary === "exact");
      if (boundary === "exact") {
        // The admitted successor is retained for subsequent calls without context.
        yield* capture.revalidate;
        f.replace("generation:unowned");
        assert.isTrue(Exit.isFailure(yield* capture.revalidate.pipe(Effect.exit)));
      }
      assert.equal(f.crosses(), 0);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("a lost original worker claim cannot be replaced by current projection state", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const owner = yield* StartAdmission.StartAdmission;
    const capture = yield* owner.capture({ threadId, run, attemptId, providerThread: provider });
    f.lose();
    assert.isTrue(Exit.isFailure(yield* capture.revalidate.pipe(Effect.exit)));
  }).pipe(Effect.provide(f.layer));
});

it.effect.each([undefined, "replacement-native", "original-native"])(
  "Resume uses original attempt identity: %s",
  (originalNativeId) => {
    const f = fixture(originalNativeId === undefined ? {} : { originalNativeId });
    return Effect.gen(function* () {
      const owner = yield* StartAdmission.StartAdmission;
      const capture = yield* owner.capture({ threadId, run, attemptId, providerThread: provider });
      assert.equal(
        yield* capture.classifyResume,
        originalNativeId === "original-native" ? "native_resume" : "held",
      );
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each([
  [0, false, "unsent"],
  [1, false, "held"],
  [0, true, "held"],
] as const)(
  "original cancelled effect count=%s, pruned=%s classifies %s",
  ([count, pruned, expected]) => {
    const f = fixture({ unclaimed: count, pruned });
    return Effect.gen(function* () {
      const owner = yield* StartAdmission.StartAdmission;
      const capture = yield* owner.capture({
        threadId,
        run,
        attemptId,
        providerThread: provider,
      });
      assert.equal(yield* capture.classifyResume, expected);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each([
  [1, WORKSPACE_MISSING_ERROR_CODE, "unsent"],
  [2, WORKSPACE_MISSING_ERROR_CODE, "held"],
  [1, null, "held"],
] as const)(
  "original settled effect count=%s, failure=%s classifies %s",
  ([count, settledCode, expected]) => {
    const f = fixture({ unclaimed: count, settledCode });
    return Effect.gen(function* () {
      const owner = yield* StartAdmission.StartAdmission;
      const capture = yield* owner.capture({ threadId, run, attemptId, providerThread: provider });
      assert.equal(yield* capture.classifyResume, expected);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect(
  "a chained source stays held even when its direct attempt has a refusal certificate",
  () => {
    const f = fixture({ prefix: "refused", chained: true });
    return Effect.gen(function* () {
      const owner = yield* StartAdmission.StartAdmission;
      const capture = yield* owner.capture({ threadId, run, attemptId, providerThread: provider });
      assert.equal(yield* capture.classifyResume, "held");
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each([
  "exact",
  "wrong-type",
  "missing-task",
  "wrong-parent",
  "wrong-child",
  "wrong-run",
  "wrong-attempt",
  "wrong-sequence",
] as const)("parent-owned delegation receipt requires its exact child birth: %s", (delegation) => {
  const f = fixture({ delegation });
  return Effect.gen(function* () {
    const owner = yield* StartAdmission.StartAdmission;
    const result = yield* owner
      .capture({ threadId, run, attemptId, providerThread: provider })
      .pipe(Effect.exit);
    assert.equal(Exit.isSuccess(result), delegation === "exact");
    if (Exit.isSuccess(result)) {
      yield* result.value.revalidate;
      f.pruneDelegation();
      assert.isTrue(Exit.isFailure(yield* result.value.revalidate.pipe(Effect.exit)));
    }
    assert.equal(f.crosses(), 0);
  }).pipe(Effect.provide(f.layer));
});

it.effect.each(["exact", "wrong-anchor", "wrong-attempt", "missing-checkout"] as const)(
  "a certified restart resend uses the accepted reconciliation for the exact run attempt: %s",
  (recovery) => {
    const f = fixture({ recovery });
    return Effect.gen(function* () {
      const owner = yield* StartAdmission.StartAdmission;
      const captured = yield* owner
        .capture({ threadId, run, attemptId, providerThread: f.provider })
        .pipe(Effect.exit);
      assert.equal(Exit.isSuccess(captured), recovery === "exact");
      if (Exit.isSuccess(captured)) {
        yield* captured.value.revalidate;
        assert.isDefined(captured.value.revalidateCheckout);
        yield* captured.value.revalidateCheckout!("/workspace");
      }
      assert.equal(f.crosses(), 0);
    }).pipe(Effect.provide(f.layer));
  },
);

// A start repeats this check dozens of times, so what one check reads must not grow with the
// thread. The last run used another provider thread, which makes a turn start read the whole history.
it.effect("a repeated check reads the same few rows on a short and a long thread", () =>
  Effect.gen(function* () {
    const rowsRead = Effect.fnUntraced(function* (earlierRuns: number) {
      const store = yield* Projections.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const earlierProviderThreadId = ProviderThreadId.make("provider:earlier");
      yield* store.apply(threadCreatedEvent("event:thread", makeThread(threadId, now)));
      const current = makeProviderThread(threadId, providerThreadId, now, { ...provider });
      yield* store.apply(providerThreadUpdatedEvent("event:provider", current));
      yield* store.apply(
        providerThreadUpdatedEvent(
          "event:earlier-provider",
          makeProviderThread(threadId, earlierProviderThreadId, now),
        ),
      );
      const addRun = Effect.fnUntraced(function* (
        id: RunId,
        ordinal: number,
        status: "completed" | "starting",
      ) {
        const starting = status === "starting";
        const owner = starting ? providerThreadId : earlierProviderThreadId;
        const attempt = starting ? attemptId : RunAttemptId.make(`attempt:${ordinal}`);
        const rootNodeId = NodeId.make(`node:${ordinal}`);
        const added = makeRun(threadId, id, now, {
          ordinal,
          status,
          rootNodeId,
          providerThreadId: owner,
          activeAttemptId: attempt,
          startedAt: starting ? null : now,
          completedAt: starting ? null : now,
        });
        yield* store.apply(runEvent(`event:run:${ordinal}`, "run.created", added));
        yield* store.apply({
          id: EventId.make(`event:attempt:${ordinal}`),
          type: "run-attempt.created",
          threadId,
          runId: id,
          occurredAt: now,
          payload: {
            id: attempt,
            runId: id,
            attemptOrdinal: 1,
            rootNodeId,
            providerInstanceId: instanceId,
            providerThreadId: owner,
            providerTurnId: null,
            reason: "initial",
            status: starting ? "pending" : "completed",
            startedAt: added.startedAt,
            completedAt: added.completedAt,
          },
        });
        return added;
      });
      for (let ordinal = 1; ordinal <= earlierRuns; ordinal++)
        yield* addRun(RunId.make(`run:${ordinal}`), ordinal, "completed");
      const starting = yield* addRun(runId, earlierRuns + 1, "starting");

      const f = fixture({ store });
      return yield* Effect.gen(function* () {
        const owner = yield* StartAdmission.StartAdmission;
        const capture = yield* owner.capture({
          threadId,
          run: starting,
          attemptId,
          providerThread: current,
        });
        return yield* countSqlReads(capture.revalidate);
      }).pipe(Effect.provide(f.layer));
    });
    const database = () =>
      Layer.fresh(
        Projections.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      );
    const short = yield* rowsRead(2).pipe(Effect.provide(database()));
    const long = yield* rowsRead(60).pipe(Effect.provide(database()));
    assert.deepEqual(long, short);
    // The thread, the run, its attempt and its provider thread.
    assert.equal(long.rows, 4);
  }),
);
