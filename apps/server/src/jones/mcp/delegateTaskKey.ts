import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";

const taskPrefix = "node:delegated-task:";

/** The command that created a delegated task, recovered from the task id it derives. */
const taskCommandId = (taskId: string): CommandId | undefined => {
  if (!taskId.startsWith(taskPrefix)) return undefined;
  try {
    const commandId = CommandId.make(decodeURIComponent(taskId.slice(taskPrefix.length)));
    return derive.delegatedTaskNode({ commandId }) === taskId ? commandId : undefined;
  } catch {
    return undefined;
  }
};

const startedAt = (task: OrchestrationV2Subagent) =>
  task.startedAt === null ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(task.startedAt);

/**
 * Before one caller-key namespace, a local delegate_task id was
 * `command:mcp:<credential>:delegate-task:<key>`. Past credentials are not kept, so the
 * parent's own app-owned tasks are the only record of that id: the earliest whose
 * command carries this key wins.
 */
export const findLegacyDelegateCommandId = (
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  parentThreadId: ThreadId,
  requestKey: string,
): CommandId | undefined => {
  const encodedKey = encodeURIComponent(requestKey);
  return subagents
    .filter((task) => task.threadId === parentThreadId && task.origin === "app_owned")
    .flatMap((task) => {
      const commandId = taskCommandId(task.id);
      const parts = commandId?.split(":");
      return commandId !== undefined &&
        parts?.length === 5 &&
        parts[0] === "command" &&
        parts[1] === "mcp" &&
        parts[3] === "delegate-task" &&
        parts[4] === encodedKey
        ? [{ commandId, task }]
        : [];
    })
    .toSorted(
      (left, right) =>
        startedAt(left.task) - startedAt(right.task) ||
        (left.task.id < right.task.id ? -1 : left.task.id > right.task.id ? 1 : 0),
    )[0]?.commandId;
};

const unreadable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "The delegated task key could not be checked against recorded tasks. Retry the same call unchanged.",
  });

/**
 * The command id a keyed local delegate_task uses: the thread-keyed `primary` when it has
 * a receipt or no older task holds the key, otherwise the older task's command, so its
 * accepted receipt replays instead of creating a second child. Read failures fail closed.
 */
export const resolveDelegateCommandId = Effect.fn("jones.mcp.resolveDelegateCommandId")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getCommandReceipt" | "getThreadRecords"
  >,
  input: {
    readonly primary: CommandId;
    readonly parentThreadId: ThreadId;
    readonly clientRequestId: string | undefined;
  },
) {
  if (input.clientRequestId === undefined) return input.primary;
  if (Option.isSome(yield* threads.getCommandReceipt(input.primary))) return input.primary;
  const { subagents } = yield* threads.getThreadRecords(input.parentThreadId, ["subagents"]);
  const legacy = findLegacyDelegateCommandId(
    subagents,
    input.parentThreadId,
    input.clientRequestId,
  );
  if (legacy === undefined) return input.primary;
  // A recorded legacy task without its receipt is not a new request.
  if (Option.isNone(yield* threads.getCommandReceipt(legacy))) return yield* unreadable();
  return legacy;
}, Effect.mapError(unreadable));
