import {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const BindingJson = Schema.fromJsonString(ProviderRuntimeBinding);
const decodeBinding = Schema.decodeUnknownOption(BindingJson);
const encodeBinding = Schema.encodeEffect(BindingJson);

export interface SavedRestartHold {
  readonly effectId: string;
  readonly target: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  };
  readonly binding: ProviderRuntimeBinding | undefined;
  readonly stage: "interrupt" | "detach";
}

/** Unresolved restart holds, saved so a server restart does not forget them. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    save: Effect.fn("RestartHoldStore.save")(function* (hold: SavedRestartHold) {
      const { target } = hold;
      const binding = hold.binding === undefined ? null : yield* encodeBinding(hold.binding);
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT OR REPLACE INTO jones_restart_holds (
        effect_id, thread_id, provider_thread_id, provider_turn_id, interrupted_attempt_id,
        stage, binding_json, created_at, restored_at
      ) VALUES (
        ${hold.effectId}, ${target.threadId}, ${target.providerThreadId},
        ${target.providerTurnId}, ${target.interruptedAttemptId},
        ${hold.stage}, ${binding}, ${now}, NULL
      )`;
    }),
    remove: Effect.fn("RestartHoldStore.remove")(function* (effectId: string) {
      yield* sql`DELETE FROM jones_restart_holds WHERE effect_id = ${effectId}`;
    }),
    markRestored: Effect.fn("RestartHoldStore.markRestored")(function* (effectId: string) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE jones_restart_holds SET restored_at = ${now}
        WHERE effect_id = ${effectId} AND restored_at IS NULL`;
    }),
    list: Effect.fn("RestartHoldStore.list")(function* () {
      const rows = yield* sql<{
        readonly effect_id: string;
        readonly thread_id: string;
        readonly provider_thread_id: string;
        readonly provider_turn_id: string;
        readonly interrupted_attempt_id: string;
        readonly stage: "interrupt" | "detach";
        readonly binding_json: string | null;
        readonly restored_at: string | null;
      }>`SELECT effect_id, thread_id, provider_thread_id, provider_turn_id,
          interrupted_attempt_id, stage, binding_json, restored_at
        FROM jones_restart_holds ORDER BY created_at, effect_id`;
      return rows.map((row) => ({
        effectId: row.effect_id,
        target: {
          threadId: ThreadId.make(row.thread_id),
          providerThreadId: ProviderThreadId.make(row.provider_thread_id),
          providerTurnId: ProviderTurnId.make(row.provider_turn_id),
          interruptedAttemptId: RunAttemptId.make(row.interrupted_attempt_id),
        },
        // An unreadable binding matches no Stop, so its thread stays held.
        binding: Option.getOrUndefined(decodeBinding(row.binding_json)),
        stage: row.stage,
        restoredBefore: row.restored_at !== null,
      }));
    }),
  };
});
