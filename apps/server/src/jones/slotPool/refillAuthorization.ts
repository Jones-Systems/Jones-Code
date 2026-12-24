import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

const SLOT_POOL_COMMAND_PREFIX = "server:slot-pool:";

export const slotPoolLaunchCommandId = (input: {
  readonly parentThreadId: ThreadId;
  readonly poolId: string;
  readonly slotIndex: number;
  readonly generation: number;
}): CommandId =>
  CommandId.make(
    `${SLOT_POOL_COMMAND_PREFIX}${input.parentThreadId}:${input.poolId}:slot:${input.slotIndex}:gen:${input.generation}`,
  );

/**
 * Authorizes server-side slot-pool refills to dispatch `delegated_task.request`
 * under the coordinator's recorded parent run even after that turn settles,
 * while still refusing archived/deleted threads or runs without a root node.
 * Caller still checks `stopReachedRun` separately.
 */
export const allowsServerSlotPoolRefill = (
  command: {
    readonly commandId: CommandId;
    readonly creationSource?: string | undefined;
  },
  parentThread: Pick<OrchestrationV2ThreadProjection["thread"], "archivedAt" | "deletedAt">,
  parentRun: Pick<OrchestrationV2Run, "rootNodeId">,
): boolean =>
  command.creationSource === "server" &&
  command.commandId.startsWith(SLOT_POOL_COMMAND_PREFIX) &&
  parentThread.archivedAt === null &&
  parentThread.deletedAt === null &&
  parentRun.rootNodeId !== null;
