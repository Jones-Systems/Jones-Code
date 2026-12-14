import {
  WorkstreamsPersonalError,
  type SetPersonalWorkstreamAlwaysShowInput,
  type SetPersonalWorkstreamAlwaysShowResult,
} from "@t3tools/contracts/jones/workstreamsPersonal";
import type { CommandId, OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { JonesTablePresence } from "../../persistence/JonesTablePresence.ts";

export interface AlwaysShowChangedRef {
  cleared: boolean;
}

export class AlwaysShowChanged extends Context.Service<AlwaysShowChanged, AlwaysShowChangedRef>()(
  "t3/jones/workstreams/personal/AlwaysShowChanged",
) {}

/**
 * Clears Always Show state inside the same transaction as `thread.settled` or `thread.deleted`,
 * bumping the Personal Workstreams sequence so subscribers observe the change after commit.
 */
export const clearAlwaysShowForEvents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  tables: JonesTablePresence,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): Effect.fn.Return<boolean, SqlError> {
  const threadIds = new Set<ThreadId>();
  for (const event of events) {
    if (event.type === "thread.settled" || event.type === "thread.deleted") {
      threadIds.add(event.threadId);
    }
  }
  if (threadIds.size === 0) return false;
  if (!(yield* tables("jones_personal_workstream_always_show"))) return false;
  let cleared = false;
  for (const threadId of threadIds) {
    const deleted = yield* sql<{ thread_id: string }>`
      DELETE FROM jones_personal_workstream_always_show
      WHERE thread_id = ${threadId}
      RETURNING thread_id`;
    if (deleted.length > 0) cleared = true;
  }
  if (!cleared) return false;
  if (yield* tables("jones_personal_workstream_meta")) {
    yield* sql`INSERT INTO jones_personal_workstream_meta(key,value) VALUES('sequence','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`;
  }
  const ref = yield* Effect.serviceOption(AlwaysShowChanged);
  if (Option.isSome(ref)) ref.value.cleared = true;
  return true;
});

/**
 * Turning Always Show on for a settled thread first un-settles it so settled and always-showing
 * remain mutually exclusive across every client.
 */
export const setThreadAlwaysShow = Effect.fn("PersonalWorkstreams.setThreadAlwaysShow")(function* (
  input: SetPersonalWorkstreamAlwaysShowInput,
  deps: {
    readonly getThreadSettledOverride: (
      threadId: ThreadId,
    ) => Effect.Effect<string | null, unknown>;
    readonly unsettleThread: (
      threadId: ThreadId,
      commandId: CommandId,
    ) => Effect.Effect<unknown, unknown>;
    readonly makeCommandId: () => Effect.Effect<CommandId>;
    readonly setAlwaysShow: (
      input: SetPersonalWorkstreamAlwaysShowInput,
    ) => Effect.Effect<SetPersonalWorkstreamAlwaysShowResult, WorkstreamsPersonalError>;
  },
) {
  if (input.alwaysShow) {
    const settledOverride = yield* deps
      .getThreadSettledOverride(input.threadId)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (settledOverride === "settled") {
      const commandId = yield* deps.makeCommandId();
      yield* deps.unsettleThread(input.threadId, commandId).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error carries domain code only
        Effect.mapError(() => new WorkstreamsPersonalError({ code: "storage_unavailable" })),
      );
    }
  }
  return yield* deps.setAlwaysShow(input);
});
