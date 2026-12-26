/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AttentionInboxEvent,
  AttentionInboxItem,
} from "@t3tools/contracts/jones/attentionInbox";
import {
  DestructiveGuardHoldId,
  DestructiveGuardHoldError,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import { GuardHoldDelivery } from "../destructiveGuardHold/GuardHoldDelivery.ts";
import { GuardHoldService, layerWithoutSweep } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  IngressProvenanceService,
  layer as provenanceLayer,
} from "../ingressProvenance/IngressProvenanceService.ts";
import type { IngressPrincipal } from "../ingressProvenance/principal.ts";
import {
  dispatch,
  harness,
  read,
  type RecordedEvent,
  seedThread,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";
import { AttentionInbox, layer as inboxLayer } from "./AttentionInboxService.ts";
import {
  PENDING_ATTENTION_AMONG_THREADS_SQL,
  PENDING_ATTENTION_THREAD_IDS_SQL,
} from "./threadReads.ts";
import { attentionInboxRpcHandlers } from "./ws.ts";

const resolution = {
  holdId: DestructiveGuardHoldId.make("hold-1"),
  revision: 1,
  approvedItemIds: [],
  skippedItemIds: ["i1"],
};

const owner = {
  subject: "desktop-bootstrap",
  method: "bootstrap",
  scopes: [AuthOrchestrationOperateScope],
};

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;

describe("attentionInboxRpcHandlers", () => {
  it.effect("answers a hold as the principal its session's credential names", () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<IngressPrincipal["kind"]>>([]);
      const holds = Layer.mock(GuardHoldService)({
        resolve: (principal) =>
          Ref.update(seen, (all) => [...all, principal.kind]).pipe(
            Effect.andThen(Effect.die("stop")),
          ),
        list: () => Effect.succeed([]),
        subscribeChanges: Effect.succeed(Stream.empty),
      });
      const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
      });
      const build = (session: typeof owner) =>
        attentionInboxRpcHandlers(session).pipe(Effect.provide(Layer.merge(holds, environment)));
      yield* Effect.exit((yield* build(owner))["guardHold.resolve"](resolution));
      yield* Effect.exit(
        (yield* build({ ...owner, subject: "voice-macbook" }))["guardHold.resolve"](resolution),
      );
      yield* Effect.exit(
        (yield* build({ ...owner, subject: "mcp-client" }))["guardHold.resolve"](resolution),
      );
      assert.deepStrictEqual(yield* Ref.get(seen), ["interactive_ui", "voice_token", "mcp_agent"]);
    }),
  );

  it.effect("lists holds for this environment", () =>
    Effect.gen(function* () {
      const holds = Layer.mock(GuardHoldService)({ list: () => Effect.succeed([]) });
      const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
      });
      const handlers = yield* attentionInboxRpcHandlers({
        ...owner,
        scopes: [AuthOrchestrationReadScope],
      }).pipe(Effect.provide(Layer.merge(holds, environment)));
      assert.deepStrictEqual(yield* handlers["guardHold.list"]({}), {
        environmentId: EnvironmentId.make("env-1"),
        holds: [],
      });
    }),
  );

  it.effect("sends a failed start only to a client that says it can show one", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-1");
      const createdAt = "2026-12-19T12:00:00.000Z";
      const thread = {
        environmentId,
        threadId: ThreadId.make("thread-1"),
        threadTitle: "Release",
        projectId: ProjectId.make("project-1"),
        createdAt,
      };
      const question: AttentionInboxItem = {
        ...thread,
        kind: "user_input",
        itemId: "q1",
        requestId: RuntimeRequestId.make("q1"),
        questionCount: 1,
      };
      const failure: AttentionInboxItem = {
        ...thread,
        kind: "start_failure",
        itemId: "run-1",
        runId: RunId.make("run-1"),
        delivery: "not_sent",
      };
      const snapshot = {
        environmentId,
        revision: 1,
        generatedAt: createdAt,
        items: [question, failure],
      };
      const removed = (item: AttentionInboxItem): AttentionInboxEvent => ({
        type: "remove",
        revision: 3,
        key: { environmentId, kind: item.kind, itemId: item.itemId },
      });
      const events: ReadonlyArray<AttentionInboxEvent> = [
        { type: "snapshot", snapshot },
        { type: "upsert", revision: 2, item: question },
        { type: "upsert", revision: 2, item: failure },
        removed(question),
        removed(failure),
      ];
      const handlers = yield* attentionInboxRpcHandlers(owner).pipe(
        Effect.provideService(
          AttentionInbox,
          AttentionInbox.of({
            snapshot: Effect.succeed(snapshot),
            events: Stream.fromIterable(events),
          }),
        ),
      );
      const received = (accepts?: ReadonlyArray<string>) => {
        const input = accepts === undefined ? {} : { accepts };
        return Effect.all({
          list: handlers["attentionInbox.list"](input),
          events: Stream.runCollect(handlers["attentionInbox.subscribe"](input)),
        });
      };
      assert.deepStrictEqual(yield* received(["added_later", "start_failure"]), {
        list: snapshot,
        events: [...events],
      });
      const earlier = { ...snapshot, items: [question] };
      assert.deepStrictEqual(yield* received(), {
        list: earlier,
        events: [{ type: "snapshot", snapshot: earlier }, events[1]!, events[3]!],
      });
    }),
  );

  it.effect("reports itself unavailable, not missing, when the services are not running", () =>
    Effect.gen(function* () {
      const handlers = yield* attentionInboxRpcHandlers(owner);
      const resolved = failure(yield* Effect.exit(handlers["guardHold.resolve"](resolution)));
      assert.strictEqual(
        resolved?._tag === "Fail" ? (resolved.error as DestructiveGuardHoldError).code : undefined,
        "storage_unavailable",
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(handlers["attentionInbox.list"]({}))));
    }),
  );
});

describe("what a subscribed client receives", () => {
  // Every event here is committed and published by the real sink over the real projection.
  const layer = harness("attention-live-refresh");

  const environment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
  } as ServerEnvironment.ServerEnvironment["Service"]);
  const holdsLayer = layerWithoutSweep.pipe(
    Layer.provide(Layer.succeed(GuardHoldDelivery, { deliver: () => Effect.void })),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const services = inboxLayer.pipe(
    Layer.provideMerge(Layer.merge(holdsLayer, provenanceLayer)),
    Layer.provide(environment),
  );

  let written = 0;
  const write = (id: ThreadId, events: ReadonlyArray<RecordedEvent>) =>
    Effect.gen(function* () {
      const sink = yield* EventSinkV2;
      const occurredAt = yield* DateTime.now;
      yield* sink.write({
        events: events.map((event) => {
          written += 1;
          return {
            ...event,
            id: EventId.make(`written:${written}`),
            threadId: id,
            occurredAt,
          } as OrchestrationV2DomainEvent;
        }),
      });
    });

  const openThread = (name: string) =>
    Effect.gen(function* () {
      const id = ThreadId.make(name);
      const now = yield* DateTime.now;
      const { thread } = workModeFixture();
      yield* write(id, [
        {
          type: "thread.created",
          payload: {
            ...thread,
            id,
            title: name,
            lineage: { ...thread.lineage, rootThreadId: id },
            activeProviderThreadId: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      ]);
      return id;
    });

  /** A question, or an approval when a run is named, in the state a provider or an answer leaves it. */
  const request = (
    id: ThreadId,
    name: string,
    status: "pending" | "resolved" | "cancelled",
    approvalRunId?: RunId,
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nodeId = NodeId.make(`node:${name}`);
      const requestId = RuntimeRequestId.make(name);
      const item = {
        id: TurnItemId.make(`item:${name}`),
        threadId: id,
        runId: approvalRunId ?? null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: status === "pending" ? ("waiting" as const) : ("completed" as const),
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        requestId,
      };
      yield* write(id, [
        {
          type: "runtime-request.updated",
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: approvalRunId === undefined ? "user_input" : "command",
            status,
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: status === "pending" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload:
            approvalRunId === undefined
              ? {
                  ...item,
                  type: "user_input_request",
                  questions: [
                    { id: "q", header: "Review", question: `Ship ${name}?`, options: [] },
                  ],
                }
              : {
                  ...item,
                  type: "approval_request",
                  requestKind: "command",
                  prompt: `Run ${name}`,
                },
        },
      ]);
    });

  /** Moves the clock, then lets the reads it started finish. */
  const advance = (duration: Parameters<typeof TestClock.adjust>[0]) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(duration);
      for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
    });

  const describeEvent = (event: AttentionInboxEvent) =>
    event.type === "snapshot"
      ? `snapshot:${event.snapshot.items.map((item) => item.itemId).join(",")}`
      : event.type === "upsert"
        ? `upsert:${event.item.itemId}`
        : `remove:${event.key.itemId}`;

  /** Subscribes and records what the client receives, in order. */
  const subscribe = Effect.gen(function* () {
    const inbox = yield* AttentionInbox;
    const events: Array<AttentionInboxEvent> = [];
    const fiber = yield* inbox.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
      Effect.forkScoped,
    );
    yield* advance("1 second");
    return { events, fiber, seen: () => events.map(describeEvent) };
  });

  type Services = Layer.Success<typeof layer> | Layer.Success<typeof services> | Scope.Scope;

  const live = <E>(
    name: string,
    body: (sql: ReturnType<typeof traceSqlRouting>["queries"]) => Effect.Effect<void, E, Services>,
  ) =>
    it.effect(name, () => {
      const { queries, trace } = traceSqlRouting();
      return trace(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-25T12:00:00.000Z"));
          yield* Effect.scoped(body(queries)).pipe(Effect.provide(services));
        }).pipe(Effect.provide(layer)),
      );
    });

  live(
    "reads nothing while idle, then everything once a minute in a fixed number of reads",
    (sql) =>
      Effect.gen(function* () {
        yield* request(yield* openThread("t-0"), "q-0", "pending");
        const client = yield* subscribe;
        assert.deepEqual(client.seen(), ["snapshot:q-0"]);

        sql.length = 0;
        yield* advance("55 seconds");
        assert.deepEqual(sql, []);
        yield* advance("10 seconds");
        const forOneThread = sql.length;
        assert.isAbove(forOneThread, 0);

        for (let index = 1; index < 27; index += 1)
          yield* request(yield* openThread(`t-${index}`), `q-${index}`, "pending");
        yield* advance("2 seconds");
        assert.lengthOf(client.events, 27);
        sql.length = 0;
        yield* advance("30 seconds");
        assert.deepEqual(sql, []);
        yield* advance("30 seconds");
        assert.strictEqual(sql.length, forOneThread);
        assert.lengthOf(client.events, 27);
      }),
  );

  live("shows a question and an approval, and drops each once answered, within two seconds", () =>
    Effect.gen(function* () {
      yield* seedThread();
      const run = yield* send("approve", "the owner");
      const asking = yield* openThread("t-question");
      const client = yield* subscribe;
      yield* request(asking, "question", "pending");
      yield* advance("2 seconds");
      yield* request(threadId, "approval", "pending", run.id);
      yield* advance("2 seconds");
      assert.deepEqual(client.seen(), ["snapshot:", "upsert:question", "upsert:approval"]);
      const [, question, approval] = client.events;
      assert.deepInclude(question?.type === "upsert" ? question.item : {}, {
        kind: "user_input",
        contextExcerpt: "Ship question?",
        questionCount: 1,
      });
      assert.deepInclude(approval?.type === "upsert" ? approval.item : {}, {
        kind: "tool_approval",
        summary: "Run approval",
        voiceTainted: false,
      });

      yield* request(asking, "question", "resolved");
      yield* advance("2 seconds");
      yield* request(threadId, "approval", "cancelled", run.id);
      yield* advance("2 seconds");
      assert.deepEqual(client.seen().slice(3), ["remove:question", "remove:approval"]);
    }),
  );

  live("follows a rename, an archive and its reverse", () =>
    Effect.gen(function* () {
      yield* seedThread({ title: "Before" });
      yield* request(threadId, "question", "pending");
      const client = yield* subscribe;
      yield* dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      });
      yield* advance("2 seconds");
      const renamed = client.events[1];
      assert.strictEqual(renamed?.type === "upsert" ? renamed.item.threadTitle : "", "After");
      // The archive command also cancels the question, so the events alone show each reverse state.
      const { thread } = yield* read;
      const archivedAt = yield* DateTime.now;
      yield* write(threadId, [{ type: "thread.archived", payload: { ...thread, archivedAt } }]);
      yield* advance("2 seconds");
      yield* write(threadId, [{ type: "thread.unarchived", payload: thread }]);
      yield* advance("2 seconds");
      assert.deepEqual(client.seen().slice(2), ["remove:question", "upsert:question"]);
    }),
  );

  live("reads a burst once, and only the threads it named", (sql) =>
    Effect.gen(function* () {
      const ids = yield* Effect.forEach(Array.from({ length: 20 }), (_, index) =>
        openThread(`t-${index}`),
      );
      const client = yield* subscribe;
      sql.length = 0;
      for (const id of ids) {
        yield* request(id, `q-${id}`, "pending");
        yield* request(id, `q-${id}`, "resolved");
        yield* request(id, `q-${id}`, "pending");
      }
      yield* advance("2 seconds");
      assert.lengthOf(
        sql.filter(({ query }) => query === PENDING_ATTENTION_AMONG_THREADS_SQL),
        1,
      );
      assert.lengthOf(client.events, 21);
    }),
  );

  live("streaming output reads nothing", (sql) =>
    Effect.gen(function* () {
      yield* seedThread();
      yield* request(threadId, "question", "pending");
      yield* subscribe;
      const now = yield* DateTime.now;
      for (let index = 0; index < 20; index += 1)
        yield* write(threadId, [
          {
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("command"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "running",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: "vp test",
              output: "x".repeat(index),
            },
          },
        ]);
      sql.length = 0;
      yield* advance("3 seconds");
      assert.deepEqual(sql, []);
    }),
  );

  live("the minute's full read recovers a change no event reported", () =>
    Effect.gen(function* () {
      yield* request(yield* openThread("t-missed"), "question", "pending");
      const client = yield* subscribe;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
      UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved',
        payload_json = json_set(payload_json, '$.status', 'resolved')
    `;
      yield* advance("50 seconds");
      assert.deepEqual(client.seen(), ["snapshot:question"]);
      yield* advance("10 seconds");
      assert.deepEqual(client.seen(), ["snapshot:question", "remove:question"]);
    }),
  );

  it.effect("misses nothing committed while the first read is still running", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T12:00:00.000Z"));
      const id = yield* openThread("t-gap");
      const context = yield* Effect.context<EventSinkV2>();
      let asked = false;
      // The opening read has finished with the threads when it lists the holds.
      const racing = Layer.effect(
        GuardHoldService,
        Effect.map(GuardHoldService, (holds) => ({
          ...holds,
          list: (input: Parameters<typeof holds.list>[0]) =>
            Effect.suspend(() => {
              if (asked) return holds.list(input);
              asked = true;
              return request(id, "question", "pending").pipe(
                Effect.provideContext(context),
                Effect.orDie,
                Effect.andThen(holds.list(input)),
              );
            }),
        })),
      ).pipe(Layer.provide(holdsLayer));
      yield* Effect.gen(function* () {
        const client = yield* subscribe;
        yield* advance("1 second");
        assert.deepEqual(client.seen(), ["snapshot:", "upsert:question"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(inboxLayer.pipe(Layer.provide(racing), Layer.provide(environment))),
      );
    }).pipe(Effect.provide(layer)),
  );

  live("a client that reconnects gets the whole current list, and clients share the reads", (sql) =>
    Effect.gen(function* () {
      const first = yield* openThread("t-first");
      const second = yield* openThread("t-second");
      yield* request(first, "first", "pending");
      const before = yield* subscribe;
      assert.deepEqual(before.seen(), ["snapshot:first"]);
      yield* Fiber.interrupt(before.fiber);

      sql.length = 0;
      yield* advance("5 minutes");
      assert.deepEqual(sql, []);
      yield* request(first, "first", "resolved");
      yield* request(second, "second", "pending");
      const [left, right] = [yield* subscribe, yield* subscribe];
      assert.deepEqual(left.seen(), ["snapshot:second"]);
      assert.deepEqual(right.seen(), ["snapshot:second"]);

      sql.length = 0;
      yield* request(first, "again", "pending");
      yield* advance("2 seconds");
      assert.lengthOf(
        sql.filter(({ query }) => query === PENDING_ATTENTION_AMONG_THREADS_SQL),
        1,
      );
      assert.deepEqual(left.seen().slice(1), ["upsert:again"]);
      assert.deepEqual(right.seen().slice(1), ["upsert:again"]);
    }),
  );

  live("a guard hold appears when proposed and ends at its time without an event", () =>
    Effect.gen(function* () {
      const id = yield* openThread("t-hold");
      const holds = yield* GuardHoldService;
      const client = yield* subscribe;
      const { hold } = yield* holds.create({
        threadId: id,
        origin: { channel: "voice_wake", originLabel: "Voice", isVoice: true },
        proposal: {
          ttlSeconds: 60,
          items: [
            {
              itemId: "one",
              effect: { action: "remove" },
              title: "Remove",
              shortExplanation: "Merged.",
              reversibility: "recoverable",
            },
          ],
        },
      });
      yield* advance("2 seconds");
      assert.deepEqual(client.seen(), ["snapshot:", `upsert:${hold.holdId}`]);
      yield* advance("57 seconds");
      assert.lengthOf(client.events, 2);
      yield* advance("3 seconds");
      assert.deepEqual(client.seen().slice(2), [`remove:${hold.holdId}`]);
    }),
  );

  live("an approval turns voice-tainted when a voice run reaches its run", () =>
    Effect.gen(function* () {
      yield* seedThread();
      const run = yield* send("approve", "the owner");
      yield* request(threadId, "approval", "pending", run.id);
      const client = yield* subscribe;
      const provenance = yield* IngressProvenanceService;
      yield* provenance.propagate({
        fromRunId: RunId.make("run-voice"),
        from: {
          rootIngressId: "voice-command",
          channel: "voice_wake",
          trustTier: "ambient_voice",
          originLabel: "Voice",
          provenance: undefined,
          viaTool: null,
        },
        toThreadId: threadId,
        toRunId: run.id,
        viaTool: "t3_thread_send",
      });
      yield* advance("2 seconds");
      const tainted = client.events[1];
      assert.isTrue(
        tainted?.type === "upsert" &&
          tainted.item.kind === "tool_approval" &&
          tainted.item.voiceTainted,
      );
    }),
  );

  live("a failing hold read delays no question, and the subscription outlives it", () =>
    Effect.gen(function* () {
      const id = yield* openThread("t-broken");
      const client = yield* subscribe;
      const sql = yield* SqlClient.SqlClient;
      const rename = (from: string, to: string) =>
        sql.unsafe(`ALTER TABLE ${from} RENAME TO ${to}`);
      yield* rename("jones_guard_holds", "jones_guard_holds_away");
      yield* advance("61 seconds");
      yield* request(id, "question", "pending");
      yield* advance("2 seconds");
      assert.deepEqual(client.seen(), ["snapshot:", "upsert:question"]);
      yield* rename("jones_guard_holds_away", "jones_guard_holds");
      yield* advance("10 seconds");
      yield* request(id, "question", "resolved");
      yield* advance("2 seconds");
      assert.deepEqual(client.seen().slice(2), ["remove:question"]);
      assert.isUndefined(client.fiber.pollUnsafe());
    }),
  );

  /** An inbox whose thread reads first wait for `gate.pass`, with a client already subscribed. */
  const gated = <E>(
    name: string,
    body: (
      gate: { pass: Effect.Effect<void>; reads: number },
      client: Effect.Success<typeof subscribe>,
      sql: ReturnType<typeof traceSqlRouting>["queries"],
    ) => Effect.Effect<void, E, Services>,
  ) =>
    it.effect(name, () => {
      const { queries, trace } = traceSqlRouting();
      return trace(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-25T12:00:00.000Z"));
          const gate = { pass: Effect.void as Effect.Effect<void>, reads: 0 };
          const projections = Layer.effect(
            ProjectionStoreV2,
            Effect.map(ProjectionStoreV2, (store) => ({
              ...store,
              readShellSnapshot: (input?: Parameters<typeof store.readShellSnapshot>[0]) =>
                Effect.suspend(() => {
                  gate.reads += 1;
                  return Effect.andThen(gate.pass, store.readShellSnapshot(input));
                }),
            })),
          );
          yield* Effect.scoped(
            Effect.flatMap(subscribe, (client) => body(gate, client, queries)),
          ).pipe(Effect.provide(services.pipe(Layer.provide(projections))));
        }).pipe(Effect.provide(layer)),
      );
    });

  gated("a question asked while a read is running gets a read of its own", (gate, client) =>
    Effect.gen(function* () {
      const [first, second] = [yield* openThread("t-first"), yield* openThread("t-second")];
      yield* advance("2 seconds");
      const release = yield* Deferred.make<void>();
      gate.pass = Effect.uninterruptible(Deferred.await(release));
      yield* request(first, "first", "pending");
      yield* advance("600 millis");
      yield* request(second, "second", "pending");
      yield* advance("300 millis");
      assert.strictEqual(gate.reads, 1);
      yield* Deferred.succeed(release, undefined);
      yield* advance("1 second");
      assert.deepEqual(client.seen(), ["snapshot:", "upsert:first", "upsert:second"]);
      assert.strictEqual(gate.reads, 2);
    }),
  );

  gated("a question asked during the pause after a failed read is read at once", (gate, client) =>
    Effect.gen(function* () {
      const [first, second] = [yield* openThread("t-first"), yield* openThread("t-second")];
      yield* advance("2 seconds");
      gate.pass = Effect.die("database is busy");
      yield* request(first, "first", "pending");
      yield* advance("2 seconds");
      // One try for the event; the next waits out the pause, which a new event does not.
      assert.strictEqual(gate.reads, 1);
      gate.pass = Effect.void;
      yield* request(second, "second", "pending");
      yield* advance("1 second");
      assert.deepEqual(client.seen(), ["snapshot:", "upsert:first", "upsert:second"]);

      gate.pass = Effect.die("database is busy");
      yield* request(first, "first", "resolved");
      yield* advance("1 second");
      gate.pass = Effect.void;
      yield* advance("5 seconds");
      assert.deepEqual(client.seen().slice(3), ["remove:first"]);
    }),
  );

  gated("a question asked after the wait for a stuck read ran out is not lost", (gate, client) =>
    Effect.gen(function* () {
      const [first, second] = [yield* openThread("t-first"), yield* openThread("t-second")];
      yield* advance("2 seconds");
      const release = yield* Deferred.make<void>();
      gate.pass = Effect.uninterruptible(Deferred.await(release));
      yield* request(first, "first", "pending");
      yield* advance("10 seconds");
      yield* request(second, "second", "pending");
      yield* advance("20 seconds");
      assert.deepEqual(client.seen(), ["snapshot:"]);
      assert.strictEqual(gate.reads, 1);
      gate.pass = Effect.void;
      yield* Deferred.succeed(release, undefined);
      // The late result is used, and the slow read's pause does not hold back the second question.
      yield* advance("1 second");
      assert.deepEqual(client.seen(), ["snapshot:", "upsert:first", "upsert:second"]);
      assert.strictEqual(gate.reads, 2);
    }),
  );

  gated(
    "events do not repeat a full read that fails before its pause is over",
    (gate, client, sql) =>
      Effect.gen(function* () {
        const [first, second] = [yield* openThread("t-first"), yield* openThread("t-second")];
        yield* request(first, "first", "pending");
        yield* advance("2 seconds");
        const inbox = yield* AttentionInbox;
        gate.pass = Effect.die("database is busy");
        yield* Effect.flip(inbox.snapshot);
        gate.pass = Effect.void;
        gate.reads = 0;
        sql.length = 0;
        yield* request(second, "second", "pending");
        yield* advance("2 seconds");
        assert.deepEqual(client.seen(), ["snapshot:", "upsert:first", "upsert:second"]);
        assert.strictEqual(gate.reads, 1);
        assert.isFalse(sql.some(({ query }) => query === PENDING_ATTENTION_THREAD_IDS_SQL));
      }),
  );
});
