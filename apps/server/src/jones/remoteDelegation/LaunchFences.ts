import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import type { DelegatedLaunchOrigin } from "./LaunchEvidence.ts";

const table = "jones_delegated_launch_fences";

export class DelegatedLaunchFenced extends Schema.TaggedError<DelegatedLaunchFenced>()(
  "DelegatedLaunchFenced",
  { commandId: CommandId },
) {}

export function makeDelegatedLaunchFences(sql: SqlClient.SqlClient) {
  const present = makeJonesTablePresence(sql)(table);
  const read = (commandId: CommandId) =>
    sql<{
      session_id: string;
      origin_environment_id: string;
      origin_thread_id: string;
      project_id: string;
    }>`SELECT session_id,origin_environment_id,origin_thread_id,project_id
      FROM jones_delegated_launch_fences WHERE command_id=${commandId}`;
  return {
    check: Effect.fn("RemoteDelegation.checkLaunchFence")(function* (
      commandType: string,
      commandId: CommandId,
      threadId: ThreadId,
    ) {
      if (
        !threadId.startsWith("mcp:launch:") ||
        !(
          (commandType === "thread.create" && String(commandId) === String(threadId)) ||
          (commandType === "message.dispatch" &&
            commandId === initialMessageCommandId(CommandId.make(threadId)))
        ) ||
        !(yield* present)
      )
        return;
      if ((yield* read(commandId)).length > 0)
        return yield* new DelegatedLaunchFenced({ commandId });
    }),
    // The caller reads launch evidence and writes all required fences in the same writer transaction.
    close: Effect.fn("RemoteDelegation.closeLaunchCommand")(function* (
      commandId: CommandId,
      origin: DelegatedLaunchOrigin,
      projectId: ProjectId,
    ) {
      if (!(yield* present)) return yield* new DelegatedLaunchFenced({ commandId });
      const [old] = yield* read(commandId);
      if (old !== undefined) {
        if (
          old.session_id !== origin.sessionId ||
          old.origin_environment_id !== origin.environmentId ||
          old.origin_thread_id !== origin.threadId ||
          old.project_id !== projectId
        )
          return yield* new DelegatedLaunchFenced({ commandId });
        return;
      }
      yield* sql`INSERT INTO jones_delegated_launch_fences
        (command_id,session_id,origin_environment_id,origin_thread_id,project_id)
        VALUES (${commandId},${origin.sessionId},${origin.environmentId},${origin.threadId},${projectId})`;
    }),
  };
}
