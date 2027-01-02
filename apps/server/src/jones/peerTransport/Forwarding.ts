import { MAX_THREAD_TOOL_ID_LENGTH } from "@t3tools/contracts/jones/threadToolIds";
import * as LinkedAttachmentSend from "../mcp/LinkedAttachmentSend.ts";
import * as RemoteFollowUp from "../remoteDelegation/FollowUp.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { canonicalJson } from "../remoteDelegation/shared.ts";
import type { FollowUpIntent } from "../remoteDelegation/IntentStore.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ClientLaunchSuccess } from "@t3tools/contracts/jones/clientLaunch";
import type { LinkedSendReceiptInput } from "@t3tools/contracts/jones/linkedSendReceipt";
import { LinkedThreadOriginLink } from "@t3tools/contracts/jones/linkedThreads";
import { REMOTE_ADMISSION_OBSERVATION_VERSION } from "@t3tools/contracts/jones/remoteAdmissionReview";
import { ThreadRequestObservation } from "@t3tools/contracts/jones/threadResultDependency";
import {
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  makeDependencyStore,
  type Dependency,
} from "../threadResultDependencies/DependencyStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as DependencyChanges from "../threadResultDependencies/DependencyChanges.ts";
import * as LinkedThreads from "../linkedThreads/LinkedThreads.ts";
import { actorFromCaller } from "../linkedThreads/authorization.ts";
import * as Option from "effect/Option";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { readCaller, unavailable } from "../../mcp/threadAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import type { LinkedMessageOrigin } from "./LinkedMessageOrigin.ts";
import * as RequestContextSender from "./RequestContextSender.ts";
import * as SendOrigin from "./SendOrigin.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as OriginDelivery from "../remoteAdmissionOrigin/OriginDelivery.ts";
import {
  intent,
  launchRefusalCode,
  returnBinding,
  type ObservationRow,
} from "../remoteAdmissionOrigin/OriginStore.ts";
import {
  callerKeyNamespace,
  launchCallerKeyNamespace,
  forwardedRequestId,
  launchForwardedRequestIds,
  legacyLinkedLaunchKeyNamespace,
} from "../mcp/callerKeyNamespace.ts";

const isRuntimeMode = Schema.is(RuntimeMode);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isLinkedThreadOriginLink = Schema.is(LinkedThreadOriginLink);
const decodeLaunchSuccess = Schema.decodeUnknownEffect(ClientLaunchSuccess);
const encodeDependencyRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/**
 * Parameters the calling side applies to the reply itself. They never cross the link: an older
 * environment there refuses arguments it does not advertise, and answers a linked caller in full.
 */
const CALLER_SIDE_PARAMETERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  t3_project_list: ["includeTrackedFolders", "includeArchived"],
};
type Scope = McpInvocationContext.McpInvocationScope;
export const make = Effect.gen(function* () {
  const linkedThreads = yield* Effect.serviceOption(LinkedThreads.LinkedThreads);
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const dependencySql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sendOrigins = Option.isSome(dependencySql)
    ? yield* SendOrigin.make.pipe(Effect.provideService(SqlClient.SqlClient, dependencySql.value))
    : undefined;
  const dependencyChanges = yield* Effect.serviceOption(DependencyChanges.DependencyChanges);
  const dependencies = Option.isSome(dependencySql)
    ? makeDependencyStore(dependencySql.value, makeJonesTablePresence(dependencySql.value))
    : undefined;
  const publishDependencyChanges = (threadId: ThreadId) =>
    dependencies === undefined || Option.isNone(dependencyChanges)
      ? Effect.void
      : Effect.gen(function* () {
          const sequence = yield* dependencies.sequence;
          yield* dependencyChanges.value.publish({ threadIds: [threadId], sequence });
        }).pipe(Effect.orDie);
  // Request context names the caller's project; a host without projects sends none.
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  // Durable follow-ups keep their intents in the same database the dependency store reads;
  // without one (a fixture with no SQL), follow-ups stay off rather than borrowing another.
  const followUps = Option.isSome(dependencySql)
    ? yield* RemoteFollowUp.make.pipe(
        Effect.provideService(SqlClient.SqlClient, dependencySql.value),
      )
    : undefined;
  const originDelivery = yield* Effect.serviceOption(OriginDelivery.OriginDelivery);
  const launchLanes = yield* KeyedLock.make<string>();
  const attachmentSend = Option.getOrUndefined(
    yield* Effect.serviceOption(LinkedAttachmentSend.LinkedAttachmentSend),
  );

  /**
   * Forward the caller's own limits because the peer sees only the link credential; refuse local authority first.
   * Work originating through a link must not use this environment's own links: the peer would see our session
   * instead of the originating link and could not preserve its fence.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  const lookupSendReceipt = Effect.fn("PeerForwarding.lookupSendReceipt")(function* (
    scope: Scope,
    input: LinkedSendReceiptInput,
  ) {
    const caller = yield* forwardingCaller(scope);
    if (
      scope.client?.linked === true ||
      (scope.thread === undefined) === (scope.client === undefined) ||
      scope.requestNamespace.length === 0 ||
      scope.linkedEnvironments === false ||
      !(yield* links.enabled)
    )
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "This caller cannot read linked send receipts. The original outcome is unknown. Do not resend.",
      });
    if (sendOrigins === undefined || input.environmentId === scope.environmentId)
      return { outcome: "unknown", sent: null } as const;
    return yield* sendOrigins.lookup(caller, input);
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    readOnly: boolean,
    expectedGeneration?: string,
    handoffFingerprintInput?: string,
    recordLinkMetadata?: false,
    questionCursor?: string,
    reuseForSession?: true,
  ) {
    const waiterGeneration =
      scope.thread &&
      dependencies &&
      (yield* dependencies.available.pipe(Effect.mapError(unavailable)))
        ? yield* dependencies
            .waiterGeneration(scope.thread.threadId)
            .pipe(Effect.mapError(unavailable))
        : 0;
    const caller = yield* forwardingCaller(scope);
    const limits = caller.limits;
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    for (const local of CALLER_SIDE_PARAMETERS[toolName] ?? []) delete args[local];
    const validateFresh = Effect.gen(function* () {
      if (isRuntimeMode(args.runtimeMode)) {
        const link = yield* links.get(environmentId).pipe(Effect.mapError(unavailable));
        if (
          Option.isSome(link) &&
          DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now) &&
          link.value.access !== "read-only" &&
          runtimeModeRank(args.runtimeMode) > runtimeModeRank(link.value.access)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "runtime_mode_escalation_denied",
            message: `Linked environment "${link.value.label}" allows ${link.value.access}, not ${args.runtimeMode}.`,
          });
        }
      }
      // A pending upload lives here, so it cannot go with the call.
      if (Array.isArray(args.attachments) && args.attachments.length > 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A launch in a linked environment cannot carry attachments yet.",
        });
    });
    const hasStableClientRequestId = typeof args.clientRequestId === "string";
    const callerKey = hasStableClientRequestId ? String(args.clientRequestId) : undefined;
    // A thread's own key outlives its credential, so a retry after a re-issue carries the
    // same forwarded key. Delegated launches replay their persisted scope's namespace.
    if (typeof args.clientRequestId === "string") {
      const namespace =
        args.delegatedFrom !== undefined
          ? scope.requestNamespace
          : toolName === "t3_thread_launch"
            ? launchCallerKeyNamespace(scope)
            : callerKeyNamespace(scope);
      args.clientRequestId = forwardedRequestId(namespace, args.clientRequestId);
    }
    let followUpTarget:
      | {
          readonly createdAt: string;
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: import("@t3tools/contracts/providerPolicy").ProviderInteractionMode;
        }
      | undefined;
    let launchObservation: ObservationRow | undefined;
    let launchGeneration: string | undefined;
    const delivery = Option.getOrUndefined(originDelivery);
    const isOriginLaunch = toolName === "t3_thread_launch" && args.delegatedFrom === undefined;
    if (isOriginLaunch && caller.caller !== undefined) {
      const originThreadId = caller.caller.id;
      const primaryRequestId =
        typeof args.clientRequestId === "string"
          ? args.clientRequestId
          : forwardedRequestId(
              scope.requestNamespace,
              yield* random.uuidV4().pipe(Effect.mapError(unavailable)),
            );
      args.clientRequestId = primaryRequestId;
      const candidates =
        callerKey === undefined ? [primaryRequestId] : launchForwardedRequestIds(scope, callerKey);
      const originKey = (key: string) => `origin:${environmentId}:${key}`;
      const key = originKey(primaryRequestId);
      const hash = (value: unknown) =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(encodeDependencyRequest(value)))
          .pipe(Effect.map(Hex.encode), Effect.orDie);
      const wireFingerprint = (wireId: string) => hash({ ...args, clientRequestId: wireId });
      const fingerprint = (wireId: string) =>
        handoffFingerprintInput === undefined
          ? wireFingerprint(wireId)
          : hash(["t3.thread-handoff/v1", handoffFingerprintInput, wireId]);
      const conflict = () =>
        new OrchestratorMcpFailure({
          code: "request_conflict",
          message: "The linked launch key belongs to a different request. It was not sent again.",
        });
      const unreadable = () =>
        new OrchestratorMcpFailure({
          code: "request_conflict",
          message:
            "The retained linked launch record is unreadable. Its outcome is unconfirmed. Do not launch a replacement.",
        });
      const replay = Effect.fn("PeerForwarding.replayLaunch")(function* (
        row: ObservationRow,
        candidate: string,
      ) {
        const observation = yield* Effect.try({ try: () => intent(row), catch: unreadable });
        if (
          row.kind !== "launch" ||
          row.observation_key !== originKey(candidate) ||
          row.root_observation_key !== row.observation_key ||
          row.peer_environment_id !== environmentId ||
          !(
            row.client_request_id === candidate ||
            (candidate === primaryRequestId &&
              observation.legacyWire === true &&
              candidates.includes(row.client_request_id))
          )
        )
          return yield* conflict();
        // Rows written before semantic handoff fingerprints can still replay an exact wire match.
        if (
          observation.fingerprint !== (yield* fingerprint(row.client_request_id)) &&
          (handoffFingerprintInput === undefined ||
            observation.fingerprint !== (yield* wireFingerprint(row.client_request_id)))
        )
          return yield* conflict();
        return yield* OriginDelivery.replayLaunch(
          row,
          observation,
          delivery?.isSending(row.observation_key) === true,
        );
      });
      // Reserve handoff keys across destinations so editing the target cannot start a second thread.
      const replayed = yield* launchLanes.withLock(
        handoffFingerprintInput === undefined ? key : primaryRequestId,
        Effect.gen(function* () {
          if (delivery !== undefined) {
            for (const candidate of candidates) {
              const row = yield* delivery.recorded(originKey(candidate));
              if (row === undefined) continue;
              const binding = yield* Effect.try({
                try: () => returnBinding(row),
                catch: unreadable,
              });
              if (binding.originThreadId !== originThreadId) {
                if (candidate === primaryRequestId) return yield* conflict();
                continue; // A historical alias can belong to a different caller.
              }
              if (binding.rootObservationKey !== row.observation_key) return yield* conflict();
              return yield* replay(row, candidate);
            }
            if (
              handoffFingerprintInput !== undefined &&
              (yield* delivery.hasLaunchForCaller(originThreadId, candidates))
            )
              return yield* conflict();
          }
          yield* validateFresh;
          const capabilities = yield* peers.call({
            environmentId,
            tool: "orchestrator_capabilities",
            arguments: {},
            limits,
            success: OrchestratorMcpCapabilitiesResult,
          });
          const observes =
            capabilities.features.remoteAdmissionObservationVersion ===
            REMOTE_ADMISSION_OBSERVATION_VERSION;
          const rememberLegacy = !observes && scope.registryIssued && callerKey !== undefined;
          if (!observes && callerKey !== undefined)
            args.clientRequestId = forwardedRequestId(
              legacyLinkedLaunchKeyNamespace(scope),
              callerKey,
            );
          if (!observes && !rememberLegacy) return;
          if (delivery === undefined)
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Durable linked launch storage is not configured. Nothing was sent.",
            });
          const records = yield* threads
            .getThreadRecords(originThreadId, ["runs"])
            .pipe(Effect.mapError(unavailable));
          const wireId = String(args.clientRequestId);
          const prepared = yield* delivery.prepare({
            environmentId,
            clientRequestId: wireId,
            limits,
            ...(args.notifyOnCompletion === true ? { notifyOnCompletion: true } : {}),
            fingerprint: yield* fingerprint(wireId),
            ...(rememberLegacy ? { legacyWire: true } : {}),
            ...(callerKey === undefined
              ? {}
              : { localKey: { caller, clientRequestId: callerKey } }),
            binding: {
              rootObservationKey: key,
              originThreadId,
              returnRouteKey: key,
              waiterGeneration,
              waiterRunId:
                records.runs
                  .filter(ThreadManagement.isActiveRun)
                  .toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id ?? null,
            },
          });
          if (!prepared.transmit) {
            const binding = yield* Effect.try({
              try: () => returnBinding(prepared),
              catch: unreadable,
            });
            if (binding.originThreadId !== originThreadId || binding.rootObservationKey !== key)
              return yield* conflict();
            return yield* replay(prepared, primaryRequestId);
          }
          launchGeneration = prepared.link_generation;
          launchObservation = prepared;
        }),
      );
      if (replayed !== undefined) return replayed as A;
    } else yield* validateFresh;
    // Launches without a local observation still have to honor an explicit local fence.
    if (
      toolName === "t3_thread_launch" &&
      launchObservation === undefined &&
      callerKey !== undefined &&
      delivery !== undefined
    )
      yield* delivery.assertUnfenced(caller, callerKey);
    let origin: LinkedMessageOrigin | undefined;
    let tracked: Dependency | undefined;
    let sendGeneration = expectedGeneration;
    if (toolName === "t3_thread_send" && callerKey !== undefined) {
      const current = yield* links
        .currentGeneration(environmentId)
        .pipe(Effect.mapError(unavailable));
      if (Option.isNone(current))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
        });
      if (sendGeneration !== undefined && current.value !== sendGeneration)
        return yield* unavailable();
      sendGeneration = current.value;
    }
    const prepareOrigin = Effect.gen(function* () {
      if (toolName !== "t3_thread_send" || callerKey === undefined || sendGeneration === undefined)
        return undefined;
      if (sendOrigins === undefined) return yield* unavailable();
      return yield* sendOrigins.prepare(caller, callerKey, environmentId, sendGeneration, args);
    });
    let commitWait:
      | ((
          binding: Effect.Success<typeof prepareOrigin>,
        ) => Effect.Effect<Dependency, OrchestratorMcpFailure>)
      | undefined;
    const transfersAttachments =
      toolName === "t3_thread_send" && args.forwardedAttachments !== undefined;
    if (transfersAttachments) {
      if (attachmentSend === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Attachment forwarding is unavailable on this environment.",
        });
      yield* attachmentSend.checkCapability(environmentId, limits, sendGeneration);
    }
    if (toolName === "t3_thread_send") {
      const observed = yield* peers.call({
        environmentId,
        ...(sendGeneration === undefined ? {} : { expectedGeneration: sendGeneration }),
        tool: "t3_thread_read",
        arguments: { threadId: args.threadId, limit: 1, maxCharsPerItem: 1 },
        limits,
        success: OrchestratorMcpThreadReadResult,
      });
      followUpTarget = observed.thread;
      if (typeof args.clientRequestId !== "string")
        args.clientRequestId = forwardedRequestId(
          scope.requestNamespace,
          yield* random.uuidV4().pipe(Effect.mapError(unavailable)),
        );
      const policy = observed.remoteMessagePolicy;
      if (
        policy?.schemaVersion !== "t3.linked-message-policy/v1" ||
        policy.authenticatedOrigin !== true ||
        policy.incomingAcceptance !== true
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This linked environment does not support authenticated incoming messages. Update it before sending; reading and Stop remain available.",
        });
      }
      // Older v1 peers cap both the authenticated sender and the admission target at 256.
      // Check before binding the send key or recording a durable wait.
      const peerLimit = Math.min(policy.maxThreadIdLength ?? 256, MAX_THREAD_TOOL_ID_LENGTH);
      if (
        (caller.caller?.id.length ?? 0) > peerLimit ||
        (typeof args.threadId === "string" && args.threadId.length > peerLimit)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `The linked environment supports thread IDs up to ${peerLimit} characters. Update both environments before sending. Nothing was sent.`,
        });
      }
      if (args.resultRequest !== undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Result descriptors are generated by the sending server, not callers.",
        });
      if (args.awaitResult === true) {
        if (
          !dependencies ||
          Option.isNone(dependencySql) ||
          Option.isNone(dependencyChanges) ||
          !scope.thread ||
          !caller.caller ||
          !(yield* dependencies.available.pipe(Effect.mapError(unavailable)))
        )
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Durable result requests require an originating thread and dependency storage.",
          });
        const capabilities = yield* peers.call({
          environmentId,
          ...(sendGeneration === undefined ? {} : { expectedGeneration: sendGeneration }),
          tool: "orchestrator_capabilities",
          arguments: {},
          limits,
          reuseForSession: true,
          success: OrchestratorMcpCapabilitiesResult,
        });
        if (capabilities.features.threadResultRequestVersion !== "t3.thread-result-request/v1")
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "The linked receiver does not support correlated result requests. Nothing was sent.",
          });
        const records = yield* threads
          .getThreadRecords(caller.caller.id, ["runs", "subagents"])
          .pipe(Effect.mapError(unavailable));
        if (
          args.mode !== "steer" &&
          records.subagents.some(
            (task) =>
              task.origin === "app_owned" &&
              task.result !== null &&
              task.remoteChild?.environmentId === environmentId &&
              task.remoteChild.threadId === args.threadId,
          )
        )
          return yield* RemoteFollowUp.invalidResultRequest();
        if (
          records.subagents.some(
            (task) =>
              task.remoteChild?.environmentId === environmentId &&
              task.remoteChild.threadId === args.threadId &&
              task.remoteChild.runId ===
                observed.recentRuns.find(
                  (run) =>
                    run.status === "running" ||
                    run.status === "starting" ||
                    run.status === "queued",
                )?.runId,
          )
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "An app-owned delegated child already tracks its result.",
          });
        if (typeof args.clientRequestId !== "string")
          args.clientRequestId = forwardedRequestId(
            scope.requestNamespace,
            yield* random.uuidV4().pipe(Effect.mapError(unavailable)),
          );
        const dependencyId = `dependency:${args.clientRequestId}`;
        // Register before committing intent, so a concurrent waiter event cannot
        // mistake this live send for a restart gap and fence it. The request scope
        // always clears this marker, including interruption before peers.call.
        yield* Effect.acquireRelease(
          Effect.sync(() => dependencyChanges.value.beginSend(dependencyId)),
          () =>
            Effect.sync(() => dependencyChanges.value.endSend(dependencyId)).pipe(
              Effect.andThen(publishDependencyChanges(caller.caller!.id)),
            ),
        );
        const prepareDependency = dependencies.prepare({
          dependencyId,
          operationId: dependencyId,
          waiterThreadId: caller.caller.id,
          waiterRunId:
            records.runs
              .filter(ThreadManagement.isActiveRun)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id ?? null,
          targetEnvironmentId: environmentId,
          targetThreadId: ThreadId.make(String(args.threadId)),
          targetLabel: observed.thread.title,
          scope: {
            environmentId: scope.environmentId,
            requestNamespace: scope.requestNamespace,
            thread: scope.thread,
          },
          forwardedRequestKey: String(args.clientRequestId),
          waiterGeneration,
          requestDigest: Hex.encode(
            yield* digest
              .digest(Digest.sha256, new TextEncoder().encode(encodeDependencyRequest(args)))
              .pipe(Effect.orDie),
          ),
        });
        // Finalize the wire request for ownership checks without committing a
        // wait. A delegated follow-up may already own this key on another target.
        delete args.awaitResult;
        args.resultRequest = {
          schemaVersion: "t3.thread-result-request/v1",
          operationId: dependencyId,
        };
        commitWait = (binding) =>
          dependencySql.value
            .withTransaction(
              Effect.gen(function* () {
                const dependency = yield* prepareDependency;
                if (dependency.operationId !== dependencyId)
                  return yield* new OrchestratorMcpFailure({
                    code: "request_conflict",
                    message: "This result dependency is bound to a different operation.",
                  });
                if (dependency.state === "released") {
                  return yield* new OrchestratorMcpFailure({
                    code: "request_conflict",
                    message: "This result dependency was released; it cannot be sent again.",
                  });
                }
                if (binding !== undefined && !binding.existing) yield* binding.bind;
                return dependency;
              }),
            )
            .pipe(Effect.mapError((error) => (isMcpFailure(error) ? error : unavailable())));
      }
      origin = {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: scope.environmentId,
        ...(caller.caller === undefined
          ? {}
          : {
              thread: {
                threadId: caller.caller.id,
                title: (caller.caller.title ?? "").slice(0, 512),
              },
            }),
      };
    }
    if (
      toolName === "t3_thread_launch" ||
      toolName === "t3_thread_import" ||
      toolName === "t3_thread_link" ||
      // The receiver authorizes a linked caller's link reads against its bound origin thread.
      toolName === "t3_thread_links" ||
      toolName === "t3_thread_request_observe" ||
      (toolName === "t3_thread_wait" && args.remoteTaskSend !== undefined) ||
      (toolName === "t3_pending_request" && args.action === "respond") ||
      toolName === "t3_delegated_launch_lookup" ||
      toolName === "t3_delegated_launch_cancel" ||
      toolName === "t3_delegated_task_stop"
    )
      origin = {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: scope.environmentId,
        ...(caller.caller === undefined
          ? {}
          : {
              thread: {
                threadId: caller.caller.id,
                title: (caller.caller.title ?? "").slice(0, 512),
              },
            }),
      };
    const context = Option.isNone(projects)
      ? undefined
      : yield* RequestContextSender.contextFor({
          scope,
          caller,
          toolName,
          args,
          readOnly,
        }).pipe(Effect.provideService(ProjectService.ProjectService, projects.value));
    let followUpIntent: FollowUpIntent | undefined;
    let replayedSend: OrchestratorMcpThreadSendResult | undefined;
    const ordinary = yield* prepareOrigin;
    if (
      toolName === "t3_thread_send" &&
      !ordinary?.existing &&
      scope.thread !== undefined &&
      origin?.thread !== undefined &&
      followUpTarget !== undefined
    ) {
      if (followUps === undefined) {
        const { subagents } = yield* threads
          .getThreadRecords(scope.thread.threadId, ["subagents"])
          .pipe(Effect.mapError(unavailable));
        if (
          subagents.some(
            (task) =>
              task.origin === "app_owned" &&
              task.result !== null &&
              task.remoteChild?.environmentId === environmentId &&
              task.remoteChild.threadId === args.threadId,
          )
        )
          return yield* unavailable();
      } else {
        const sendDigest = (request: Record<string, unknown>) =>
          digest
            .digest(Digest.sha256, new TextEncoder().encode(canonicalJson(request)))
            .pipe(Effect.map(Hex.encode), Effect.orDie);
        const prepared = yield* followUps.prepare({
          scope,
          environmentId,
          hasStableClientRequestId,
          ...(ordinary === undefined ? {} : { ordinaryBound: ordinary.recheck }),
          ...(scope.registryIssued && ordinary !== undefined ? { directSend: ordinary } : {}),
          targetModes: followUpTarget,
          targetCreatedAt: followUpTarget.createdAt,
          requestDigest: yield* sendDigest({
            ...args,
            expectedThreadCreatedAt: followUpTarget.createdAt,
          }),
          capture: {
            arguments: args,
            limits,
            origin: { ...origin, thread: origin.thread },
            ...(context === undefined ? {} : { context }),
          },
        });
        if (prepared !== undefined && "replayedSend" in prepared)
          replayedSend = prepared.replayedSend;
        else followUpIntent = prepared;
      }
    }
    if (followUpIntent === undefined && replayedSend === undefined) {
      if (commitWait !== undefined) tracked = yield* commitWait(ordinary);
      else if (ordinary !== undefined && !ordinary.existing) yield* ordinary.bind;
    }
    const generation = launchGeneration ?? sendGeneration;
    const sendToPeer = (
      sendArgs: Record<string, unknown>,
      sendLimits: typeof limits,
      sendOrigin: LinkedMessageOrigin | undefined,
      sendGeneration: string | undefined,
      sendContext: typeof context,
    ) => {
      const call = (boundGeneration?: string) =>
        peers.call({
          environmentId,
          tool: toolName,
          ...(boundGeneration === undefined ? {} : { expectedGeneration: boundGeneration }),
          ...(recordLinkMetadata === false ? { recordLinkMetadata } : {}),
          ...(questionCursor === undefined ? {} : { questionCursor }),
          ...(reuseForSession === undefined ? {} : { reuseForSession }),
          arguments: sendArgs,
          limits: sendLimits,
          ...(sendOrigin === undefined ? {} : { origin: sendOrigin }),
          ...(sendContext === undefined ? {} : { context: sendContext }),
          success: success as Schema.Decoder<A>,
        });
      if (!transfersAttachments || sendOrigin === undefined) return call(sendGeneration);
      return attachmentSend!
        .send(
          scope,
          {
            environmentId,
            limits: sendLimits,
            origin: sendOrigin,
            ...(sendGeneration === undefined ? {} : { expectedGeneration: sendGeneration }),
          },
          sendArgs,
          (boundGeneration) =>
            call(boundGeneration).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult)),
              Effect.mapError((error) => (isMcpFailure(error) ? error : unavailable())),
            ),
        )
        .pipe(
          Effect.flatMap(Schema.decodeEffect(success as Schema.Decoder<A>)),
          Effect.mapError((error) => (isMcpFailure(error) ? error : unavailable())),
        );
    };
    const invoke =
      replayedSend !== undefined
        ? Schema.decodeEffect(success as Schema.Decoder<A>)(replayedSend).pipe(
            Effect.mapError(unavailable),
          )
        : followUpIntent === undefined
          ? sendToPeer(args, limits, origin, generation, context)
          : followUps!
              .send(followUpIntent, (capture, generation) =>
                sendToPeer(
                  { ...capture.arguments },
                  capture.limits,
                  capture.origin,
                  generation,
                  capture.context,
                ).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult)),
                  Effect.mapError((error) => (isMcpFailure(error) ? error : unavailable())),
                ),
              )
              .pipe(
                Effect.flatMap((sent) =>
                  Schema.decodeEffect(success as Schema.Decoder<A>)(sent).pipe(
                    Effect.mapError(unavailable),
                  ),
                ),
              );
    const observation = launchObservation;
    const launchAwareInvoke =
      observation === undefined || delivery === undefined
        ? invoke
        : invoke.pipe(
            Effect.tapError((error) => {
              const code = launchRefusalCode(error);
              return code !== undefined
                ? delivery.complete(observation, {
                    version: 1,
                    kind: "refusal",
                    code,
                    message: error.message,
                    ...(error.remoteAdmission === undefined
                      ? {}
                      : { remoteAdmission: error.remoteAdmission }),
                  })
                : delivery.pending(
                    observation.observation_key,
                    error.remoteAdmission?.status === "held" ? "held" : "sent_unknown",
                    error.remoteAdmission,
                  );
            }),
          );
    const result = yield* launchAwareInvoke.pipe(
      Effect.tap(() =>
        !tracked || !dependencies || Option.isNone(dependencySql)
          ? Effect.void
          : Effect.gen(function* () {
              const observed = yield* peers.call({
                environmentId,
                tool: "t3_thread_request_observe",
                arguments: { operationId: tracked!.operationId, timeoutMs: 0 },
                limits,
                ...(origin ? { origin } : {}),
                success: ThreadRequestObservation,
              });
              yield* dependencySql.value
                .withTransaction(
                  Effect.gen(function* () {
                    yield* dependencies.observe(
                      tracked!.dependencyId,
                      tracked!.generation,
                      observed.observation,
                      observed.request ?? undefined,
                    );
                    if (observed.outcome !== null)
                      yield* dependencies.resolve(
                        tracked!.dependencyId,
                        tracked!.generation,
                        observed.outcome,
                        observed.result ?? "The request ended without an explicit answer.",
                      );
                    tracked = (yield* dependencies.get(tracked!.dependencyId))!;
                  }),
                )
                .pipe(Effect.mapError(unavailable));
            }).pipe(Effect.ignore),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (!tracked || !dependencies || Option.isNone(dependencySql)) return yield* error;
          const definite = !["orchestration_error", "remote_admission_pending"].includes(
            error.code,
          );
          yield* dependencySql.value
            .withTransaction(
              definite
                ? dependencies.resolve(
                    tracked.dependencyId,
                    tracked.generation,
                    "not_sent",
                    "The linked environment refused the send before acceptance.",
                    true,
                  )
                : dependencies.observe(
                    tracked.dependencyId,
                    tracked.generation,
                    error.code === "remote_admission_pending"
                      ? "admission_held"
                      : "delivery_unknown",
                  ),
            )
            .pipe(Effect.mapError(unavailable));
          return yield* new OrchestratorMcpFailure({
            code: error.code,
            message: error.message,
            ...(error.remoteAdmission === undefined
              ? {}
              : { remoteAdmission: error.remoteAdmission }),
            dependency: {
              dependencyId: tracked.dependencyId,
              requestId: tracked.requestId,
              state: definite
                ? "released"
                : error.code === "remote_admission_pending"
                  ? "awaiting"
                  : tracked.state,
            },
          });
        }),
      ),
    );
    if (tracked && result !== null && typeof result === "object") {
      return {
        ...result,
        dependency: {
          dependencyId: tracked.dependencyId,
          requestId: tracked.requestId,
          state: tracked.state,
        },
      } as A;
    }
    let finalResult = result;
    if (
      toolName === "t3_thread_launch" &&
      caller.caller !== undefined &&
      args.delegatedFrom === undefined &&
      Option.isSome(linkedThreads) &&
      result !== null &&
      typeof result === "object" &&
      "threadId" in result &&
      typeof result.threadId === "string"
    ) {
      const peer = yield* links.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none()));
      const reported =
        "originLink" in result && isLinkedThreadOriginLink(result.originLink)
          ? result.originLink
          : undefined;
      const originLink = yield* linkedThreads.value.recordRemoteLaunch({
        from: { environmentId: scope.environmentId, threadId: caller.caller.id },
        to: { environmentId, threadId: ThreadId.make(result.threadId) },
        actor: actorFromCaller(caller),
        ...(reported === undefined ? {} : { reported }),
        title: typeof args.title === "string" ? args.title : null,
        environmentLabel: Option.isSome(peer) ? peer.value.label : null,
      });
      finalResult = { ...result, originLink } as A;
    }
    if (observation !== undefined && delivery !== undefined) {
      const reply = yield* decodeLaunchSuccess(finalResult).pipe(Effect.mapError(unavailable));
      yield* delivery.complete(observation, { version: 1, kind: "success", result: reply });
    }
    return finalResult;
  }, Effect.scoped);

  return { forward, lookupSendReceipt };
});
