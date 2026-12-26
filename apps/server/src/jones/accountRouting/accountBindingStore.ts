import type { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AccountRoutingProvenance } from "@t3tools/contracts/jones/accountRouting";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Schema from "effect/Schema";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";
import type {
  AccountBinding,
  AutoLaunchAcceptance,
  AutoLaunchCommit,
  AutoLaunchDecision,
  AutoLaunchWorkspace,
} from "./accountBinding.ts";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
class AccountBindingMismatch extends Data.TaggedError("AccountBindingMismatch")<{
  readonly message: string;
}> {}

const ProvenanceJson = Schema.fromJsonString(AccountRoutingProvenance);
const decodeProvenance = Schema.decodeEffect(ProvenanceJson);
const encodeProvenance = Schema.encodeEffect(ProvenanceJson);

export const makeAccountBindingStore = (sql: SqlClient.SqlClient, tables: JonesTablePresence) => {
  const available = tables("jones_auto_account_bindings");
  const provenanceTable = tables("jones_account_routing_provenance");
  const launchTable = tables("jones_auto_account_launches");
  const readKeyedLaunch = Effect.fn("AccountBindingStore.readKeyedLaunch")(function* (
    commandId: CommandId,
  ) {
    // The launch admission column was added with the bindings table. Older
    // databases and upstream-only fixtures cannot have reserved an Auto key.
    if (!commandId.startsWith("mcp-launch:v1:") || !(yield* available)) return undefined;
    const [claim] = yield* sql<{
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly accountDigest: string;
    }>`SELECT thread_id AS "threadId",
      json_extract(auto_admission, '$.modelSelection.instanceId') AS "instanceId",
      json_extract(auto_admission, '$.accountDigest') AS "accountDigest"
      FROM jones_mcp_client_launch_requests
      WHERE command_id = ${commandId} AND auto_admission IS NOT NULL`;
    return claim;
  }, NodeSqliteClient.readOnly);
  const read = Effect.fn("AccountBindingStore.read")(function* (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
  ) {
    if (!(yield* available)) return undefined;
    const rows = yield* sql<{ readonly account_digest: string }>`SELECT account_digest
      FROM jones_auto_account_bindings WHERE thread_id = ${threadId}
      AND provider_instance_id = ${instanceId}`;
    return rows[0]?.account_digest;
  }, NodeSqliteClient.readOnly);

  const readProvenance = Effect.fn("AccountBindingStore.readProvenance")(function* (
    threadId: ThreadId,
  ) {
    if (!(yield* provenanceTable)) return undefined;
    const [row] = yield* sql<{ readonly provenance_json: string }>`SELECT provenance_json
      FROM jones_account_routing_provenance WHERE thread_id = ${threadId}`;
    return row === undefined ? undefined : yield* decodeProvenance(row.provenance_json);
  }, NodeSqliteClient.readOnly);
  const listAccountKeys = Effect.fn("AccountBindingStore.listAccountKeys")(function* (
    instances: ReadonlyArray<ProviderInstanceId>,
  ) {
    if (instances.length === 0 || !(yield* available)) return [];
    return yield* sql<{ readonly instanceId: ProviderInstanceId; readonly digest: string }>`
      SELECT DISTINCT provider_instance_id AS "instanceId", account_digest AS digest
      FROM jones_auto_account_bindings WHERE ${sql.in("provider_instance_id", instances)}`;
  }, NodeSqliteClient.readOnly);

  // Called inside the event, receipt and outbox transaction for the fresh creation.
  const commit = Effect.fn("AccountBindingStore.commit")(function* (
    binding: AccountBinding,
    creations: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly payload: { readonly modelSelection: ModelSelection };
    }>,
  ) {
    const creation = creations[0];
    if (
      creations.length !== 1 ||
      creation === undefined ||
      creation.payload.modelSelection.instanceId !== binding.instanceId
    ) {
      return yield* new AccountBindingMismatch({
        message: "Auto account binding does not match the created thread.",
      });
    }
    yield* sql`INSERT INTO jones_auto_account_bindings
      (thread_id, provider_instance_id, account_digest)
      VALUES (${creation.threadId}, ${binding.instanceId}, ${binding.digest})`;
    if (binding.provenance !== undefined && (yield* provenanceTable)) {
      const json = yield* encodeProvenance(binding.provenance);
      yield* sql`INSERT INTO jones_account_routing_provenance (thread_id, provenance_json)
        VALUES (${creation.threadId}, ${json})`;
    }
  });
  // The caller holds the same transaction as the replacement run/attempt events.
  const replace = Effect.fn("AccountBindingStore.replace")(function* (
    threadId: ThreadId,
    previous: AccountBinding,
    next: AccountBinding,
  ) {
    const changed = yield* sql`UPDATE jones_auto_account_bindings
      SET provider_instance_id = ${next.instanceId}, account_digest = ${next.digest}
      WHERE thread_id = ${threadId} AND provider_instance_id = ${previous.instanceId}
        AND account_digest = ${previous.digest} RETURNING thread_id`;
    if (changed.length !== 1)
      return yield* new AccountBindingMismatch({
        message: "Auto account binding changed before replacement.",
      });
    if (next.provenance !== undefined && (yield* provenanceTable)) {
      const json = yield* encodeProvenance(next.provenance);
      yield* sql`INSERT INTO jones_account_routing_provenance (thread_id, provenance_json)
        VALUES (${threadId}, ${json}) ON CONFLICT(thread_id) DO UPDATE SET provenance_json = excluded.provenance_json`;
    }
  });
  const recordPreparationWorkspace = Effect.fn("AccountBindingStore.recordPreparationWorkspace")(
    function* (threadId: ThreadId, runId: RunId, workspace: AutoLaunchWorkspace) {
      const updated = yield* sql<{
        readonly initial_run_id: RunId;
      }>`UPDATE jones_auto_account_bindings
        SET initial_run_id = ${runId}, project_root = ${workspace.projectRoot},
          physical_root = ${workspace.physicalRoot ?? null}, worktree_path = ${workspace.worktreePath}
        WHERE thread_id = ${threadId} AND initial_run_id IS NULL
        RETURNING initial_run_id`;
      if (updated.length !== 1)
        return yield* new AccountBindingMismatch({
          message: "Auto account binding does not have an unrecorded initial run workspace.",
        });
    },
  );
  const readPreparationWorkspace = Effect.fn("AccountBindingStore.readPreparationWorkspace")(
    function* (threadId: ThreadId, runId: RunId) {
      if (!(yield* available)) return undefined;
      const [row] = yield* sql<{
        readonly projectRoot: string;
        readonly physicalRoot: string | null;
        readonly worktreePath: string | null;
      }>`SELECT project_root AS "projectRoot", physical_root AS "physicalRoot",
        worktree_path AS "worktreePath" FROM jones_auto_account_bindings
        WHERE thread_id = ${threadId} AND initial_run_id = ${runId}`;
      if (row === undefined) return undefined;
      const { physicalRoot, ...workspace } = row;
      return { ...workspace, ...(physicalRoot === null ? {} : { physicalRoot }) };
    },
  );
  const readLaunch = Effect.fn("AccountBindingStore.readLaunch")(function* (commandId: CommandId) {
    if (!(yield* launchTable)) return undefined;
    const [row] = yield* sql<
      Omit<AutoLaunchDecision, "acceptance" | "physicalRoot"> & {
        readonly physicalRoot: string | null;
        readonly sequence: number | null;
        readonly messageId: MessageId | null;
        readonly runId: RunId | null;
      }
    >`SELECT project_id AS "projectId",
      thread_id AS "threadId", request_digest AS digest, project_root AS "projectRoot",
      physical_root AS "physicalRoot", worktree_path AS "worktreePath", refusal_message AS refusal,
      accepted_sequence AS sequence, first_message_id AS "messageId", first_run_id AS "runId"
      FROM jones_auto_account_launches WHERE command_id = ${commandId}`;
    if (row === undefined) return undefined;
    const { physicalRoot, sequence, messageId, runId, ...values } = row;
    const decision = { ...values, ...(physicalRoot === null ? {} : { physicalRoot }) };
    return sequence === null
      ? decision
      : {
          ...decision,
          acceptance: {
            sequence,
            firstMessage: messageId === null || runId === null ? null : { messageId, runId },
          },
        };
  });
  const recordLaunch = (
    { request, workspace }: AutoLaunchCommit,
    threadId: ThreadId | null,
    refusal: string | null,
    acceptance?: AutoLaunchAcceptance,
  ) =>
    sql`INSERT INTO jones_auto_account_launches
      (command_id, project_id, thread_id, request_digest, project_root, physical_root, worktree_path, refusal_message,
        accepted_sequence, first_message_id, first_run_id)
      VALUES (${request.commandId}, ${request.projectId}, ${threadId}, ${request.digest},
        ${workspace.projectRoot}, ${workspace.physicalRoot ?? null}, ${workspace.worktreePath},
        ${refusal}, ${acceptance?.sequence ?? null},
        ${acceptance?.firstMessage?.messageId ?? null}, ${acceptance?.firstMessage?.runId ?? null})`.pipe(
      Effect.asVoid,
    );
  return {
    read,
    readProvenance,
    listAccountKeys,
    commit,
    readLaunch,
    readKeyedLaunch,
    recordLaunch,
    replace,
    recordPreparationWorkspace,
    readPreparationWorkspace,
  };
};
