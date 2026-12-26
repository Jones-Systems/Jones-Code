import { AuthAdministrativeScopes } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { encodeJson } from "./json.ts";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import events from "../../persistence/Migrations/001_OrchestrationEvents.ts";
import receipts from "../../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import core from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import integration from "../persistence/Migrations/118_JonesRemoteAdmissionIntegration.ts";
import review from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import sendReceipts from "../persistence/Migrations/163_JonesRemoteSendReceipts.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Providers from "../../provider/ProviderInstanceRegistry.ts";
import * as Settings from "../../serverSettings.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Admission from "../remoteAdmission/RemoteAdmission.ts";
import * as Intake from "./RemoteAdmissionIntake.ts";
import { makeKeyedLaunchResultReader, makeLaunchEvidenceReader } from "./EvidenceReader.ts";
import { claimTrackingLayer, ReceiverClaimTracker } from "./ClaimTracker.ts";
import { ReceiverRecoveryEvidence } from "./RecoveryStore.ts";
import { originalReturnBinding } from "./returnBinding.ts";
import { makeReviewService } from "./ReviewService.ts";
import { makePeerProtocol } from "./PeerProtocol.ts";
import { syntheticReceiverAuth } from "./receiver.testkit.ts";

export const p1Owner: EnvironmentSessionPrincipalShape = {
  sessionId: AuthSessionId.make("owner"),
  subject: "desktop-bootstrap",
  method: "browser-session-cookie",
  scopes: new Set(AuthAdministrativeScopes),
};
export const p1Scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("receiver"),
  requestNamespace: "client:remote",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: undefined,
  client: {
    sessionId: "remote",
    label: "Synthetic peer",
    access: "full-access",
    linked: true,
    remoteOrigin: {
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: "sender",
      linkSessionId: "remote",
      thread: { threadId: "origin" },
    },
  },
};
const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* core;
    yield* integration;
    yield* review;
    yield* sendReceipts;
    yield* events;
    yield* receipts;
    yield* sql`ALTER TABLE orchestration_command_receipts ADD COLUMN command_type TEXT NOT NULL DEFAULT 'legacy'`;
    yield* syntheticReceiverAuth;
    // Only receiver evidence columns used by this fixture; all data is synthetic.
    yield* sql`CREATE TABLE jones_thread_links(launch_command_id TEXT,kind TEXT,from_environment_id TEXT,
    from_thread_id TEXT,to_environment_id TEXT,to_thread_id TEXT,asserted_by TEXT)`;
    yield* sql`CREATE TABLE synthetic_receiver_shells(id TEXT PRIMARY KEY,shell_json TEXT)`;
    yield* sql`INSERT INTO jones_remote_admission_policy VALUES(1,${encodeJson({
      enabled: true,
      revision: "policy",
      modelSelection: {
        instanceId: ProviderInstanceId.make("synthetic"),
        model: "synthetic",
      },
    })})`;
  }),
).pipe(Layer.provideMerge(Sqlite.layer({ filename: ":memory:" })));
const StoredShell = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  linkOrigin: OrchestrationV2LinkOrigin,
});
const decodeStoredShellJson = Schema.decodeEffect(Schema.fromJsonString(StoredShell));
const projections = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const getThreadShell = Effect.fn("receiverP1.getThreadShell")(
      function* (id: ThreadId) {
        const row = (yield* sql<{ shell_json: string }>`
          SELECT shell_json FROM synthetic_receiver_shells WHERE id=${id}`)[0];
        if (!row) return null;
        const stored = yield* decodeStoredShellJson(row.shell_json);
        return { ...liveThreadShell(stored.id), ...stored };
      },
      (effect, id) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new Projections.ProjectionStoreReadError({ threadId: id, cause }),
          ),
        ),
    );
    return Layer.mock(Projections.ProjectionStoreV2)({ getThreadShell });
  }),
);
const stores = Layer.merge(Receipts.layer, projections);
const evidenceLayer = Layer.effect(
  ReceiverRecoveryEvidence,
  Effect.gen(function* () {
    const tracker = yield* ReceiverClaimTracker;
    return {
      read: makeLaunchEvidenceReader(
        yield* SqlClient.SqlClient,
        yield* Receipts.CommandReceiptStoreV2,
        yield* Projections.ProjectionStoreV2,
        tracker.has,
      ),
      authorize: () => Effect.succeed(true),
      root: (record) => Effect.succeed(originalReturnBinding(record)),
    } satisfies ReceiverRecoveryEvidence["Service"];
  }),
).pipe(Layer.provideMerge(stores));
/** The receiver under test, screening each request with `evaluate`. */
export const receiverP1LayerWith = (evaluate: Admission.RemoteAdmissionEvaluator<unknown>) =>
  Intake.layer.pipe(
    Layer.provideMerge(Admission.layerWithEvaluator(evaluate)),
    Layer.provideMerge(evidenceLayer),
    Layer.provideMerge(claimTrackingLayer),
    Layer.provideMerge(Settings.ServerSettingsService.layerTest()),
    Layer.provide(
      Layer.mock(Providers.ProviderInstanceRegistry)({ getCatalogSource: () => undefined }),
    ),
    Layer.provideMerge(database),
  );
/** Holds every request with a verdict that a timed approval may still cover. */
export const receiverP1Layer = receiverP1LayerWith(() =>
  Effect.succeed({
    verdict: "hold",
    category: "out_of_scope",
    reason: "Synthetic owner review",
  }),
);
export const p1Services = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient,
    admissions = yield* Admission.RemoteAdmission,
    intake = yield* Intake.RemoteAdmissionIntake,
    evidence = yield* ReceiverRecoveryEvidence;
  return {
    sql,
    admissions,
    intake,
    evidence,
    review: makeReviewService(
      sql,
      admissions,
      intake,
      yield* Settings.ServerSettingsService,
      evidence,
      {
        receiverEnvironmentId: "receiver",
        liveDestinations: (ids) => Effect.succeed(ids),
        validLeaseIds: () => Effect.succeed([]),
      },
    ),
    protocol: makePeerProtocol(
      sql,
      admissions,
      makeKeyedLaunchResultReader(
        sql,
        yield* Receipts.CommandReceiptStoreV2,
        yield* Projections.ProjectionStoreV2,
        p1Scope.environmentId,
      ),
    ),
  };
});
export interface P1CreationOptions {
  /** Extra immutable `thread.created` fields, such as `linkOrigin` and `delegatedFrom`. */
  readonly birth?: Record<string, unknown>;
  /** The retained navigation link: `false` records none; an object overrides the exact row. */
  readonly link?:
    | false
    | Partial<{
        fromEnvironmentId: string;
        fromThreadId: string;
        toEnvironmentId: string;
        assertedBy: string;
      }>;
  /** The shell's stamped link origin session. */
  readonly shellSession?: string;
  /** Record the first user message and its run in the creation command's own events. */
  readonly prompt?: boolean;
}
/** Synthetic accepted creation: immutable birth event, receipt, projected shell and navigation link. */
export const writeP1Creation = Effect.fn("receiverP1.writeCreation")(
  (
    sql: SqlClient.SqlClient,
    commandId: string,
    projectId: string,
    options: P1CreationOptions = {},
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,
      event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES(${commandId},'thread',${commandId},1,'thread.created','2026-11-16T00:00:00.000Z',
      ${commandId},'system',${encodeJson({ id: commandId, projectId, ...options.birth })},'{}')`;
          if (options.prompt === true) {
            yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,
      event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES(${`${commandId}:message`},'thread',${commandId},2,'message.updated','2026-11-16T00:00:00.000Z',
      ${commandId},'system',${encodeJson({ id: commandId, role: "user" })},'{}'),
      (${`${commandId}:run`},'thread',${commandId},3,'run.created','2026-11-16T00:00:00.000Z',
      ${commandId},'system',${encodeJson({ id: `${commandId}:run`, userMessageId: commandId })},'{}')`;
          }
          yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,
      result_sequence,status,error,command_type) VALUES(${commandId},'thread',${commandId},
      '2026-11-16T00:00:00.000Z',(SELECT max(sequence) FROM orchestration_events WHERE command_id=${commandId}),'accepted',NULL,'thread.create')`;
          yield* sql`INSERT INTO synthetic_receiver_shells VALUES(${commandId},${encodeJson({
            id: commandId,
            projectId,
            deletedAt: null,
            linkOrigin: { sessionId: options.shellSession ?? "remote", label: "Synthetic peer" },
          })})`;
          if (options.link !== false) {
            const link = options.link ?? {};
            yield* sql`INSERT INTO jones_thread_links VALUES(${commandId},'launch',${link.fromEnvironmentId ?? "sender"},
      ${link.fromThreadId ?? "origin"},${link.toEnvironmentId ?? "receiver"},${commandId},${link.assertedBy ?? "link:remote"})`;
          }
        }),
      )
      .pipe(Effect.mapError((cause) => new Intake.RemoteAdmissionIntakeError({ cause }))),
);
/** Synthetic authoritative rejection: a rejected creation receipt and nothing else. */
export const writeP1Rejection = Effect.fn("receiverP1.writeRejection")(
  (sql: SqlClient.SqlClient, commandId: string) =>
    sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,
      result_sequence,status,error,command_type) VALUES(${commandId},'thread',${commandId},
      '2026-11-16T00:00:00.000Z',0,'rejected','synthetic','thread.create')`.pipe(
      Effect.mapError((cause) => new Intake.RemoteAdmissionIntakeError({ cause })),
    ),
);
