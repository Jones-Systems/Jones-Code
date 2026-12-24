import { decodeOrchestrationEffectPayloadV2 } from "../../orchestration-v2/EffectOutbox.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2RunJson,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { readApplicationBirthRecord } from "../importedHistory/ApplicationBirth.ts";
import * as Option from "effect/Option";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { overlaps } from "./CheckoutTarget.ts";
import {
  PreparationOrigin,
  PreparationBinding,
  PreparationRelease,
  TargetSnapshot,
  preparationOriginId,
  preparedAdmissionId,
  associationId,
  Binding,
  Birth,
  Origin,
  Relation,
  canonical,
  CheckoutError,
  digest,
  Evidence,
  operationId,
  Source,
  Target,
  terminal,
  Utc,
  type Admission,
  type LifecycleEvent,
  type Owner,
  type Use,
} from "./CheckoutProtocol.ts";
import {
  CheckoutCertificateAuthority,
  type PreparedAccept,
  CheckoutAcceptanceAuthority,
  CheckoutExecutorAuthority,
  CheckoutOwnershipAuthority,
  OrdinaryCheckout,
  type Accept,
  type CommandIdentity,
  type Conflict,
  type EventInput,
  type Link,
  type TransitionInput,
} from "./OrdinaryCheckout.ts";

const decode = <S extends Schema.Codec<unknown, unknown, never, never>>(
  schema: S,
  value: unknown,
) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError((cause) => new CheckoutError({ reason: "identity", cause })),
  );
// Digest persisted encoded strings without applying decode-time trimming.
const decodeStrategyDigest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toEncoded(OrchestrationV2ThreadLaunchWorkspaceStrategy)),
  { onExcessProperty: "error" },
);
const isCheckoutError = Schema.is(CheckoutError);
const decodeBridgeCertificate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      journalId: Schema.String,
      operationKey: Schema.String,
      bindingSha256: Schema.String,
      receiptId: Schema.String,
      authorityRevision: Schema.String,
    }),
  ),
);

const safe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((cause) =>
      isCheckoutError(cause) ? cause : new CheckoutError({ reason: "storage", cause }),
    ),
  );

const directoryWitness = (target: Target) =>
  canonical({
    version: 1,
    directory: target.directoryIdentity,
    gitDirectory: target.gitDirectory,
    gitDirectoryIdentity: target.gitDirectoryIdentity,
    gitCommonIdentity: target.gitCommonIdentity,
  });

type Store = "legacy" | "process_v2";
type StoredUse = Use & {
  readonly store: Store;
  readonly command_id: string | null;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly claimed_at: string | null;
  readonly request_digest: string | null;
};
const useTable = (row: { readonly store: Store }) =>
  row.store === "legacy" ? "jones_ordinary_checkout_uses" : "jones_ordinary_checkout_process_uses";
const eventTable = (row: { readonly store: Store }) =>
  row.store === "legacy"
    ? "jones_ordinary_checkout_lifecycle_events"
    : "jones_ordinary_checkout_process_events";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    safe(sql.withTransaction(effect));
  const owner = (key: string) =>
    sql<Owner>`SELECT * FROM jones_ordinary_checkout_owners WHERE checkout_key=${key}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );
  const admission = (id: string) =>
    sql<Admission>`SELECT * FROM jones_ordinary_checkout_admissions WHERE admission_id=${id}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );
  const use = Effect.fn("OrdinaryCheckoutSqlite.use")(function* (id: string) {
    const rows =
      yield* sql<StoredUse>`SELECT * FROM jones_ordinary_checkout_all_uses WHERE operation_id=${id}`;
    if (rows.length !== 1) return yield* new CheckoutError({ reason: "unavailable" });
    return rows[0]!;
  });
  const receipt = (id: string) =>
    sql<{
      readonly aggregate_id: string;
      readonly aggregate_kind: string;
      readonly command_type: string;
      readonly result_sequence: number;
      readonly status: string;
    }>`SELECT aggregate_id,aggregate_kind,command_type,result_sequence,status
    FROM orchestration_command_receipts WHERE command_id=${id}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );
  const hasTable = makeJonesTablePresence(sql);
  const requireTransaction = Effect.gen(function* () {
    if (
      Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient)) !== sql ||
      Option.isNone(yield* Effect.serviceOption(sql.transactionService))
    )
      return yield* new CheckoutError({ reason: "unavailable" });
  });
  const readOrigin = Effect.fn("OrdinaryCheckoutSqlite.readPreparationOrigin")(function* (
    id: string,
  ) {
    if (!(yield* hasTable("jones_ordinary_checkout_preparing_origins"))) return null;
    const rows = yield* sql<{
      record_json: string;
    }>`SELECT record_json FROM jones_ordinary_checkout_preparing_origins WHERE origin_id=${id}`;
    return rows[0]
      ? yield* decode(Schema.fromJsonString(PreparationOrigin), rows[0].record_json)
      : null;
  });
  const readBinding = Effect.fn("OrdinaryCheckoutSqlite.readPreparationBinding")(function* (
    id: string,
  ) {
    const rows = yield* sql<{
      record_json: string;
    }>`SELECT record_json FROM jones_ordinary_checkout_preparing_bindings
      WHERE origin_id=${id} ORDER BY binding_revision DESC LIMIT 1`;
    return rows[0]
      ? yield* decode(Schema.fromJsonString(PreparationBinding), rows[0].record_json)
      : null;
  });
  const readRelease = Effect.fn("OrdinaryCheckoutSqlite.readPreparationRelease")(function* (
    id: string,
  ) {
    if (!(yield* hasTable("jones_ordinary_checkout_preparing_releases"))) return null;
    const rows = yield* sql<{
      record_json: string;
    }>`SELECT record_json FROM jones_ordinary_checkout_preparing_releases WHERE origin_id=${id}`;
    return rows[0]
      ? yield* decode(Schema.fromJsonString(PreparationRelease), rows[0].record_json)
      : null;
  });
  const readTargetSnapshot = Effect.fn("OrdinaryCheckoutSqlite.readTargetSnapshot")(function* (
    id: string,
  ) {
    const rows = yield* sql<{
      projectId: string;
      worktreePath: string | null;
      threadBranch: string | null;
      threadRevision: string;
      projectRoot: string;
      projectRevision: string;
    }>`SELECT t.project_id AS projectId,
      json_extract(t.payload_json,'$.worktreePath') AS worktreePath,
      json_extract(t.payload_json,'$.branch') AS threadBranch,
      json_extract(t.payload_json,'$.updatedAt') AS threadRevision,
      p.workspace_root AS projectRoot,p.updated_at AS projectRevision
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
      WHERE t.thread_id=${id} AND json_extract(t.payload_json,'$.deletedAt') IS NULL AND p.deleted_at IS NULL`;
    if (rows.length !== 1) return yield* new CheckoutError({ reason: "unavailable" });
    return yield* decode(TargetSnapshot, { ...rows[0], threadId: id });
  });
  const validateBridge = Effect.fn("OrdinaryCheckoutSqlite.validatePreparationBridge")(
    function* (input: {
      readonly journalOperationKey: string;
      readonly journalBindingDigest: string;
      readonly commandId: string;
    }) {
      const rows = yield* sql<{
        certificate_json: string;
        certificate_sha256: string;
      }>`SELECT certificate_json,certificate_sha256
      FROM jones_common_admission_bridge WHERE operation_key=${input.journalOperationKey}`;
      const row = rows[0];
      if (!row) return yield* new CheckoutError({ reason: "unavailable" });
      const certificate = yield* decodeBridgeCertificate(row.certificate_json).pipe(
        Effect.mapError((cause) => new CheckoutError({ reason: "identity", cause })),
      );
      if (
        certificate.operationKey !== input.journalOperationKey ||
        certificate.bindingSha256 !== input.journalBindingDigest ||
        certificate.receiptId !== input.commandId ||
        row.certificate_sha256 !== digest(certificate)
      )
        return yield* new CheckoutError({ reason: "identity" });
    },
  );
  const validateOrigin = Effect.fn("OrdinaryCheckoutSqlite.validatePreparationOrigin")(function* (
    input: PreparationOrigin,
    phase: "preparing" | "released",
  ) {
    const retained = yield* readOrigin(input.originId);
    if (!retained || canonical(retained) !== canonical(input))
      return yield* new CheckoutError({ reason: "identity" });
    const r = yield* receipt(input.commandId);
    if (
      !r ||
      r.aggregate_kind !== "thread" ||
      r.aggregate_id !== input.receiptThreadId ||
      r.command_type !== input.commandType ||
      r.status !== "accepted" ||
      r.result_sequence !== input.receiptSequence
    )
      return yield* new CheckoutError({ reason: "identity" });
    yield* currentBirth(input.subjectThreadId, input.birth.eventId, input.birth.sequence);
    yield* validateBridge(input);
    const rows = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM orchestration_v2_projection_runs
      WHERE run_id=${input.runId} AND thread_id=${input.subjectThreadId}`;
    const run = rows[0]
      ? yield* decode(Schema.fromJsonString(OrchestrationV2RunJson), rows[0].payload_json)
      : null;
    if (
      !run ||
      run.id !== input.runId ||
      run.activeAttemptId !== input.attemptId ||
      run.providerThreadId !== input.providerThreadId ||
      run.rootNodeId !== input.nodeId ||
      run.userMessageId !== input.messageId ||
      run.workspacePreparation === undefined ||
      canonical(run.workspacePreparation) !== input.strategyJson ||
      (phase === "preparing"
        ? run.status !== "preparing"
        : ["preparing", "queued"].includes(run.status))
    )
      return yield* new CheckoutError({ reason: "stale" });
    const attempt =
      yield* sql`SELECT attempt_id FROM orchestration_v2_projection_run_attempts WHERE attempt_id=${input.attemptId}
      AND thread_id=${input.subjectThreadId} AND run_id=${input.runId} AND provider_thread_id=${input.providerThreadId}
      AND root_node_id=${input.nodeId}`;
    if (attempt.length !== 1) return yield* new CheckoutError({ reason: "identity" });
    const basis = yield* sql<{
      command_id: string | null;
      event_type: string;
      payload_json: string;
    }>`SELECT command_id,event_type,payload_json
      FROM orchestration_events WHERE event_id=${input.basisEventId} AND sequence=${input.basisSequence}
        AND stream_id=${input.subjectThreadId} AND application_event_version=2`;
    if (basis[0]) {
      const originalRun = yield* decode(
        Schema.fromJsonString(OrchestrationV2RunJson),
        basis[0].payload_json,
      );
      if (
        basis[0].command_id !== input.commandId ||
        basis[0].event_type !== "run.created" ||
        originalRun.id !== input.runId ||
        originalRun.activeAttemptId !== input.attemptId ||
        originalRun.providerThreadId !== input.providerThreadId ||
        originalRun.userMessageId !== input.messageId ||
        originalRun.rootNodeId !== input.nodeId ||
        originalRun.status !== "preparing" ||
        originalRun.workspacePreparation === undefined ||
        canonical(originalRun.workspacePreparation) !== input.strategyJson
      )
        return yield* new CheckoutError({ reason: "identity" });
    }
  });
  const assertReceipt = Effect.fn("OrdinaryCheckoutSqlite.assertPreparationReceipt")(
    function* (input: {
      readonly commandId: string;
      readonly commandType: string;
      readonly receiptThreadId: string;
      readonly receiptSequence: number;
    }) {
      const r = yield* receipt(input.commandId);
      if (
        !r ||
        r.aggregate_kind !== "thread" ||
        r.aggregate_id !== input.receiptThreadId ||
        r.command_type !== input.commandType ||
        r.result_sequence !== input.receiptSequence ||
        r.status !== "accepted"
      )
        return yield* new CheckoutError({ reason: "identity" });
    },
  );
  const assertBasis = Effect.fn("OrdinaryCheckoutSqlite.assertPreparationBasis")(function* (input: {
    readonly commandId: string;
    readonly subjectThreadId: string;
    readonly basisEventId: string;
    readonly basisSequence: number;
    readonly receiptSequence: number;
  }) {
    const rows =
      yield* sql`SELECT event_id FROM orchestration_events WHERE event_id=${input.basisEventId}
      AND sequence=${input.basisSequence} AND command_id=${input.commandId} AND stream_id=${input.subjectThreadId} AND application_event_version=2`;
    if (rows.length !== 1 || input.basisSequence > input.receiptSequence)
      return yield* new CheckoutError({ reason: "identity" });
  });
  const recordOrigin: OrdinaryCheckout["Service"]["recordPreparationOrigin"] = (input) =>
    safe(
      Effect.gen(function* () {
        yield* requireTransaction;
        yield* (yield* CheckoutCertificateAuthority).assertOrigin(input);
        yield* decode(PreparationOrigin, input);
        if (
          input.originId !==
            preparationOriginId({
              commandId: input.commandId,
              subjectThreadId: input.subjectThreadId,
              birth: input.birth,
              runId: input.runId,
              attemptId: input.attemptId,
            }) ||
          digest(yield* decodeStrategyDigest(input.strategyJson)) !== input.strategyDigest
        )
          return yield* new CheckoutError({ reason: "identity" });
        yield* assertReceipt(input);
        yield* assertBasis(input);
        yield* sql`INSERT INTO jones_ordinary_checkout_preparing_origins ${sql.insert({
          origin_id: input.originId,
          command_id: input.commandId,
          subject_thread_id: input.subjectThreadId,
          birth_event_id: input.birth.eventId,
          run_id: input.runId,
          attempt_id: input.attemptId,
          record_json: canonical(input),
        })}`;
        yield* validateOrigin(input, "preparing");
        if (
          canonical(yield* readTargetSnapshot(input.subjectThreadId)) !== canonical(input.initial)
        )
          return yield* new CheckoutError({ reason: "stale" });
      }),
    );
  const recordBinding: OrdinaryCheckout["Service"]["recordPreparationBinding"] = (input) =>
    safe(
      Effect.gen(function* () {
        yield* requireTransaction;
        yield* (yield* CheckoutCertificateAuthority).assertBinding(input);
        yield* decode(PreparationBinding, input);
        yield* validateBridge(input);
        const origin = yield* readOrigin(input.originId);
        if (!origin) return yield* new CheckoutError({ reason: "unavailable" });
        yield* validateOrigin(origin, "preparing");
        if (yield* readRelease(origin.originId))
          return yield* new CheckoutError({ reason: "stale" });
        const predecessor = yield* readBinding(input.originId);
        if (
          input.revision !== (predecessor?.revision ?? 0) + 1 ||
          input.predecessorDigest !== digest(predecessor ?? origin)
        )
          return yield* new CheckoutError({ reason: "stale" });
        yield* assertReceipt(input);
        yield* assertBasis({
          ...input,
          subjectThreadId: origin.subjectThreadId,
          basisEventId: input.metadataEventId,
          basisSequence: input.metadataSequence,
        });
        yield* currentTarget(input.target);
        if (
          input.before.threadId !== origin.subjectThreadId ||
          input.target.threadId !== origin.subjectThreadId ||
          input.target.projectId !== origin.initial.projectId ||
          input.target.projectRoot !== origin.initial.projectRoot ||
          input.target.projectRevision !== origin.initial.projectRevision ||
          (predecessor !== null &&
            (input.target.checkoutKey !== predecessor.target.checkoutKey ||
              directoryWitness(input.target) !== directoryWitness(predecessor.target) ||
              input.target.worktreePath !== predecessor.target.worktreePath))
        )
          return yield* new CheckoutError({ reason: "identity" });
        yield* sql`INSERT INTO jones_ordinary_checkout_preparing_bindings ${sql.insert({
          origin_id: input.originId,
          binding_revision: input.revision,
          command_id: input.commandId,
          record_json: canonical(input),
        })}`;
      }),
    );
  const accepted = Effect.fn("OrdinaryCheckoutSqlite.accepted")(function* (row: Admission) {
    const current = yield* receipt(row.command_id);
    if (current === null) return false;
    if (
      current.aggregate_kind !== "thread" ||
      current.aggregate_id !== row.receipt_thread_id ||
      current.command_type !== row.command_type ||
      current.result_sequence !== row.receipt_sequence ||
      current.status !== "accepted"
    )
      return yield* new CheckoutError({ reason: "identity" });
    const basis =
      yield* sql`SELECT event_id FROM orchestration_events WHERE event_id=${row.basis_event_id}
      AND sequence=${row.basis_sequence} AND stream_id=${row.subject_thread_id} AND application_event_version=2`;
    let hasCertificate = false;
    if (yield* hasTable("jones_ordinary_checkout_preparing_releases")) {
      const releases = yield* sql<{
        record_json: string;
      }>`SELECT record_json FROM jones_ordinary_checkout_preparing_releases WHERE admission_id=${row.admission_id}`;
      if (releases[0]) {
        hasCertificate = true;
        const release = yield* decode(
          Schema.fromJsonString(PreparationRelease),
          releases[0].record_json,
        );
        const origin = yield* readOrigin(release.originId);
        if (
          !origin ||
          origin.commandId !== row.command_id ||
          origin.commandDigest !== row.command_digest ||
          origin.runId !== row.run_id ||
          origin.attemptId !== row.attempt_id ||
          origin.birth.eventId !== row.birth_event_id ||
          origin.birth.sequence !== row.birth_sequence ||
          origin.basisEventId !== row.basis_event_id ||
          origin.basisSequence !== row.basis_sequence
        )
          return false;
        yield* validateOrigin(origin, "released");
        yield* assertReceipt(release);
        yield* validateBridge(release);
      }
    }
    if (basis.length !== 1 && !hasCertificate) return false;
    for (const [table, column, id] of [
      ["orchestration_v2_projection_runs", "run_id", row.run_id],
      ["orchestration_v2_projection_run_attempts", "attempt_id", row.attempt_id],
      ["orchestration_v2_projection_nodes", "node_id", row.node_id],
      ["orchestration_v2_projection_checkpoint_scopes", "scope_id", row.checkpoint_scope_id],
    ] as const) {
      if (id === null) continue;
      const found =
        yield* sql`SELECT thread_id FROM ${sql(table)} WHERE ${sql(column)}=${id} AND thread_id=${row.subject_thread_id}`;
      if (found.length !== 1) return false;
    }
    return true;
  });
  const currentBirth = Effect.fn("OrdinaryCheckoutSqlite.currentBirth")(function* (
    threadId: string,
    eventId: string,
    sequence: number,
  ) {
    const birth = yield* readApplicationBirthRecord(ThreadId.make(threadId)).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    if (birth === null || birth.eventId !== eventId || birth.sequence !== sequence)
      return yield* new CheckoutError({ reason: "identity" });
  });
  const currentTarget = Effect.fn("OrdinaryCheckoutSqlite.currentTarget")(function* (
    target: Target,
  ) {
    yield* decode(Target, target);
    const threads = yield* sql<{
      readonly project_id: string;
      readonly worktree_path: string | null;
      readonly branch: string | null;
      readonly revision: string;
      readonly deleted: string | null;
    }>`SELECT project_id, json_extract(payload_json,'$.worktreePath') AS worktree_path,
      json_extract(payload_json,'$.branch') AS branch, json_extract(payload_json,'$.updatedAt') AS revision,
      json_extract(payload_json,'$.deletedAt') AS deleted
      FROM orchestration_v2_projection_threads WHERE thread_id=${target.threadId}`;
    const projects = yield* sql<{
      readonly workspace_root: string;
      readonly updated_at: string;
      readonly deleted_at: string | null;
    }>`
      SELECT workspace_root,updated_at,deleted_at FROM projection_projects WHERE project_id=${target.projectId}`;
    const thread = threads[0];
    const project = projects[0];
    if (
      !thread ||
      !project ||
      thread.deleted !== null ||
      project.deleted_at !== null ||
      thread.project_id !== target.projectId ||
      thread.worktree_path !== target.worktreePath ||
      thread.revision !== target.threadRevision ||
      project.updated_at !== target.projectRevision ||
      project.workspace_root !== target.projectRoot ||
      thread.branch !== target.threadBranch ||
      (thread.branch !== null &&
        (thread.branch.startsWith("refs/") ? thread.branch : `refs/heads/${thread.branch}`) !==
          target.branch)
    )
      return yield* new CheckoutError({ reason: "stale" });
  });
  const matchesTarget = (row: Owner, target: Target) =>
    row.checkout_key === target.checkoutKey &&
    row.directory_identity_json === directoryWitness(target) &&
    row.git_common_directory === target.gitCommonDirectory &&
    row.branch === target.branch;
  const currentOwner = (row: Admission, allowUnknown = false) => {
    const runCaptured = Effect.fn("OrdinaryCheckoutSqlite.currentOwner")(function* () {
      const lease = yield* owner(row.checkout_key);
      if (
        lease === null ||
        lease.lease_id !== row.lease_id ||
        lease.owner_epoch !== row.owner_epoch ||
        lease.target_revision !== row.target_revision ||
        lease.owner_thread_id !== row.subject_thread_id ||
        lease.birth_event_id !== row.birth_event_id ||
        lease.birth_sequence !== row.birth_sequence ||
        (lease.state !== "owned" && !(allowUnknown && lease.state === "unknown"))
      )
        return yield* new CheckoutError({ reason: "stale" });
      return lease;
    });
    return runCaptured();
  };
  const liveAdmission = (id: string, allowUnknown = false) => {
    const runCaptured = Effect.fn("OrdinaryCheckoutSqlite.liveAdmission")(function* () {
      const row = yield* admission(id);
      if (row === null || !(yield* accepted(row)))
        return yield* new CheckoutError({ reason: "unavailable" });
      yield* currentBirth(row.subject_thread_id, row.birth_event_id, row.birth_sequence);
      yield* currentOwner(row, allowUnknown);
      return row;
    });
    return runCaptured();
  };
  const replay = (input: CommandIdentity, allowNewSubject = false) => {
    const runCaptured = Effect.fn("OrdinaryCheckoutSqlite.replay")(function* () {
      const rows =
        yield* sql<Admission>`SELECT * FROM jones_ordinary_checkout_admissions WHERE command_id=${input.commandId}`;
      const r = yield* receipt(input.commandId);
      if (r === null) {
        if (rows.length > 0) return yield* new CheckoutError({ reason: "unknown" });
        return { kind: "absent" as const };
      }
      if (
        r.aggregate_kind !== "thread" ||
        r.aggregate_id !== input.receiptThreadId ||
        r.command_type !== input.commandType
      )
        return yield* new CheckoutError({ reason: "replay" });
      if (rows.length === 0)
        return { kind: "historical" as const, receiptSequence: r.result_sequence };
      if (
        rows.some(
          (row) =>
            row.command_digest !== digest(input.command) ||
            row.command_type !== input.commandType ||
            row.receipt_thread_id !== input.receiptThreadId ||
            row.receipt_sequence !== r.result_sequence,
        ) ||
        r.status !== "accepted"
      )
        return yield* new CheckoutError({ reason: "replay" });
      const selected = rows.filter((row) => row.subject_thread_id === input.subjectThreadId);
      if (
        (!allowNewSubject && selected.length === 0) ||
        selected.some(
          (row) =>
            row.origin_kind !== input.origin.kind ||
            row.origin_parent_thread_id !== input.origin.parentThreadId ||
            row.request_id !== input.origin.requestId,
        )
      )
        return yield* new CheckoutError({ reason: "replay" });
      // Deliberately no current-target, expiry, renewal or executor check on exact replay.
      return { kind: "accepted" as const, admissions: selected };
    });
    return runCaptured();
  };
  const conflicts = Effect.fn("OrdinaryCheckoutSqlite.conflicts")(function* (key: string) {
    if (!path.isAbsolute(key) || path.normalize(key) !== key)
      return yield* new CheckoutError({ reason: "identity" });
    const result: Conflict[] = [];
    // Ancestor primary-key probes and a bounded lexical descendant range avoid LIKE wildcard aliases.
    const ancestors: string[] = [];
    for (let ancestor = key; ; ancestor = path.dirname(ancestor)) {
      ancestors.push(ancestor);
      if (path.dirname(ancestor) === ancestor) break;
    }
    const prefix = key.endsWith(path.sep) ? key : `${key}${path.sep}`;
    // The prefix ends in an ASCII separator, so incrementing that separator is
    // its exclusive BINARY successor, including every Unicode descendant suffix.
    const successor = `${prefix.slice(0, -1)}${String.fromCharCode(path.sep.charCodeAt(0) + 1)}`;
    const rows = yield* sql<Owner>`SELECT * FROM jones_ordinary_checkout_owners
      WHERE ${sql.in("checkout_key", ancestors)} OR (checkout_key>=${prefix} AND checkout_key<${successor})`;
    for (const row of rows)
      if (row.state !== "released" && overlaps(key, row.checkout_key, path.sep))
        result.push({ kind: "ordinary", checkoutKey: row.checkout_key, owner: row });
    // These old Jones tables have no shared canonical index. Their original-owner fences remain conservative.
    const native = yield* sql<{
      readonly worktree_path: string | null;
    }>`SELECT worktree_path FROM native_creation_intents
      UNION SELECT worktree_path FROM jones_native_workspace_admissions`;
    for (const row of native)
      if (row.worktree_path !== null && overlaps(key, row.worktree_path, path.sep))
        result.push({ kind: "native", checkoutKey: row.worktree_path, owner: null });
    const deletion = yield* sql<{
      readonly worktree_path: string;
    }>`SELECT worktree_path FROM jones_deletion_worktree_admissions WHERE state!='completed'`;
    for (const row of deletion)
      if (overlaps(key, row.worktree_path, path.sep))
        result.push({ kind: "deletion", checkoutKey: row.worktree_path, owner: null });
    const legacy = yield* sql<{
      readonly resource_path: string;
    }>`SELECT resource_path FROM worktree_ownership_leases`;
    for (const row of legacy)
      if (overlaps(key, row.resource_path, path.sep))
        result.push({ kind: "legacy", checkoutKey: row.resource_path, owner: null });
    // No schema adoption or interpretation of copied foreign admission JSON.
    const foreign =
      yield* sql`SELECT migration_id FROM jones_sql_migrations WHERE migration_id IN (9,11)`;
    if (foreign.length > 0) result.push({ kind: "legacy", checkoutKey: key, owner: null });
    return result;
  });
  const effectRequest = Effect.fn("OrdinaryCheckoutSqlite.effectRequest")(function* (
    effectId: string,
  ) {
    const rows = yield* sql<{
      readonly command_id: string;
      readonly thread_id: string;
      readonly payload_json: string;
    }>`
      SELECT command_id,thread_id,payload_json FROM orchestration_v2_effect_outbox WHERE effect_id=${effectId}`;
    const row = rows[0];
    if (!row) return null;
    const decoded = yield* decodeOrchestrationEffectPayloadV2(row.payload_json).pipe(
      Effect.mapError((cause) => new CheckoutError({ reason: "identity", cause })),
    );
    return {
      ...row,
      request: decoded.request,
      nativeCreationExecutionReference:
        "nativeCreationExecutionReference" in decoded
          ? decoded.nativeCreationExecutionReference
          : undefined,
    };
  });
  const link = Effect.fn("OrdinaryCheckoutSqlite.link")(function* (
    row: Admission,
    input: Link,
    now: string,
  ) {
    const actual = yield* effectRequest(input.effectId);
    if (
      actual === null ||
      actual.command_id !== row.command_id ||
      actual.thread_id !== row.subject_thread_id ||
      digest(actual.request) !== digest(input.request)
    )
      return yield* new CheckoutError({ reason: "identity" });
    yield* sql`INSERT INTO jones_ordinary_checkout_effect_links ${sql.insert({
      effect_id: input.effectId,
      admission_id: row.admission_id,
      request_digest: digest(actual.request),
      role: input.role,
      recorded_at: now,
    })}`;
  });
  const pendingAdmissions = (key: string) => sql<{ readonly admission_id: string }>`
    SELECT a.admission_id FROM jones_ordinary_checkout_admissions a WHERE a.checkout_key=${key}
      AND (NOT EXISTS(SELECT 1 FROM jones_ordinary_checkout_all_uses u WHERE u.admission_id=a.admission_id)
        OR EXISTS(SELECT 1 FROM jones_ordinary_checkout_all_uses u WHERE u.admission_id=a.admission_id AND u.state NOT IN ('completed','no_effect')))`;
  const acceptBody = (input: Accept, prepared?: PreparedAccept) =>
    transaction(
      Effect.gen(function* () {
        yield* decode(Utc, input.now);
        yield* decode(Utc, input.expiresAt);
        yield* decode(Birth, input.birth);
        yield* decode(Origin, input.origin);
        yield* decode(Relation, input.relation);
        if (input.expiresAt < input.now || input.subjectThreadId !== input.target.threadId)
          return yield* new CheckoutError({ reason: "identity" });
        const replayed =
          prepared === undefined ? yield* replay(input, true) : { kind: "absent" as const };
        if (replayed.kind === "accepted") {
          const old = replayed.admissions.find(
            (row) => row.checkout_key === input.target.checkoutKey,
          );
          if (old) return old;
        }
        if (prepared === undefined) {
          const authority = yield* Effect.serviceOption(CheckoutAcceptanceAuthority);
          if (Option.isNone(authority)) return yield* new CheckoutError({ reason: "unavailable" });
          yield* authority.value.assertNewAcceptance(input);
        } else {
          const authority = yield* Effect.serviceOption(CheckoutCertificateAuthority);
          if (Option.isNone(authority)) return yield* new CheckoutError({ reason: "unavailable" });
          yield* authority.value.assertAdmission(prepared);
        }
        // The receiving hook runs after its upstream receipt/event/effect writes in the same transaction.
        const r = yield* receipt(input.commandId);
        if (!r || r.status !== "accepted" || r.result_sequence !== input.receiptSequence)
          return yield* new CheckoutError({ reason: "unavailable" });
        yield* currentBirth(input.subjectThreadId, input.birth.eventId, input.birth.sequence);
        yield* currentTarget(input.target);
        const basis =
          yield* sql`SELECT event_id FROM orchestration_events WHERE event_id=${input.basisEventId}
      AND sequence=${input.basisSequence} AND stream_id=${input.subjectThreadId} AND command_id=${input.commandId}
      AND application_event_version=2`;
        if (
          (basis.length !== 1 && prepared === undefined) ||
          input.basisSequence > input.receiptSequence
        )
          return yield* new CheckoutError({ reason: "identity" });
        const old = yield* owner(input.target.checkoutKey);
        for (const conflict of yield* conflicts(input.target.checkoutKey)) {
          if (conflict.kind !== "ordinary" || conflict.checkoutKey !== input.target.checkoutKey)
            return yield* new CheckoutError({ reason: "conflict" });
        }
        if (old !== null) {
          if (
            old.state !== "owned" ||
            old.owner_thread_id !== input.subjectThreadId ||
            old.birth_event_id !== input.birth.eventId ||
            old.birth_sequence !== input.birth.sequence ||
            !matchesTarget(old, input.target) ||
            input.expectedOwner === null ||
            input.expectedOwner.epoch !== old.owner_epoch ||
            input.expectedOwner.revision !== old.revision
          )
            return yield* new CheckoutError({ reason: "conflict" });
          if ((yield* pendingAdmissions(old.checkout_key)).length > 0)
            return yield* new CheckoutError({ reason: "conflict" });
        } else {
          if (input.expectedOwner !== null) return yield* new CheckoutError({ reason: "stale" });
          yield* sql`INSERT INTO jones_ordinary_checkout_owners ${sql.insert({
            checkout_key: input.target.checkoutKey,
            project_root: input.target.canonicalProjectRoot,
            directory_identity_json: directoryWitness(input.target),
            git_common_directory: input.target.gitCommonDirectory,
            lease_id: input.leaseId,
            owner_thread_id: input.subjectThreadId,
            birth_event_id: input.birth.eventId,
            birth_sequence: input.birth.sequence,
            branch: input.target.branch,
            acquired_at: input.now,
            renewed_at: input.now,
            expires_at: input.expiresAt,
            owner_epoch: 0,
            target_revision: 0,
            revision: 0,
            state: "owned",
          })}`;
        }
        const row: Admission = {
          admission_id: input.admissionId,
          command_id: input.commandId,
          receipt_thread_id: input.receiptThreadId,
          subject_thread_id: input.subjectThreadId,
          command_type: input.commandType,
          command_digest: prepared?.origin.commandDigest ?? digest(input.command),
          origin_kind: input.origin.kind,
          origin_parent_thread_id: input.origin.parentThreadId,
          request_id: input.origin.requestId,
          checkout_key: input.target.checkoutKey,
          lease_id: old?.lease_id ?? input.leaseId,
          owner_epoch: old?.owner_epoch ?? 0,
          target_revision: old?.target_revision ?? 0,
          birth_event_id: input.birth.eventId,
          birth_sequence: input.birth.sequence,
          receipt_sequence: input.receiptSequence,
          basis_event_id: input.basisEventId,
          basis_sequence: input.basisSequence,
          run_id: input.relation.runId,
          attempt_id: input.relation.attemptId,
          node_id: input.relation.nodeId,
          message_id: input.relation.messageId,
          checkpoint_scope_id: input.relation.checkpointScopeId,
          recorded_at: input.now,
        };
        if (!(yield* accepted(row))) return yield* new CheckoutError({ reason: "identity" });
        yield* sql`INSERT INTO jones_ordinary_checkout_admissions ${sql.insert({ ...row })}`;
        for (const effect of input.effects) yield* link(row, effect, input.now);
        return row;
      }),
    );
  const accept = (input: Accept) => acceptBody(input);
  const acceptPrepared: OrdinaryCheckout["Service"]["acceptPrepared"] = (input) =>
    safe(
      Effect.gen(function* () {
        yield* requireTransaction;
        yield* (yield* CheckoutCertificateAuthority).assertAdmission(input);
        const { origin, binding, release } = input;
        yield* decode(PreparationRelease, release);
        yield* validateBridge(release);
        yield* validateBridge(binding);
        yield* validateOrigin(origin, "released");
        if (
          canonical(yield* readBinding(origin.originId)) !== canonical(binding) ||
          release.originId !== origin.originId ||
          release.bindingRevision !== binding.revision ||
          release.bindingDigest !== digest(binding) ||
          release.admissionId !==
            preparedAdmissionId(origin.originId, binding.revision, release.target.checkoutKey) ||
          canonical(release.target) !== canonical(binding.target) ||
          release.receiptThreadId !== origin.subjectThreadId
        )
          return yield* new CheckoutError({ reason: "identity" });
        yield* assertReceipt(release);
        yield* assertBasis({ ...release, subjectThreadId: origin.subjectThreadId });
        if (yield* readRelease(origin.originId))
          return yield* new CheckoutError({ reason: "replay" });
        yield* sql`INSERT INTO jones_ordinary_checkout_preparing_releases ${sql.insert({
          origin_id: origin.originId,
          admission_id: release.admissionId,
          command_id: release.commandId,
          effect_id: release.effectId,
          record_json: canonical(release),
        })}`;
        return yield* acceptBody(
          {
            commandId: origin.commandId,
            commandType: origin.commandType,
            command: null,
            receiptThreadId: origin.receiptThreadId,
            subjectThreadId: origin.subjectThreadId,
            origin: origin.classification,
            admissionId: release.admissionId,
            target: release.target,
            birth: origin.birth,
            receiptSequence: origin.receiptSequence,
            basisEventId: origin.basisEventId,
            basisSequence: origin.basisSequence,
            relation: {
              runId: origin.runId,
              attemptId: origin.attemptId,
              nodeId: origin.nodeId,
              messageId: origin.messageId,
              checkpointScopeId: null,
            },
            leaseId: input.leaseId,
            now: release.recordedAt,
            expiresAt: release.recordedAt,
            expectedOwner: input.expectedOwner,
            effects: [],
          },
          input,
        );
      }),
    );
  const linkPreparedStart: OrdinaryCheckout["Service"]["linkPreparedStart"] = (input, link) =>
    safe(
      Effect.gen(function* () {
        yield* requireTransaction;
        yield* (yield* CheckoutCertificateAuthority).assertLink(input, link);
        const { origin, release } = input;
        yield* validateOrigin(origin, "released");
        yield* assertReceipt(release);
        if (
          canonical(yield* readRelease(origin.originId)) !== canonical(release) ||
          link.role !== "launch" ||
          link.effectId !== release.effectId ||
          digest(link.request) !== release.requestDigest
        )
          return yield* new CheckoutError({ reason: "identity" });
        const a = yield* liveAdmission(release.admissionId);
        const actual = yield* effectRequest(link.effectId);
        if (
          !actual ||
          actual.command_id !== release.commandId ||
          actual.thread_id !== origin.subjectThreadId ||
          actual.request.type !== "provider-turn.start" ||
          actual.request.runId !== origin.runId ||
          actual.nativeCreationExecutionReference !== undefined ||
          digest(actual.request) !== release.requestDigest ||
          a.command_id !== origin.commandId ||
          (yield* sql`SELECT effect_id FROM jones_ordinary_checkout_effect_links WHERE admission_id=${a.admission_id}`)
            .length !== 0
        )
          return yield* new CheckoutError({ reason: "identity" });
        yield* sql`INSERT INTO jones_ordinary_checkout_effect_links ${sql.insert({
          effect_id: link.effectId,
          admission_id: a.admission_id,
          request_digest: release.requestDigest,
          role: "launch",
          recorded_at: release.recordedAt,
        })}`;
      }),
    );
  const linkDerived: OrdinaryCheckout["Service"]["linkDerived"] = (input) =>
    transaction(
      Effect.gen(function* () {
        yield* decode(Utc, input.now);
        const a = yield* liveAdmission(input.admissionId);
        const row = yield* use(input.operationId);
        if (
          row.admission_id !== a.admission_id ||
          row.revision !== input.expectedRevision ||
          terminal(row.state) ||
          row.state === "unknown"
        )
          return yield* new CheckoutError({ reason: "stale" });
        yield* (yield* CheckoutAcceptanceAuthority).assertDerivedLink(input, a);
        const actual = yield* effectRequest(input.link.effectId);
        if (
          !actual ||
          actual.thread_id !== a.subject_thread_id ||
          digest(actual.request) !== digest(input.link.request)
        )
          return yield* new CheckoutError({ reason: "identity" });
        const basis =
          yield* sql`SELECT event_id FROM orchestration_events WHERE event_id=${input.basisEventId}
      AND sequence=${input.basisSequence} AND command_id=${actual.command_id} AND stream_id=${a.subject_thread_id}
      AND application_event_version=2`;
        if (basis.length !== 1) return yield* new CheckoutError({ reason: "identity" });
        yield* sql`INSERT INTO jones_ordinary_checkout_effect_links ${sql.insert({
          effect_id: input.link.effectId,
          admission_id: a.admission_id,
          request_digest: digest(actual.request),
          role: input.link.role,
          recorded_at: input.now,
        })}`;
        const updated = yield* sql<StoredUse>`UPDATE ${sql(useTable(row))} SET revision=revision+1
      WHERE operation_id=${row.operation_id} AND revision=${row.revision} RETURNING *`;
        if (updated.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        return yield* use(row.operation_id);
      }),
    );
  const events = Effect.fn("OrdinaryCheckoutSqlite.events")(function* (id: string) {
    const row = yield* use(id);
    return yield* sql<LifecycleEvent>`SELECT * FROM jones_ordinary_checkout_all_events
      WHERE store=${row.store} AND operation_id=${id} ORDER BY ordinal`;
  });
  const latestAssociations = Effect.fn("OrdinaryCheckoutSqlite.latestAssociations")(function* (
    id: string,
    owningStore?: Store,
  ) {
    const store = owningStore ?? (yield* use(id)).store;
    return yield* sql<LifecycleEvent>`SELECT e.* FROM jones_ordinary_checkout_all_events e
      WHERE e.store=${store} AND e.operation_id=${id}
      AND e.ordinal=(SELECT MAX(last.ordinal) FROM jones_ordinary_checkout_all_events last
        WHERE last.store=e.store AND last.operation_id=e.operation_id AND last.association_id=e.association_id)`;
  });
  const assertCoveredLinks = Effect.fn("OrdinaryCheckoutSqlite.assertCoveredLinks")(function* (
    a: Admission,
    participants: readonly LifecycleEvent[],
  ) {
    const coveredEffects = new Set<string>();
    for (const participant of participants) {
      const bound = yield* decode(Schema.fromJsonString(Binding), participant.binding_json);
      if (bound.source.kind === "outbox" || bound.source.kind === "outbox_process_v2")
        coveredEffects.add(bound.source.effectId);
    }
    const links = yield* sql<{
      readonly effect_id: string;
    }>`SELECT effect_id FROM jones_ordinary_checkout_effect_links WHERE admission_id=${a.admission_id}`;
    for (const link of links) {
      if (coveredEffects.has(link.effect_id)) continue;
      const settled = yield* sql<{
        readonly state: Use["state"];
      }>`SELECT state FROM jones_ordinary_checkout_all_uses WHERE admission_id=${a.admission_id}
        AND effect_id=${link.effect_id}`;
      if (settled.length === 0 || settled.some((item) => !terminal(item.state)))
        return yield* new CheckoutError({ reason: "unknown" });
    }
  });
  const sourceMatches = (row: StoredUse, source: Source) =>
    row.source_kind === source.kind &&
    (source.kind === "outbox"
      ? row.effect_id === source.effectId &&
        row.worker_id === source.workerId &&
        row.attempt_count === source.attempt &&
        row.claim_expires_at === source.claimExpiresAt
      : source.kind === "outbox_process_v2"
        ? row.effect_id === source.effectId &&
          row.worker_id === source.workerId &&
          row.attempt_count === source.attempt &&
          row.command_id === source.commandId &&
          row.thread_id === source.threadId &&
          row.run_id === source.runId &&
          row.claimed_at === source.claimedAt &&
          row.request_digest === source.requestDigest
        : row.producer_id === source.producerId);
  const verifyBinding = (row: StoredUse, binding: Binding, a: Admission, joining = false) => {
    const runCaptured = Effect.fn("OrdinaryCheckoutSqlite.verifyBinding")(function* () {
      yield* decode(Binding, binding);
      if (
        binding.operationId !== row.operation_id ||
        binding.admissionId !== row.admission_id ||
        binding.relation.runId !== a.run_id ||
        (binding.executor === "managed_run" &&
          (binding.provider === null || binding.relation.runId === null))
      )
        return yield* new CheckoutError({ reason: "identity" });
      const prior = (yield* latestAssociations(row.operation_id, row.store)).find(
        (event) => event.association_id === associationId(binding),
      );
      if (prior) {
        if (prior.binding_json !== canonical(binding))
          return yield* new CheckoutError({ reason: "identity" });
      } else if (
        !joining &&
        (!sourceMatches(row, binding.source) ||
          binding.relation.attemptId !== a.attempt_id ||
          binding.relation.nodeId !== a.node_id ||
          binding.relation.checkpointScopeId !== a.checkpoint_scope_id ||
          binding.relation.messageId !== a.message_id)
      )
        return yield* new CheckoutError({ reason: "identity" });
    });
    return runCaptured();
  };
  const verifyLinkedSource = Effect.fn("OrdinaryCheckoutSqlite.verifyLinkedSource")(function* (
    a: Admission,
    source: Source,
  ) {
    if (source.kind !== "outbox" && source.kind !== "outbox_process_v2") return;
    const actual = yield* effectRequest(source.effectId);
    const links = yield* sql<{
      readonly request_digest: string;
    }>`SELECT request_digest FROM jones_ordinary_checkout_effect_links
      WHERE effect_id=${source.effectId} AND admission_id=${a.admission_id}`;
    if (
      actual === null ||
      actual.thread_id !== a.subject_thread_id ||
      links.length !== 1 ||
      links[0]!.request_digest !== digest(actual.request)
    )
      return yield* new CheckoutError({ reason: "identity" });
  });
  const verifyClaim = Effect.fn("OrdinaryCheckoutSqlite.verifyClaim")(function* (
    a: Admission,
    source: Source,
    now: string,
  ) {
    // Legacy expiry-bound sources remain readable and retireable, never invocation-capable.
    if (source.kind === "outbox") return yield* new CheckoutError({ reason: "stale" });
    yield* decode(Utc, now);
    yield* verifyLinkedSource(a, source);
    if (source.kind !== "outbox_process_v2") return;
    const actual = yield* effectRequest(source.effectId);
    if (
      source.threadId !== a.subject_thread_id ||
      actual === null ||
      digest(actual.request) !== source.requestDigest ||
      actual.command_id !== source.commandId ||
      actual.thread_id !== source.threadId ||
      ("runId" in actual.request ? actual.request.runId : null) !== source.runId
    )
      return yield* new CheckoutError({ reason: "identity" });
    const claims = yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox
      WHERE effect_id=${source.effectId} AND command_id=${source.commandId} AND thread_id=${source.threadId}
      AND status='running' AND lease_owner=${source.workerId} AND attempt_count=${source.attempt}
      AND updated_at=${source.claimedAt}`;
    if (claims.length !== 1) return yield* new CheckoutError({ reason: "stale" });
  });
  const append = (
    row: StoredUse,
    input: EventInput,
    kind: LifecycleEvent["event_kind"],
    state: Use["state"] = row.state,
  ) => {
    const runCaptured = Effect.fn("OrdinaryCheckoutSqlite.append")(function* () {
      yield* decode(Binding, input.binding);
      yield* decode(Evidence, input.evidence);
      if (
        input.binding.operationId !== row.operation_id ||
        input.binding.admissionId !== row.admission_id ||
        input.evidence.issuerId !== input.binding.issuerId ||
        row.revision !== input.expectedRevision ||
        terminal(row.state)
      )
        return yield* new CheckoutError({ reason: "stale" });
      const bindingJson = canonical(input.binding);
      const evidenceJson = canonical(input.evidence);
      if (bindingJson.length > 8192 || evidenceJson.length > 8192)
        return yield* new CheckoutError({ reason: "identity" });
      yield* sql`INSERT INTO ${sql(eventTable(row))} ${sql.insert({
        operation_id: row.operation_id,
        ordinal: row.last_event_ordinal + 1,
        predecessor_ordinal: row.last_event_ordinal,
        association_id: associationId(input.binding),
        event_kind: kind,
        binding_json: bindingJson,
        evidence_json: evidenceJson,
        recorded_at: input.evidence.observedAt,
      })}`;
      const updated =
        yield* sql<StoredUse>`UPDATE ${sql(useTable(row))} SET state=${state}, revision=revision+1,
      last_event_ordinal=last_event_ordinal+1,
      started_at=${state === "started" && row.started_at === null ? input.evidence.observedAt : row.started_at},
      settled_at=${terminal(state) ? input.evidence.observedAt : null}
      WHERE operation_id=${row.operation_id} AND revision=${row.revision} AND owner_epoch=${row.owner_epoch} RETURNING *`;
      if (updated.length !== 1) return yield* new CheckoutError({ reason: "stale" });
      return yield* use(row.operation_id);
    });
    return runCaptured();
  };
  // Authorization admits an invocation; it is not an observation of physical work.
  const admitsInvocation = (evidence: Evidence) =>
    evidence.outcome === "active" ||
    (evidence.outcome === "authorized" && evidence.coverage === "unknown");
  const reserve: OrdinaryCheckout["Service"]["reserve"] = (input) =>
    transaction(
      Effect.gen(function* () {
        yield* decode(Source, input.source);
        yield* decode(Utc, input.now);
        if (input.source.kind === "outbox" || input.binding.source.kind === "outbox")
          return yield* new CheckoutError({ reason: "stale" });
        const a = yield* liveAdmission(input.admissionId);
        const id = operationId(a.admission_id, input.source);
        const row: StoredUse = {
          store: input.source.kind === "outbox_process_v2" ? "process_v2" : "legacy",
          command_id: input.source.kind === "outbox_process_v2" ? input.source.commandId : null,
          thread_id: input.source.kind === "outbox_process_v2" ? input.source.threadId : null,
          run_id: input.source.kind === "outbox_process_v2" ? input.source.runId : null,
          claimed_at: input.source.kind === "outbox_process_v2" ? input.source.claimedAt : null,
          request_digest:
            input.source.kind === "outbox_process_v2" ? input.source.requestDigest : null,
          operation_id: id,
          admission_id: a.admission_id,
          checkout_key: a.checkout_key,
          lease_id: a.lease_id,
          owner_epoch: a.owner_epoch,
          source_kind: input.source.kind,
          effect_id: input.source.kind === "outbox_process_v2" ? input.source.effectId : null,
          worker_id: input.source.kind === "outbox_process_v2" ? input.source.workerId : null,
          attempt_count: input.source.kind === "outbox_process_v2" ? input.source.attempt : null,
          claim_expires_at: null,
          producer_id:
            input.source.kind === "prepared_run" || input.source.kind === "prepared_launch"
              ? input.source.producerId
              : null,
          state: "reserved",
          revision: 0,
          last_event_ordinal: 0,
          started_at: null,
          settled_at: null,
        };
        yield* verifyBinding(row, input.binding, a);
        yield* verifyClaim(a, input.source, input.now);
        const authority = yield* CheckoutExecutorAuthority;
        yield* decode(Evidence, input.evidence);
        if (!admitsInvocation(input.evidence) || input.evidence.observedAt !== input.now)
          return yield* new CheckoutError({ reason: "identity" });
        yield* authority.assertCurrent(input.binding);
        yield* authority.reconcile(input.binding, input.evidence);
        const prior =
          yield* sql<StoredUse>`SELECT * FROM jones_ordinary_checkout_all_uses WHERE operation_id=${id}`;
        if (prior.length > 0) {
          if (prior.length !== 1) return yield* new CheckoutError({ reason: "identity" });
          if (
            canonical({ ...prior[0], revision: 0, last_event_ordinal: 0 }) !== canonical(row) ||
            !(yield* events(id)).some(
              (event) =>
                event.event_kind === "bind" && event.binding_json === canonical(input.binding),
            )
          )
            return yield* new CheckoutError({ reason: "stale" });
          return prior[0]!;
        }
        // Joining a running operation uses its participant journal, never a second independent writer.
        const active = yield* sql`SELECT operation_id FROM jones_ordinary_checkout_all_uses
      WHERE checkout_key=${a.checkout_key} AND state NOT IN ('completed','no_effect') LIMIT 1`;
        if (active.length > 0) return yield* new CheckoutError({ reason: "conflict" });
        const {
          store: _store,
          claim_expires_at: _expiry,
          producer_id: _producer,
          command_id: _command,
          thread_id: _thread,
          run_id: _run,
          claimed_at: _claimed,
          request_digest: _digest,
          ...common
        } = row;
        yield* sql`INSERT INTO ${sql(useTable(row))} ${sql.insert(
          row.store === "process_v2"
            ? {
                ...common,
                command_id: row.command_id,
                thread_id: row.thread_id,
                run_id: row.run_id,
                claimed_at: row.claimed_at,
                request_digest: row.request_digest,
              }
            : { ...common, claim_expires_at: row.claim_expires_at, producer_id: row.producer_id },
        )}`;
        return yield* append(row, { ...input, expectedRevision: 0 }, "bind");
      }),
    );
  const currentEvent = (input: EventInput, allowUnknown = false, joining = false) => {
    const runCaptured = Effect.fn("OrdinaryCheckoutSqlite.currentEvent")(function* () {
      const row = yield* use(input.binding.operationId);
      if (
        row.revision !== input.expectedRevision ||
        terminal(row.state) ||
        (!allowUnknown && row.state === "unknown")
      )
        return yield* new CheckoutError({ reason: "stale" });
      if (
        !allowUnknown &&
        (yield* latestAssociations(row.operation_id)).some(
          (event) => event.event_kind === "unknown",
        )
      )
        return yield* new CheckoutError({ reason: "unknown" });
      if (!allowUnknown && (row.source_kind === "outbox" || input.binding.source.kind === "outbox"))
        return yield* new CheckoutError({ reason: "stale" });
      const a = yield* liveAdmission(row.admission_id, allowUnknown);
      yield* verifyBinding(row, input.binding, a, joining);
      yield* decode(Evidence, input.evidence);
      return { row, admission: a };
    });
    return runCaptured();
  };
  const start: OrdinaryCheckout["Service"]["start"] = (input) =>
    transaction(
      Effect.gen(function* () {
        const { row, admission: a } = yield* currentEvent(input);
        if (
          row.state !== "reserved" ||
          !admitsInvocation(input.evidence) ||
          !sourceMatches(row, input.binding.source) ||
          (yield* latestAssociations(row.operation_id)).some(
            (event) =>
              event.association_id === associationId(input.binding) &&
              event.event_kind === "retire",
          )
        )
          return yield* new CheckoutError({ reason: "stale" });
        yield* currentTarget(input.target);
        if (
          input.target.threadId !== a.subject_thread_id ||
          !matchesTarget(yield* currentOwner(a), input.target)
        )
          return yield* new CheckoutError({ reason: "stale" });
        yield* verifyClaim(a, input.binding.source, input.evidence.observedAt);
        const authority = yield* CheckoutExecutorAuthority;
        yield* authority.assertCurrent(input.binding);
        yield* authority.reconcile(input.binding, input.evidence);
        // Persist before invocation. Failure or interruption after this boundary is never an automatic retry.
        return yield* append(row, input, "activate", "started");
      }),
    );
  const join: OrdinaryCheckout["Service"]["join"] = (input) =>
    transaction(
      Effect.gen(function* () {
        const { row, admission: a } = yield* currentEvent(input, false, true);
        yield* currentTarget(input.target);
        if (
          input.target.threadId !== a.subject_thread_id ||
          !matchesTarget(yield* currentOwner(a), input.target)
        )
          return yield* new CheckoutError({ reason: "stale" });
        if (row.state !== "started" && row.state !== "draining")
          return yield* new CheckoutError({ reason: "stale" });
        if (!admitsInvocation(input.evidence))
          return yield* new CheckoutError({ reason: "identity" });
        const existing = yield* sql`SELECT ordinal FROM jones_ordinary_checkout_all_events
      WHERE store=${row.store} AND operation_id=${row.operation_id} AND association_id=${associationId(input.binding)} LIMIT 1`;
        if (existing.length > 0) return yield* new CheckoutError({ reason: "stale" });
        yield* verifyClaim(a, input.binding.source, input.evidence.observedAt);
        const authority = yield* CheckoutExecutorAuthority;
        yield* authority.assertCurrent(input.binding);
        yield* authority.reconcile(input.binding, input.evidence);
        return yield* append(row, input, "join", "draining");
      }),
    );
  const renew: OrdinaryCheckout["Service"]["renew"] = (input) =>
    transaction(
      Effect.gen(function* () {
        const { row, admission: a } = yield* currentEvent(input);
        yield* verifyClaim(a, input.binding.source, input.evidence.observedAt);
        const lease = yield* currentOwner(a);
        yield* currentTarget(input.target);
        if (input.target.threadId !== a.subject_thread_id || !matchesTarget(lease, input.target))
          return yield* new CheckoutError({ reason: "stale" });
        yield* decode(Utc, input.expiresAt);
        const latest = (yield* latestAssociations(row.operation_id)).find(
          (event) => event.association_id === associationId(input.binding),
        );
        if (
          !latest ||
          latest.event_kind === "retire" ||
          latest.event_kind === "unknown" ||
          input.evidence.outcome !== "active" ||
          lease.revision !== input.expectedOwnerRevision ||
          input.expiresAt < lease.expires_at ||
          input.evidence.observedAt < lease.renewed_at ||
          input.expiresAt < input.evidence.observedAt
        )
          return yield* new CheckoutError({ reason: "stale" });
        const authority = yield* CheckoutExecutorAuthority;
        yield* authority.assertCurrent(input.binding);
        yield* authority.reconcile(input.binding, input.evidence);
        const changed =
          yield* sql`UPDATE jones_ordinary_checkout_owners SET renewed_at=${input.evidence.observedAt},
      expires_at=${input.expiresAt},revision=revision+1 WHERE checkout_key=${lease.checkout_key}
      AND revision=${lease.revision} AND owner_epoch=${lease.owner_epoch} RETURNING checkout_key`;
        if (changed.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        return yield* append(row, input, "renew");
      }),
    );
  const reconcileEvidence: OrdinaryCheckout["Service"]["reconcileEvidence"] = (input) =>
    transaction(
      Effect.gen(function* () {
        if (input.evidence.outcome === "authorized")
          return yield* new CheckoutError({ reason: "identity" });
        const candidate = yield* use(input.binding.operationId);
        const cancellingLink =
          candidate.started_at === null &&
          (input.binding.source.kind === "outbox" ||
            input.binding.source.kind === "outbox_process_v2") &&
          input.evidence.outcome === "not_invoked" &&
          input.evidence.coverage === "complete";
        const { row, admission: a } = yield* currentEvent(input, true, cancellingLink);
        const latest = (yield* latestAssociations(row.operation_id)).find(
          (event) => event.association_id === associationId(input.binding),
        );
        if (
          (!latest && row.state !== "reserved" && row.started_at !== null) ||
          latest?.event_kind === "retire"
        )
          return yield* new CheckoutError({ reason: "identity" });
        if (!latest) {
          if (!cancellingLink) return yield* new CheckoutError({ reason: "identity" });
          // Add only an already-retired exact link: no join or invocation capability
          // is issued, and a pending outbox row is never claimed on its behalf.
          yield* verifyLinkedSource(a, input.binding.source);
        }
        const authority = yield* CheckoutExecutorAuthority;
        // Reconciliation is deliberately separate from current invocation authority: old, expired executors can prove retirement.
        yield* authority.reconcile(input.binding, input.evidence);
        if (input.evidence.outcome === "unknown" || input.evidence.coverage !== "complete")
          return yield* append(row, input, "unknown", "unknown");
        if (input.evidence.outcome !== "quiescent" && input.evidence.outcome !== "not_invoked")
          return yield* new CheckoutError({ reason: "identity" });
        if (input.evidence.outcome === "not_invoked") {
          const activated = yield* sql`SELECT ordinal FROM jones_ordinary_checkout_all_events
          WHERE store=${row.store} AND operation_id=${row.operation_id} AND association_id=${associationId(input.binding)}
          AND event_kind='activate' LIMIT 1`;
          if (activated.length > 0) return yield* new CheckoutError({ reason: "unknown" });
        }
        const otherUnknown = (yield* latestAssociations(row.operation_id)).some(
          (event) =>
            event.association_id !== associationId(input.binding) && event.event_kind === "unknown",
        );
        return yield* append(
          row,
          input,
          "retire",
          otherUnknown ? "unknown" : row.started_at === null ? "reserved" : "draining",
        );
      }),
    );
  const complete: OrdinaryCheckout["Service"]["complete"] = (input) =>
    transaction(
      Effect.gen(function* () {
        yield* decode(Utc, input.now);
        const row = yield* use(input.operationId);
        if (row.revision !== input.expectedRevision || terminal(row.state))
          return yield* new CheckoutError({ reason: "stale" });
        const a = yield* liveAdmission(row.admission_id, true);
        yield* currentTarget(input.target);
        if (
          input.target.threadId !== a.subject_thread_id ||
          !matchesTarget(yield* currentOwner(a, true), input.target)
        )
          return yield* new CheckoutError({ reason: "stale" });
        const participants = yield* latestAssociations(row.operation_id);
        if (
          participants.length === 0 ||
          participants.some((event) => event.event_kind !== "retire")
        )
          return yield* new CheckoutError({ reason: "unknown" });
        if (row.started_at === null)
          for (const participant of participants) {
            const evidence = yield* decode(
              Schema.fromJsonString(Evidence),
              participant.evidence_json,
            );
            if (evidence.outcome !== "not_invoked")
              return yield* new CheckoutError({ reason: "unknown" });
          }
        // A checkpoint/follow-up link cannot disappear behind outbox success or a root participant's retirement.
        yield* assertCoveredLinks(a, participants);
        const updated =
          yield* sql<StoredUse>`UPDATE ${sql(useTable(row))} SET state=${row.started_at === null ? "no_effect" : "completed"},
      settled_at=${input.now},revision=revision+1 WHERE operation_id=${row.operation_id} AND revision=${row.revision} RETURNING *`;
        if (updated.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        return yield* use(row.operation_id);
      }),
    );
  const markRestartUnknown: OrdinaryCheckout["Service"]["markRestartUnknown"] = (input) =>
    transaction(
      Effect.gen(function* () {
        yield* decode(Utc, input.now);
        const row = yield* use(input.operationId);
        if (terminal(row.state) || row.revision !== input.expectedRevision)
          return yield* new CheckoutError({ reason: "stale" });
        // Preserve attributed association identities; recovery records ignorance, never claims their retirement.
        let ordinal = row.last_event_ordinal;
        for (const event of yield* latestAssociations(row.operation_id)) {
          if (event.event_kind === "retire") continue;
          yield* sql`INSERT INTO ${sql(eventTable(row))} ${sql.insert({
            operation_id: row.operation_id,
            ordinal: ++ordinal,
            predecessor_ordinal: ordinal - 1,
            association_id: event.association_id,
            event_kind: "unknown",
            binding_json: event.binding_json,
            evidence_json: canonical({
              version: 1,
              issuerId: "checkout-recovery",
              reference: `restart:${row.operation_id}:${row.revision}`,
              outcome: "unknown",
              coverage: "unknown",
              observedAt: input.now,
            }),
            recorded_at: input.now,
          })}`;
        }
        const rows =
          yield* sql<StoredUse>`UPDATE ${sql(useTable(row))} SET state='unknown',revision=revision+1,last_event_ordinal=${ordinal}
      WHERE operation_id=${row.operation_id} AND revision=${row.revision} RETURNING *`;
        if (rows.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        return yield* use(row.operation_id);
      }),
    );
  const transitionOperation = Effect.fn("OrdinaryCheckoutSqlite.transitionOperation")(function* (
    row: StoredUse,
  ) {
    const history = yield* events(row.operation_id);
    if (history.length === 0) return yield* new CheckoutError({ reason: "identity" });
    const original = yield* decode(Schema.fromJsonString(Binding), history[0]!.binding_json);
    if (original.executor !== "transition") return yield* new CheckoutError({ reason: "identity" });
    const participants = yield* latestAssociations(row.operation_id);
    if (
      participants.some(
        (event) => !["retire", "release", "target_transition"].includes(event.event_kind),
      )
    )
      return yield* new CheckoutError({ reason: "unknown" });
  });
  const transition = (input: TransitionInput, after: Target | null) =>
    transaction(
      Effect.gen(function* () {
        const row = yield* use(input.operationId);
        const a = yield* liveAdmission(row.admission_id);
        const lease = yield* currentOwner(a);
        if (
          row.state === "unknown" ||
          row.revision !== input.expectedRevision ||
          lease.revision !== input.expectedOwner.revision ||
          lease.owner_epoch !== input.expectedOwner.epoch ||
          !matchesTarget(lease, input.target) ||
          input.binding.executor !== "transition" ||
          input.binding.operationId !== row.operation_id ||
          input.evidence.outcome !== "quiescent" ||
          input.evidence.coverage !== "complete" ||
          input.evidence.issuerId !== input.binding.issuerId
        )
          return yield* new CheckoutError({ reason: "stale" });
        yield* transitionOperation(row);
        yield* assertCoveredLinks(a, yield* latestAssociations(row.operation_id));
        if (after !== null && row.started_at === null)
          return yield* new CheckoutError({ reason: "unknown" });
        if (
          (yield* pendingAdmissions(lease.checkout_key)).some(
            (pending) => pending.admission_id !== a.admission_id,
          )
        )
          return yield* new CheckoutError({ reason: "unknown" });
        const others =
          yield* sql`SELECT operation_id FROM jones_ordinary_checkout_all_uses WHERE checkout_key=${row.checkout_key}
      AND operation_id!=${row.operation_id} AND state NOT IN ('completed','no_effect') LIMIT 1`;
        if (others.length > 0) return yield* new CheckoutError({ reason: "unknown" });
        yield* verifyBinding(row, input.binding, a);
        const authority = yield* CheckoutExecutorAuthority;
        yield* authority.reconcile(input.binding, input.evidence);
        yield* currentTarget(after ?? input.target);
        if (
          after !== null &&
          (after.checkoutKey !== input.target.checkoutKey ||
            canonical({
              ...after,
              branch: input.target.branch,
              threadBranch: input.target.threadBranch,
              threadRevision: input.target.threadRevision,
            }) !== canonical(input.target))
        )
          return yield* new CheckoutError({ reason: "identity" });
        yield* decode(Evidence, input.evidence);
        yield* (yield* CheckoutOwnershipAuthority).authorize({
          action: after === null ? "release" : "target_transition",
          owner: lease,
          operationId: row.operation_id,
          nextThreadId: null,
        });
        const transitionEvidence = {
          ...input.evidence,
          transition: {
            beforeEpoch: lease.owner_epoch,
            afterEpoch: lease.owner_epoch,
            beforeLease: lease.lease_id,
            afterLease: lease.lease_id,
            beforeThread: lease.owner_thread_id,
            afterThread: lease.owner_thread_id,
            beforeBirth: lease.birth_event_id,
            afterBirth: lease.birth_event_id,
            beforeBranch: lease.branch,
            afterBranch: after === null ? lease.branch : after.branch,
          },
        };
        // Only the dedicated transition operation can settle and advance this ownership boundary.
        const last = (yield* events(row.operation_id)).at(-1)?.ordinal ?? 0;
        yield* sql`INSERT INTO ${sql(eventTable(row))} ${sql.insert({
          operation_id: row.operation_id,
          ordinal: last + 1,
          predecessor_ordinal: last,
          association_id: associationId(input.binding),
          event_kind: after === null ? "release" : "target_transition",
          binding_json: canonical(input.binding),
          evidence_json: canonical(transitionEvidence),
          recorded_at: input.evidence.observedAt,
        })}`;
        const advanced =
          yield* sql`UPDATE ${sql(useTable(row))} SET revision=revision+1,last_event_ordinal=${last + 1},
      state=${terminal(row.state) ? row.state : row.started_at === null ? "no_effect" : "completed"},
      settled_at=${row.settled_at ?? input.evidence.observedAt}
      WHERE operation_id=${row.operation_id} AND revision=${row.revision} RETURNING operation_id`;
        if (advanced.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        const changed =
          yield* sql<Owner>`UPDATE jones_ordinary_checkout_owners SET state=${after === null ? "released" : "owned"},
      branch=${after === null ? lease.branch : after.branch}, target_revision=target_revision+${after === null ? 0 : 1},revision=revision+1
      WHERE checkout_key=${lease.checkout_key} AND owner_epoch=${lease.owner_epoch} AND revision=${lease.revision} RETURNING *`;
        if (changed.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        return changed[0]!;
      }),
    );
  const handoff: OrdinaryCheckout["Service"]["handoff"] = (input) =>
    transaction(
      Effect.gen(function* () {
        const row = yield* use(input.operationId);
        const a = yield* admission(row.admission_id);
        const lease = yield* owner(row.checkout_key);
        if (
          !a ||
          !(yield* accepted(a)) ||
          !lease ||
          lease.state !== "released" ||
          !terminal(row.state) ||
          row.revision !== input.expectedRevision ||
          lease.revision !== input.expectedOwner.revision ||
          lease.owner_epoch !== input.expectedOwner.epoch ||
          row.owner_epoch !== lease.owner_epoch ||
          !matchesTarget(lease, input.target) ||
          !matchesTarget(lease, input.next.target) ||
          input.binding.executor !== "transition" ||
          input.evidence.outcome !== "quiescent" ||
          input.evidence.coverage !== "complete" ||
          input.evidence.issuerId !== input.binding.issuerId
        )
          return yield* new CheckoutError({ reason: "stale" });
        yield* transitionOperation(row);
        yield* verifyBinding(row, input.binding, a);
        yield* decode(Evidence, input.evidence);
        yield* decode(Utc, input.next.expiresAt);
        if (input.next.expiresAt < input.evidence.observedAt)
          return yield* new CheckoutError({ reason: "identity" });
        yield* currentTarget(input.next.target);
        yield* currentBirth(
          input.next.target.threadId,
          input.next.birth.eventId,
          input.next.birth.sequence,
        );
        if (
          (yield* conflicts(row.checkout_key)).length > 0 ||
          (yield* pendingAdmissions(row.checkout_key)).length > 0
        )
          return yield* new CheckoutError({ reason: "conflict" });
        yield* (yield* CheckoutExecutorAuthority).reconcile(input.binding, input.evidence);
        yield* (yield* CheckoutOwnershipAuthority).authorize({
          action: "handoff",
          owner: lease,
          operationId: row.operation_id,
          nextThreadId: input.next.target.threadId,
        });
        const evidence = {
          ...input.evidence,
          transition: {
            beforeEpoch: lease.owner_epoch,
            afterEpoch: lease.owner_epoch + 1,
            beforeLease: lease.lease_id,
            afterLease: input.next.leaseId,
            beforeThread: lease.owner_thread_id,
            afterThread: input.next.target.threadId,
            beforeBirth: lease.birth_event_id,
            afterBirth: input.next.birth.eventId,
            beforeBranch: lease.branch,
            afterBranch: input.next.target.branch,
          },
        };
        const ordinal = row.last_event_ordinal + 1;
        yield* sql`INSERT INTO ${sql(eventTable(row))} ${sql.insert({
          operation_id: row.operation_id,
          ordinal,
          predecessor_ordinal: ordinal - 1,
          association_id: associationId(input.binding),
          event_kind: "handoff",
          binding_json: canonical(input.binding),
          evidence_json: canonical(evidence),
          recorded_at: input.evidence.observedAt,
        })}`;
        const advanced =
          yield* sql`UPDATE ${sql(useTable(row))} SET revision=revision+1,last_event_ordinal=${ordinal}
      WHERE operation_id=${row.operation_id} AND revision=${row.revision} RETURNING operation_id`;
        if (advanced.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        const changed =
          yield* sql<Owner>`UPDATE jones_ordinary_checkout_owners SET owner_epoch=owner_epoch+1,revision=revision+1,
      target_revision=target_revision+1,state='owned',lease_id=${input.next.leaseId},owner_thread_id=${input.next.target.threadId},
      birth_event_id=${input.next.birth.eventId},birth_sequence=${input.next.birth.sequence},project_root=${input.next.target.canonicalProjectRoot},
      acquired_at=${input.evidence.observedAt},renewed_at=${input.evidence.observedAt},expires_at=${input.next.expiresAt}
      WHERE checkout_key=${row.checkout_key} AND revision=${lease.revision} AND owner_epoch=${lease.owner_epoch} RETURNING *`;
        if (changed.length !== 1) return yield* new CheckoutError({ reason: "stale" });
        return changed[0]!;
      }),
    );
  return OrdinaryCheckout.of({
    replay: Effect.fn("OrdinaryCheckout.replay")((input) => safe(replay(input))),
    accept,
    linkDerived,
    acceptMany: Effect.fn("OrdinaryCheckout.acceptMany")((inputs) =>
      transaction(
        Effect.gen(function* () {
          if (
            inputs.length === 0 ||
            inputs.length > 32 ||
            new Set(inputs.map((input) => input.target.checkoutKey)).size !== inputs.length
          )
            return yield* new CheckoutError({ reason: "identity" });
          if (
            inputs.some(
              (input) =>
                input.commandId !== inputs[0]!.commandId ||
                input.receiptThreadId !== inputs[0]!.receiptThreadId ||
                digest(input.command) !== digest(inputs[0]!.command),
            )
          )
            return yield* new CheckoutError({ reason: "identity" });
          const rows: Admission[] = yield* Effect.forEach(
            [...inputs].sort((a, b) =>
              a.target.checkoutKey < b.target.checkoutKey
                ? -1
                : a.target.checkoutKey > b.target.checkoutKey
                  ? 1
                  : 0,
            ),
            accept,
          );
          return rows;
        }),
      ),
    ),
    readPreparationOrigin: Effect.fn("OrdinaryCheckout.readPreparationOrigin")((id) =>
      safe(readOrigin(id)),
    ),
    readPreparationOrigins: Effect.fn("OrdinaryCheckout.readPreparationOrigins")((id) =>
      safe(
        Effect.gen(function* () {
          if (!(yield* hasTable("jones_ordinary_checkout_preparing_origins"))) return [];
          const rows = yield* sql<{
            record_json: string;
          }>`SELECT record_json FROM jones_ordinary_checkout_preparing_origins WHERE command_id=${id} ORDER BY origin_id`;
          return yield* Effect.forEach(rows, (row) =>
            decode(Schema.fromJsonString(PreparationOrigin), row.record_json),
          );
        }),
      ),
    ),
    readPreparationForRun: Effect.fn("OrdinaryCheckout.readPreparationForRun")((thread, run) =>
      safe(
        Effect.gen(function* () {
          if (!(yield* hasTable("jones_ordinary_checkout_preparing_origins"))) return null;
          const rows = yield* sql<{
            origin_id: string;
          }>`SELECT origin_id FROM jones_ordinary_checkout_preparing_origins WHERE subject_thread_id=${thread} AND run_id=${run}`;
          if (rows.length > 1) return yield* new CheckoutError({ reason: "identity" });
          return rows[0] ? yield* readOrigin(rows[0].origin_id) : null;
        }),
      ),
    ),
    readPreparationBinding: Effect.fn("OrdinaryCheckout.readPreparationBinding")((id) =>
      safe(readBinding(id)),
    ),
    readPreparationRelease: Effect.fn("OrdinaryCheckout.readPreparationRelease")((id) =>
      safe(readRelease(id)),
    ),
    readTargetSnapshot: Effect.fn("OrdinaryCheckout.readTargetSnapshot")((id) =>
      safe(readTargetSnapshot(id)),
    ),
    validatePreparationOrigin: Effect.fn("OrdinaryCheckout.validatePreparationOrigin")(
      (origin, phase) => safe(validateOrigin(origin, phase)),
    ),
    recordPreparationOrigin: recordOrigin,
    recordPreparationBinding: recordBinding,
    acceptPrepared,
    linkPreparedStart,
    readOwner: Effect.fn("OrdinaryCheckout.readOwner")((key) => safe(owner(key))),
    readConflict: Effect.fn("OrdinaryCheckout.readConflict")((key) => safe(conflicts(key))),
    readAdmission: Effect.fn("OrdinaryCheckout.readAdmission")((id) =>
      safe(
        Effect.gen(function* () {
          const row = yield* admission(id);
          return row !== null && (yield* accepted(row)) ? row : null;
        }),
      ),
    ),
    readEffect: Effect.fn("OrdinaryCheckout.readEffect")((id) =>
      safe(
        Effect.gen(function* () {
          const actual = yield* effectRequest(id);
          if (actual === null) return [];
          const links = yield* sql<{
            readonly admission_id: string;
            readonly request_digest: string;
          }>`SELECT admission_id,request_digest FROM jones_ordinary_checkout_effect_links WHERE effect_id=${id}`;
          const rows: Admission[] = [];
          for (const link of links) {
            const row = yield* admission(link.admission_id);
            if (row && link.request_digest === digest(actual.request) && (yield* accepted(row)))
              rows.push(row);
          }
          return rows;
        }),
      ),
    ),
    reserve,
    start,
    join,
    renew,
    reconcileEvidence,
    complete,
    markRestartUnknown,
    listUnsettled: Effect.fn("OrdinaryCheckout.listUnsettled")((after, limit) =>
      safe(
        Effect.gen(function* () {
          if (!Number.isInteger(limit) || limit < 1 || limit > 256)
            return yield* new CheckoutError({ reason: "identity" });
          return yield* sql<StoredUse>`SELECT * FROM jones_ordinary_checkout_all_uses WHERE state IN ('reserved','started','draining','unknown')
        AND operation_id>${after ?? ""} ORDER BY operation_id LIMIT ${limit}`;
        }),
      ),
    ),
    events: Effect.fn("OrdinaryCheckout.events")((id) => safe(events(id))),
    handoff,
    release: Effect.fn("OrdinaryCheckout.release")((input) => transition(input, null)),
    transitionBranch: Effect.fn("OrdinaryCheckout.transitionBranch")((input) =>
      transition(input, input.after),
    ),
  });
});
export const layer = Layer.effect(OrdinaryCheckout, make);
