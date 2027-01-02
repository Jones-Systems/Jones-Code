import { terminalLaunchResult } from "./recordedResult.ts";
import { encodeJson, decodeJson } from "./json.ts";
import { admissionRequestKey } from "./RequestKey.ts";
import {
  LinkedQuestionAnswerCommand,
  makeQuestionAnswerStore,
  questionAnswerCommandId,
} from "./QuestionAnswerCommand.ts";
import { canonicalJson as stable, PRUNE_BATCH_SIZE } from "../remoteDelegation/shared.ts";
/* oxlint-disable effecttsgo/node-builtin-import -- hashes and IDs bind durable receiving intents. */
import * as NodeCrypto from "node:crypto";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  RemoteAdmissionReceiverPolicy,
  publicRemoteAdmission,
  type RemoteAdmissionPublicStatus,
  type RemoteAdmissionRecord,
} from "@t3tools/contracts/jones/remoteAdmission";
import type {
  RemoteAdmissionPolicyUpdate,
  RemoteAdmissionDecision,
  RemoteAdmissionSnapshot,
} from "@t3tools/contracts/jones/remoteAdmissionHttp";
import {
  type RemoteAdmissionAccessBinding,
  type RemoteAdmissionReviewDecision,
  RemoteAdmissionLaunchResult,
} from "@t3tools/contracts/jones/remoteAdmissionReview";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as DateTime from "effect/DateTime";
import * as ServerSettings from "../../serverSettings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as CommandReceipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as RemoteAdmission from "../remoteAdmission/RemoteAdmission.ts";
import { ownerRequestPredicate } from "../remoteAdmission/peerBookkeeping.ts";
import { makeRecoveryStore, ReceiverRecoveryEvidence } from "./RecoveryStore.ts";
import { ReceiverClaimTracker } from "./ClaimTracker.ts";
import {
  delegatedPeerOrigin,
  makeDelegatedLaunchFences,
} from "../remoteDelegation/LaunchFences.ts";
import { classifyLaunchEvidence, recoveryNamespaceIdentities } from "./LaunchRecovery.ts";
import { classifyNonLaunchDispatch, reconcileDispatchOutcome } from "./DispatchOutcome.ts";
import { isRemoteAdmissionOwner } from "./owner.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { resolveRemoteEvaluationModel } from "../../textGeneration/jones/remoteEvaluationModel.ts";
import { readBoundLinkedRequestContext } from "../peerTransport/LinkedRequestContext.ts";

export class RemoteAdmissionIntakeError extends Schema.TaggedError<RemoteAdmissionIntakeError>()(
  "RemoteAdmissionIntakeError",
  { cause: Schema.Defect() },
) {}

export class RemoteAdmissionDeclaredFailure extends Schema.TaggedError<RemoteAdmissionDeclaredFailure>()(
  "RemoteAdmissionDeclaredFailure",
  { value: Schema.Unknown },
) {}

export interface DeclaredFailureCodec {
  readonly encode: (value: unknown) => Effect.Effect<unknown, RemoteAdmissionIntakeError>;
  readonly decode: (value: unknown) => Effect.Effect<unknown, RemoteAdmissionIntakeError>;
}

type Invocation = McpInvocationContext.McpInvocationScope;
type Handler = (
  params: unknown,
  invocation: Invocation,
) => Effect.Effect<
  unknown,
  OrchestratorMcpFailure | RemoteAdmissionDeclaredFailure | RemoteAdmissionIntakeError
>;
type Params = Record<string, unknown>;
type Target = (
  params: Params,
  invocation: Invocation,
) => Effect.Effect<unknown, RemoteAdmissionIntakeError>;

export class RemoteAdmissionIntake extends Context.Service<
  RemoteAdmissionIntake,
  {
    readonly isLiveClaim: (id: string) => boolean;
    readonly register: (
      operation: string,
      handler: Handler,
      target: Target,
      failureCodec?: DeclaredFailureCodec,
    ) => void;
    readonly invoke: {
      (
        operation: string,
        params: Params,
        invocation: Invocation,
      ): Effect.Effect<unknown, OrchestratorMcpFailure>;
      (
        operation: string,
        params: Params,
        invocation: Invocation,
        options: { readonly allowDeclaredFailure: true },
      ): Effect.Effect<unknown, OrchestratorMcpFailure | RemoteAdmissionDeclaredFailure>;
    };
    readonly attention: () => Effect.Effect<{ readonly count: number }, RemoteAdmissionIntakeError>;
    readonly snapshot: () => Effect.Effect<RemoteAdmissionSnapshot, RemoteAdmissionIntakeError>;
    readonly screeningEnabled: () => Effect.Effect<boolean, RemoteAdmissionIntakeError>;
    readonly updatePolicy: (
      input: RemoteAdmissionPolicyUpdate,
    ) => Effect.Effect<RemoteAdmissionSnapshot, RemoteAdmissionIntakeError>;
    readonly decide: (
      input: RemoteAdmissionDecision | RemoteAdmissionReviewDecision,
      owner: EnvironmentSessionPrincipalShape,
    ) => Effect.Effect<RemoteAdmissionRecord, RemoteAdmissionIntakeError>;
    readonly withdraw: (
      input: { readonly id: string; readonly bindingDigest: string },
      clientId: string,
    ) => Effect.Effect<RemoteAdmissionPublicStatus, RemoteAdmissionIntakeError>;
    readonly resumeApproved: () => Effect.Effect<void, RemoteAdmissionIntakeError>;
  }
>()("t3/jones/remoteAdmissionIntegration/RemoteAdmissionIntake") {}

const defaultPolicy: RemoteAdmissionReceiverPolicy = {
  enabled: false,
  revision: "initial",
  modelSelection: null,
};
const StoredResult = Schema.Struct({
  ok: Schema.Boolean,
  value: Schema.Unknown,
  declaredFailure: Schema.optionalKey(Schema.Literal(true)),
  launchResult: Schema.optionalKey(RemoteAdmissionLaunchResult),
});
const decodeStoredResult = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredResult));
// A lost response cannot establish whether the handler took effect. Preserve uncertainty
// for receipt reconciliation without allowing another invocation of the same command.
const interruptedFailure = (operation: string) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      operation === "t3_thread_send"
        ? "The receiving environment could not confirm this message. It may or may not have taken effect. Recheck the original request there before sending again."
        : "The receiving environment stopped before this request finished, so it may or may not have taken effect. Check that environment before submitting a new request.",
  });
const dispatchCommandId = (admissionId: string) => `admission:${admissionId}`;
const linkedQuestion = (operation: string, params: Params, invocation: Invocation) =>
  invocation.client?.linked === true &&
  operation === "t3_pending_request" &&
  params.action === "respond" &&
  typeof params.threadId === "string" &&
  typeof params.requestId === "string" &&
  params.answers !== undefined
    ? { threadId: ThreadId.make(params.threadId), requestId: params.requestId }
    : undefined;
const questionAnswerBinding = (
  record: RemoteAdmissionRecord,
  params: Params,
  invocation: Invocation,
) => {
  const question = linkedQuestion(record.envelope.operation, params, invocation);
  return question === undefined || record.envelope.target.threadId !== question.threadId
    ? undefined
    : { ...question, admissionId: record.id, bindingDigest: record.bindingDigest };
};
const storedScope = (invocation: Invocation) => ({
  environmentId: invocation.environmentId,
  capabilities: [...invocation.capabilities].sort(),
  requestNamespace: invocation.requestNamespace,
  thread: invocation.thread ?? null,
  client: invocation.client ?? null,
});
const unpack = (record: RemoteAdmissionRecord) => {
  const payload = record.envelope.payload as unknown as {
    params: Params;
    target: unknown;
    invocation: ReturnType<typeof storedScope>;
  };
  return {
    params: payload.params,
    target: payload.target,
    invocation: {
      ...payload.invocation,
      issuedAt: 0,
      capabilities: new Set(payload.invocation.capabilities),
      thread: payload.invocation.thread ?? undefined,
      client: payload.invocation.client ?? undefined,
    } satisfies Invocation,
  };
};
// Pin only display data. Every other invocation field belongs to this attempt
// and must still participate in the generic admission's digest comparison.
const pinOriginTitle = (invocation: Invocation, previous: RemoteAdmissionRecord): Invocation => {
  const previousClient = unpack(previous).invocation.client;
  const original = previousClient?.remoteOrigin;
  const client = invocation.client;
  const origin = client?.remoteOrigin;
  if (
    !client ||
    !origin?.thread ||
    !original?.thread ||
    origin.schemaVersion !== original.schemaVersion ||
    origin.environmentId !== original.environmentId ||
    origin.linkSessionId !== original.linkSessionId ||
    origin.thread.threadId !== original.thread.threadId
  )
    return invocation;
  const { title: _title, ...thread } = origin.thread;
  const sender = client.senderThread;
  const originalSender = previousClient?.senderThread;
  const mirrorsOrigin =
    sender?.environmentId === origin.environmentId &&
    sender.threadId === origin.thread.threadId &&
    sender.title === (origin.thread.title ?? "Untitled thread");
  // The HTTP adapter now mirrors linked origin metadata in senderThread as well.
  // Earlier records have no mirror, so retain that omission for the same origin.
  const senderThread = mirrorsOrigin
    ? originalSender === undefined
      ? undefined
      : originalSender.environmentId === sender.environmentId &&
          originalSender.threadId === sender.threadId
        ? { ...sender, title: originalSender.title }
        : sender
    : sender;
  return {
    ...invocation,
    client: {
      ...client,
      senderThread,
      remoteOrigin: {
        ...origin,
        thread: {
          ...thread,
          ...(Object.hasOwn(original.thread, "title") ? { title: original.thread.title } : {}),
        },
      },
    },
  };
};
const outdatedReasons = new Set(
  (["target configuration", "screening settings"] as const).map(
    (changed) => new RemoteAdmission.RemoteAdmissionOutdated({ changed }).message,
  ),
);
const pending = (record: RemoteAdmissionRecord) =>
  new OrchestratorMcpFailure({
    code:
      record.status === "denied" || record.status === "cancelled"
        ? "remote_admission_denied"
        : "remote_admission_pending",
    message:
      record.status === "denied"
        ? record.reason !== null && outdatedReasons.has(record.reason)
          ? record.reason
          : "The receiving environment refused this request."
        : record.status === "cancelled"
          ? "The remote request was withdrawn."
          : "This request needs input from the receiving owner.",
    remoteAdmission: { id: record.id, bindingDigest: record.bindingDigest, status: record.status },
  });
const intakeError = (cause: unknown) => new RemoteAdmissionIntakeError({ cause });
const decodeRemoteAdmissionReceiverPolicyJson = Schema.decodeEffect(
  Schema.fromJsonString(RemoteAdmissionReceiverPolicy),
);
const decodeOrchestratorMcpFailure = Schema.decodeUnknownEffect(OrchestratorMcpFailure);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isDeclaredFailure = Schema.is(RemoteAdmissionDeclaredFailure);
const isRefusal = Schema.is(
  Schema.Union([
    RemoteAdmission.RemoteAdmissionSenderUnauthorized,
    RemoteAdmission.RemoteAdmissionOutdated,
  ]),
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serviceScope = yield* Effect.scope;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const presence = makeJonesTablePresence(sql);
  const delegatedLaunchFences = makeDelegatedLaunchFences(sql);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const admissions = yield* RemoteAdmission.RemoteAdmission;
  const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
  const questionAnswers = makeQuestionAnswerStore(sql);
  const recoveryEvidence = yield* Effect.serviceOption(ReceiverRecoveryEvidence);
  const recovery = Option.isSome(recoveryEvidence)
    ? makeRecoveryStore(sql, admissions, recoveryEvidence.value)
    : null;
  const providers = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const handlers = new Map<string, Handler>();
  const targets = new Map<string, Target>();
  const failureCodecs = new Map<string, DeclaredFailureCodec>();
  const eligible = Effect.succeed(true);
  const policy = Effect.fn("RemoteAdmissionIntake.policy")(function* () {
    const rows = yield* sql<{
      policy_json: string;
    }>`SELECT policy_json FROM jones_remote_admission_policy WHERE singleton = 1`;
    const saved = rows[0]
      ? yield* decodeRemoteAdmissionReceiverPolicyJson(rows[0].policy_json)
      : defaultPolicy;
    return saved;
  });
  const result = Effect.fn("RemoteAdmissionIntake.result")(function* (id: string) {
    const rows = yield* sql<{
      result_json: string;
    }>`SELECT result_json FROM jones_remote_admission_results WHERE admission_id = ${id}`;
    return rows[0] ? yield* decodeStoredResult(rows[0].result_json) : null;
  });
  const assertUnfenced = Effect.fn("RemoteAdmissionIntake.assertUnfenced")(function* (
    sessionId: string,
    key: string,
  ) {
    if (!(yield* presence("jones_remote_admission_fences"))) return;
    const rows =
      yield* sql`SELECT 1 FROM jones_remote_admission_fences WHERE client_id=${sessionId} AND idempotency_key=${key}`;
    if (rows.length)
      return yield* new OrchestratorMcpFailure({
        code: "request_conflict",
        message:
          "This request was superseded. Its retained history may be unavailable; it will not execute again.",
      });
  });
  const withSettings = <A, E, R>(use: () => Effect.Effect<A, E, R>, requireLinked = true) => {
    if (Option.isNone(settings)) return Effect.fail(intakeError("settings_unavailable"));
    // Linked environments are always on unless a managed policy turns them off.
    const linksAllowed = settings.value.managedPolicy?.limits?.linkedEnvironments !== false;
    return settings.value.withSettingsSnapshot<A, E | RemoteAdmissionIntakeError, R>(() =>
      !requireLinked || linksAllowed
        ? use()
        : Effect.fail(intakeError("linked_environments_disabled")),
    );
  };
  const senderCanWrite = Effect.fn("RemoteAdmissionIntake.senderCanWrite")(function* (
    client: McpInvocationContext.McpClientCaller,
  ) {
    if (client.access === "read-only") return false;
    const rows = yield* sql<{
      scopes: string;
    }>`SELECT scopes FROM auth_sessions WHERE session_id=${client.sessionId}
      AND subject='mcp-client' AND method='bearer-access-token' AND revoked_at IS NULL AND expires_at>${yield* nowIso}`;
    const scopes: unknown = rows[0] ? decodeJson(rows[0].scopes) : [];
    return Array.isArray(scopes) && scopes.includes(AuthOrchestrationOperateScope);
  });
  // Runs within the review or claim writer while settings is already held.
  const currentAuthority = Effect.fn("RemoteAdmissionIntake.currentAuthority")(function* (
    record: RemoteAdmissionRecord,
  ) {
    const { invocation } = unpack(record);
    const client = invocation.client;
    if (
      !client ||
      client.sessionId !== record.envelope.identity.clientId ||
      !(yield* senderCanWrite(client))
    )
      return yield* new RemoteAdmission.RemoteAdmissionSenderUnauthorized({});
    yield* assertUnfenced(client.sessionId, record.idempotencyKey);
    yield* validateTarget(record);
    const attemptsAvailable = yield* presence("jones_remote_admission_attempts");
    const child =
      attemptsAvailable &&
      (yield* sql`SELECT 1 FROM jones_remote_admission_attempts WHERE child_admission_id=${record.id}`)
        .length > 0;
    const childAllowed =
      !child || (recovery !== null && (yield* recovery.guardChildInTransaction(record)));
    const managedAuthority =
      Option.isSome(recoveryEvidence) && (yield* recoveryEvidence.value.authorize(record));
    return {
      authorized: childAllowed && managedAuthority,
      currentPolicy: yield* policy(),
    };
  });
  // Keep live claims out of recovery until the result commits or the send is quarantined.
  const tracker = yield* Effect.serviceOption(ReceiverClaimTracker);
  const claimedHere = Option.isSome(tracker) ? tracker.value : new Set<string>();
  const entering = new Set<string>();
  const finishClaim = (record: RemoteAdmissionRecord) =>
    admissions.markDispatched({
      id: record.id,
      bindingDigest: record.bindingDigest,
      commandId: dispatchCommandId(record.id),
    });
  const settleInterrupted = Effect.fn("RemoteAdmissionIntake.settleInterrupted")(function* (
    record: RemoteAdmissionRecord,
  ) {
    // A concurrent settle may win the insert; read back whichever result was recorded.
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const { params, invocation } = unpack(record);
        const question = questionAnswerBinding(record, params, invocation);
        const response =
          question !== undefined && record.commandId === dispatchCommandId(record.id)
            ? yield* questionAnswers.response(question)
            : undefined;
        const receipt =
          question !== undefined && response !== undefined
            ? yield* receipts.getByCommandId(questionAnswerCommandId(question))
            : Option.none();
        const answered =
          question !== undefined &&
          response !== undefined &&
          Option.isSome(receipt) &&
          receipt.value.status === "accepted" &&
          receipt.value.threadId === question.threadId &&
          receipt.value.commandType === "runtime-request.respond" &&
          receipt.value.resultSequence === response.sequence
            ? response
            : null;
        const launchResult =
          record.envelope.operation === "t3_thread_launch"
            ? terminalLaunchResult({
                status: record.status,
                commandId: record.commandId,
                recordedAt: now,
                initialMessageRequested:
                  typeof params.message === "string" ||
                  (Array.isArray(params.attachments) && params.attachments.length > 0),
              })
            : null;
        const saved =
          answered === null
            ? {
                ok: false,
                value: interruptedFailure(record.envelope.operation),
                ...(launchResult ? { launchResult } : {}),
              }
            : { ok: true, value: answered };
        const inserted = yield* sql`INSERT OR IGNORE INTO jones_remote_admission_results
          (admission_id, result_json) VALUES (${record.id}, ${encodeJson(saved)}) RETURNING admission_id`;
        if (inserted.length > 0 && (yield* presence("jones_remote_admission_extensions"))) {
          yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome,terminal_at)
            VALUES (${record.id},${answered === null ? "unknown" : "success"},${answered === null ? null : now})
            ON CONFLICT(admission_id) DO UPDATE SET
              outcome=COALESCE(outcome,excluded.outcome),
              terminal_at=COALESCE(terminal_at,excluded.terminal_at)`;
          yield* sql`INSERT INTO jones_remote_admission_peer_revisions(session_id,revision) VALUES(${record.envelope.identity.clientId},1)
        ON CONFLICT(session_id) DO UPDATE SET revision=revision+1`;
        }
        yield* finishClaim(record);
      }),
    );
    return (yield* result(record.id))!;
  });
  const deliver = (
    saved: { readonly ok: boolean; readonly value: unknown; readonly declaredFailure?: true },
    operation: string,
  ): Effect.Effect<
    unknown,
    OrchestratorMcpFailure | RemoteAdmissionDeclaredFailure | RemoteAdmissionIntakeError
  > => {
    if (saved.ok) return Effect.succeed(saved.value);
    if (saved.declaredFailure === true) {
      const codec = failureCodecs.get(operation);
      if (codec === undefined)
        return Effect.fail(intakeError("declared_failure_codec_unavailable"));
      return codec
        .decode(saved.value)
        .pipe(
          Effect.flatMap((value) => Effect.fail(new RemoteAdmissionDeclaredFailure({ value }))),
        );
    }
    return decodeOrchestratorMcpFailure(saved.value).pipe(
      Effect.mapError(intakeError),
      Effect.flatMap((error) => Effect.fail(error)),
    );
  };
  const validateTarget = Effect.fn("RemoteAdmissionIntake.validateTarget")(function* (
    record: RemoteAdmissionRecord,
  ) {
    const { params, invocation, target } = unpack(record);
    const resolveTarget = targets.get(record.envelope.operation);
    if (!resolveTarget || stable(yield* resolveTarget(params, invocation)) !== stable(target)) {
      return yield* new RemoteAdmission.RemoteAdmissionOutdated({
        changed: "target configuration",
      });
    }
  });
  const dispatchOnce = Effect.fn("RemoteAdmissionIntake.dispatch")(function* (
    record: RemoteAdmissionRecord,
  ) {
    const clientId = record.envelope.identity.clientId;
    yield* assertUnfenced(clientId, record.idempotencyKey);
    const prior = yield* result(record.id);
    if (prior) {
      // A result was recorded but the claim was not closed: finish it, so the row can leave
      // `dispatching`. Closing is idempotent if the live handler is closing it too.
      if (record.status === "dispatching") yield* finishClaim(record);
      return yield* deliver(prior, record.envelope.operation);
    }
    const handler = handlers.get(record.envelope.operation);
    if (!handler) return yield* pending(record);
    const { invocation } = unpack(record);
    if (invocation.client)
      yield* assertUnfenced(invocation.client.sessionId, record.idempotencyKey);
    const commandId = dispatchCommandId(record.id);
    const acquire = withSettings(() =>
      sql.withTransaction(
        Effect.gen(function* () {
          const hasAttempt =
            (yield* presence("jones_remote_admission_attempts")) &&
            (yield* sql`SELECT 1 FROM jones_remote_admission_attempts WHERE child_admission_id=${record.id}`)
              .length > 0;
          if (
            hasAttempt &&
            recovery !== null &&
            !(yield* recovery.guardChildInTransaction(record))
          ) {
            const closed =
              yield* sql`SELECT 1 FROM jones_remote_admission_attempts WHERE child_admission_id=${record.id} AND state IN ('refused','expired')`;
            if (closed.length) {
              yield* sql`UPDATE jones_remote_admissions SET status='denied',reason='Retry evidence changed or the prepared attempt expired.',category='out_of_scope',updated_at=${yield* nowIso}
            WHERE id=${record.id} AND status IN ('passed','approved')`;
              yield* admissions.access.bumpInTransaction(
                "attempt",
                record.id,
                yield* nowIso,
                record.envelope.identity.clientId,
              );
            }
            return { record: (yield* admissions.get(record.id))!, claimed: false };
          }
          const claimed = yield* admissions.claimDispatch({
            id: record.id,
            bindingDigest: record.bindingDigest,
            commandId,
            currentPolicy: record.envelope.receiverPolicy,
            checkCurrentAuthority: (current) =>
              currentAuthority(current).pipe(
                Effect.filterOrFail(
                  ({ currentPolicy }) =>
                    stable(currentPolicy) === stable(current.envelope.receiverPolicy),
                  () =>
                    new RemoteAdmission.RemoteAdmissionOutdated({ changed: "screening settings" }),
                ),
                Effect.mapError((cause) =>
                  isRefusal(cause)
                    ? cause
                    : new RemoteAdmission.RemoteAdmissionPersistenceError({ cause }),
                ),
              ),
          });
          if (hasAttempt) {
            if (claimed.claimed)
              yield* sql`UPDATE jones_remote_admission_attempts SET state='claimed' WHERE child_admission_id=${record.id} AND state='origin_registered'`;
            else if (claimed.record.status === "denied")
              yield* sql`UPDATE jones_remote_admission_attempts SET state='refused',terminal_at=${yield* nowIso}
                WHERE child_admission_id=${record.id} AND state='origin_registered'`;
          }
          return claimed;
        }),
      ),
    ).pipe(
      Effect.catchTags({
        RemoteAdmissionPersistenceError: (error) =>
          Effect.fail(isOrchestratorMcpFailure(error.cause) ? error.cause : error),
      }),
    );
    // Install recovery atomically with claiming. A disconnected caller or a defect can
    // interrupt any step between the durable claim and the terminal transaction.
    const saved = yield* Effect.acquireUseRelease(
      acquire,
      (claim) => runClaim(claim, handler),
      (claim, exit) => {
        if (!claim.claimed || Exit.isSuccess(exit)) return Effect.void;
        return settleInterrupted(claim.record).pipe(
          Effect.asVoid,
          Effect.ensuring(Effect.sync(() => claimedHere.delete(record.id))),
        );
      },
    );
    return yield* deliver(saved, record.envelope.operation);
  });
  // Bound the wait, even for an uninterruptible handler. Only the waiter writes the
  // admission result. Late effects can still be proved by the exact send receipts.
  const boundedSend = (send: ReturnType<Handler>) =>
    Effect.acquireUseRelease(
      send.pipe(Effect.forkIn(serviceScope)),
      (fiber) =>
        Fiber.join(fiber).pipe(
          Effect.timeoutOrElse({
            duration: "1 minute",
            orElse: () => Effect.fail(interruptedFailure("t3_thread_send")),
          }),
        ),
      (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
    );
  const runClaim = Effect.fn("RemoteAdmissionIntake.runClaim")(function* (
    claim: { readonly claimed: boolean; readonly record: RemoteAdmissionRecord },
    handler: Handler,
  ) {
    const { record } = claim;
    if (!claim.claimed) {
      if (record.status === "dispatching" && !claimedHere.has(record.id))
        return yield* settleInterrupted(record);
      return yield* pending(record);
    }
    claimedHere.add(record.id);
    const { params, invocation } = unpack(record);
    const commandId = dispatchCommandId(record.id);
    // The linked answer commits proof of this admission with its orchestration receipt.
    const answerBinding = questionAnswerBinding(record, params, invocation);
    const work = handler(params, invocation).pipe(
      Effect.provideService(LinkedQuestionAnswerCommand, answerBinding),
    );
    const failureCodec = failureCodecs.get(record.envelope.operation);
    const outcome: {
      readonly ok: boolean;
      readonly value: unknown;
      readonly declaredFailure?: true;
    } = yield* (record.envelope.operation === "t3_thread_send" ? boundedSend(work) : work).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchIf(isOrchestratorMcpFailure, (error) =>
        Effect.succeed({ ok: false as const, value: error }),
      ),
      Effect.catchTags({
        RemoteAdmissionDeclaredFailure: (error) =>
          failureCodec === undefined
            ? Effect.fail(intakeError("declared_failure_codec_unavailable"))
            : failureCodec.encode(error.value).pipe(
                Effect.map((value) => ({
                  ok: false as const,
                  value,
                  declaredFailure: true as const,
                })),
              ),
      }),
    );
    const resultRecordedAt = yield* nowIso;
    const unknownLaunchResult = terminalLaunchResult({
      status: "dispatching",
      commandId,
      recordedAt: resultRecordedAt,
      initialMessageRequested:
        typeof params.message === "string" ||
        (Array.isArray(params.attachments) && params.attachments.length > 0),
    });
    const launchResult =
      record.envelope.operation === "t3_thread_launch"
        ? Option.isSome(recoveryEvidence)
          ? // The handler has returned. Keep the tracker held until the terminal write commits.
            yield* recoveryEvidence.value.read(record, { claimClosed: true }).pipe(
              Effect.map((raw) => classifyLaunchEvidence(raw).result),
              Effect.orElseSucceed(() => unknownLaunchResult),
            )
          : unknownLaunchResult
        : null;
    // A non-launch handler failure is conclusive only with no-effect or receipt evidence; any
    // ambiguity stays unknown and is never inferred from the failure alone.
    const dispatchResult =
      launchResult === null
        ? yield* classifyNonLaunchDispatch(sql, record, outcome).pipe(
            Effect.orElseSucceed(() => ({ outcome: outcome.ok ? "success" : "unknown" }) as const),
          )
        : null;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO jones_remote_admission_results (admission_id, result_json) VALUES (${record.id}, ${encodeJson({ ...outcome, ...(launchResult ? { launchResult } : {}) })})`;
        const now = yield* nowIso;
        if (yield* presence("jones_remote_admission_extensions")) {
          yield* sql`INSERT INTO jones_remote_admission_extensions(admission_id,outcome,terminal_at)
          VALUES(${record.id},${launchResult ? (launchResult.outcome === "unknown" ? "unknown" : launchResult.outcome === "created" ? "success" : "failure") : (dispatchResult?.outcome ?? "unknown")},${now})
          ON CONFLICT(admission_id) DO UPDATE SET outcome=excluded.outcome,terminal_at=excluded.terminal_at`;
          if (launchResult?.outcome === "created" && launchResult.threadId) {
            const grants = yield* sql<{
              generation: number;
            }>`SELECT generation FROM jones_remote_admission_grants WHERE admission_id=${record.id}`;
            if (grants[0])
              yield* admissions.access.activateInTransaction({
                admissionId: record.id,
                expectedGeneration: grants[0].generation,
                destinationThreadId: launchResult.threadId,
                now,
              });
          }
          yield* sql`UPDATE jones_remote_admission_attempts SET state=${launchResult?.outcome === "created" ? "completed" : "refused"},terminal_at=${now} WHERE child_admission_id=${record.id} AND state='claimed'`;
          yield* sql`INSERT INTO jones_remote_admission_peer_revisions(session_id,revision) VALUES(${record.envelope.identity.clientId},1)
          ON CONFLICT(session_id) DO UPDATE SET revision=revision+1`;
        }
        yield* admissions.markDispatched({
          id: record.id,
          bindingDigest: record.bindingDigest,
          commandId,
        });
      }),
    );
    claimedHere.delete(record.id);
    return outcome;
  });
  const dispatch = (record: RemoteAdmissionRecord) =>
    Effect.suspend(() => {
      if (entering.has(record.id)) return Effect.fail(pending(record));
      entering.add(record.id);
      return dispatchOnce(record).pipe(
        Effect.ensuring(Effect.sync(() => entering.delete(record.id))),
      );
    });
  // Reconcile abandoned claims from persisted evidence without executing their handlers.
  const recoverDispatching = Effect.fn("RemoteAdmissionIntake.recoverDispatching")(function* () {
    type Cursor = { id: string; created_at: string };
    let cursor: Cursor | undefined;
    for (;;) {
      const after = cursor
        ? sql`AND (created_at, id) > (${cursor.created_at}, ${cursor.id})`
        : sql``;
      const rows = yield* sql<Cursor>`SELECT id, created_at FROM jones_remote_admissions
        WHERE status = 'dispatching' ${after} ORDER BY created_at, id LIMIT ${PRUNE_BATCH_SIZE}`;
      for (const row of rows) {
        if (claimedHere.has(row.id) || entering.has(row.id)) continue;
        yield* Effect.gen(function* () {
          const record = yield* admissions.get(row.id);
          if (record?.status !== "dispatching") return;
          if ((yield* result(row.id)) === null) yield* settleInterrupted(record);
          else yield* finishClaim(record);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Unable to reconcile a remote admission claim.", {
              admissionId: row.id,
              cause,
            }),
          ),
        );
      }
      if (rows.length < PRUNE_BATCH_SIZE) return;
      cursor = rows.at(-1);
      yield* Effect.yieldNow;
    }
  });
  // Settle unresolved non-launch outcomes that stored evidence now proves. Read-only against
  // receipts and the stored result: it never runs a handler, rewrites a result or notifies a peer.
  const reconcileDispatchOutcomes = Effect.fn("RemoteAdmissionIntake.reconcileDispatchOutcomes")(
    function* () {
      if (!(yield* presence("jones_remote_admission_extensions"))) return;
      type Cursor = { id: string; created_at: string };
      let cursor: Cursor | undefined;
      for (;;) {
        const after = cursor
          ? sql`AND (a.created_at, a.id) > (${cursor.created_at}, ${cursor.id})`
          : sql``;
        const rows = yield* sql<Cursor>`SELECT a.id, a.created_at FROM jones_remote_admissions a
          LEFT JOIN jones_remote_admission_extensions e ON e.admission_id = a.id
          JOIN jones_remote_admission_results r ON r.admission_id = a.id
          WHERE a.status = 'dispatched' AND (e.outcome IS NULL OR e.outcome = 'unknown')
            AND json_extract(a.envelope_json, '$.operation') != 't3_thread_launch' ${after}
          ORDER BY a.created_at, a.id LIMIT ${PRUNE_BATCH_SIZE}`;
        for (const row of rows) {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const record = yield* admissions.get(row.id);
                if (!record) return;
                yield* reconcileDispatchOutcome(sql, record, yield* nowIso, (id, now) =>
                  admissions.access.bumpInTransaction("admission", id, now),
                );
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Unable to reconcile a remote admission outcome.", {
                  admissionId: row.id,
                  cause,
                }),
              ),
            );
        }
        if (rows.length < PRUNE_BATCH_SIZE) return;
        cursor = rows.at(-1);
        yield* Effect.yieldNow;
      }
    },
  );
  const pruneFinished = Effect.fn("RemoteAdmissionIntake.pruneFinished")(function* (now: string) {
    const cutoff = DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(now), { days: 30 }));
    const review = yield* presence("jones_remote_admission_extensions");
    const dependencies = yield* presence("jones_thread_result_requests");
    for (;;) {
      const removed = yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            id: string;
            status: string;
            updated_at: string;
            result_json: string | null;
          }>`SELECT a.id,a.status,a.updated_at,r.result_json FROM jones_remote_admissions a
          LEFT JOIN jones_remote_admission_results r ON r.admission_id=a.id
          WHERE a.status IN ('denied','cancelled','dispatched') AND a.updated_at<${cutoff} ORDER BY a.updated_at,a.id`;
          const ids: string[] = [];
          for (const row of rows) {
            if (
              dependencies &&
              (yield* sql`SELECT 1 FROM jones_thread_result_requests request JOIN jones_remote_admissions a
            ON request.origin_environment_id=a.origin_environment_id AND request.operation_id=a.operation_id
            WHERE a.id=${row.id} AND request.state='pending'`).length
            )
              continue;
            if (review) {
              const ext = (yield* sql<{
                outcome: string | null;
                terminal_at: string | null;
              }>`SELECT outcome,terminal_at FROM jones_remote_admission_extensions WHERE admission_id=${row.id}`)[0];
              if (ext?.terminal_at && ext.terminal_at >= cutoff) continue;
              if (
                ext?.outcome === "unknown" &&
                !(yield* sql`SELECT 1 FROM jones_remote_admission_recovered_results
              WHERE admission_id=${row.id} AND json_extract(result_json,'$.outcome') IN ('created','refused','not_created')`)
                  .length
              )
                continue;
              if (
                (yield* sql`SELECT 1 FROM jones_remote_admission_recovered_results WHERE admission_id=${row.id} AND created_at>=${cutoff}`)
                  .length
              )
                continue;
              if (
                (yield* sql`SELECT 1 FROM jones_remote_admission_recovered_notices WHERE admission_id=${row.id} AND state NOT IN ('delivered','suppressed','closed_unknown')`)
                  .length
              )
                continue;
              if (
                (yield* sql`SELECT 1 FROM jones_remote_admission_grants WHERE admission_id=${row.id}`)
                  .length
              )
                continue;
              if (
                (yield* sql`SELECT 1 FROM jones_remote_admission_attempts AS attempt
                  WHERE ((child_admission_id=${row.id} OR predecessor_admission_id=${row.id})
                    AND state IN ('prepared','origin_registered','claimed'))
                  OR (child_admission_id=${row.id} AND observation_key IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM jones_remote_admission_observation_acks ack
                    WHERE ack.session_id=attempt.session_id AND ack.kind='retry'
                      AND ack.observation_key=attempt.observation_key AND ack.admission_id=attempt.child_admission_id))`)
                  .length
              )
                continue;
            }
            if (row.status === "dispatched") {
              const saved = row.result_json ? yield* decodeStoredResult(row.result_json) : null;
              if (
                !saved ||
                (!saved.ok &&
                  saved.launchResult?.outcome !== "refused" &&
                  saved.launchResult?.outcome !== "not_created")
              )
                continue;
              if (saved.launchResult?.outcome === "unknown") continue;
            }
            ids.push(row.id);
            if (ids.length === PRUNE_BATCH_SIZE) break;
          }
          if (!ids.length) return 0;
          yield* questionAnswers.prune(ids);
          yield* sql`DELETE FROM jones_remote_admission_results WHERE admission_id IN ${sql.in(ids)}`;
          yield* sql`DELETE FROM jones_remote_admissions WHERE id IN ${sql.in(ids)}`;
          return ids.length;
        }),
      );
      if (removed < PRUNE_BATCH_SIZE) return;
    }
  });
  const snapshot = Effect.fn("RemoteAdmissionIntake.snapshot")(function* () {
    return {
      eligible: yield* eligible,
      policy: yield* policy(),
      pending: yield* admissions.listPending(),
    };
  }, Effect.mapError(intakeError));
  let reactorStarted = false;
  const drainApproved = Effect.gen(function* () {
    const rows = yield* sql<{
      id: string;
    }>`SELECT id FROM jones_remote_admissions WHERE status IN ('passed','approved') ORDER BY created_at`;
    for (const row of rows) {
      if (entering.has(row.id)) continue;
      const record = yield* admissions.get(row.id);
      if (record) yield* dispatch(record).pipe(Effect.ignore, Effect.forkIn(serviceScope));
    }
  });
  const runInvoke = Effect.fn("RemoteAdmissionIntake.invoke")(function* (
    operation: string,
    params: Params,
    invocation: Invocation,
  ) {
    const handler = handlers.get(operation);
    if (!handler)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The receiving operation is unavailable.",
      });
    if (!invocation.client) return yield* handler(params, invocation);
    const client = invocation.client;
    if (!(yield* senderCanWrite(client)))
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: new RemoteAdmission.RemoteAdmissionSenderUnauthorized({}).message,
      });
    const current = yield* policy();
    // An answer occupies one slot per authenticated caller and destination
    // question. The admission digest binds the answer bytes to that slot.
    const question = linkedQuestion(operation, params, invocation);
    const answerKey =
      question === undefined
        ? undefined
        : stable({
            originEnvironmentId: client.remoteOrigin?.environmentId,
            originThreadId: client.remoteOrigin?.thread?.threadId,
            destinationThreadId: question.threadId,
            requestId: question.requestId,
          });
    const requestedKey =
      answerKey ??
      (typeof params.clientRequestId === "string" ? params.clientRequestId : undefined);
    const keyed = requestedKey !== undefined;
    const key = admissionRequestKey(
      invocation.requestNamespace,
      operation,
      requestedKey ?? NodeCrypto.randomUUID(),
    );
    const delegatedOrigin =
      operation === "t3_thread_launch" ? delegatedPeerOrigin(invocation) : undefined;
    const delegation = params.delegatedFrom;
    const launchRegistration =
      delegatedOrigin !== undefined &&
      typeof params.clientRequestId === "string" &&
      typeof params.projectId === "string" &&
      typeof delegation === "object" &&
      delegation !== null &&
      "environmentId" in delegation &&
      delegation.environmentId === delegatedOrigin.environmentId &&
      "threadId" in delegation &&
      delegation.threadId === delegatedOrigin.threadId
        ? {
            ids: Object.values(
              recoveryNamespaceIdentities(invocation.requestNamespace, params.clientRequestId),
            ).map((id) => CommandId.make(id)),
            projectId: ProjectId.make(params.projectId),
            origin: delegatedOrigin,
          }
        : undefined;
    const checkRegistration =
      launchRegistration === undefined
        ? undefined
        : () =>
            delegatedLaunchFences
              .blocksAdmission(
                launchRegistration.ids,
                launchRegistration.origin,
                launchRegistration.projectId,
              )
              .pipe(
                Effect.flatMap((closed) =>
                  closed
                    ? Effect.fail(
                        new RemoteAdmission.RemoteAdmissionStateConflict({
                          status: "launch-closed",
                        }),
                      )
                    : Effect.void,
                ),
              );
    const selectPrevious = Effect.fn("RemoteAdmissionIntake.selectPrevious")(function* () {
      const rows = yield* sql<{
        id: string;
      }>`SELECT id FROM jones_remote_admissions WHERE client_id = ${client.sessionId} AND idempotency_key = ${key}`;
      return rows[0] ? yield* admissions.get(rows[0].id) : null;
    });
    const previous = keyed ? yield* selectPrevious() : null;
    yield* assertUnfenced(client.sessionId, key);
    const message = operation === "t3_thread_send" || operation === "t3_thread_send_attachments";
    const managed =
      message &&
      typeof params.threadId === "string" &&
      (yield* presence("jones_remote_managed_scopes"))
        ? (yield* sql`SELECT 1 FROM jones_remote_managed_scopes WHERE destination_thread_id=${params.threadId} LIMIT 1`)
            .length > 0
        : false;
    if (!current.enabled && previous === null && !managed && answerKey === undefined)
      return yield* handler(params, invocation);
    const resolveTarget = targets.get(operation);
    if (!resolveTarget) return yield* intakeError("target_unavailable");
    // Stable receiver-owned scope is bound with the exact decoded request.
    // Arrival timestamps vary on retries and are not authorization identity.
    // Retry bytes use the reviewed snapshot; dispatch revalidates current state.
    const reviewedTarget = previous
      ? unpack(previous).target
      : yield* resolveTarget(params, invocation);
    const bound = yield* readBoundLinkedRequestContext(invocation);
    const submit = Effect.fn("RemoteAdmissionIntake.submit")(function* (
      prior: RemoteAdmissionRecord | null,
    ) {
      const oldPayload = prior?.envelope.payload as Record<string, unknown> | undefined;
      const advisory = oldPayload
        ? Object.hasOwn(oldPayload, "advisory")
          ? { advisory: oldPayload.advisory }
          : {}
        : bound
          ? {
              advisory: {
                schemaVersion: "t3.remote-admission-advisory/v1",
                requestContext: bound.context,
              },
            }
          : {};
      const payload = decodeJson(
        stable({
          params,
          invocation: storedScope(prior ? pinOriginTitle(invocation, prior) : invocation),
          target: prior ? unpack(prior).target : reviewedTarget,
          ...advisory,
        }),
      );
      const origin =
        client.linked && client.remoteOrigin?.linkSessionId === client.sessionId
          ? client.remoteOrigin
          : undefined;
      const accessBinding: RemoteAdmissionAccessBinding | undefined =
        origin?.thread && (message || operation === "t3_thread_launch")
          ? {
              receiverEnvironmentId: invocation.environmentId,
              sessionId: client.sessionId,
              originEnvironmentId: origin.environmentId,
              originThreadId: origin.thread.threadId,
              destinationThreadId:
                message && typeof params.threadId === "string" ? params.threadId : null,
              operation: "t3_thread_send",
              runtimeMode:
                typeof params.runtimeMode === "string"
                  ? params.runtimeMode
                  : McpInvocationContext.clientModeCeiling(client).runtimeMode,
              interactionMode:
                typeof params.interactionMode === "string" ? params.interactionMode : "default",
            }
          : undefined;
      return yield* admissions.request({
        ...(accessBinding ? { accessBinding } : {}),
        ...(checkRegistration === undefined ? {} : { checkRegistration }),
        idempotencyKey: key,
        envelope: {
          identity: {
            clientId: client.sessionId,
            linkId: client.linked ? client.sessionId : null,
          },
          operation,
          payload,
          target: {
            projectId: typeof params.projectId === "string" ? params.projectId : null,
            threadId: typeof params.threadId === "string" ? params.threadId : null,
            runtimeMode:
              typeof params.runtimeMode === "string"
                ? params.runtimeMode
                : McpInvocationContext.clientModeCeiling(client).runtimeMode,
            interactionMode:
              typeof params.interactionMode === "string" ? params.interactionMode : "default",
          },
          receiverPolicy: current,
        },
      });
    });
    const record = yield* submit(previous).pipe(
      Effect.catchTags({
        RemoteAdmissionKeyConflict: (error) =>
          keyed && previous === null
            ? selectPrevious().pipe(
                Effect.flatMap((winner) => (winner === null ? Effect.fail(error) : submit(winner))),
              )
            : Effect.fail(error),
      }),
    );
    if (["passed", "approved", "dispatching", "dispatched"].includes(record.status))
      return yield* dispatch(record);
    return yield* pending(record);
  });
  const invoke: RemoteAdmissionIntake["Service"]["invoke"] = ((
    operation: string,
    params: Params,
    invocation: Invocation,
    options?: { readonly allowDeclaredFailure?: true },
  ) =>
    runInvoke(operation, params, invocation).pipe(
      Effect.catchTags({
        RemoteAdmissionStateConflict: (error) =>
          error.status === "launch-closed"
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "request_conflict",
                  message: "The original launch has been closed.",
                }),
              )
            : Effect.fail(error),
        RemoteAdmissionKeyConflict: () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "request_conflict",
              message:
                "The same request key was used with different content. The original request is unchanged; the changed request was not executed.",
            }),
          ),
      }),
      Effect.mapError((error) =>
        isOrchestratorMcpFailure(error) ||
        (options?.allowDeclaredFailure === true && isDeclaredFailure(error))
          ? error
          : new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Remote request admission could not be completed.",
            }),
      ),
    )) as RemoteAdmissionIntake["Service"]["invoke"];
  return RemoteAdmissionIntake.of({
    isLiveClaim: (id) => claimedHere.has(id),
    register: (operation, handler, target, failureCodec) => {
      handlers.set(operation, handler);
      targets.set(operation, target);
      if (failureCodec === undefined) failureCodecs.delete(operation);
      else failureCodecs.set(operation, failureCodec);
    },
    invoke,
    snapshot,
    screeningEnabled: Effect.fn("RemoteAdmissionIntake.screeningEnabled")(function* () {
      return (yield* policy()).enabled;
    }, Effect.mapError(intakeError)),
    attention: Effect.fn("RemoteAdmissionIntake.attention")(() =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM jones_remote_admissions a
        WHERE status = 'held' AND ${ownerRequestPredicate(sql)}`.pipe(
        Effect.map((rows) => ({ count: rows[0]?.count ?? 0 })),
        Effect.mapError(intakeError),
      ),
    ),
    withdraw: Effect.fn("RemoteAdmissionIntake.withdraw")((input, clientId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const before = yield* admissions.get(input.id);
            const record = yield* admissions.withdraw({ ...input, clientId }).pipe(
              Effect.catchTags({
                RemoteAdmissionStateConflict: (error) =>
                  error.status === "dispatching" ||
                  error.status === "dispatched" ||
                  error.status === "denied"
                    ? admissions.get(input.id).pipe(
                        Effect.filterOrFail(
                          (current) => current !== null,
                          () => error,
                        ),
                      )
                    : Effect.fail(error),
              }),
            );
            if (
              record.status === "cancelled" &&
              before?.status !== "cancelled" &&
              (yield* presence("jones_remote_admission_peer_revisions"))
            ) {
              yield* sql`INSERT INTO jones_remote_admission_peer_revisions(session_id,revision) VALUES(${clientId},1)
            ON CONFLICT(session_id) DO UPDATE SET revision=revision+1`;
              yield* admissions.access.invalidate;
            }
            return publicRemoteAdmission(record);
          }),
        )
        .pipe(Effect.mapError(intakeError)),
    ),
    updatePolicy: Effect.fn("RemoteAdmissionIntake.updatePolicy")(function* (input) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const current = yield* policy();
          if (input.expectedRevision !== current.revision)
            return yield* intakeError("policy_changed");
          if (input.enabled && input.modelSelection === null)
            return yield* intakeError("model_required");
          if (input.enabled && input.modelSelection !== null)
            yield* resolveRemoteEvaluationModel(input.modelSelection).pipe(
              Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, providers),
            );
          const next = {
            enabled: input.enabled,
            modelSelection: input.modelSelection,
            revision: NodeCrypto.randomUUID(),
          };
          yield* sql`INSERT INTO jones_remote_admission_policy (singleton, policy_json) VALUES (1, ${encodeJson(next)}) ON CONFLICT(singleton) DO UPDATE SET policy_json = excluded.policy_json`;
        }),
      );
      return yield* snapshot();
    }, Effect.mapError(intakeError)),
    decide: Effect.fn("RemoteAdmissionIntake.decide")(function* (input, owner) {
      if (!isRemoteAdmissionOwner(owner))
        return yield* new RemoteAdmission.RemoteAdmissionForbidden({});
      const committed = yield* withSettings(
        () =>
          sql.withTransaction(
            Effect.gen(function* () {
              const existing = yield* admissions.get(input.id);
              if (!existing) return yield* new RemoteAdmission.RemoteAdmissionNotFound({});
              if (existing.bindingDigest !== input.bindingDigest)
                return yield* new RemoteAdmission.RemoteAdmissionBindingMismatch({});
              if (
                input.decision === "approve" &&
                ["approved", "dispatching", "dispatched"].includes(existing.status)
              )
                return existing;
              if (input.decision === "approve") {
                const authority = yield* currentAuthority(existing).pipe(
                  Effect.catchTags({
                    // This request can never run as shown. Close it, so the owner is not left with
                    // a card that cannot be approved and the sender learns to ask again.
                    RemoteAdmissionOutdated: (outdated) =>
                      admissions
                        .refuse({ ...input, reason: outdated.message })
                        .pipe(Effect.as({ outdated })),
                  }),
                );
                if ("outdated" in authority) return authority;
                if (!authority.authorized)
                  return yield* new RemoteAdmission.RemoteAdmissionPolicyChanged({});
                if (stable(existing.envelope.receiverPolicy) !== stable(authority.currentPolicy))
                  return yield* new RemoteAdmission.RemoteAdmissionPolicyChanged({});
              }
              const decided = yield* admissions.resolve({
                id: input.id,
                bindingDigest: input.bindingDigest,
                decision: input.decision,
                principal: { kind: "human-owner", subject: owner.sessionId },
                ...(input.decision === "approve" && "grant" in input && input.grant
                  ? { durationSeconds: input.grant.durationSeconds }
                  : {}),
              });
              if (yield* presence("jones_remote_admission_peer_revisions")) {
                yield* sql`INSERT INTO jones_remote_admission_peer_revisions(session_id,revision) VALUES(${existing.envelope.identity.clientId},1)
            ON CONFLICT(session_id) DO UPDATE SET revision=revision+1`;
                yield* admissions.access.invalidate;
              }
              return decided;
            }),
          ),
        input.decision === "approve",
      );
      if ("outdated" in committed) return yield* committed.outdated;
      if (committed.status === "approved")
        yield* dispatch(committed).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Remote admission reactor deferred dispatch", { cause }),
          ),
          Effect.forkIn(serviceScope),
        );
      return committed;
    }, Effect.mapError(intakeError)),
    resumeApproved: Effect.fn("RemoteAdmissionIntake.resumeApproved")(function* () {
      // Startup recovery of this receiver's own state, before approved requests resume. Every step
      // catches any cause, so an interrupt inherited from shared work neither keeps the scan from
      // starting nor ends it.
      yield* recoverDispatching().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Unable to close interrupted remote admissions.", { cause }),
        ),
      );
      yield* reconcileDispatchOutcomes().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Unable to reconcile remote admission outcomes.", { cause }),
        ),
      );
      yield* nowIso.pipe(
        Effect.flatMap((now) =>
          presence("jones_remote_admission_extensions").pipe(
            Effect.flatMap((present) => (present ? admissions.retention.prune(now) : Effect.void)),
            Effect.andThen(pruneFinished(now)),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Unable to prune finished remote admissions.", { cause }),
        ),
      );
      if (!reactorStarted) {
        reactorStarted = true;
        yield* drainApproved.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Remote admission reactor scan deferred", { cause }),
          ),
          Effect.repeat(Schedule.spaced("1 second")),
          Effect.forkIn(serviceScope),
        );
      }
    }, Effect.mapError(intakeError)),
  });
});
export const layer = Layer.effect(RemoteAdmissionIntake, make).pipe(
  Layer.provide(CommandReceipts.layer),
);
