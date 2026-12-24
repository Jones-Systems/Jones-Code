import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RemoteAdmissionRecord } from "@t3tools/contracts/jones/remoteAdmission";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import type * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import {
  classifyLaunchEvidence,
  launchAttribution,
  recoveryIdentities,
  recoveryNamespaceIdentities,
  type ExpectedLaunchLink,
  type LaunchBirth,
  type LaunchEvidenceInput,
  type LaunchLinkRow,
  type RecoveryPath,
} from "./LaunchRecovery.ts";
import { RecoveryUnavailable, type LaunchEvidenceReadOptions } from "./RecoveryStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

/** A current shell cannot establish its own project identity or attribution. Bind both to the exact
 * creation command's immutable birth event, covered by the accepted receipt sequence. */
const creationBirth = Effect.fn("AdmissionRecovery.creationBirth")(function* (
  sql: SqlClient.SqlClient,
  creation: Receipts.CommandReceiptV2 | null,
  commandId: string,
) {
  if (
    creation?.status !== "accepted" ||
    creation.commandId !== commandId ||
    creation.threadId !== commandId ||
    creation.commandType !== "thread.create"
  )
    return null;
  const rows = yield* sql<{
    sequence: number;
    thread_id: string | null;
    project_id: string | null;
    link_origin_session_id: string | null;
    delegated_from_env: string | null;
    delegated_from_thread: string | null;
    delegated: string | null;
  }>`SELECT sequence,json_extract(payload_json,'$.id') thread_id,
    json_extract(payload_json,'$.projectId') project_id,
    json_extract(payload_json,'$.linkOrigin.sessionId') link_origin_session_id,
    json_extract(payload_json,'$.delegatedFrom.environmentId') delegated_from_env,
    json_extract(payload_json,'$.delegatedFrom.threadId') delegated_from_thread,
    json_type(payload_json,'$.delegatedFrom') delegated FROM orchestration_events
    WHERE command_id=${commandId} AND aggregate_kind='thread' AND stream_id=${commandId}
    AND event_type='thread.created' AND sequence<=${creation.resultSequence} LIMIT 2`;
  const event = rows[0];
  if (rows.length !== 1 || event?.thread_id !== commandId) return null;
  const projectId = text(event.project_id);
  if (projectId === null) return null;
  return {
    sequence: event.sequence,
    threadId: event.thread_id,
    projectId,
    linkOriginSessionId: text(event.link_origin_session_id),
    // A null or absent delegation is not a delegation; any object is, even a malformed one.
    delegatedFrom:
      event.delegated === "object"
        ? {
            environmentId: text(event.delegated_from_env),
            threadId: text(event.delegated_from_thread),
          }
        : null,
  } satisfies LaunchBirth & { sequence: number };
});

/**
 * A combined create-and-prompt launch records its first user message and run in the creation
 * command's own events, so it has no separate `:initial-message` receipt. Exactly one user
 * message and the run it created, within the accepted creation span, prove the prompt.
 */
const creationCarriesPrompt = Effect.fn("AdmissionRecovery.creationCarriesPrompt")(function* (
  sql: SqlClient.SqlClient,
  creation: Receipts.CommandReceiptV2 | null,
  commandId: string,
) {
  if (creation?.status !== "accepted" || creation.commandId !== commandId) return false;
  const rows = yield* sql<{
    event_type: string;
    id: string | null;
    role: string | null;
    user_message_id: string | null;
  }>`SELECT event_type,json_extract(payload_json,'$.id') id,
    json_extract(payload_json,'$.role') role,
    json_extract(payload_json,'$.userMessageId') user_message_id FROM orchestration_events
    WHERE command_id=${commandId} AND aggregate_kind='thread' AND stream_id=${commandId}
    AND event_type IN ('message.updated','run.created') AND sequence<=${creation.resultSequence}
    LIMIT 8`;
  const messages = rows.filter(
    (row) => row.event_type === "message.updated" && row.role === "user",
  );
  const runs = rows.filter((row) => row.event_type === "run.created");
  return (
    messages.length === 1 &&
    runs.length === 1 &&
    text(messages[0]?.id) !== null &&
    runs[0]?.user_message_id === messages[0]?.id
  );
});

const readLaunchLinks = Effect.fn("AdmissionRecovery.launchLinks")(function* (
  sql: SqlClient.SqlClient,
  present: boolean,
  commandId: string,
) {
  if (!present) return [];
  return yield* sql<LaunchLinkRow>`SELECT from_environment_id,from_thread_id,to_environment_id,
    to_thread_id,asserted_by FROM jones_thread_links WHERE launch_command_id=${commandId}
    AND kind='launch' LIMIT 4`;
});

const shellSession = (
  shell: { readonly linkOrigin?: { readonly sessionId: string } | null | undefined } | null,
) => shell?.linkOrigin?.sessionId ?? null;

const claimedDelegation = (value: unknown) => {
  if (value === undefined || value === null) return null;
  const claim = value as { environmentId?: unknown; threadId?: unknown };
  return typeof value === "object" &&
    typeof claim.environmentId === "string" &&
    typeof claim.threadId === "string"
    ? { environmentId: claim.environmentId, threadId: claim.threadId }
    : ("malformed" as const);
};

/** All three stores must be bound to the same receiver SQL client. A failed read defers recovery. */
export function makeLaunchEvidenceReader(
  sql: SqlClient.SqlClient,
  receipts: Receipts.CommandReceiptStoreV2["Service"],
  projections: Projections.ProjectionStoreV2["Service"],
  liveClaim: (admissionId: string) => boolean,
) {
  const presence = makeJonesTablePresence(sql);
  return Effect.fn("AdmissionRecovery.readEvidence")(
    function* (record: RemoteAdmissionRecord, options?: LaunchEvidenceReadOptions) {
      const payload = record.envelope.payload as {
        params: Record<string, unknown>;
        invocation: {
          environmentId: string;
          requestNamespace: string;
          thread?: { threadId: string } | null;
          client?: {
            sessionId?: string;
            linked?: boolean;
            remoteOrigin?: {
              environmentId: string;
              linkSessionId?: string;
              thread?: { threadId: string };
            };
          };
        };
      };
      const key =
        typeof payload.params.clientRequestId === "string" ? payload.params.clientRequestId : "";
      const ids = recoveryIdentities(record.envelope.identity.clientId, key);
      // Retry children are receiver-created, with an exact persisted attempt namespace.
      const attempts = (yield* presence("jones_remote_admission_attempts"))
        ? yield* sql<{
            predecessor_admission_id: string;
            attempt_id: string;
          }>`SELECT predecessor_admission_id,attempt_id FROM jones_remote_admission_attempts WHERE child_admission_id=${record.id}`
        : [];
      const attempt = attempts[0];
      if (attempt) {
        Object.assign(
          ids,
          recoveryNamespaceIdentities(
            `admission-retry:${attempt.predecessor_admission_id}`,
            attempt.attempt_id,
          ),
        );
      }
      const sessionId = record.envelope.identity.clientId;
      const { client, thread } = payload.invocation;
      const bound = client?.remoteOrigin;
      // Mirrors the claim the launch would have recorded: the caller's own thread, else a bound
      // remote origin thread. With neither, no navigation link may exist.
      const from = thread?.threadId
        ? { environmentId: payload.invocation.environmentId, threadId: thread.threadId }
        : client?.linked === true &&
            bound !== undefined &&
            bound.linkSessionId === client.sessionId &&
            bound.thread
          ? { environmentId: bound.environmentId, threadId: bound.thread.threadId }
          : undefined;
      const expectedLink: ExpectedLaunchLink | null =
        from === undefined
          ? null
          : {
              fromEnvironmentId: from.environmentId,
              fromThreadId: from.threadId,
              toEnvironmentId: payload.invocation.environmentId,
              assertedBy:
                client?.linked === true
                  ? `link:${sessionId}`
                  : thread?.threadId
                    ? `thread:${thread.threadId}`
                    : `client:${sessionId}`,
            };
      const delegation = claimedDelegation(payload.params.delegatedFrom);
      const matchesOrigin = (
        claim: { environmentId: string | null; threadId: string | null } | null,
      ) =>
        !bound?.thread ||
        (claim?.environmentId === bound.environmentId && claim.threadId === bound.thread.threadId);
      const linksPresent = yield* presence("jones_thread_links");
      const readPath = Effect.fn("AdmissionRecovery.readPath")(function* (commandId: string) {
        const creation = Option.getOrNull(
          yield* receipts.getByCommandId(CommandId.make(commandId)),
        );
        const message = Option.getOrNull(
          yield* receipts.getByCommandId(CommandId.make(`${commandId}:initial-message`)),
        );
        const shell = yield* projections.getThreadShell(ThreadId.make(commandId));
        const birth = yield* creationBirth(sql, creation, commandId);
        const links = yield* readLaunchLinks(
          sql,
          linksPresent && creation?.status === "accepted",
          commandId,
        );
        return {
          commandId,
          creation,
          creationProjectId: birth?.projectId ?? null,
          message,
          creationCarriesInitialMessage:
            message === null && (yield* creationCarriesPrompt(sql, creation, commandId)),
          shell:
            shell === null
              ? null
              : {
                  id: shell.id,
                  projectId: shell.projectId,
                  deletedAt: shell.deletedAt === null ? null : DateTime.formatIso(shell.deletedAt),
                },
          // A rejected creation writes no birth or link; its command is already session-bound.
          claimMatches:
            creation?.status !== "accepted" ||
            ((delegation === null ||
              (delegation !== "malformed" &&
                matchesOrigin(delegation) &&
                matchesOrigin(birth?.delegatedFrom ?? null))) &&
              launchAttribution({
                sessionId,
                threadId: commandId,
                birth,
                shellLinkOriginSessionId: shellSession(shell),
                claimedDelegation: delegation,
                links,
                expectedLink,
              })),
        } satisfies RecoveryPath;
      });
      // Sequential reads retain the caller's SQL transaction; do not parallelize its connection.
      const hashed = yield* readPath(ids.hashed).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
        Effect.mapError(() => new RecoveryUnavailable({})),
      );
      const legacy = yield* readPath(ids.legacy).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
        Effect.mapError(() => new RecoveryUnavailable({})),
      );
      const live = options?.claimClosed ? false : liveClaim(record.id);
      return {
        keyed: key.length > 0,
        abandonedClaim:
          !live &&
          (record.status === "dispatching" || record.status === "dispatched") &&
          record.commandId !== null,
        // Unlinked ClientLaunch has a separate receipt namespace and ownership checks.
        readsComplete: client?.linked === true || attempt !== undefined,
        liveClaim: live,
        expectedProjectId: record.envelope.target.projectId,
        initialMessageRequested:
          typeof payload.params.message === "string" ||
          (Array.isArray(payload.params.attachments) && payload.params.attachments.length > 0),
        observedAt: DateTime.formatIso(yield* DateTime.now),
        hashed,
        legacy,
      } satisfies LaunchEvidenceInput;
    },
    // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
    Effect.mapError(() => new RecoveryUnavailable({})),
  );
}

/** Policy-off launches have no admission. Positive exact receipts may be observed; absence stays unknown. */
export function makeKeyedLaunchResultReader(
  sql: SqlClient.SqlClient,
  receipts: Receipts.CommandReceiptStoreV2["Service"],
  projections: Projections.ProjectionStoreV2["Service"],
  receiverEnvironmentId: string,
) {
  const presence = makeJonesTablePresence(sql);
  return Effect.fn("AdmissionRecovery.readKeyedResult")(
    function* (sessionId: string, clientRequestId: string) {
      const ids = recoveryIdentities(sessionId, clientRequestId);
      const linksPresent = yield* presence("jones_thread_links");
      const read = Effect.fn("AdmissionRecovery.keyedPath")(function* (commandId: string) {
        const creation = Option.getOrNull(
          yield* receipts.getByCommandId(CommandId.make(commandId)),
        );
        const message = Option.getOrNull(
          yield* receipts.getByCommandId(CommandId.make(`${commandId}:initial-message`)),
        );
        const shell = yield* projections.getThreadShell(ThreadId.make(commandId));
        const birth = yield* creationBirth(sql, creation, commandId);
        const links = yield* readLaunchLinks(
          sql,
          linksPresent && creation?.status === "accepted",
          commandId,
        );
        return {
          commandId,
          creation,
          creationProjectId: birth?.projectId ?? null,
          message,
          creationCarriesInitialMessage:
            message === null && (yield* creationCarriesPrompt(sql, creation, commandId)),
          // The receipt ends at the birth for a plain create. A later sequence may cover
          // prompt events that have since been pruned.
          mayHaveInitialMessage:
            birth !== null &&
            creation?.status === "accepted" &&
            birth.sequence < creation.resultSequence,
          shell:
            shell === null
              ? null
              : {
                  id: shell.id,
                  projectId: shell.projectId,
                  deletedAt: shell.deletedAt === null ? null : DateTime.formatIso(shell.deletedAt),
                },
          // No request payload exists here, so delegation cannot be compared; the session stamp
          // and any retained link still must agree.
          claimMatches:
            creation?.status !== "accepted" ||
            launchAttribution({
              sessionId,
              threadId: commandId,
              birth,
              shellLinkOriginSessionId: shellSession(shell),
              claimedDelegation: undefined,
              links,
              expectedLink: {
                assertedBy: `link:${sessionId}`,
                toEnvironmentId: receiverEnvironmentId,
              },
            }),
        } satisfies RecoveryPath & { mayHaveInitialMessage: boolean };
      });
      const hashed = yield* read(ids.hashed),
        legacy = yield* read(ids.legacy);
      return classifyLaunchEvidence({
        keyed: true,
        abandonedClaim: false,
        readsComplete: true,
        liveClaim: false,
        expectedProjectId: null,
        initialMessageRequested:
          hashed.message !== null ||
          legacy.message !== null ||
          hashed.mayHaveInitialMessage ||
          legacy.mayHaveInitialMessage ||
          hashed.creationCarriesInitialMessage === true ||
          legacy.creationCarriesInitialMessage === true,
        observedAt: DateTime.formatIso(yield* DateTime.now),
        hashed,
        legacy,
      }).result;
    },
    // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
    Effect.mapError(() => new RecoveryUnavailable({})),
  );
}
