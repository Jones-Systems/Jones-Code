import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  DestructiveGuardHold,
  type ExternalRequestSummary,
  EnvironmentId,
  ProjectId,
  type AttentionInboxEvent,
  type AttentionInboxItem,
  type DestructiveGuardHold as GuardHold,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ExternalRequestService } from "../externalRequests/ExternalRequestService.ts";
import { IngressProvenanceService } from "../ingressProvenance/IngressProvenanceService.ts";
import { attentionInboxRpcHandlers } from "./ws.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  AttentionInbox,
  compareAttentionInboxItems,
  diffAttentionInbox,
  layer,
} from "./AttentionInboxService.ts";

const decodeDestructiveGuardHold = Schema.decodeSync(DestructiveGuardHold);

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const at = (iso: string) => DateTime.makeUnsafe(iso);

const shell = (
  id: string,
  requestId: string | null,
  createdAt = "2026-12-06T12:00:00.000Z",
  extra = {},
) =>
  ({
    id: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    archivedAt: null,
    deletedAt: null,
    pendingRuntimeRequest:
      requestId === null
        ? null
        : { id: requestId, kind: "user_input", createdAt: at(createdAt), blocking: true },
    ...extra,
  }) as never;

const hold = (id: string, thread: string, createdAt: string): GuardHold =>
  decodeDestructiveGuardHold({
    holdId: id,
    revision: 1,
    environmentId: "env-1",
    threadId: thread,
    status: "pending",
    createdAt,
    expiresAt: "2026-12-06T13:00:00.000Z",
    origin: { channel: "voice_wake", originLabel: "Voice · MacBook", isVoice: true },
    items: [
      {
        itemId: "i1",
        effectDigest: "c".repeat(64),
        title: "Remove",
        shortExplanation: "Merged.",
        reversibility: "recoverable",
      },
    ],
  });

const threads = {
  question: shell("t-question", "req-question", "2026-12-06T12:05:00.000Z"),
  approval: shell("t-approval", "req-approval", "2026-12-06T12:01:00.000Z"),
  secret: shell("t-secret", "card-secret", "2026-12-06T12:02:00.000Z"),
  quiet: shell("t-quiet", null),
  archived: shell("t-archived", "req-archived", "2026-12-06T11:00:00.000Z", {
    archivedAt: at("2026-12-06T11:30:00.000Z"),
  }),
  holder: shell("t-holder", null),
};

const contexts: Record<string, unknown> = {
  "req-question": {
    request: { kind: "user_input" },
    item: {
      type: "user_input_request",
      questions: [{ question: "Which branch should I clean up?" }, { question: "Also tags?" }],
    },
  },
  "req-approval": {
    request: { kind: "command" },
    item: { type: "approval_request", prompt: "Run rm -rf build" },
  },
  "req-archived": {
    request: { kind: "user_input" },
    item: { type: "user_input_request", questions: [] },
  },
};

const projections = Layer.mock(ProjectionStoreV2)({
  readShellSnapshot: () =>
    Effect.succeed(Effect.succeed({ threads: Object.values(threads) } as never)),
  getRuntimeResponseContext: (_thread: ThreadId, request: string) =>
    Effect.succeed((contexts[request] ?? { request: undefined, item: undefined }) as never),
  getTurnItem: ({ itemId }: { itemId: string }) =>
    Effect.succeed(
      itemId === "card-secret"
        ? ({
            id: itemId,
            type: "secret_request",
            label: "GitHub token",
            secretStatus: "pending",
          } as never)
        : null,
    ),
  getThreadShell: (thread: ThreadId) =>
    Effect.succeed(
      Object.values(threads).find((candidate) => (candidate as { id: string }).id === thread) ??
        null,
    ),
} as never);

const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
  getEnvironmentId: Effect.succeed(environmentId),
});

const withInbox = <A, E>(
  holdsRef: Ref.Ref<ReadonlyArray<GuardHold>>,
  changes: PubSub.PubSub<void>,
  body: (inbox: AttentionInbox["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-06T12:10:00.000Z"));
    const holds = Layer.mock(GuardHoldService)({
      list: () => Ref.get(holdsRef),
      changes: Stream.fromPubSub(changes),
    });
    const inbox = yield* AttentionInbox.pipe(
      Effect.provide(
        layer.pipe(Layer.provide(holds), Layer.provide(projections), Layer.provide(environment)),
      ),
    );
    return yield* body(inbox);
  });

describe("AttentionInbox snapshot", () => {
  it.effect("lists questions, approvals, secret requests and guard holds, holds first", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([
        hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z"),
      ]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(holdsRef, changes, (inbox) =>
        Effect.gen(function* () {
          const snapshot = yield* inbox.snapshot;
          assert.strictEqual(snapshot.environmentId, environmentId);
          assert.deepStrictEqual(
            snapshot.items.map((item) => [item.kind, item.itemId]),
            [
              ["guard_hold", "hold-1"],
              ["tool_approval", "req-approval"],
              ["secret_request", "card-secret"],
              ["user_input", "req-question"],
            ],
          );
          const question = snapshot.items.find((item) => item.kind === "user_input");
          assert.strictEqual(question?.kind === "user_input" ? question.questionCount : -1, 2);
          const secret = snapshot.items.find((item) => item.kind === "secret_request");
          assert.notProperty(secret ?? {}, "requestId");
          assert.notProperty(secret ?? {}, "questionCount");
          const holdItem = snapshot.items[0];
          assert.strictEqual(
            holdItem?.kind === "guard_hold" ? holdItem.threadTitle : "",
            "Thread t-holder",
          );
        }),
      );
    }),
  );

  it.effect("leaves out archived threads and holds on threads that are gone", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([
        hold("hold-gone", "t-missing", "2026-12-06T12:09:00.000Z"),
      ]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(holdsRef, changes, (inbox) =>
        Effect.gen(function* () {
          const ids = (yield* inbox.snapshot).items.map((item) => item.itemId);
          assert.notInclude(ids, "req-archived");
          assert.notInclude(ids, "hold-gone");
        }),
      );
    }),
  );

  it.effect("raises its revision only when the list changes", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(holdsRef, changes, (inbox) =>
        Effect.gen(function* () {
          const first = yield* inbox.snapshot;
          const again = yield* inbox.snapshot;
          assert.strictEqual(again.revision, first.revision);
          yield* Ref.set(holdsRef, [hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z")]);
          const changed = yield* inbox.snapshot;
          assert.strictEqual(changed.revision, first.revision + 1);
        }),
      );
    }),
  );
});

describe("AttentionInbox events", () => {
  it.effect("sends a snapshot, then an upsert when a hold arrives and a remove when it ends", () =>
    Effect.gen(function* () {
      const holdsRef = yield* Ref.make<ReadonlyArray<GuardHold>>([]);
      const changes = yield* PubSub.sliding<void>(1);
      yield* withInbox(holdsRef, changes, (inbox) =>
        Effect.gen(function* () {
          const collected = yield* inbox.events.pipe(
            Stream.take(3),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          yield* Ref.set(holdsRef, [hold("hold-1", "t-holder", "2026-12-06T12:09:00.000Z")]);
          yield* PubSub.publish(changes, undefined);
          yield* TestClock.adjust("3 seconds");
          yield* Ref.set(holdsRef, []);
          yield* PubSub.publish(changes, undefined);
          yield* TestClock.adjust("3 seconds");
          const events: ReadonlyArray<AttentionInboxEvent> = yield* Fiber.join(collected);
          assert.deepStrictEqual(
            events.map((event) => event.type),
            ["snapshot", "upsert", "remove"],
          );
          const upsert = events[1];
          assert.strictEqual(upsert?.type === "upsert" ? upsert.item.kind : "", "guard_hold");
          const remove = events[2];
          assert.deepStrictEqual(remove?.type === "remove" ? remove.key : undefined, {
            environmentId,
            kind: "guard_hold",
            itemId: "hold-1",
          });
        }),
      );
    }),
  );
});

describe("attention inbox ordering and diff", () => {
  const base = { environmentId, threadId: ThreadId.make("t"), threadTitle: "T", projectId };
  const item = (kind: AttentionInboxItem["kind"], itemId: string, createdAt: string) =>
    ({
      ...base,
      kind,
      itemId,
      createdAt,
      requestId: itemId,
      questionCount: 0,
    }) as unknown as AttentionInboxItem;

  it("puts guard holds first, then oldest first, then by ID", () => {
    const items = [
      item("user_input", "b", "2026-12-06T12:00:00.000Z"),
      item("user_input", "a", "2026-12-06T12:00:00.000Z"),
      item("guard_hold", "z", "2026-12-06T12:09:00.000Z"),
      item("user_input", "c", "2026-12-06T11:00:00.000Z"),
    ];
    assert.deepStrictEqual(
      items.toSorted(compareAttentionInboxItems).map((entry) => entry.itemId),
      ["z", "c", "a", "b"],
    );
  });

  it("emits removes for gone items and upserts for new or changed ones only", () => {
    const kept = item("user_input", "kept", "2026-12-06T12:00:00.000Z");
    const gone = item("user_input", "gone", "2026-12-06T12:00:00.000Z");
    const added = item("user_input", "added", "2026-12-06T12:01:00.000Z");
    const changed = { ...kept, threadTitle: "Renamed" } as AttentionInboxItem;
    assert.deepStrictEqual(
      diffAttentionInbox([kept, gone], [kept, added], 5).map((event) => event.type),
      ["remove", "upsert"],
    );
    assert.deepStrictEqual(
      diffAttentionInbox([kept], [changed], 6).map((event) => event.type),
      ["upsert"],
    );
    assert.deepStrictEqual(diffAttentionInbox([kept], [kept], 7), []);
  });
});

it.effect("negotiates external items on both inbox RPCs and marks an external tool approval", () =>
  Effect.gen(function* () {
    const request = {
      requestId: "external-1",
      linkId: "jxr-0000000000000000",
      linkLabel: "Site feedback",
      category: "bug",
      noteExcerpt: "Broken screen",
      risk: "standard",
      proposedRoute: { kind: "unrouted" },
      status: "pending",
      revision: 1,
      dispatchState: "none",
      receivedAt: "2026-12-06T12:00:00.000Z",
      updatedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2027-01-05T12:00:00.000Z",
    } satisfies ExternalRequestSummary;
    const changes = yield* PubSub.sliding<void>(1);
    const external = Layer.mock(ExternalRequestService)({
      list: () => Effect.succeed([request]),
      changes: Stream.fromPubSub(changes),
    });
    const provenance = Layer.mock(IngressProvenanceService)({
      lineageForRequest: () =>
        Effect.succeed({
          rootIngressId: "intake",
          externalRequestId: request.requestId,
          channel: "unattested",
          trustTier: "unattested",
          originLabel: "External · Site",
          provenance: undefined,
          viaTool: null,
        }),
    });
    const holdLayer = Layer.mock(GuardHoldService)({
      list: () => Effect.succeed([]),
      changes: Stream.never,
    });
    const session = {
      sessionId: "owner",
      subject: "desktop-bootstrap",
      method: "bootstrap",
      scopes: [AuthOrchestrationReadScope],
    };
    const deps = layer.pipe(
      Layer.provide(Layer.mergeAll(holdLayer, projections, environment, external, provenance)),
    );
    const handlers = yield* attentionInboxRpcHandlers(session).pipe(Effect.provide(deps));
    const legacy = yield* handlers["attentionInbox.list"]({});
    assert.isFalse(legacy.items.some((item) => item.kind === "external_request"));
    assert.deepInclude(
      legacy.items.find((item) => item.kind === "tool_approval"),
      { externalTainted: true },
    );
    const input = { acceptKinds: ["external_request"] } as const;
    const optedIn = yield* handlers["attentionInbox.list"](input);
    assert.deepInclude(optedIn.items, {
      environmentId,
      itemId: request.requestId,
      createdAt: request.receivedAt,
      kind: "external_request",
      request,
    });
    for (const opts of [{}, input]) {
      const [event] = yield* handlers["attentionInbox.subscribe"](opts).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      assert.strictEqual(
        event?.type === "snapshot" &&
          event.snapshot.items.some((item) => item.kind === "external_request"),
        opts === input,
      );
    }
    const agent = yield* attentionInboxRpcHandlers({ ...session, subject: "mcp-client" }).pipe(
      Effect.provide(deps),
    );
    assert.isFalse(
      (yield* agent["attentionInbox.list"](input)).items.some(
        (item) => item.kind === "external_request",
      ),
    );
  }),
);
