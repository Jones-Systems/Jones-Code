import {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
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
  /** With the effect, names this exact hold: a retried effect can hold the thread again. */
  readonly heldAt: string;
}

/** The signed-in person who chose to start without proof that the previous agent stopped. */
export interface RestartHoldReleaser {
  readonly sessionId: string;
  readonly subject: string;
  readonly method: string;
}

/**
 * Conversations whose thread was released without proof. Their agent may still be writing to
 * them, so the thread never uses one again.
 */
export const releasedProviderThreads = Effect.fn("RestartHoldStore.releasedProviderThreads")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const rows = yield* sql<{
      readonly provider_thread_id: string;
    }>`SELECT provider_thread_id FROM jones_restart_hold_releases WHERE thread_id = ${threadId}`;
    return new Set(rows.map((row) => ProviderThreadId.make(row.provider_thread_id)));
  },
);

/** The released conversations as rows: an account switch gives the same one a second row. */
export function onReleasedConversation(
  providerThreads: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">>,
  released: ReadonlySet<ProviderThreadId>,
): ReadonlySet<ProviderThreadId> {
  if (released.size === 0) return released;
  const conversation = ({ nativeThreadRef }: (typeof providerThreads)[number]) =>
    nativeThreadRef?.nativeId == null
      ? undefined
      : JSON.stringify([nativeThreadRef.driver, nativeThreadRef.nativeId]);
  const conversations = new Set(
    providerThreads.flatMap((row) => (released.has(row.id) ? [conversation(row)] : [])),
  );
  conversations.delete(undefined);
  return new Set([
    ...released,
    ...providerThreads.flatMap((row) => (conversations.has(conversation(row)) ? [row.id] : [])),
  ]);
}

/** Unresolved restart holds, saved so a server restart does not forget them. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    released: Effect.fn("RestartHoldStore.released")((threadId: ThreadId) =>
      releasedProviderThreads(sql, threadId),
    ),
    save: Effect.fn("RestartHoldStore.save")(function* (hold: SavedRestartHold) {
      const { target } = hold;
      const binding = hold.binding === undefined ? null : yield* encodeBinding(hold.binding);
      yield* sql`INSERT OR REPLACE INTO jones_restart_holds (
        effect_id, thread_id, provider_thread_id, provider_turn_id, interrupted_attempt_id,
        stage, binding_json, created_at, restored_at
      ) VALUES (
        ${hold.effectId}, ${target.threadId}, ${target.providerThreadId},
        ${target.providerTurnId}, ${target.interruptedAttemptId},
        ${hold.stage}, ${binding}, ${hold.heldAt}, NULL
      )`;
    }),
    remove: Effect.fn("RestartHoldStore.remove")(function* (effectId: string) {
      yield* sql`DELETE FROM jones_restart_holds WHERE effect_id = ${effectId}`;
    }),
    /** Run inside the transaction that also records the thread's visible notice. */
    recordRelease: Effect.fn("RestartHoldStore.recordRelease")(function* (
      hold: SavedRestartHold,
      release: {
        readonly refusedRunId: RunId;
        readonly releasedAt: string;
        readonly releasedBy: RestartHoldReleaser;
      },
    ) {
      const { target } = hold;
      const { releasedBy } = release;
      const binding = hold.binding === undefined ? null : yield* encodeBinding(hold.binding);
      yield* sql`INSERT INTO jones_restart_hold_releases (
        effect_id, held_at, thread_id, provider_thread_id, provider_turn_id,
        interrupted_attempt_id, stage, binding_json, refused_run_id, released_at,
        released_by_session, released_by_subject, released_by_method
      ) VALUES (
        ${hold.effectId}, ${hold.heldAt}, ${target.threadId}, ${target.providerThreadId},
        ${target.providerTurnId}, ${target.interruptedAttemptId}, ${hold.stage}, ${binding},
        ${release.refusedRunId}, ${release.releasedAt},
        ${releasedBy.sessionId}, ${releasedBy.subject}, ${releasedBy.method}
      )`;
      yield* sql`DELETE FROM jones_restart_holds WHERE effect_id = ${hold.effectId}`;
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
        readonly created_at: string;
        readonly restored_at: string | null;
      }>`SELECT effect_id, thread_id, provider_thread_id, provider_turn_id,
          interrupted_attempt_id, stage, binding_json, created_at, restored_at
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
        heldAt: row.created_at,
        restoredBefore: row.restored_at !== null,
      }));
    }),
  };
});
