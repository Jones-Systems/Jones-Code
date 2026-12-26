import { useAtomValue } from "@effect/atom-react";
import {
  createQueuedSteerBatchSubmission,
  deriveQueuedSteerBatch,
} from "@t3tools/client-runtime/jones/queue";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { randomUUID } from "../../lib/utils";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export function useQueuedSteerBatch(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Quiet structure is enough; a full projection is assignable to it. */
  readonly projection: ThreadStructure | undefined;
  readonly editing: boolean;
  readonly hasUnsavedMessages: boolean;
  readonly busy: boolean;
  readonly mutationLock: { readonly acquire: () => boolean; readonly release: () => void };
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const promote = useAtomCommand(threadEnvironment.promoteQueuedBatch);
  const identity = `${input.environmentId}:${input.threadId}`;
  const [submission, setSubmission] = useState(() => ({
    identity,
    controller: createQueuedSteerBatchSubmission(() => CommandId.make(randomUUID())),
  }));
  if (submission.identity !== identity) {
    setSubmission({
      identity,
      controller: createQueuedSteerBatchSubmission(() => CommandId.make(randomUUID())),
    });
  }
  const controller = submission.controller;
  const [status, setStatus] = useState({
    controller,
    pending: false,
    failed: false,
    acceptedMessageIds: [] as ReadonlyArray<string>,
    retryCount: null as number | null,
  });
  const pending = status.controller === controller && status.pending;
  const failed = status.controller === controller && status.failed;
  const view = deriveQueuedSteerBatch({
    ...input,
    capability: config?.environment.capabilities.queuedSteerBatch,
  });
  const awaitingProjection =
    status.controller === controller &&
    view !== null &&
    view.items.some((item) => status.acceptedMessageIds.includes(item.messageId));
  const reason = pending
    ? "Sending queued messages together."
    : awaitingProjection
      ? "Waiting for the queue to update."
      : (view?.reason ?? null);
  const retrying = status.controller === controller && status.retryCount !== null;
  return {
    view,
    pending,
    failed,
    retrying,
    reason,
    label: pending
      ? "Steering…"
      : retrying
        ? `Retry steer (${status.retryCount})`
        : (view?.label ?? ""),
    async send() {
      if (!view || reason || !view.targetRunId || !input.mutationLock.acquire()) return;
      const lock = input.mutationLock;
      const submittedItems = controller.retry?.items ?? view.items;
      setStatus((current) => ({
        controller,
        pending: true,
        failed: false,
        acceptedMessageIds: current.controller === controller ? current.acceptedMessageIds : [],
        retryCount: current.controller === controller ? current.retryCount : null,
      }));
      await controller
        .submit(
          {
            threadId: input.threadId,
            targetRunId: view.targetRunId,
            items: view.items,
          },
          (command) => promote({ environmentId: input.environmentId, input: command }),
        )
        .then((result) => {
          const retryCount = controller.retry?.items.length ?? null;
          setStatus((current) =>
            current.controller === controller
              ? {
                  controller,
                  pending: false,
                  failed: result === "failure" || result === "rejected",
                  retryCount,
                  acceptedMessageIds:
                    result === "success"
                      ? submittedItems.map((item) => item.messageId)
                      : current.acceptedMessageIds,
                }
              : current,
          );
        })
        .finally(() => {
          lock.release();
        });
    },
  };
}
