// oxlint-disable-next-line effecttsgo/node-builtin-import -- a deterministic command identity also serves synchronous receipt lookup.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DispatcherSlotError, DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { dispatcherModelSummary } from "./modelSummary.ts";

export const ROTATION_COMMAND_PREFIX = "jones:dispatcher:rotate:";

type Slot = Pick<DispatcherSlotState, "slot" | "revision" | "binding" | "previousThreadId">;
export type DispatcherRequest = {
  readonly clientRequestId: string;
  readonly digest: string;
};

export const dispatcherDigest = (input: unknown) =>
  NodeCrypto.createHash("sha256").update(stableStringify(input)).digest("hex");

export interface RotationCommitInput {
  readonly commandId: string;
  readonly request: DispatcherRequest;
  readonly expectedRevision: number;
  readonly automaticPrecondition?: (
    created: Extract<OrchestrationV2DomainEvent, { type: "thread.created" }>["payload"],
  ) => Effect.Effect<boolean, DispatcherSlotError>;
  /** Writes that must land with the new binding. */
  readonly onCommit?: (
    created: Extract<OrchestrationV2DomainEvent, { type: "thread.created" }>["payload"],
    slotRevision: number,
  ) => Effect.Effect<void, DispatcherSlotError>;
}
export const RotationCommit = Context.Reference<RotationCommitInput | undefined>(
  "t3/jones/dispatcher/slotStore/RotationCommit",
  { defaultValue: () => undefined },
);

/** Checks and records around a replacement, both run on the accepting writer. */
export type GuardedReplacement = Required<
  Pick<RotationCommitInput, "automaticPrecondition" | "onCommit">
>;

const isDispatcherSlotError = Schema.is(DispatcherSlotError);
export const storageError = (cause: unknown) =>
  isDispatcherSlotError(cause) ? cause : new DispatcherSlotError({ code: "storage_unavailable" });

const ResultJson = Schema.fromJsonString(DispatcherSlotState);
const decodeResult = Schema.decodeEffect(ResultJson);
const encodeResult = Schema.encodeEffect(ResultJson);

export const readSlot = Effect.fn("DispatcherSlotStore.read")(function* (): Effect.fn.Return<
  Slot,
  import("effect/sql/SqlError").SqlError,
  SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    revision: number;
    threadId: ThreadId;
    threadCreatedAt: string;
    projectId: NonNullable<Slot["binding"]>["projectId"];
    previousThreadId: ThreadId | null;
    updatedAt: string;
  }>`
    SELECT revision, thread_id AS threadId, thread_created_at AS threadCreatedAt,
           project_id AS projectId, previous_thread_id AS previousThreadId, updated_at AS updatedAt
    FROM jones_dispatcher_slots WHERE slot_id = 'primary'
  `;
  if (!row)
    return { slot: "primary", revision: 0, binding: null, previousThreadId: null } satisfies Slot;
  const { revision, previousThreadId, ...binding } = row;
  return { slot: "primary", revision, binding, previousThreadId } satisfies Slot;
});

export const replaySlotRequest = Effect.fn("DispatcherSlotStore.replay")(function* (
  request: DispatcherRequest,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ requestDigest: string; resultJson: string }>`
    SELECT request_digest AS requestDigest, result_json AS resultJson
    FROM jones_dispatcher_requests WHERE client_request_id = ${request.clientRequestId}
  `;
  if (!row) return null;
  if (row.requestDigest !== request.digest)
    return yield* new DispatcherSlotError({ code: "request_conflict" });
  return yield* decodeResult(row.resultJson);
});

export const nextSlot = (
  slot: Slot,
  target: Omit<NonNullable<Slot["binding"]>, "updatedAt">,
  updatedAt: string,
): Slot => ({
  slot: "primary",
  revision: slot.revision + 1,
  binding: { ...target, updatedAt },
  previousThreadId:
    slot.binding?.threadId === target.threadId
      ? slot.previousThreadId
      : (slot.binding?.threadId ?? null),
});

/** The caller holds the writer transaction from the revision check through both writes. */
export const writeSlot = Effect.fn("DispatcherSlotStore.write")(function* (
  request: DispatcherRequest,
  result: DispatcherSlotState,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!result.binding) return yield* new DispatcherSlotError({ code: "thread_ineligible" });
  const { threadId, threadCreatedAt, projectId, updatedAt } = result.binding;
  yield* sql`
    INSERT INTO jones_dispatcher_slots
      (slot_id, thread_id, thread_created_at, project_id, previous_thread_id, revision, updated_at)
    VALUES ('primary', ${threadId}, ${threadCreatedAt}, ${projectId},
      ${result.previousThreadId}, ${result.revision}, ${updatedAt})
    ON CONFLICT (slot_id) DO UPDATE SET thread_id = excluded.thread_id,
      thread_created_at = excluded.thread_created_at, project_id = excluded.project_id,
      previous_thread_id = excluded.previous_thread_id, revision = excluded.revision,
      updated_at = excluded.updated_at
  `;
  yield* sql`
    INSERT INTO jones_dispatcher_requests (client_request_id, request_digest, result_json)
    VALUES (${request.clientRequestId}, ${request.digest}, ${yield* encodeResult(result)})
  `;
});

export const commitRotation = Effect.fn("DispatcherSlotStore.commitRotation")(function* (
  input: RotationCommitInput,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const created = events.find((event) => event.type === "thread.created");
  if (created === undefined) return yield* new DispatcherSlotError({ code: "thread_ineligible" });
  const replay = yield* replaySlotRequest(input.request);
  if (replay) return yield* new DispatcherSlotError({ code: "request_conflict" });
  const slot = yield* readSlot();
  if (slot.revision !== input.expectedRevision)
    return yield* new DispatcherSlotError({ code: "revision_conflict" });
  if (input.automaticPrecondition && !(yield* input.automaticPrecondition(created.payload)))
    return yield* new DispatcherSlotError({ code: "thread_ineligible" });
  const threadTitle = created.payload.title.trim();
  yield* writeSlot(input.request, {
    ...nextSlot(
      slot,
      {
        threadId: created.threadId,
        threadCreatedAt: DateTime.formatIso(created.payload.createdAt),
        projectId: created.payload.projectId,
        ...(threadTitle.length > 0 ? { threadTitle } : {}),
      },
      DateTime.formatIso(created.occurredAt),
    ),
    status: "ready",
    modelSummary: dispatcherModelSummary(created.payload.modelSelection),
  });
  if (input.onCommit) yield* input.onCommit(created.payload, slot.revision + 1);
});
