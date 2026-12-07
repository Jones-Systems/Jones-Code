import type {
  CommandId,
  ExternalRequestTarget,
  OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { readSlot } from "../dispatcher/slotStore.ts";
import { recordIngress, recordRunLineage } from "../ingressProvenance/store.ts";

type Lineage = {
  readonly externalRequestId: string;
  readonly originLabel: string;
  readonly rootIngressId: string;
  readonly parentRunId: RunId;
  readonly viaTool: string;
};

export const ExternalMcpLineage = Context.Reference<Lineage | undefined>(
  "t3/jones/externalRequests/ExternalMcpLineage",
  { defaultValue: () => undefined },
);

export const ExternalDispatchTarget = Context.Reference<ExternalRequestTarget | undefined>(
  "t3/jones/externalRequests/ExternalDispatchTarget",
  { defaultValue: () => undefined },
);

// Runs inside the command's writer transaction. Providers cannot see an accepted
// message (or a steer on an existing run) before its taint is recorded.
export const commitExternalLineage = Effect.fnUntraced(function* (input: {
  readonly lineage: Lineage;
  readonly commandId: CommandId;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly acceptedAt: DateTime.Utc;
}) {
  const { lineage, events } = input;
  const recordedAt = DateTime.formatIso(input.acceptedAt);
  for (const event of events) {
    if (
      event.type !== "message.updated" ||
      event.payload.role !== "user" ||
      (event.payload.createdBy !== "agent" && event.payload.creationSource !== "mcp")
    )
      continue;
    const message = event.payload;
    yield* recordIngress({
      commandId: `${input.commandId}:external-lineage:${message.id}`,
      threadId: event.threadId,
      messageId: message.id,
      principalKind: "mcp_agent",
      provenance: {
        channel: "unattested",
        trustTier: "unattested",
        originLabel: lineage.originLabel,
        externalRequestId: lineage.externalRequestId,
      },
      recordedAt,
    });
    if (message.runId !== null) {
      yield* recordRunLineage({
        runId: message.runId,
        threadId: event.threadId,
        rootIngressId: lineage.rootIngressId,
        channel: "unattested",
        trustTier: "unattested",
        originLabel: lineage.originLabel,
        parentRunId: lineage.parentRunId,
        viaTool: lineage.viaTool,
        recordedAt,
      });
    }
  }
});

export const commitExternalScheduledLineage = (lineage: Lineage, id: string, recordedAt: string) =>
  recordIngress({
    commandId: `scheduled-task:${id}`,
    threadId: null,
    messageId: null,
    principalKind: "mcp_agent",
    provenance: {
      channel: "unattested",
      trustTier: "unattested",
      originLabel: lineage.originLabel,
      externalRequestId: lineage.externalRequestId,
    },
    recordedAt,
  });

export const externalDispatchTargetIsCurrent = Effect.fnUntraced(function* (
  target: ExternalRequestTarget,
  threadId: ThreadId,
  projections: ProjectionStoreV2["Service"],
) {
  if (target.threadId !== threadId) return false;
  if (target.dispatcherSlotRevision !== undefined) {
    const slot = yield* readSlot();
    if (
      slot.revision !== target.dispatcherSlotRevision ||
      slot.binding?.threadId !== threadId ||
      slot.binding.threadCreatedAt !== target.threadCreatedAt
    )
      return false;
  }
  const thread = yield* projections.findThread(threadId);
  return (
    thread !== null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.threadMessagesBlocked !== true &&
    (thread.handoff == null || thread.handoff.state === "failed") &&
    DateTime.formatIso(thread.createdAt) === target.threadCreatedAt
  );
});
