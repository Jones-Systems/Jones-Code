/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AttentionInboxEvent,
  AttentionInboxItem,
} from "@t3tools/contracts/jones/attentionInbox";
import {
  DestructiveGuardHoldId,
  DestructiveGuardHoldError,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import type { IngressPrincipal } from "../ingressProvenance/principal.ts";
import { AttentionInbox } from "./AttentionInboxService.ts";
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
