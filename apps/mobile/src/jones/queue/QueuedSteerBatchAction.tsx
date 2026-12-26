import { useAtomValue } from "@effect/atom-react";
import {
  createQueuedSteerBatchSubmission,
  deriveQueuedSteerBatch,
} from "@t3tools/client-runtime/jones/queue";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { T } from "gt-react-native";
import { uuidv4 } from "../../lib/uuid";
import { useState } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { scopedThreadKey } from "../../lib/scopedEntities";

export function useMobileQueuedSteerBatch(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly editing: boolean;
  readonly busy: boolean;
  readonly mutationLock: { readonly acquire: () => boolean; readonly release: () => void };
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const outbox = useThreadOutboxMessages();
  const promote = useAtomCommand(
    threadEnvironment.promoteQueuedBatch,
    "steer queued messages together",
  );
  const identity = scopedThreadKey(input.environmentId, input.threadId);
  const [submission, setSubmission] = useState(() => ({
    identity,
    controller: createQueuedSteerBatchSubmission(() => CommandId.make(uuidv4())),
  }));
  if (submission.identity !== identity) {
    setSubmission({
      identity,
      controller: createQueuedSteerBatchSubmission(() => CommandId.make(uuidv4())),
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
  const unsaved = outbox[scopedThreadKey(input.environmentId, input.threadId)] ?? [];
  const view = deriveQueuedSteerBatch({
    ...input,
    capability: config?.environment.capabilities.queuedSteerBatch,
    hasUnsavedMessages: unsaved.some(
      (message) => !input.projection?.messages.some((saved) => saved.id === message.messageId),
    ),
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
    label: retrying ? `Retry steer (${status.retryCount})` : (view?.label ?? ""),
    async send() {
      if (!view || reason || !view.targetRunId || !input.mutationLock.acquire()) return;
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
          input.mutationLock.release();
        });
    },
  };
}

export function MobileQueuedSteerBatchAction({
  batch,
}: {
  readonly batch: ReturnType<typeof useMobileQueuedSteerBatch>;
}) {
  if (!batch.view) return null;
  return (
    <View className="gap-2 py-3">
      <Button
        label={batch.label}
        icon="arrow.turn.left.up"
        tone="text"
        loading={batch.pending}
        disabled={batch.reason !== null}
        accessibilityHint={batch.reason ?? batch.view.detail}
        onPress={() => void batch.send()}
      />
      {batch.reason || batch.view.remainingCount > 0 ? (
        <AppText className="text-sm text-foreground-muted">
          {batch.reason ?? batch.view.detail}
        </AppText>
      ) : null}
      {batch.failed && batch.retrying ? (
        <AppText accessibilityRole="alert" className="text-sm text-danger">
          Batch steering was not confirmed. Retry the same batch.
        </AppText>
      ) : null}
      {batch.failed && !batch.retrying ? (
        <AppText accessibilityRole="alert" className="text-sm text-danger">
          <T>The queued messages were not steered. Try again.</T>
        </AppText>
      ) : null}
    </View>
  );
}
