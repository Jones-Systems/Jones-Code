import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import type { DelegatedLaunchOrigin } from "./LaunchEvidence.ts";

const table = "jones_delegated_launch_fences";

export const enabledForTaskPeer = () => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    scope?.client?.linked === true &&
    scope.thread === undefined &&
    scope.client.access !== "read-only"
  );
};

export const delegatedPeerOrigin = (scope: McpInvocationScope) => {
  const { client } = scope;
  const origin = client?.remoteOrigin;
  return client?.linked === true &&
    client.access !== "read-only" &&
    origin?.linkSessionId === client.sessionId &&
    origin.thread !== undefined &&
    origin.environmentId !== scope.environmentId &&
    scope.requestNamespace === `client:${client.sessionId}`
    ? {
        sessionId: client.sessionId,
        environmentId: origin.environmentId,
        threadId: origin.thread.threadId,
      }
    : undefined;
};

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
  const matches = (
    row: {
      session_id: string;
      origin_environment_id: string;
      origin_thread_id: string;
      project_id: string;
    },
    origin: DelegatedLaunchOrigin,
    projectId: ProjectId,
  ) =>
    row.session_id === origin.sessionId &&
    row.origin_environment_id === origin.environmentId &&
    row.origin_thread_id === origin.threadId &&
    row.project_id === projectId;
  return {
    hasCreationFence: Effect.fn("RemoteDelegation.hasCreationFence")(function* (
      commandId: CommandId,
      origin: DelegatedLaunchOrigin,
      projectId: ProjectId,
    ) {
      if (!(yield* present)) return false;
      const [row] = yield* read(commandId);
      return row !== undefined && matches(row, origin, projectId);
    }),
    blocksAdmission: Effect.fn("RemoteDelegation.blocksLaunchAdmission")(function* (
      ids: ReadonlyArray<CommandId>,
      origin: DelegatedLaunchOrigin,
      projectId: ProjectId,
    ) {
      if (!(yield* present)) return false;
      const closed = yield* Effect.filter(ids, (id) =>
        Effect.gen(function* () {
          const [creation] = yield* read(id);
          const [message] = yield* read(initialMessageCommandId(id));
          return [creation, message].some(
            (row) => row !== undefined && matches(row, origin, projectId),
          );
        }),
      );
      if (closed.length === 0) return false;
      const open = ids.filter((id) => !closed.includes(id));
      if (open.length === 0) return true;
      // Cancellation also closes unused alternate identities when it finds a started launch.
      // Preserve admission replay of the accepted identity in that case.
      const accepted = yield* sql`SELECT 1 FROM orchestration_command_receipts
        WHERE command_id IN ${sql.in(open)} AND command_type = 'thread.create'
          AND aggregate_kind = 'thread' AND aggregate_id = command_id
          AND status = 'accepted' AND error IS NULL LIMIT 1`;
      return accepted.length === 0;
    }),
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
        if (!matches(old, origin, projectId))
          return yield* new DelegatedLaunchFenced({ commandId });
        return;
      }
      yield* sql`INSERT INTO jones_delegated_launch_fences
        (command_id,session_id,origin_environment_id,origin_thread_id,project_id)
        VALUES (${commandId},${origin.sessionId},${origin.environmentId},${origin.threadId},${projectId})`;
    }),
  };
}
