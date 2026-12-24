import { CommandId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { recoveryNamespaceIdentities } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import { makeDelegatedLaunchEvidence } from "./LaunchEvidence.ts";
import {
  delegatedPeerOrigin,
  enabledForTaskPeer,
  makeDelegatedLaunchFences,
} from "./LaunchFences.ts";

export const DELEGATED_LAUNCH_LOOKUP_VERSION = "jones.delegated-launch-lookup/v1";

export const LookupDelegatedLaunchTool = Tool.make("t3_delegated_launch_lookup", {
  description: "Inspect receiver evidence for a linked task launch by its exact wire request key.",
  parameters: Schema.Struct({
    wireRequestId: Schema.NonEmptyString,
    projectId: ProjectId,
  }),
  success: Schema.Struct({
    state: Schema.Literals(["created", "known_no_effect", "unknown"]),
    projectId: ProjectId,
    threadId: Schema.NullOr(ThreadId),
    runId: Schema.NullOr(RunId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext,
    SqlClient.SqlClient,
    CommandReceiptStoreV2,
    EventSinkV2,
    ProjectionStoreV2,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, enabledForTaskPeer);

const lookup = Effect.fn("RemoteDelegation.receiverLaunchLookup")(function* ({
  wireRequestId,
  projectId,
}: Tool.Parameters<typeof LookupDelegatedLaunchTool>) {
  const scope = yield* McpInvocationContext;
  const origin = delegatedPeerOrigin(scope);
  if (origin === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A bound linked task origin is required to inspect its launch.",
    });
  const sql = yield* SqlClient.SqlClient;
  const fences = makeDelegatedLaunchFences(sql);
  const read = makeDelegatedLaunchEvidence(
    yield* CommandReceiptStoreV2,
    yield* EventSinkV2,
    yield* ProjectionStoreV2,
  );
  const ids = Object.values(recoveryNamespaceIdentities(scope.requestNamespace, wireRequestId));
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const paths = yield* Effect.forEach(
          ids.map((id) => CommandId.make(id)),
          (id) =>
            Effect.gen(function* () {
              const evidence = yield* read(id, origin, projectId);
              return {
                evidence,
                closed:
                  evidence.state === "refused" ||
                  (evidence.state === "absent" &&
                    (yield* fences.hasCreationFence(id, origin, projectId))),
              };
            }),
        );
        const unknown = { state: "unknown", projectId, threadId: null, runId: null } as const;
        const created = paths.filter(({ evidence }) => evidence.threadId !== undefined);
        if (created.length > 1) return unknown;
        const evidence = created[0]?.evidence;
        if (evidence?.threadId !== undefined) {
          return {
            // An unreadable alternate identity can still hide a conflicting match.
            state: paths.some((path) => path.evidence.state === "unknown") ? "unknown" : "created",
            projectId,
            threadId: evidence.threadId,
            runId: evidence.state === "started" ? evidence.runId : null,
          } as const;
        }
        // Plain absence could race an in-flight launch and proves no closure.
        return paths.every((path) => path.closed)
          ? ({ ...unknown, state: "known_no_effect" } as const)
          : unknown;
      }),
    )
    .pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The receiver could not read the original linked launch evidence.",
          }),
      ),
    );
});

export const lookupDelegatedLaunchHandler = Access.reads(lookup);
