/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import {
  ProviderThreadId,
  ProviderSessionId,
  RunId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Switch from "../../orchestration-v2/ProviderSwitchService.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import {
  ExecutionSessionRevalidationError,
  ExecutionSessionRevalidationUnavailableError,
  WriterRetirementProofMissingError,
  prepareExecutionSession,
} from "./prepareExecutionSession.ts";

const isRevalidationUnavailable = Schema.is(ExecutionSessionRevalidationUnavailableError);
const isRevalidationError = Schema.is(ExecutionSessionRevalidationError);
const isRetirementProofMissing = Schema.is(WriterRetirementProofMissingError);
const isEventSinkWriteError = Schema.is(Sink.EventSinkWriteError);

it.effect.each(["no-proof", "wrong-proof", "no-release"] as const)(
  "a successful detach without the original retirement receipt refuses %s",
  (fault) =>
    Effect.gen(function* () {
      const fixture = makeFixture("restart_and_resume", fault);
      const error = yield* Effect.flip(fixture.start);
      assert.isTrue(
        fault === "no-release" ? isRetirementProofMissing(error) : isRevalidationError(error),
      );
      assert.deepEqual(fixture.order, fault === "no-release" ? [] : ["detach"]);
      assert.deepEqual(fixture.writes, []);
    }),
);

it.effect.each([
  { name: "a detached session that held no runtime", sourceLive: true, unrecorded: false },
  { name: "an ended session with a recorded generation", sourceLive: false, unrecorded: false },
  { name: "a released session with no recorded generation", sourceLive: false, unrecorded: true },
] as const)(
  "restart admits the replacement when the original writer is proved absent: $name",
  ({ sourceLive, unrecorded }) =>
    Effect.gen(function* () {
      const fixture = makeFixture(
        "restart_and_resume",
        "no-proof",
        false,
        retiredNativeDestination(),
        undefined,
        { absent: true, unrecordedGeneration: unrecorded, sourceLive },
      );
      const result = yield* fixture.start;
      assert.equal(result.providerSessionId, "self-configure:retirement-run:retirement-attempt");
      assert.equal(result.nativeThreadRef?.nativeId, "retired-native");
      assert.deepEqual(
        fixture.order,
        sourceLive ? ["detach", "persist", "open"] : ["persist", "open"],
      );
      assert.deepEqual(fixture.absenceProofs, [
        {
          threadId: ThreadId.make("retirement-thread"),
          providerSessionId: ProviderSessionId.make("retired-session"),
          runtimeGeneration: unrecorded ? undefined : "retired-generation",
        },
      ]);
      assert.deepEqual(
        fixture.writes[0]!.events.map((event) => event.type),
        sourceLive
          ? ["provider-session.detached", "provider-thread.updated"]
          : ["provider-thread.updated"],
      );
    }),
);

it.effect.each([
  { name: "a recorded generation", unrecorded: false },
  { name: "no recorded generation", unrecorded: true },
] as const)(
  "restart stays refused while the original writer with $name is not proved absent",
  ({ unrecorded }) =>
    Effect.gen(function* () {
      for (const sourceLive of [true, false]) {
        const fixture = makeFixture(
          "restart_and_resume",
          "no-proof",
          false,
          retiredNativeDestination(),
          undefined,
          { absent: false, unrecordedGeneration: unrecorded, sourceLive },
        );
        const error = yield* Effect.flip(fixture.start);
        assert.isTrue(isRevalidationError(error));
        assert.equal(
          isRevalidationError(error) ? error.cause : undefined,
          unrecorded
            ? "The original writer has no exact captured retirement binding."
            : "Detachment did not retain the original writer retirement.",
        );
        assert.lengthOf(fixture.absenceProofs, 1);
        assert.deepEqual(fixture.order, sourceLive ? ["detach"] : []);
        assert.deepEqual(fixture.writes, []);
      }
    }),
);

it.effect("a retirement receipt for another writer is refused even when absence is claimed", () =>
  Effect.gen(function* () {
    const fixture = makeFixture(
      "restart_and_resume",
      "wrong-proof",
      false,
      retiredNativeDestination(),
      undefined,
      { absent: true },
    );
    const error = yield* Effect.flip(fixture.start);
    assert.isTrue(isRevalidationError(error));
    assert.equal(
      isRevalidationError(error) ? error.cause : undefined,
      "Retirement receipt belongs to another provider writer.",
    );
    assert.deepEqual(fixture.absenceProofs, []);
    assert.deepEqual(fixture.order, ["detach"]);
    assert.deepEqual(fixture.writes, []);
  }),
);

/** The account switch destination continues the original writer's native conversation. */
function retiredNativeDestination() {
  return {
    marked: false,
    wait: Effect.void,
    provider: {
      id: ProviderThreadId.make("target-provider"),
      appThreadId: ThreadId.make("retirement-thread"),
      ownerNodeId: null,
      providerInstanceId: ProviderInstanceId.make("target"),
      driver: ProviderDriverKind.make("codex"),
      providerSessionId: ProviderSessionId.make("target-session"),
      nativeThreadRef: {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "retired-native",
        strength: "strong",
      },
    } as unknown as OrchestrationV2ProviderThread,
  };
}

it.effect(
  "retirement persists the released identity before returning for restart and handoff; retries keep event IDs",
  () =>
    Effect.gen(function* () {
      for (const transition of ["restart_and_resume", "create_with_handoff"] as const) {
        const fixture = makeFixture(transition);
        yield* fixture.start;
        const firstIds = fixture.writes[0]!.events.map((event) => event.id);
        yield* fixture.start;
        assert.deepEqual(fixture.order, ["detach", "persist", "open", "detach", "persist", "open"]);
        assert.deepEqual(
          fixture.writes[1]!.events.map((event) => event.id),
          firstIds,
        );
        const write = fixture.writes[0]!;
        assert.equal(write.activeAttemptId, fixture.projection.runs[0]!.activeAttemptId);
        assert.equal(write.expectedStatus, "starting");
        const detached = write.events[0]!;
        assert.equal(detached.type, "provider-session.detached");
        assert.equal(
          detached.providerInstanceId,
          fixture.projection.providerSessions[0]!.providerInstanceId,
        );
        if (detached.type === "provider-session.detached")
          assert.equal(
            detached.payload.providerSessionId,
            fixture.projection.providerSessions[0]!.id,
          );
        assert.deepEqual(
          write.events.map((event) => event.type),
          transition === "restart_and_resume"
            ? ["provider-session.detached", "provider-thread.updated"]
            : ["provider-session.detached"],
        );
      }
    }),
);

it.effect(
  "retirement failure, persistence failure and stale attempt each prevent replacement opening",
  () =>
    Effect.gen(function* () {
      for (const fault of ["detach", "persist", "stale"] as const) {
        const fixture = makeFixture("create_with_handoff", fault);
        const result = yield* Effect.exit(fixture.start);
        assert.equal(result._tag, "Failure");
        assert.deepEqual(fixture.order, fault === "detach" ? ["detach"] : ["detach", "persist"]);
      }
    }),
);

it.effect.each(["idle", "busy", "unloaded"] as const)(
  "preserves the native conversation when checkout recovery changes the working directory (%s)",
  (state) =>
    Effect.gen(function* () {
      const fixture = makeFixture("reuse", undefined, false, undefined, state);
      const result = yield* Effect.result(fixture.start);
      if (state === "busy") {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.equal(result.failure._tag, "WorkspaceRecoveryProviderBusyError");
        assert.deepEqual(fixture.order, []);
        return;
      }
      assert.equal(result._tag, "Success");
      if (result._tag !== "Success") return;
      const old = fixture.projection.providerThreads[0]!;
      assert.notEqual(result.success.providerSessionId, old.providerSessionId);
      assert.deepEqual(result.success.nativeThreadRef, old.nativeThreadRef);
      assert.deepEqual(
        fixture.order,
        state === "idle" ? ["detach", "persist", "open"] : ["persist", "open"],
      );
    }),
);

function makeFixture(
  transition: "restart_and_resume" | "create_with_handoff" | "switch_model_in_session" | "reuse",
  fault?:
    | "detach"
    | "persist"
    | "stale"
    | "selection"
    | "read"
    | "read-persist"
    | "read-stale"
    | "no-proof"
    | "wrong-proof"
    | "no-release",
  continuation = false,
  retirement?: {
    readonly marked: boolean;
    readonly wait: Effect.Effect<void>;
    readonly stoppedBinding?: ProviderRuntimeBinding;
    readonly provider?: OrchestrationV2ProviderThread;
    readonly stopped?: boolean;
    /** The selected provider process currently takes no new conversations. */
    readonly refusesNew?: boolean;
  },
  recoverySession?: "idle" | "busy" | "unloaded",
  writerAbsence?: {
    readonly absent: boolean;
    /** The released writer no longer records a runtime generation. */
    readonly unrecordedGeneration?: boolean;
    /** The manager's session is live in the projection and gets detached first. */
    readonly sourceLive?: boolean;
  },
) {
  const previousWorkspace =
    recoverySession === undefined ? undefined : "/removed-recovery-checkout";
  const projection = {
    thread: {
      id: ThreadId.make("retirement-thread"),
      // The conversation being replaced still names the original writer as its provider.
      activeProviderThreadId:
        writerAbsence === undefined ? null : ProviderThreadId.make("retired-provider"),
      modelSelection: { instanceId: ProviderInstanceId.make("target"), model: "synthetic" },
    },
    runs: [
      {
        id: RunId.make("retirement-run"),
        threadId: ThreadId.make("retirement-thread"),
        ordinal: 2,
        startedAt: null,
        providerThreadId: retirement?.provider?.id ?? ProviderThreadId.make("target-provider"),
        activeAttemptId: RunAttemptId.make("retirement-attempt"),
        providerInstanceId: ProviderInstanceId.make("target"),
        modelSelection: { instanceId: ProviderInstanceId.make("target"), model: "synthetic" },
        ...(continuation ? { restartContinuationOfRunId: RunId.make("crashed-source") } : {}),
      },
    ],
    providerThreads: [
      retirement?.provider ?? {
        id: ProviderThreadId.make("target-provider"),
        appThreadId: ThreadId.make("retirement-thread"),
        providerInstanceId: ProviderInstanceId.make("target"),
        driver: ProviderDriverKind.make("codex"),
        providerSessionId: ProviderSessionId.make("target-session"),
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "target-native",
          strength: "strong",
        },
        runtimeIdentity: { runtimeGeneration: "target-generation" },
      },
      {
        id: ProviderThreadId.make("retired-provider"),
        appThreadId: ThreadId.make("retirement-thread"),
        ownerNodeId: null,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("source"),
        providerSessionId: ProviderSessionId.make("retired-session"),
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "retired-native",
          strength: "strong",
        },
        ...(writerAbsence?.unrecordedGeneration === true
          ? {}
          : { runtimeIdentity: { runtimeGeneration: "retired-generation" } }),
      },
    ],
    providerSessions: [
      {
        id: ProviderSessionId.make(
          recoverySession === undefined ? "retired-session" : "target-session",
        ),
        providerInstanceId: ProviderInstanceId.make(
          recoverySession === undefined ? "source" : "target",
        ),
        driver: ProviderDriverKind.make("codex"),
        cwd: previousWorkspace,
        capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  const order: string[] = [];
  const absenceProofs: Array<
    Parameters<NonNullable<Sessions.ProviderSessionManagerV2Shape["proveThreadWriterAbsent"]>>[0]
  > = [];
  const writes: Array<Parameters<Sink.EventSinkV2Shape["writeIfRunCurrent"]>[0]> = [];
  const start = prepareExecutionSession(
    projection.runs[0]!,
    projection.providerThreads[0]!,
    projection,
    fault === "selection"
      ? Effect.fail(
          new ExecutionSessionRevalidationError({
            runId: projection.runs[0]!.id,
            cause: "Selection changed while retirement was pending.",
          }),
        )
      : fault === "read" || fault === "read-persist" || fault === "read-stale"
        ? Effect.fail(
            new ExecutionSessionRevalidationUnavailableError({
              runId: projection.runs[0]!.id,
              cause: new Error("private database read"),
            }),
          )
        : Effect.void,
    previousWorkspace,
  ).pipe(
    Effect.tap(
      Effect.sync(() => {
        order.push("open");
      }),
    ),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(Switch.ProviderSwitchServiceV2)({
          plan: () =>
            Effect.succeed({
              instanceChanged: true,
              modelChanged: true,
              targetProviderThreadId: null,
              releaseProviderSessionIds:
                transition === "switch_model_in_session" ||
                transition === "reuse" ||
                fault === "no-release" ||
                writerAbsence?.sourceLive === false
                  ? []
                  : [projection.providerSessions[0]!.id],
              transition: { type: transition },
            }),
        }),
        Layer.mock(Sessions.ProviderSessionManagerV2)({
          captureThreadRetirement: (binding) =>
            Effect.succeed(
              fault === "no-proof"
                ? null
                : {
                    binding,
                    awaitRetired: Effect.succeed({
                      binding:
                        fault === "wrong-proof"
                          ? { ...binding, nativeThreadId: "foreign-native" }
                          : binding,
                      evidence: "thread_closed" as const,
                    }),
                  },
            ),
          proveThreadWriterAbsent: (input) =>
            Effect.sync(() => {
              absenceProofs.push(input);
              return writerAbsence?.absent ?? false;
            }),
          awaitThreadRetirement: () => retirement?.wait ?? Effect.void,
          get: () =>
            recoverySession === "idle" || recoverySession === "busy"
              ? Effect.succeedSome({
                  hasPendingBackgroundWork: Effect.succeed(recoverySession === "busy"),
                } as never)
              : Effect.succeedNone,
          hasRetiredWriter: () => Effect.succeed(retirement?.marked ?? false),
          refusesNewConversations: () => Effect.succeed(retirement?.refusesNew ?? false),
          detach: Effect.fn("PrepareExecutionSessionTest.detach")(function* ({
            providerSessionId,
            threadId,
            requireWriterRetirement,
          }) {
            assert.isTrue(requireWriterRetirement);
            assert.equal(threadId, projection.thread.id);
            assert.equal(providerSessionId, projection.providerSessions[0]!.id);
            order.push("detach");
            if (fault === "detach")
              return yield* new Sessions.ProviderSessionCloseError({ providerSessionId });
          }),
        }),
        Layer.mock(Sink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
          readStoppedRuntime: () => Effect.succeed(retirement?.stoppedBinding ?? null),
          hasStoppedRuntime: () => Effect.succeed(retirement?.stopped ?? false),
          writeIfRunCurrent: Effect.fn("PrepareExecutionSessionTest.writeIfRunCurrent")(
            function* (input) {
              order.push("persist");
              writes.push(input);
              if (fault === "persist" || fault === "read-persist")
                return yield* new Sink.EventSinkWriteError({ eventCount: input.events.length });
              return { committed: fault !== "stale" && fault !== "read-stale", storedEvents: [] };
            },
          ),
        }),
      ),
    ),
  );
  return { projection, start, order, writes, absenceProofs };
}

it.effect.each(["switch_model_in_session", "create_with_handoff"] as const)(
  "a %s owner continuation reserves a fresh logical session",
  (transition) =>
    Effect.gen(function* () {
      const fixture = makeFixture(transition, undefined, true);
      yield* fixture.start;
      const update = fixture.writes[0]!.events.find(
        (event) => event.type === "provider-thread.updated",
      );
      assert.isDefined(update);
      if (update?.type === "provider-thread.updated") {
        assert.notEqual(
          update.payload.providerSessionId,
          fixture.projection.providerThreads[0]!.providerSessionId,
        );
        assert.equal(
          update.payload.providerSessionId,
          `self-configure:${fixture.projection.runs[0]!.id}:${fixture.projection.runs[0]!.activeAttemptId}`,
        );
      }
      assert.equal(fixture.writes[0]!.expectedStatus, "starting");
    }),
);

it.effect(
  "a selection changed during retirement prevents replacement persistence and opening",
  () =>
    Effect.gen(function* () {
      const fixture = makeFixture("restart_and_resume", "selection");
      const result = yield* Effect.exit(fixture.start);
      assert.equal(result._tag, "Failure");
      assert.deepEqual(fixture.order, ["detach"]);
      assert.deepEqual(fixture.writes, []);
    }),
);

it.effect("a failed read after retirement stays unavailable rather than a selection mismatch", () =>
  Effect.gen(function* () {
    const fixture = makeFixture("restart_and_resume", "read");
    const error = yield* Effect.flip(fixture.start);
    assert.isTrue(isRevalidationUnavailable(error));
    assert.notInclude(String(error), "selection changed");
    assert.notInclude(String(error), "private database read");
    assert.deepEqual(fixture.order, ["detach", "persist"]);
    assert.deepEqual(
      fixture.writes[0]!.events.map((event) => event.type),
      ["provider-session.detached"],
    );
  }),
);

it.effect.each(["read-persist", "read-stale"] as const)(
  "recording completed retirement after an unavailable read still refuses %s before open",
  (fault) =>
    Effect.gen(function* () {
      const fixture = makeFixture("restart_and_resume", fault);
      const error = yield* Effect.flip(fixture.start);
      assert.isTrue(
        fault === "read-persist" ? isEventSinkWriteError(error) : isRevalidationError(error),
      );
      assert.deepEqual(fixture.order, ["detach", "persist"]);
      assert.equal(fixture.writes[0]!.expectedStatus, "starting");
      assert.equal(fixture.writes[0]!.activeAttemptId, fixture.projection.runs[0]!.activeAttemptId);
      assert.deepEqual(
        fixture.writes[0]!.events.map((event) => event.type),
        ["provider-session.detached"],
      );
    }),
);

it.effect(
  "a cancelled transfer's source stays non-reusable; preparation waits before revalidation and persists the fresh key",
  () =>
    Effect.gen(function* () {
      for (const stale of [false, true]) {
        const entered = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const fixture = makeFixture("reuse", stale ? "selection" : undefined, false, {
          marked: true,
          wait: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(released))),
        });
        const preparing = yield* fixture.start.pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(entered);
        assert.deepEqual(fixture.order, []);
        assert.deepEqual(fixture.writes, []);
        yield* Deferred.succeed(released, undefined);
        const result = yield* Fiber.join(preparing);
        assert.equal(result._tag, stale ? "Failure" : "Success");
        if (stale) assert.deepEqual(fixture.writes, []);
        else {
          assert.equal(fixture.writes[0]!.expectedStatus, "starting");
          const update = fixture.writes[0]!.events.find(
            (event) => event.type === "provider-thread.updated",
          );
          assert.equal(update?.type, "provider-thread.updated");
          if (update?.type === "provider-thread.updated")
            assert.equal(
              update.payload.providerSessionId,
              `self-configure:${fixture.projection.runs[0]!.id}:${fixture.projection.runs[0]!.activeAttemptId}`,
            );
        }
      }
    }),
);

it.effect("an unmarked reusable runtime keeps its logical session and writes no replacement", () =>
  Effect.gen(function* () {
    const fixture = makeFixture("reuse");
    const result = yield* fixture.start;
    assert.strictEqual(result, fixture.projection.providerThreads[0]);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.order, ["open"]);
  }),
);

function pooledDestination(
  status: OrchestrationV2ProviderThread["status"],
  firstRunOrdinal: number,
): OrchestrationV2ProviderThread {
  return {
    id: ProviderThreadId.make("target-provider"),
    appThreadId: ThreadId.make("retirement-thread"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("target"),
    providerSessionId: ProviderSessionId.make("target-pool"),
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status,
    firstRunOrdinal,
    lastRunOrdinal: 2,
  } as OrchestrationV2ProviderThread;
}

it.effect.each(["active", "not_loaded"] as const)(
  "a fresh %s handoff reservation gets a new key when its pool has a retired writer",
  (status) =>
    Effect.gen(function* () {
      const provider = pooledDestination(status, 2);
      const fixture = makeFixture("create_with_handoff", undefined, false, {
        marked: true,
        wait: Effect.void,
        provider,
      });
      const result = yield* fixture.start;
      assert.equal(result.providerSessionId, "self-configure:retirement-run:retirement-attempt");
      assert.equal(result.nativeThreadRef, null);
      assert.deepEqual(fixture.order, ["detach", "persist", "open"]);
      assert.deepEqual(
        fixture.writes[0]!.events.map((event) => event.type),
        ["provider-session.detached", "provider-thread.updated"],
      );
      assert.equal(fixture.writes[0]!.runtimeIdentityBoundary?.expectedGeneration, null);
      if (status === "active") {
        assert.equal(fixture.writes[0]!.expectedProviderThreadId, provider.id);
        assert.isUndefined(
          fixture.writes[0]!.runtimeIdentityBoundary?.expectedActiveProviderThreadId,
        );
      }
      assert.equal(
        fixture.writes[0]!.runtimeIdentityBoundary?.expectedProviderThreadIdentity
          ?.providerSessionId,
        provider.providerSessionId,
      );
    }),
);

it.effect.each(["prior reservation", "native reference"] as const)(
  "an active destination with a %s still needs exact retirement proof",
  (evidence) =>
    Effect.gen(function* () {
      const provider =
        evidence === "prior reservation"
          ? pooledDestination("active", 1)
          : {
              ...pooledDestination("active", 2),
              nativeThreadRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: "unknown-writer",
                strength: "strong" as const,
              },
            };
      const fixture = makeFixture("reuse", undefined, false, {
        marked: true,
        wait: Effect.void,
        provider,
      });
      const error = yield* Effect.flip(fixture.start);
      assert.isTrue(isRevalidationError(error));
      assert.deepEqual(fixture.order, []);
      assert.deepEqual(fixture.writes, []);
    }),
);

it.effect.each(["exact", "wrong-session", "wrong-native", "unknown", "new-generation"] as const)(
  "ordinary send after Stop requires exact completed proof: %s",
  (mode) =>
    Effect.gen(function* () {
      const binding: ProviderRuntimeBinding = {
        threadId: ThreadId.make("retirement-thread"),
        providerThreadId: ProviderThreadId.make("stopped-provider"),
        providerSessionId: ProviderSessionId.make("stopped-session"),
        providerInstanceId: ProviderInstanceId.make("target"),
        driver: ProviderDriverKind.make("codex"),
        nativeThreadId: "stopped-native",
        runtimeGeneration: "stopped-generation",
      };
      const provider = {
        id: binding.providerThreadId,
        appThreadId: binding.threadId,
        providerSessionId: binding.providerSessionId,
        providerInstanceId: binding.providerInstanceId,
        driver: binding.driver,
        nativeThreadRef: {
          driver: binding.driver,
          nativeId: binding.nativeThreadId,
          strength: "strong",
        },
        ...(mode === "new-generation"
          ? { runtimeIdentity: { runtimeGeneration: "current-generation" } }
          : {}),
      } as unknown as OrchestrationV2ProviderThread;
      const fixture = makeFixture("reuse", undefined, false, {
        marked: false,
        wait: Effect.void,
        provider,
        stopped: mode !== "unknown" && mode !== "new-generation",
        stoppedBinding: {
          ...binding,
          ...(mode === "wrong-session"
            ? { providerSessionId: ProviderSessionId.make("foreign-session") }
            : {}),
          ...(mode === "wrong-native" ? { nativeThreadId: "foreign-native" } : {}),
        },
      });
      const result = yield* fixture.start;
      if (mode === "exact") {
        assert.equal(result.providerSessionId, "self-configure:retirement-run:retirement-attempt");
        assert.deepEqual(result.nativeThreadRef, provider.nativeThreadRef);
        assert.deepEqual(fixture.writes[0]!.runtimeIdentityBoundary, {
          expectedGeneration: null,
          expectedActiveProviderThreadId: provider.id,
          expectedProviderThreadIdentity: {
            id: provider.id,
            appThreadId: provider.appThreadId,
            driver: provider.driver,
            providerInstanceId: provider.providerInstanceId,
            providerSessionId: provider.providerSessionId,
            nativeThreadRef: provider.nativeThreadRef,
          },
        });
      } else {
        assert.strictEqual(result, provider);
        assert.deepEqual(fixture.writes, []);
      }
    }),
);

it.effect.each([true, false])(
  "a fresh Codex destination needs the skipped-over writer detached: %s",
  (absent) =>
    Effect.gen(function* () {
      // The provider picked in between never started, so the original writer is still current.
      const fixture = makeFixture(
        "restart_and_resume",
        "no-proof",
        false,
        { marked: false, wait: Effect.void, provider: pooledDestination("active", 2) },
        undefined,
        { absent, sourceLive: false },
      );
      const result = yield* Effect.result(fixture.start);
      assert.isTrue(fixture.absenceProofs[0]?.startsNewConversation);
      if (absent) {
        assert.equal(result._tag, "Success");
        assert.deepEqual(fixture.order, ["persist", "open"]);
      } else {
        assert.isTrue(result._tag === "Failure" && isRevalidationError(result.failure));
        assert.deepEqual(fixture.order, []);
      }
    }),
);

it.effect.each([
  { name: "its exit is proved", absent: true, starts: true },
  { name: "its exit is not proved", absent: false, proofs: 1 },
  { name: "a crash cut its last turn off", absent: true, last: "cancelled" },
  { name: "nothing was selected in between", absent: true, skipped: false },
  { name: "this continues a crashed turn", absent: true, continuation: true },
] as const)(
  "returning to the original writer after a selection that never started: $name",
  ({ absent, ...given }) =>
    Effect.gen(function* () {
      const destination = retiredNativeDestination();
      const fixture = makeFixture(
        "restart_and_resume",
        "no-proof",
        "continuation" in given,
        {
          ...destination,
          provider: { ...destination.provider, id: ProviderThreadId.make("retired-provider") },
        },
        undefined,
        { absent, sourceLive: false },
      );
      const run = fixture.projection.runs[0]!;
      const earlier = [
        {
          ...run,
          id: RunId.make("finished-run"),
          ordinal: 0,
          startedAt: DateTime.makeUnsafe(0),
          status: "last" in given ? given.last : "completed",
        },
        {
          ...run,
          id: RunId.make("refused-run"),
          ordinal: 1,
          status: "failed",
          providerInstanceId: ProviderInstanceId.make("another"),
        },
      ] as ReadonlyArray<OrchestrationV2Run>;
      (fixture.projection.runs as Array<OrchestrationV2Run>).push(
        ...("skipped" in given ? earlier.slice(0, 1) : earlier),
      );
      // The fixture's other writer has the same id; here the destination is that one writer.
      (fixture.projection.providerThreads as Array<OrchestrationV2ProviderThread>).splice(1);
      const starts = "starts" in given;
      const result = yield* Effect.result(fixture.start);
      assert.lengthOf(fixture.absenceProofs, starts || "proofs" in given ? 1 : 0);
      assert.equal(result._tag, starts ? "Success" : "Failure");
      assert.deepEqual(fixture.order, starts ? ["persist", "open"] : []);
    }),
);

it.effect.each([
  { name: "a fresh conversation", bound: false, refusesNew: true, moves: true },
  { name: "a fresh conversation on a healthy process", bound: false, refusesNew: false },
  { name: "an existing conversation", bound: true, refusesNew: true },
])(
  "only a fresh conversation leaves a process that refuses new ones: $name",
  ({ bound, refusesNew, moves = false }) =>
    Effect.gen(function* () {
      const pooled = pooledDestination("active", 2);
      const provider = bound
        ? { ...retiredNativeDestination().provider, providerSessionId: pooled.providerSessionId }
        : pooled;
      const fixture = makeFixture("reuse", undefined, false, {
        marked: false,
        wait: Effect.void,
        provider,
        refusesNew,
      });
      const result = yield* fixture.start;
      assert.equal(
        result.providerSessionId,
        moves ? "self-configure:retirement-run:retirement-attempt" : pooled.providerSessionId,
      );
      assert.deepEqual(fixture.order, moves ? ["persist", "open"] : ["open"]);
    }),
);
