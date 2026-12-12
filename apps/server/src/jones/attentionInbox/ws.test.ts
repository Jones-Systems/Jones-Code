/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DestructiveGuardHoldId,
  DestructiveGuardHoldError,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import type { IngressPrincipal } from "../ingressProvenance/principal.ts";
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
        changes: Stream.empty,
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

  it.effect("reports itself unavailable, not missing, when the services are not running", () =>
    Effect.gen(function* () {
      const handlers = yield* attentionInboxRpcHandlers(owner);
      const resolved = failure(yield* Effect.exit(handlers["guardHold.resolve"](resolution)));
      assert.strictEqual(
        resolved?._tag === "Fail" ? (resolved.error as DestructiveGuardHoldError).code : undefined,
        "storage_unavailable",
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(handlers["attentionInbox.list"]())));
    }),
  );
});
