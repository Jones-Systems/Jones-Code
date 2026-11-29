import { CommandId, OrchestratorMcpFailure, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { RemoteAdmissionIntake } from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { recoveryNamespaceIdentities } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import { makeDelegatedLaunchEvidence, type DelegatedLaunchOrigin } from "./LaunchEvidence.ts";
import { makeDelegatedLaunchFences } from "./LaunchFences.ts";

export const DELEGATED_LAUNCH_CANCELLATION_VERSION = "jones.delegated-launch-cancellation/v1";

export const enabledForTaskPeer = () => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    scope?.client?.linked === true &&
    scope.thread === undefined &&
    scope.client.access !== "read-only"
  );
};

export const CancelDelegatedLaunchTool = Tool.make("t3_delegated_launch_cancel", {
  description:
    "Reconcile or close an original linked task launch using its exact receiver evidence.",
  parameters: Schema.Struct({
    clientRequestId: Schema.NonEmptyString,
    projectId: ProjectId,
  }),
  success: Schema.Union([
    Schema.Struct({
      state: Schema.Literal("started"),
      projectId: ProjectId,
      threadId: ThreadId,
      runId: RunId,
    }),
    Schema.Struct({ state: Schema.Literal("closed"), projectId: ProjectId }),
    Schema.Struct({ state: Schema.Literal("unknown"), projectId: ProjectId }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext,
    SqlClient.SqlClient,
    CommandReceiptStoreV2,
    EventSinkV2,
    ProjectionStoreV2,
    RemoteAdmissionIntake,
    ThreadManagementService,
  ],
})
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, enabledForTaskPeer);

export const delegatedPeerOrigin = (scope: McpInvocationScope) => {
  const { client } = scope;
  const origin = client?.remoteOrigin;
  return client?.linked === true &&
    client.access !== "read-only" &&
    origin?.linkSessionId === client.sessionId &&
    origin.thread !== undefined &&
    origin.environmentId !== scope.environmentId &&
    scope.requestNamespace === `client:${client.sessionId}`
    ? {
        sessionId: client.sessionId,
        environmentId: origin.environmentId,
        threadId: origin.thread.threadId,
      }
    : undefined;
};

export const reconcileDelegatedLaunchCancellation = Effect.fn(
  "RemoteDelegation.reconcileLaunchCancellation",
)(function* (ids: ReadonlyArray<CommandId>, origin: DelegatedLaunchOrigin, projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const read = makeDelegatedLaunchEvidence(
    yield* CommandReceiptStoreV2,
    yield* EventSinkV2,
    yield* ProjectionStoreV2,
  );
  const fences = makeDelegatedLaunchFences(sql);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const paths = yield* Effect.forEach(ids, (id) =>
        read(id, origin, projectId).pipe(Effect.map((evidence) => ({ id, evidence }))),
      );
      if (paths.some(({ evidence }) => evidence.state === "unknown"))
        return { state: "unknown", projectId } as const;
      const created = paths.filter(
        ({ evidence }) => evidence.state === "started" || evidence.state === "shell",
      );
      if (created.length > 1) return { state: "unknown", projectId } as const;
      for (const { id, evidence } of paths) {
        if (evidence.state === "absent") yield* fences.close(id, origin, projectId);
        if (evidence.state === "shell" && !evidence.messageRefused)
          yield* fences.close(initialMessageCommandId(id), origin, projectId);
      }
      const accepted = created[0]?.evidence;
      return accepted?.state === "started"
        ? ({ ...accepted, projectId } as const)
        : ({ state: "closed", projectId } as const);
    }),
  );
});

const withdrawClosedAdmission = Effect.fn("RemoteDelegation.withdrawClosedAdmission")(function* (
  origin: DelegatedLaunchOrigin,
  clientRequestId: string,
  projectId: ProjectId,
) {
  const intake = yield* RemoteAdmissionIntake;
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* makeJonesTablePresence(sql)("jones_remote_admissions"))) return;
  const rows = yield* sql<{ id: string; binding_digest: string }>`
    SELECT id,binding_digest FROM jones_remote_admissions
    WHERE client_id=${origin.sessionId} AND status IN ('evaluating','held','passed','approved')
      AND json_extract(envelope_json,'$.operation')='t3_thread_launch'
      AND json_extract(envelope_json,'$.payload.params.clientRequestId')=${clientRequestId}
      AND json_extract(envelope_json,'$.payload.params.delegatedFrom.environmentId')=${origin.environmentId}
      AND json_extract(envelope_json,'$.payload.params.delegatedFrom.threadId')=${origin.threadId}
      AND json_extract(envelope_json,'$.target.projectId')=${projectId}`;
  yield* Effect.forEach(
    rows,
    (row) => intake.withdraw({ id: row.id, bindingDigest: row.binding_digest }, origin.sessionId),
    { discard: true },
  );
});

export const cancelDelegatedLaunch = Effect.fn("RemoteDelegation.cancelLaunch")(function* (
  input: Tool.Parameters<typeof CancelDelegatedLaunchTool>,
) {
  const scope = yield* McpInvocationContext;
  const origin = delegatedPeerOrigin(scope);
  if (origin === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A linked task origin is required to cancel its launch.",
    });
  const { hashed, legacy } = recoveryNamespaceIdentities(
    scope.requestNamespace,
    input.clientRequestId,
  );
  return yield* reconcileDelegatedLaunchCancellation(
    [CommandId.make(hashed), CommandId.make(legacy)],
    origin,
    input.projectId,
  ).pipe(
    Effect.tap((result) =>
      result.state !== "closed"
        ? Effect.void
        : withdrawClosedAdmission(origin, input.clientRequestId, input.projectId).pipe(
            Effect.catch(() =>
              Effect.logWarning("The closed linked launch could not withdraw its admission."),
            ),
          ),
    ),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The original linked task launch could not be reconciled.",
        }),
    ),
  );
});

export const toolkit = Toolkit.make(CancelDelegatedLaunchTool);
export const handlers = Access.toLayer(toolkit, {
  t3_delegated_launch_cancel: Access.writes(cancelDelegatedLaunch, { linkedCallers: "allowed" }),
});
