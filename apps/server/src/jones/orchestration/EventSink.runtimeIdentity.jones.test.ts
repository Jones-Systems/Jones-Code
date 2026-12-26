import { assert, it, describe } from "@effect/vitest";
import { EventId, ThreadId, ProviderThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeEvidenceCapture } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  unobservedRuntimeIdentity,
  hasUnknownRuntimeBinding,
  ProviderAdapterTurnStartError,
  ProviderRuntimeBindingError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Cause from "effect/Cause";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { ProviderEventOriginStaleError } from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import {
  classifyProviderRuntimeBindingFailure,
  providerRuntimeBindingFailureCode,
  providerRuntimeBindingFailureCodeFromCause,
} from "@t3tools/provider-core/server/jones/ProviderRuntimeBindingDiagnostics";

const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);
const testLayer = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(Layer.merge(stores, SqlitePersistence.layerMemory))),
);
const decodeThread = Schema.decodeUnknownSync(OrchestrationV2AppThread);
const decodeProviderThread = Schema.decodeUnknownSync(OrchestrationV2ProviderThread);
const now = DateTime.makeUnsafe("2026-09-01T00:00:00.000Z");

const seedOwner = (revision: number, generation = "producer-1") =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const app = decodeThread({
      createdBy: "user",
      creationSource: "web",
      id: "app-thread",
      projectId: "project",
      title: "Runtime identity",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "requested" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: "provider-thread",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "app-thread" },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    });
    const owner = decodeProviderThread({
      id: "provider-thread",
      driver: "codex",
      providerInstanceId: "codex",
      providerSessionId: "session",
      appThreadId: app.id,
      ownerNodeId: null,
      nativeThreadRef: { driver: "codex", nativeId: "native-thread", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      runtimeIdentity: {
        runtimeGeneration: generation,
        evidenceRevision: revision,
        requested: {
          providerInstanceId: "codex",
          providerDriver: "codex",
          model: "current-request",
          serviceTier: null,
        },
        observed: {
          backend: { status: "unknown" },
          model: { status: "observed", value: "native-current", sourceEvent: "native" },
          account: { status: "unavailable", reason: "Not attested." },
          serviceTier: { status: "unavailable", reason: "Not reported." },
        },
      },
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("thread-created"),
          type: "thread.created",
          threadId: app.id,
          occurredAt: now,
          payload: app,
        },
        {
          id: EventId.make("owner-bound"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload: owner,
        },
      ],
    });
    if (
      owner.providerSessionId === null ||
      owner.nativeThreadRef === null ||
      owner.nativeThreadRef.nativeId === null
    ) {
      return yield* Effect.die(new Error("Runtime evidence fixture requires a native binding"));
    }
    const capture: ProviderRuntimeEvidenceCapture = {
      threadId: app.id,
      providerThreadId: owner.id,
      providerSessionId: owner.providerSessionId,
      providerInstanceId: owner.providerInstanceId,
      driver: owner.driver,
      nativeThreadId: owner.nativeThreadRef.nativeId,
      runtimeGeneration: "producer-1",
      evidenceRevision: 1,
    };
    return { sink, projection, app, owner, capture };
  });

it.effect.each([
  {
    title: "rejects retirement after the active conversation changes",
    expected: "provider-thread",
  },
  {
    title: "rejects a retirement guard naming a different provider record",
    expected: "replacement-thread",
  },
])("$title", ({ expected }) =>
  Effect.gen(function* () {
    const { sink, projection, app, owner } = yield* seedOwner(1);
    const replacement = { ...owner, id: ProviderThreadId.make("replacement-thread") };
    yield* sink.write({
      events: [
        {
          id: EventId.make("replacement-selected"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload: replacement,
        },
      ],
    });
    const stored = yield* sink.write({
      runtimeIdentityBoundary: {
        expectedGeneration: "producer-1",
        expectedActiveProviderThreadId: ProviderThreadId.make(expected),
      },
      events: [
        {
          id: EventId.make("old-runtime-retired"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload: { ...owner, runtimeIdentity: undefined },
        },
      ],
    });
    assert.equal(stored.length, 0);
    const records = yield* projection.getThreadRecords(app.id, ["providerThreads"]);
    assert.equal(records.thread.activeProviderThreadId, replacement.id);
    assert.deepEqual(
      records.providerThreads.find((row) => row.id === owner.id),
      owner,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  {
    title: "allows pinned generation evidence revision advance without blocking terminal state",
    revision: 2,
    pinned: true,
    committed: true,
  },
  {
    title: "allows pinned generation evidence revision equality",
    revision: 1,
    pinned: true,
    committed: true,
  },
  {
    title: "rejects pinned generation evidence revision regression",
    revision: 0,
    pinned: true,
    committed: false,
  },
  {
    title: "rejects unpinned evidence revision advance",
    revision: 2,
    pinned: false,
    committed: false,
  },
  {
    title: "allows unpinned evidence revision equality",
    revision: 1,
    pinned: false,
    committed: true,
  },
])("$title", ({ revision, pinned, committed }) =>
  Effect.gen(function* () {
    const { sink, projection, app, owner, capture } = yield* seedOwner(revision);
    const { runtimeGeneration: _generation, ...unpinned } = capture;
    const staleSnapshot = {
      ...owner,
      status: "idle" as const,
      runtimeIdentity: {
        ...owner.runtimeIdentity!,
        requested: { ...owner.runtimeIdentity!.requested, model: "stale-request" },
        observed: { ...owner.runtimeIdentity!.observed, model: { status: "unknown" as const } },
      },
    };
    const stored = yield* sink.write({
      runtimeEvidence: pinned ? capture : unpinned,
      events: [
        {
          id: EventId.make("terminal-state"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload: staleSnapshot,
        },
      ],
    });
    assert.equal(stored.length, committed ? 1 : 0);
    const row = (yield* projection.getThreadRecords(app.id, ["providerThreads"]))
      .providerThreads[0]!;
    assert.equal(row.status, committed ? "idle" : "active");
    assert.deepEqual(
      row.runtimeIdentity,
      owner.runtimeIdentity,
      "late snapshots must preserve newer requested and observed evidence",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects a producer replaced after normalization and before commit", () =>
  Effect.gen(function* () {
    const { sink, projection, app, owner, capture } = yield* seedOwner(1);
    const normalized = {
      id: EventId.make("late-provider-state"),
      type: "provider-thread.updated" as const,
      threadId: app.id,
      occurredAt: now,
      payload: { ...owner, status: "idle" as const },
    };
    const normalizedReady = yield* Deferred.make<void>();
    const commit = yield* Deferred.make<void>();
    const writer = yield* Effect.gen(function* () {
      yield* Deferred.succeed(normalizedReady, undefined);
      yield* Deferred.await(commit);
      return yield* sink.write({ runtimeEvidence: capture, events: [normalized] });
    }).pipe(Effect.forkChild);
    yield* Deferred.await(normalizedReady);
    yield* sink.write({
      runtimeIdentityBoundary: { expectedGeneration: "producer-1" },
      events: [
        {
          id: EventId.make("replacement-boundary"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload: {
            ...owner,
            runtimeIdentity: { ...owner.runtimeIdentity!, runtimeGeneration: "producer-2" },
          },
        },
      ],
    });
    yield* Deferred.succeed(commit, undefined);
    assert.deepEqual(yield* Fiber.join(writer), []);
    const current = (yield* projection.getThreadRecords(app.id, ["providerThreads"]))
      .providerThreads[0]!;
    assert.equal(current.status, "active");
    assert.equal(current.runtimeIdentity?.runtimeGeneration, "producer-2");
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  { title: "app thread", change: { threadId: "another-app" } },
  { title: "provider thread", change: { providerThreadId: "another-owner" } },
  { title: "generation", change: { runtimeGeneration: "other-producer" } },
  { title: "native thread", change: { nativeThreadId: "other-native" } },
  { title: "provider session", change: { providerSessionId: "other-session" } },
  { title: "provider instance", change: { providerInstanceId: "other-instance" } },
  { title: "driver", change: { driver: "claudeAgent" } },
])("rejects captured runtime $title drift", ({ change }) =>
  Effect.gen(function* () {
    const { sink, app, owner, capture } = yield* seedOwner(1);
    if ("threadId" in change) {
      const otherThreadId = ThreadId.make(change.threadId);
      yield* sink.write({
        events: [
          {
            id: EventId.make("other-thread-created"),
            type: "thread.created",
            threadId: otherThreadId,
            occurredAt: now,
            payload: {
              ...app,
              id: otherThreadId,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: otherThreadId,
              },
            },
          },
        ],
      });
    }
    const altered = { ...capture, ...change } as ProviderRuntimeEvidenceCapture;
    assert.deepEqual(
      yield* sink.write({
        runtimeEvidence: altered,
        events: [
          {
            id: EventId.make("stale-state"),
            type: "provider-thread.updated",
            threadId: app.id,
            occurredAt: now,
            payload: { ...owner, status: "idle" },
          },
        ],
      }),
      [],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects pinned runtime evidence whose owner row is missing", () =>
  Effect.gen(function* () {
    const { sink, app, owner, capture } = yield* seedOwner(1);
    assert.deepEqual(
      yield* sink.write({
        runtimeEvidence: {
          ...capture,
          providerThreadId: ProviderThreadId.make("absent-owner"),
        } as ProviderRuntimeEvidenceCapture,
        events: [
          {
            id: EventId.make("owner-missing"),
            type: "provider-thread.updated",
            threadId: app.id,
            occurredAt: now,
            payload: owner,
          },
        ],
      }),
      [],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  {
    title: "keeps a same-request start writable after observation-only revision progress",
    changed: false,
    stale: false,
  },
  {
    title: "clears observations for a new request after observation-only revision progress",
    changed: true,
    stale: false,
  },
  {
    title: "rejects a request writer after an intervening requested-configuration change",
    changed: true,
    stale: true,
  },
])("$title", ({ changed, stale }) =>
  Effect.gen(function* () {
    const { sink, projection, app, owner, capture } = yield* seedOwner(2);
    const requested = {
      ...owner.runtimeIdentity!.requested,
      model: changed ? "next-request" : "current-request",
    };
    const stored = yield* sink.write({
      runtimeEvidence: capture,
      runtimeIdentityRequest: requested,
      runtimeIdentityPreviousRequest: {
        ...owner.runtimeIdentity!.requested,
        model: stale ? "older-request" : "current-request",
      },
      events: [
        {
          id: EventId.make("running-request"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload: {
            ...owner,
            status: "active",
            runtimeIdentity: { ...owner.runtimeIdentity!, requested },
          },
        },
      ],
    });
    assert.equal(stored.length, stale ? 0 : 1);
    const current = (yield* projection.getThreadRecords(app.id, ["providerThreads"]))
      .providerThreads[0]!;
    assert.equal(
      current.runtimeIdentity?.requested.model,
      stale ? "current-request" : requested.model,
    );
    assert.equal(current.runtimeIdentity?.runtimeGeneration, "producer-1");
    assert.deepEqual(
      current.runtimeIdentity?.observed,
      !stale && changed ? unobservedRuntimeIdentity() : owner.runtimeIdentity!.observed,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "accepts pinned revision progress while rejecting the same unpinned producer capture",
  () =>
    Effect.gen(function* () {
      const { sink, app, owner, capture } = yield* seedOwner(2);
      const event = {
        type: "provider-thread.updated" as const,
        threadId: app.id,
        occurredAt: now,
        payload: { ...owner, status: "idle" as const },
      };
      assert.lengthOf(
        yield* sink.write({
          runtimeEvidence: capture,
          events: [{ ...event, id: EventId.make("pinned-progress") }],
        }),
        1,
      );
      const { runtimeGeneration: _generation, ...unpinned } = capture;
      assert.deepEqual(
        yield* sink.write({
          runtimeEvidence: unpinned,
          events: [{ ...event, id: EventId.make("unpinned-progress") }],
        }),
        [],
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  { title: "no runtime identity", stale: "absent" },
  { title: "an identity that predates the binding", stale: "unbound" },
  { title: "the bound generation at an older revision", stale: "older" },
] as const)(
  "keeps the stored runtime identity when an update without evidence carries $title",
  ({ stale }) =>
    Effect.gen(function* () {
      const { sink, projection, app, owner, capture } = yield* seedOwner(1);
      const identity = owner.runtimeIdentity!;
      const staleIdentity = {
        requested: { ...identity.requested, model: "stale-request" },
        observed: { ...identity.observed, model: { status: "unknown" as const } },
        evidenceRevision: 0,
      };
      // A turn-start snapshot emitted outside its producer, as the awaited-task roster was.
      const stored = yield* sink.write({
        events: [
          {
            id: EventId.make("stale-snapshot"),
            type: "provider-thread.updated",
            threadId: app.id,
            occurredAt: now,
            payload: {
              ...owner,
              status: "idle",
              runtimeIdentity:
                stale === "absent"
                  ? undefined
                  : stale === "unbound"
                    ? staleIdentity
                    : { ...staleIdentity, runtimeGeneration: "producer-1" },
            },
          },
        ],
      });
      assert.lengthOf(stored, 1);
      const row = (yield* projection.getThreadRecords(app.id, ["providerThreads"]))
        .providerThreads[0]!;
      assert.equal(row.status, "idle", "the rest of the update still applies");
      assert.deepEqual(row.runtimeIdentity, identity);
      // The producer's later events, including its terminal state, must still commit.
      assert.lengthOf(
        yield* sink.write({
          runtimeEvidence: capture,
          events: [
            {
              id: EventId.make("later-bound-state"),
              type: "provider-thread.updated",
              threadId: app.id,
              occurredAt: now,
              payload: { ...owner, status: "active" },
            },
          ],
        }),
        1,
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  { title: "a rollback reset that advances the revision", reset: "revision" },
  { title: "a different generation", reset: "generation" },
  // Not stale: the snapshot names the stored generation and revision, so its request applies.
  { title: "the stored generation and revision with another request", reset: "request" },
  { title: "a different provider session", reset: "session" },
] as const)("applies an update without evidence that carries $title", ({ reset }) =>
  Effect.gen(function* () {
    const { sink, projection, app, owner } = yield* seedOwner(1);
    const identity = owner.runtimeIdentity!;
    const payload =
      reset === "revision"
        ? {
            ...owner,
            runtimeIdentity: {
              requested: identity.requested,
              observed: unobservedRuntimeIdentity(),
              evidenceRevision: 2,
            },
          }
        : reset === "generation"
          ? { ...owner, runtimeIdentity: { ...identity, runtimeGeneration: "producer-2" } }
          : reset === "request"
            ? {
                ...owner,
                runtimeIdentity: {
                  ...identity,
                  requested: { ...identity.requested, model: "changed-request" },
                },
              }
            : {
                ...decodeProviderThread({ ...owner, providerSessionId: "replacement-session" }),
                runtimeIdentity: undefined,
              };
    const stored = yield* sink.write({
      events: [
        {
          id: EventId.make("identity-reset"),
          type: "provider-thread.updated",
          threadId: app.id,
          occurredAt: now,
          payload,
        },
      ],
    });
    assert.lengthOf(stored, 1);
    const row = (yield* projection.getThreadRecords(app.id, ["providerThreads"]))
      .providerThreads[0]!;
    assert.deepEqual(row.runtimeIdentity, payload.runtimeIdentity);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports a rejected capture once per reason without payload content", () => {
  const warnings: Array<string> = [];
  const capturedLogs = Logger.make<unknown, void>(({ message }) => {
    warnings.push(JSON.stringify(message));
  });
  return Effect.gen(function* () {
    const { sink, app, owner, capture } = yield* seedOwner(1);
    const replaced = { ...capture, runtimeGeneration: "other-producer" };
    for (const attempt of [1, 2, 3]) {
      assert.deepEqual(
        yield* sink.write({
          runtimeEvidence: replaced,
          events: [
            {
              id: EventId.make(`rejected-state-${attempt}`),
              type: "provider-thread.updated",
              threadId: app.id,
              occurredAt: now,
              payload: { ...owner, status: "idle" },
            },
          ],
        }),
        [],
      );
    }
    const reports = warnings.filter((warning) =>
      warning.includes("orchestration-v2.runtime-evidence-rejected"),
    );
    assert.lengthOf(reports, 1, "a stuck producer must not log every rejected event");
    const report = reports[0]!;
    assert.include(report, '"reason":"generation_replaced"');
    assert.include(report, `"threadId":"${app.id}"`);
    assert.include(report, `"providerThreadId":"${owner.id}"`);
    assert.include(report, '"eventTypes":["provider-thread.updated"]');
    assert.notInclude(report, "native-current", "the report must not carry payload content");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(testLayer, Logger.layer([capturedLogs], { mergeWithExisting: false })),
    ),
  );
});

describe("provider runtime binding diagnostics", () => {
  const driver = ProviderDriverKind.make("codex");
  const canary = "PRIVATE_CANARY_prompt_settings_env_path";
  const refusals = [
    ["The launch reservation was lost.", "reservation_lost"],
    ["The launch reservation or native ownership was lost.", "reservation_or_ownership_lost"],
    ["Another producer already owns this native conversation.", "previous_generation_mismatch"],
    ["The native binding changed before its boundary committed.", "boundary_commit_empty"],
    ["The native binding boundary did not commit.", "boundary_commit_empty"],
    [
      "The original predecessor changed before binding publication.",
      "previous_generation_mismatch",
    ],
    [
      "The original publication runtime attachment changed.",
      "publication_runtime_attachment_changed",
    ],
    ["Original publication authority was lost.", "publication_authority_lost"],
    ["The runtime identity observation did not commit.", "observation_commit_empty"],
    ["Native execution has no committed physical runtime binding.", "physical_binding_absent"],
    [
      "Codex cannot admit a thread to an unconfirmed or replaced runtime.",
      "runtime_unconfirmed_or_replaced",
    ],
    [
      "Codex cannot admit a thread while a native start is unconfirmed.",
      "earlier_native_start_unconfirmed",
    ],
    [
      "Codex cannot admit a thread to an inactive or replaced runtime producer.",
      "runtime_producer_not_current",
    ],
    [
      "The native thread opened but its runtime binding is unconfirmed; do not replay it.",
      "native_open_binding_unconfirmed",
    ],
    [
      "Codex resumed a different native conversation; continuation is unconfirmed.",
      "resume_native_thread_mismatch",
    ],
    [
      "Codex rollback resumed another native conversation; its effect is unconfirmed.",
      "rollback_native_thread_mismatch",
    ],
    [
      "Codex has an unconfirmed native effect; starting a new conversation is not safe.",
      "native_effect_unconfirmed_new_thread",
    ],
    [
      "Codex has an unconfirmed native effect; another resume is not safe.",
      "native_effect_unconfirmed_resume",
    ],
    [
      "Codex startup has an unconfirmed native effect for this conversation; another admission is not safe.",
      "native_start_unconfirmed",
    ],
    [
      "An original native load still owns unpublished or uncertain work.",
      "native_load_publication_pending",
    ],
    ["The original launch predecessor changed before admission.", "previous_generation_mismatch"],
    ["The original predecessor was not admitted for this binding.", "previous_generation_mismatch"],
  ] as const;
  const lifecycleDetail =
    "Failed to establish the actual provider runtime binding; native effects must not be replayed.";

  function bindingError(cause: unknown, detail = canary) {
    return new ProviderRuntimeBindingError({ driver, detail, cause });
  }

  function assertDiagnostic(error: ProviderRuntimeBindingError, reason: string) {
    assert.equal(error.message, `Provider runtime binding failed [${reason}].`);
    assert.isString(error.stack);
    assert.include(error.stack!, error.message);
    assert.notInclude(error.message, canary);
    assert.notInclude(error.stack!, canary);
  }

  describe("provider runtime binding diagnostics", () => {
    it.each(refusals)(
      "exposes %s through real binding error messages and stacks",
      (detail, reason) => {
        assertDiagnostic(bindingError({ payload: canary }, detail), reason);
        const original = bindingError(detail);
        const wrapped = bindingError(original);
        assertDiagnostic(wrapped, reason);
        assert.strictEqual(wrapped.cause, original);
        assert.strictEqual(original.cause, detail);
        assert.equal(wrapped.detail, canary);
        assert.equal(wrapped.driver, driver);
        assert.equal(wrapped._tag, "ProviderRuntimeBindingError");
        assert.isTrue(hasUnknownRuntimeBinding(wrapped));
        assertDiagnostic(bindingError(new Error(detail)), reason);
      },
    );

    it("classifies the actual producer-origin tag without claiming a specific predicate", () => {
      const cause = new ProviderEventOriginStaleError({});
      assertDiagnostic(bindingError(bindingError(cause)), "producer_origin_stale");
      assert.equal(
        makeProviderFailure({ cause: bindingError(cause) }).code,
        "provider_runtime_binding_producer_origin_stale",
      );
    });

    it("preserves the specific refusal beneath binding establishment wrappers", () => {
      for (const [detail, reason] of refusals) {
        const lifecycle = bindingError(detail, lifecycleDetail);
        assertDiagnostic(lifecycle, reason);
        assertDiagnostic(
          bindingError(
            lifecycle,
            "The native thread opened but its runtime binding is unconfirmed; do not replay it.",
          ),
          reason,
        );
      }
      assertDiagnostic(
        bindingError(new Error(canary), lifecycleDetail),
        "binding_establishment_failed",
      );
    });

    it.each(refusals)(
      "persists the closed code for %s through cause wrappers",
      (detail, reason) => {
        const binding = bindingError({ payload: canary }, detail);
        for (const cause of [binding, new Error(canary, { cause: binding }), Cause.fail(binding)]) {
          const failure = makeProviderFailure({ cause });
          assert.equal(failure.code, `provider_runtime_binding_${reason}`);
          assert.notInclude(JSON.stringify(failure), canary);
        }
        assert.equal(
          makeProviderFailure({ cause: binding, code: "explicit_code" }).code,
          "explicit_code",
        );
        assert.strictEqual(binding.cause && (binding.cause as { payload: string }).payload, canary);
      },
    );

    it("does not turn an unrelated matching message into a binding failure code", () => {
      assert.equal(makeProviderFailure({ cause: new Error(refusals[0][0]) }).code, null);
      assert.equal(
        makeProviderFailure({ cause: { _tag: canary, code: "existing_code" } }).code,
        "existing_code",
      );
      assert.equal(
        makeProviderFailure({ cause: bindingError(new Error(canary)) }).code,
        "provider_runtime_binding_unclassified",
      );
    });

    it("leaves arbitrary data, partial matches, and unknown tags unclassified", () => {
      for (const cause of [
        canary,
        new Error(canary),
        { _tag: canary, detail: canary, message: canary, payload: canary },
        { _tag: "ProviderEventOriginStaleError_extra" },
        { _tag: "ProviderRuntimeBindingError" },
        { payload: { cause: refusals[0][0] } },
        `${refusals[0][0]} ${canary}`,
        `prefix ${refusals[0][0]}`,
        null,
        undefined,
      ]) {
        assertDiagnostic(bindingError(cause), "unclassified");
      }
    });

    it("bounds cause depth and stops cycles without hiding a known refusal", () => {
      const cycle: { cause?: unknown } = {};
      cycle.cause = cycle;
      assertDiagnostic(bindingError(cycle), "unclassified");
      assert.isUndefined(providerRuntimeBindingFailureCode(cycle));
      const knownCycle = { detail: refusals[3][0], cause: cycle };
      cycle.cause = knownCycle;
      assertDiagnostic(bindingError(cycle), "boundary_commit_empty");

      let deep: unknown = refusals[0][0];
      for (let depth = 0; depth < 15; depth += 1) deep = { cause: deep };
      assert.equal(classifyProviderRuntimeBindingFailure(deep), "reservation_lost");
      assert.equal(classifyProviderRuntimeBindingFailure({ cause: deep }), "unclassified");
      let nestedBinding: unknown = bindingError(refusals[0][0]);
      for (let depth = 0; depth < 15; depth += 1) nestedBinding = { cause: nestedBinding };
      assert.equal(
        providerRuntimeBindingFailureCode(nestedBinding),
        "provider_runtime_binding_reservation_lost",
      );
      assert.isUndefined(providerRuntimeBindingFailureCode({ cause: nestedBinding }));
    });

    it("does not invoke own or inherited accessors, coercion, or proxy traps", () => {
      let reads = 0;
      const accessor = {};
      for (const key of ["_tag", "detail", "message", "cause", "toString"]) {
        Object.defineProperty(accessor, key, {
          get: () => {
            reads += 1;
            throw new Error(canary);
          },
        });
      }
      assertDiagnostic(bindingError(accessor), "unclassified");
      assertDiagnostic(bindingError(Object.create(accessor)), "unclassified");
      assert.isUndefined(providerRuntimeBindingFailureCode(accessor));
      assert.isUndefined(providerRuntimeBindingFailureCode(Object.create(accessor)));
      assertDiagnostic(
        bindingError({
          toString: () => {
            reads += 1;
            return refusals[0][0];
          },
        }),
        "unclassified",
      );
      const proxy = new Proxy(
        {},
        {
          getOwnPropertyDescriptor: () => {
            reads += 1;
            throw new Error(canary);
          },
        },
      );
      assertDiagnostic(bindingError(proxy), "unclassified");
      assert.isUndefined(providerRuntimeBindingFailureCode(proxy));
      assert.equal(reads, 0);
    });

    it("normalizes Effect causes without invoking accessors, iterators, or proxy traps", () => {
      let reads = 0;
      const read = () => {
        reads += 1;
        return bindingError(refusals[0][0]);
      };
      const branded = (reasons: unknown) => ({ [Cause.TypeId]: Cause.TypeId, reasons });
      const reasonsAccessor = { [Cause.TypeId]: Cause.TypeId };
      Object.defineProperty(reasonsAccessor, "reasons", { get: read });
      const indexAccessor = [undefined];
      Object.defineProperty(indexAccessor, "0", { get: read });
      const reasonAccessor = {};
      Object.defineProperty(reasonAccessor, "_tag", { get: read });
      const errorAccessor = { _tag: "Fail" };
      Object.defineProperty(errorAccessor, "error", { get: read });
      const iteratorAccessor: Array<unknown> = [];
      Object.defineProperty(iteratorAccessor, Symbol.iterator, { get: read });
      const proxy = new Proxy(
        {},
        {
          has: () => {
            reads += 1;
            return false;
          },
          get: read,
          getOwnPropertyDescriptor: () => {
            reads += 1;
            return undefined;
          },
        },
      );
      for (const value of [
        reasonsAccessor,
        branded(indexAccessor),
        branded([reasonAccessor]),
        branded([errorAccessor]),
        branded(iteratorAccessor),
        proxy,
        Object.create(proxy),
        branded(proxy),
        branded([proxy]),
      ]) {
        assert.isUndefined(providerRuntimeBindingFailureCodeFromCause(value));
      }
      assert.equal(reads, 0);
      for (const value of [
        Cause.fail(bindingError(refusals[0][0])),
        Cause.die(bindingError(refusals[0][0])),
      ]) {
        assert.equal(
          providerRuntimeBindingFailureCodeFromCause(value),
          "provider_runtime_binding_reservation_lost",
        );
      }
    });

    it("keeps Effect fail-before-defect precedence and bounds reason fan-out", () => {
      const fail = Cause.fail(bindingError(refusals[0][0]));
      const die = Cause.die(bindingError(refusals[3][0]));
      assert.equal(
        providerRuntimeBindingFailureCodeFromCause(Cause.combine(die, fail)),
        "provider_runtime_binding_reservation_lost",
      );
      const reasons = Array.from({ length: 16 }, () => die.reasons[0]);
      assert.equal(
        providerRuntimeBindingFailureCodeFromCause({ [Cause.TypeId]: Cause.TypeId, reasons }),
        "provider_runtime_binding_boundary_commit_empty",
      );
      let reads = 0;
      Object.defineProperty(reasons, "16", {
        get: () => {
          reads += 1;
          return fail.reasons[0];
        },
      });
      assert.isUndefined(
        providerRuntimeBindingFailureCodeFromCause({ [Cause.TypeId]: Cause.TypeId, reasons }),
      );
      assert.equal(reads, 0);
    });

    it("preserves generic public failures and unknown-native-effect matching", () => {
      const binding = bindingError(refusals[2][0]);
      const wrapper = new ProviderAdapterTurnStartError({
        driver,
        threadId: ThreadId.make("thread"),
        providerThreadId: ProviderThreadId.make("provider-thread"),
        runId: RunId.make("run"),
        cause: binding,
      });
      assert.deepEqual(makeProviderFailure({ cause: binding }), {
        class: "unknown",
        message: "Provider turn failed.",
        code: "provider_runtime_binding_previous_generation_mismatch",
        retryable: null,
      });
      assert.deepEqual(makeProviderFailure({ cause: wrapper }), {
        class: "unknown",
        message:
          "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.",
        code: "provider_runtime_binding_previous_generation_mismatch",
        retryable: null,
      });
      assert.isTrue(hasUnknownRuntimeBinding(wrapper));
      assert.isFalse(hasUnknownRuntimeBinding(new Error(canary)));
      assert.strictEqual(wrapper.cause, binding);
    });
  });
});
