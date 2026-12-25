import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { forwardOwnerSelected, recordOwnerSelectedSettle } from "./ownerSelectedSettle.ts";
import * as SettlementOrigins from "./SettlementOrigins.ts";

const tool = "t3_thread_organize";
const params = { threadId: "thread:peer", action: "settle", ownerSelected: true };
const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const olderPeerRefusal = refusal(
  `Invalid parameters for tool '${tool}': Unknown argument "ownerSelected". Accepted arguments: threadId, action.`,
);

it.effect("settles on an older linked peer by leaving out the argument it refuses", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const result = yield* forwardOwnerSelected(tool, params, (args) => {
      sent.push(args);
      return "ownerSelected" in (args as object)
        ? Effect.fail(olderPeerRefusal)
        : Effect.succeed({ sequence: 4 });
    });
    assert.deepEqual(result, { sequence: 4 });
    assert.deepEqual(sent, [params, { threadId: "thread:peer", action: "settle" }]);
  }),
);

it.effect("sends once when the peer accepts the argument or fails for another reason", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    yield* forwardOwnerSelected(tool, params, (args) => Effect.sync(() => sent.push(args)));
    assert.deepEqual(sent, [params]);
    for (const failure of [
      refusal("ownerSelected applies only to action settle."),
      refusal(
        `Invalid parameters for tool '${tool}': Unknown argument "x". Accepted arguments: y.`,
      ),
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: olderPeerRefusal.message,
      }),
    ]) {
      let attempts = 0;
      const failed = yield* forwardOwnerSelected(tool, params, () => {
        attempts += 1;
        return Effect.fail(failure);
      }).pipe(Effect.flip);
      assert.strictEqual(failed, failure);
      assert.equal(attempts, 1);
    }
  }),
);

it.effect("a marker that cannot be stored does not fail the settle", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestration_v2_projection_threads`;
    yield* recordOwnerSelectedSettle({
      ownerSelected: true,
      commandId: CommandId.make("settle:unstorable"),
      threadId: ThreadId.make("thread:unstorable"),
    });
    assert.lengthOf(yield* sql`SELECT command_id FROM jones_client_settlement_commands`, 0);
  }).pipe(
    Effect.provide(SettlementOrigins.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);
