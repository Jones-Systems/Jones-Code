import { decodeJson } from "./json.ts";
import { managedAccessGrantId } from "./managedAccessLink.ts";
import type { ReviewChanges } from "../remoteAdmission/ReviewChanges.ts";
import * as NodeBuffer from "node:buffer";
import { findGrantSourceAdmission, withGrantDestination } from "./grantSource.ts";
import { lookupRestoreCommand } from "./restoreReadback.ts";
import { recordedLaunchResult } from "./recordedResult.ts";
import { classifyLaunchEvidence } from "./LaunchRecovery.ts";
import { isUnresolvedDispatchOutcome, readDispatchResult } from "./DispatchOutcome.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as DTO from "@t3tools/contracts/jones/remoteAdmissionReview";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import { publicRemoteAdmission } from "@t3tools/contracts/jones/remoteAdmission";
import * as RemoteAdmission from "../remoteAdmission/RemoteAdmission.ts";
import type { Grant } from "../remoteAdmission/ReceiverAccess.ts";
import {
  ReceiverAccessGrantIneligible,
  ReceiverAccessUnavailable,
} from "../remoteAdmission/ReceiverAccess.ts";
import { ReviewHistoryUnavailable } from "../remoteAdmission/ReviewProjection.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Intake from "./RemoteAdmissionIntake.ts";
import {
  canReviewRemoteRequests,
  canReadRemoteScreening,
  isRemoteAdmissionOwner,
} from "./owner.ts";
import { makeRecoveryStore, ReceiverRecoveryEvidence, RecoveryConflict } from "./RecoveryStore.ts";

const decodeReviewItem = Schema.decodeUnknownEffect(DTO.RemoteAdmissionReviewItem);
const decodeReviewPage = Schema.decodeUnknownEffect(DTO.RemoteAdmissionReviewPage);
const isIntakeError = Schema.is(Intake.RemoteAdmissionIntakeError);
const isSenderUnauthorized = Schema.is(RemoteAdmission.RemoteAdmissionSenderUnauthorized);
const isGrantIneligible = Schema.is(ReceiverAccessGrantIneligible);
const isOutdated = Schema.is(RemoteAdmission.RemoteAdmissionOutdated);
const isReviewError = Schema.is(DTO.RemoteAdmissionReviewError);
const decodeScopesJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccessBindingJson = Schema.decodeEffect(
  Schema.fromJsonString(DTO.RemoteAdmissionAccessBinding),
);

const ChangesCursorJson = Schema.fromJsonString(
  Schema.Struct({ scope: Schema.String, revision: Schema.Int }),
);
const encodeChangesCursorJson = Schema.encodeSync(ChangesCursorJson);
const decodeChangesCursorJson = Schema.decodeEffect(ChangesCursorJson);

/** Current authority/liveness reads must use the caller's same SQL transaction. */
export class ReceiverReviewReaders extends Context.Service<
  ReceiverReviewReaders,
  {
    readonly receiverEnvironmentId: string;
    readonly liveDestinations: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, SqlError.SqlError>;
    readonly validLeaseIds: (
      grants: ReadonlyArray<Grant>,
    ) => Effect.Effect<ReadonlyArray<string>, SqlError.SqlError>;
  }
>()("t3/jones/remoteAdmissionIntegration/ReviewService/ReceiverReviewReaders") {}
const unavailable: DTO.RemoteAdmissionReviewUnavailable = {
  code: "item_unavailable",
  message: "This retained request is unavailable.",
};
const forbidden: DTO.RemoteAdmissionReviewForbidden = {
  code: "owner_required",
  message: "Receiving owner access is required.",
};
export function makeReviewService(
  sql: SqlClient.SqlClient,
  admissions: RemoteAdmission.RemoteAdmission["Service"],
  intake: Intake.RemoteAdmissionIntake["Service"],
  settings: ServerSettings.ServerSettingsService["Service"],
  evidence: ReceiverRecoveryEvidence["Service"],
  readers: ReceiverReviewReaders["Service"],
  signals?: ReviewChanges["Service"],
) {
  const recovery = makeRecoveryStore(sql, admissions, evidence);
  // Linked environments are always on unless a managed policy turns them off.
  const linksAllowed = settings.managedPolicy?.limits?.linkedEnvironments !== false;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const owner = (principal: EnvironmentSessionPrincipalShape) =>
    isRemoteAdmissionOwner(principal) ? Effect.void : Effect.fail(forbidden);
  const reviewer = (principal: EnvironmentSessionPrincipalShape) =>
    canReviewRemoteRequests(principal) ? Effect.void : Effect.fail(forbidden);
  const item = Effect.fn("AdmissionReview.item")(function* (id: string) {
    const record = yield* admissions.get(id);
    if (!record) return yield* Effect.fail(unavailable);
    const now = yield* nowIso;
    const ext = (yield* sql<{
      evaluator_json: string | null;
      attempt_id: string | null;
      outcome: string | null;
    }>`SELECT * FROM jones_remote_admission_extensions WHERE admission_id=${id}`)[0];
    const grant =
      (yield* sql<Grant>`SELECT * FROM jones_remote_admission_grants WHERE admission_id=${id}`)[0];
    const blocked = (yield* sql<{
      managed_scope_id: string;
      reason: string;
    }>`SELECT * FROM jones_remote_admission_blocked_marks WHERE admission_id=${id}`)[0];
    const basis = (yield* sql<{
      kind: string;
      grant_id: string | null;
      generation: number | null;
      binding_digest: string | null;
      scope_revision: number | null;
    }>`SELECT * FROM jones_remote_admission_access_basis WHERE admission_id=${id}`)[0];
    const recoveredResult = yield* recovery.recovered(id);
    const acknowledgment = (yield* sql<{
      acknowledged_at: string;
    }>`SELECT acknowledged_at FROM jones_remote_admission_result_acks WHERE admission_id=${id}`)[0];
    const originalResult = yield* recordedLaunchResult(sql, id);
    const payload = record.envelope.payload as { params?: Record<string, unknown> };
    let retryEligible = false;
    if (
      record.status === "dispatched" &&
      record.envelope.operation === "t3_thread_launch" &&
      typeof payload.params?.clientRequestId === "string" &&
      !(Array.isArray(payload.params.attachments) && payload.params.attachments.length)
    ) {
      const support =
        yield* sql`SELECT 1 FROM jones_remote_peer_capabilities WHERE session_id=${record.envelope.identity.clientId}
        AND json_extract(versions_json,'$.retryObservation')='jones.remote-admission-retry-observation/v1'`;
      const fenced =
        yield* sql`SELECT 1 FROM jones_remote_admission_fences WHERE predecessor_admission_id=${id}`;
      if (support.length && !fenced.length && (yield* evidence.root(record)) !== null)
        retryEligible = yield* evidence.read(record).pipe(
          Effect.map((raw) => classifyLaunchEvidence(raw).result.outcome === "not_created"),
          Effect.orElseSucceed(() => false),
        );
    }
    // The effective launch result is the recovered one when present, else the original.
    // An unknown one is explained by current evidence; a failed read leaves the diagnosis null.
    const launchDiagnosis: DTO.RemoteAdmissionLaunchDiagnosis | null | undefined =
      record.status === "dispatched" &&
      record.envelope.operation === "t3_thread_launch" &&
      (recoveredResult?.result ?? originalResult)?.outcome === "unknown"
        ? yield* evidence.read(record).pipe(
            Effect.map((raw) => {
              const classified = classifyLaunchEvidence(raw);
              return {
                reasonCode: classified.result.reasonCode,
                contradictions: classified.evidence.contradictions,
                observedAt: classified.evidence.observedAt,
              };
            }),
            Effect.orElseSucceed(() => null),
          )
        : undefined;
    // A malformed stored result must not hide the rest of the item.
    const dispatch = yield* readDispatchResult(sql, record, ext?.outcome ?? null).pipe(
      Effect.orElseSucceed(() => null),
    );
    const coverable =
      ["t3_thread_send", "t3_thread_launch"].includes(record.envelope.operation) &&
      (yield* sql`SELECT 1 FROM jones_remote_admission_extensions WHERE admission_id=${id} AND binding_json IS NOT NULL`)
        .length > 0;
    const ownerOnly = yield* admissions.access.ownerOnly(record);
    const grantUnavailableReason = !coverable
      ? "operation_not_covered"
      : ownerOnly === null
        ? null
        : ownerOnly === "unscreened"
          ? "screening_incomplete"
          : `${ownerOnly}_request`;
    // Never infer creation from a handler return value or missing projection.
    return yield* decodeReviewItem({
      record,
      extension: {
        managedAccessGrantId: yield* managedAccessGrantId(
          sql,
          record,
          readers.receiverEnvironmentId,
        ),
        grantable: grantUnavailableReason === null,
        grantUnavailableReason,
        grant: grant ? yield* admissions.access.grantView(grant, now) : null,
        evaluator: ext?.evaluator_json ? decodeJson(ext.evaluator_json) : null,
        blocked: blocked
          ? { admissionId: id, managedScopeId: blocked.managed_scope_id, reason: blocked.reason }
          : null,
        accessBasis: basis
          ? basis.kind === "lease"
            ? { kind: "lease", grantId: basis.grant_id, generation: basis.generation }
            : {
                kind: "permit",
                bindingDigest: basis.binding_digest,
                scopeRevision: basis.scope_revision,
              }
          : null,
        attemptId: ext?.attempt_id ?? null,
        result: originalResult,
        recoveredResult,
        originNotifiedAt: acknowledgment?.acknowledged_at ?? null,
        retryEligible,
        recheckEligible:
          record.status === "dispatched" &&
          (record.envelope.operation === "t3_thread_launch" ||
            (record.envelope.operation === "t3_thread_send" &&
              isUnresolvedDispatchOutcome(ext?.outcome))),
        ...(dispatch === null ? {} : { dispatch }),
        ...(launchDiagnosis === undefined ? {} : { launchDiagnosis }),
      },
    });
  });
  const mapFailure = <A, E>(effect: Effect.Effect<A, E>, id?: string, grantId?: string) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (typeof error === "object" && error !== null && "code" in error)
            return yield* Effect.fail(error as DTO.RemoteAdmissionReviewError);
          const cause = isIntakeError(error) ? error.cause : error;
          const tag =
            typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : null;
          if (cause === "linked_environments_disabled")
            return yield* Effect.fail({
              code: "conflict",
              reason: "authority_changed",
              message: "Linked environments are disabled.",
              current: { admission: null, grant: null, chainHead: null, attempt: null },
            } satisfies DTO.RemoteAdmissionReviewConflict);
          if (tag === "RemoteAdmissionForbidden") return yield* Effect.fail(forbidden);
          if (tag === "ReviewHistoryUnavailable")
            return yield* Effect.fail({
              code: "history_unavailable",
              message: "Refresh this view to continue.",
            } satisfies DTO.RemoteAdmissionReviewUnavailable);
          const record = id
            ? yield* admissions.get(id).pipe(Effect.orElseSucceed(() => null))
            : null;
          const grant = grantId
            ? yield* admissions.access.getGrant(grantId).pipe(Effect.orElseSucceed(() => null))
            : null;
          const conflictHead =
            tag === "ReceiverAccessConflict" &&
            typeof cause === "object" &&
            cause !== null &&
            "current" in cause
              ? (cause.current as Grant)
              : null;
          const chainHead =
            conflictHead && typeof conflictHead.grant_id === "string"
              ? yield* admissions.access.grantView(conflictHead, yield* nowIso)
              : null;
          const currentGrant = grant
            ? yield* admissions.access.grantView(grant, yield* nowIso)
            : null;
          const senderUnauthorized = isSenderUnauthorized(cause);
          const grantIneligible = isGrantIneligible(cause);
          const outdated = isOutdated(cause);
          if (
            senderUnauthorized ||
            grantIneligible ||
            outdated ||
            [
              "ReceiverAccessConflict",
              "RecoveryConflict",
              "RemoteAdmissionStateConflict",
              "RemoteAdmissionBindingMismatch",
              "RemoteAdmissionPolicyChanged",
            ].includes(String(tag))
          )
            return yield* Effect.fail({
              code: "conflict",
              reason: senderUnauthorized
                ? "authority_changed"
                : grantIneligible
                  ? "grant_ineligible"
                  : tag === "ReceiverAccessConflict"
                    ? "generation_changed"
                    : tag === "RemoteAdmissionBindingMismatch"
                      ? "binding_changed"
                      : tag === "RemoteAdmissionPolicyChanged"
                        ? "authority_changed"
                        : tag === "RecoveryConflict" &&
                            typeof cause === "object" &&
                            cause !== null &&
                            "reason" in cause &&
                            [
                              "state_changed",
                              "binding_changed",
                              "generation_changed",
                              "grant_ineligible",
                              "command_changed",
                              "retry_ineligible",
                              "authority_changed",
                            ].includes(String(cause.reason))
                          ? (cause.reason as DTO.RemoteAdmissionReviewConflict["reason"])
                          : "state_changed",
              message:
                senderUnauthorized || grantIneligible || outdated
                  ? cause.message
                  : "The receiving state changed. Review the current state.",
              current: {
                admission: record ? publicRemoteAdmission(record) : null,
                grant: currentGrant,
                chainHead: chainHead ?? currentGrant,
                attempt: null,
              },
            } satisfies DTO.RemoteAdmissionReviewConflict);
          if (
            [
              "ReceiverAccessUnavailable",
              "RecoveryUnavailable",
              "RemoteAdmissionNotFound",
            ].includes(String(tag))
          )
            return yield* Effect.fail(unavailable);
          // Persistence and decoding failures stay internal, never become absence or a conflict.
          return yield* new Intake.RemoteAdmissionIntakeError({ cause: error });
        }),
      ),
      Effect.mapError((error) =>
        isReviewError(error)
          ? error
          : isIntakeError(error)
            ? error
            : new Intake.RemoteAdmissionIntakeError({ cause: error }),
      ),
    );
  const locked = <A, E>(effect: Effect.Effect<A, E>) =>
    settings.withSettingsSnapshot((): Effect.Effect<A, E | DTO.RemoteAdmissionReviewConflict> =>
      linksAllowed
        ? effect
        : Effect.fail({
            code: "conflict",
            reason: "authority_changed",
            message: "Linked environments are disabled.",
            current: { admission: null, grant: null, chainHead: null, attempt: null },
          } satisfies DTO.RemoteAdmissionReviewConflict),
    );
  const page = Effect.fn("AdmissionReview.page")(function* (
    query: DTO.RemoteAdmissionReviewQuery,
    principal: EnvironmentSessionPrincipalShape,
    linkedEnabled = true,
  ) {
    yield* query.view === "access" ? owner(principal) : reviewer(principal);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const shared = {
          authorizationScope: principal.sessionId,
          now,
          liveDestinations: readers.liveDestinations,
          validLeaseIds: linkedEnabled ? readers.validLeaseIds : () => Effect.succeed([]),
          projectItem: (id: string) =>
            item(id).pipe(
              Effect.tapError(Effect.logDebug),
              Effect.mapError(() => new ReviewHistoryUnavailable({})),
            ),
        };
        const projected = yield* admissions.review.page({
          ...shared,
          view: query.view === "access" ? "current" : query.view,
          ...(query.view === "access" || query.cursor === undefined
            ? {}
            : { cursor: query.cursor }),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
        });
        const access =
          query.view === "access"
            ? yield* admissions.review.accessPage({
                authorizationScope: principal.sessionId,
                now,
                ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
                ...(query.limit === undefined ? {} : { limit: query.limit }),
                projectGrant: admissions.access.grantView,
              })
            : null;
        const diagnostics = yield* admissions.review.blockedDiagnostics();
        const snapshot = yield* intake.snapshot();
        return yield* decodeReviewPage({
          ...projected,
          view: query.view,
          ...(access
            ? {
                items: [],
                grants: access.grants,
                nextCursor: access.nextCursor,
                retainedRecordCount: (yield* sql<{
                  n: number;
                }>`SELECT COUNT(*) n FROM jones_remote_admission_grants`)[0]!.n,
              }
            : { grants: [] }),
          policy: snapshot.policy,
          serverNow: now,
          blockedEvents: diagnostics.events.map((e) => ({
            eventId: e.event_id,
            managedScopeId: e.managed_scope_id,
            admissionId: e.admission_id,
            reason: e.reason,
            firstAt: e.first_at,
            lastAt: e.last_at,
            repeatCount: e.repeat_count,
            reviewLink: {
              kind: "request",
              receiverEnvironmentId: readers.receiverEnvironmentId,
              admissionId: e.admission_id,
            },
          })),
          blockedSummaries: diagnostics.summaries.map((s) => ({
            managedScopeId: s.managed_scope_id,
            reason: s.reason,
            logicalEvents: s.logical_events,
            repeatArrivals: s.repeat_arrivals,
            firstAt: s.first_at,
            lastAt: s.last_at,
          })),
          blockedDiagnosticCounts: diagnostics.counts,
        });
      }),
    );
  });
  const changes = Effect.fn("AdmissionReview.changes")(function* (
    input: DTO.RemoteAdmissionChangesQuery,
    p: EnvironmentSessionPrincipalShape,
  ) {
    yield* reviewer(p);
    const encode = (revision: number) =>
      NodeBuffer.Buffer.from(encodeChangesCursorJson({ scope: p.sessionId, revision })).toString(
        "base64url",
      );
    let after: number;
    if (input.after) {
      const cursor = yield* decodeChangesCursorJson(
        NodeBuffer.Buffer.from(input.after, "base64url").toString("utf8"),
      ).pipe(
        Effect.tapError(Effect.logDebug),
        Effect.mapError(() => new ReviewHistoryUnavailable({})),
      );
      if (cursor.scope !== p.sessionId) return yield* new ReviewHistoryUnavailable({});
      after = cursor.revision;
    } else after = (yield* admissions.review.revision()).revision;
    const read = settings.withSettingsSnapshot(() =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (signals) {
            const active = yield* sql<{
              scopes: string;
            }>`SELECT scopes FROM auth_sessions WHERE session_id=${p.sessionId} AND subject=${p.subject}
          AND method=${p.method} AND revoked_at IS NULL AND expires_at>${yield* nowIso}`;
            const scopes = active[0] ? yield* decodeScopesJson(active[0].scopes) : [];
            if (!scopes.includes("access:write") || !scopes.includes("settings:write"))
              return yield* Effect.fail({
                code: "review_unavailable",
                message: "Request review is unavailable for this session.",
              } satisfies DTO.RemoteAdmissionReviewUnauthorized);
          }
          const delta = yield* admissions.review.changes(after);
          const snapshot = yield* page({ view: "current", limit: 1 }, p, linksAllowed);
          return {
            after: encode(delta.next),
            snapshotRevision: String(delta.revision),
            counts: snapshot.counts,
            serverNow: yield* nowIso,
            changes: delta.items.map((row) => ({
              sequence: String(row.revision),
              kind:
                row.kind === "restore" ? "grant" : (row.kind as DTO.RemoteAdmissionChange["kind"]),
              link:
                row.kind === "grant" || row.kind === "restore"
                  ? {
                      kind: "access" as const,
                      receiverEnvironmentId: readers.receiverEnvironmentId,
                      grantId: row.entity_id,
                    }
                  : {
                      kind: "request" as const,
                      receiverEnvironmentId: readers.receiverEnvironmentId,
                      admissionId: row.entity_id,
                    },
            })),
          } satisfies DTO.RemoteAdmissionChanges;
        }),
      ),
    );
    return yield* signals
      ? signals.waitFor({
          read,
          isReady: (response) => !input.after || response.after !== input.after,
          timeoutMs: input.timeoutMs ?? 0,
        })
      : read;
  });
  return {
    capabilities: Effect.fn("AdmissionReview.capabilities")(function* (
      principal: EnvironmentSessionPrincipalShape,
    ): Effect.fn.Return<DTO.RemoteAdmissionReviewCapabilities> {
      // A failed read reports nothing, so capability discovery still succeeds.
      const screeningEnabled = canReadRemoteScreening(principal)
        ? yield* intake.screeningEnabled().pipe(
            Effect.tapError(Effect.logDebug),
            Effect.orElseSucceed(() => null),
          )
        : null;
      return {
        version: DTO.REMOTE_ADMISSION_REVIEW_VERSION,
        features: {
          reviewV2: true,
          grants: true,
          conflicts: true,
          changeFeed: signals !== undefined,
          grantRestore: true,
          blockedAudit: true,
          blockedReview: true,
          history: true,
          launchRetry: true,
          recoveredResult: true,
          managedAccess: true,
        },
        principal: {
          canDecide: isRemoteAdmissionOwner(principal),
          canDecideOnce: canReviewRemoteRequests(principal),
        },
        ...(screeningEnabled === null ? {} : { screeningEnabled }),
      };
    }),
    page: (q: DTO.RemoteAdmissionReviewQuery, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(settings.withSettingsSnapshot(() => page(q, p, linksAllowed))),
    item: (id: string, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(reviewer(p).pipe(Effect.andThen(sql.withTransaction(item(id)))), id),
    decide: (input: DTO.RemoteAdmissionReviewDecision, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(
        Effect.gen(function* () {
          yield* "grant" in input ? owner(p) : reviewer(p);
          const record = yield* intake.decide(input, p);
          const grants =
            yield* sql<Grant>`SELECT * FROM jones_remote_admission_grants WHERE admission_id=${record.id}`;
          return {
            committed: true as const,
            record,
            grant: grants[0] ? yield* admissions.access.grantView(grants[0], yield* nowIso) : null,
          };
        }),
        input.id,
      ),
    grants: (input: DTO.RemoteAdmissionGrantQuery, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(
        owner(p).pipe(
          Effect.andThen(
            sql.withTransaction(
              Effect.gen(function* () {
                const now = yield* nowIso;
                if (input.restoreCommandKey !== undefined && !input.grantId)
                  return yield* Effect.fail({
                    code: "invalid_request",
                    message: "grantId is required for restore command readback.",
                  } satisfies DTO.RemoteAdmissionReviewBadRequest);
                if (input.restoreCommandKey !== undefined && input.grantId) {
                  const successor = yield* lookupRestoreCommand(
                    sql,
                    admissions.access,
                    input.grantId,
                    input.restoreCommandKey,
                  );
                  if (!successor)
                    return yield* Effect.fail({
                      code: "grant_unavailable",
                      message: "This retained restore command is unavailable.",
                    } satisfies DTO.RemoteAdmissionReviewUnavailable);
                  return {
                    snapshotRevision: String((yield* admissions.review.revision()).revision),
                    grants: [yield* admissions.access.grantView(successor, now)],
                    nextCursor: null,
                    serverNow: now,
                  };
                }
                if (input.grantId) {
                  const grant = yield* admissions.access.getGrant(input.grantId);
                  if (!grant) return yield* Effect.fail(unavailable);
                  return {
                    snapshotRevision: String((yield* admissions.review.revision()).revision),
                    grants: [yield* admissions.access.grantView(grant, now)],
                    nextCursor: null,
                    serverNow: now,
                  };
                }
                return yield* admissions.review.accessPage({
                  authorizationScope: p.sessionId,
                  ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                  ...(input.limit === undefined ? {} : { limit: input.limit }),
                  now,
                  projectGrant: admissions.access.grantView,
                });
              }),
            ),
          ),
        ),
      ),
    mutateGrant: (
      input: DTO.RemoteAdmissionGrantUpdate | DTO.RemoteAdmissionGrantRevoke,
      action: "update" | "revoke",
      p: EnvironmentSessionPrincipalShape,
    ) =>
      mapFailure(
        owner(p).pipe(
          Effect.andThen(
            locked(
              sql.withTransaction(
                Effect.gen(function* () {
                  const now = yield* nowIso;
                  if (action === "update") {
                    const old = yield* admissions.access.getGrant(input.grantId);
                    const source = old
                      ? yield* findGrantSourceAdmission(sql, admissions, old)
                      : null;
                    if (!old || !source) return yield* Effect.fail(unavailable);
                    const binding = yield* decodeAccessBindingJson(old.binding_json);
                    const current = {
                      ...source,
                      envelope: {
                        ...source.envelope,
                        target: {
                          ...source.envelope.target,
                          threadId: binding.destinationThreadId,
                          runtimeMode: binding.runtimeMode,
                          interactionMode: binding.interactionMode,
                        },
                      },
                    };
                    if (!(yield* evidence.authorize(current)))
                      return yield* new RecoveryConflict({ reason: "authority_changed" });
                  }
                  const grant = yield* admissions.access.mutateGrant({ ...input, action, now });
                  return yield* admissions.access.grantView(grant, now);
                }),
              ),
            ),
          ),
        ),
        undefined,
        input.grantId,
      ),
    restore: (input: DTO.RemoteAdmissionGrantRestore, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(
        owner(p).pipe(
          Effect.andThen(
            locked(
              Effect.gen(function* () {
                const old = yield* admissions.access.getGrant(input.grantId);
                if (!old) return yield* Effect.fail(unavailable);
                const now = yield* nowIso;
                const successor = yield* admissions.access.restore({
                  predecessorId: input.grantId,
                  expectedGeneration: input.expectedGeneration,
                  commandKey: input.commandKey,
                  durationSeconds: input.durationSeconds,
                  binding: yield* decodeAccessBindingJson(old.binding_json),
                  now,
                  authorize: Effect.fn("AdmissionReview.restore.authorize")(
                    function* (binding: DTO.RemoteAdmissionAccessBinding) {
                      const record = yield* findGrantSourceAdmission(sql, admissions, old);
                      if (!record || !binding.destinationThreadId) return false;
                      const current = withGrantDestination(
                        record,
                        binding,
                        binding.destinationThreadId,
                      );
                      return (
                        (yield* evidence.authorize(current)) &&
                        (yield* readers.liveDestinations([binding.destinationThreadId])).includes(
                          binding.destinationThreadId,
                        )
                      );
                    },
                    Effect.tapError(Effect.logDebug),
                    // oxlint-disable-next-line t3code/require-error-cause -- receiver access failures stay opaque; the tapError above logs the cause.
                    Effect.mapError(() => new ReceiverAccessUnavailable({})),
                  ),
                });
                return {
                  predecessorGrantId: input.grantId,
                  commandKey: input.commandKey,
                  successor: yield* admissions.access.grantView(successor, now),
                };
              }),
            ),
          ),
        ),
        undefined,
        input.grantId,
      ),
    retry: (input: DTO.RemoteAdmissionRetryInput, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(owner(p).pipe(Effect.andThen(locked(recovery.retry(input)))), input.id),
    recheck: (input: DTO.RemoteAdmissionRecheckInput, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(
        owner(p).pipe(
          Effect.andThen(
            locked(
              Effect.gen(function* () {
                // An inconclusive recheck is a normal 200 with its diagnosis, never an error.
                const { recoveredResult, diagnosis } = yield* recovery.recheck(input);
                return {
                  item: yield* item(input.id),
                  recoveredResult,
                  ...(diagnosis === null ? {} : { diagnosis }),
                };
              }),
            ),
          ),
        ),
        input.id,
      ),
    changes: (input: DTO.RemoteAdmissionChangesQuery, p: EnvironmentSessionPrincipalShape) =>
      mapFailure(changes(input, p)),
  };
}
export class RemoteAdmissionReviewService extends Context.Service<
  RemoteAdmissionReviewService,
  ReturnType<typeof makeReviewService>
>()("t3/jones/remoteAdmissionIntegration/ReviewService/RemoteAdmissionReviewService") {}
