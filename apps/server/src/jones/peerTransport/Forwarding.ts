import * as RemoteFollowUp from "../remoteDelegation/FollowUp.ts";
import { canonicalJson } from "../remoteDelegation/shared.ts";
import type { FollowUpIntent } from "../remoteDelegation/IntentStore.ts";
import { OrchestratorMcpThreadSendResult } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { RuntimeMode } from "@t3tools/contracts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  makeDependencyStore,
  type Dependency,
} from "../threadResultDependencies/DependencyStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as DependencyChanges from "../threadResultDependencies/DependencyChanges.ts";
import {
  EnvironmentId,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  ThreadRequestObservation,
  ThreadId,
  LinkedThreadOriginLink,
} from "@t3tools/contracts";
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
import * as ProjectService from "../../project/ProjectService.ts";
import * as OriginDelivery from "../remoteAdmissionOrigin/OriginDelivery.ts";
import { REMOTE_ADMISSION_OBSERVATION_VERSION } from "@t3tools/contracts/jones/remoteAdmissionReview";
import {
  intent,
  returnBinding,
  type ObservationRow,
} from "../remoteAdmissionOrigin/OriginStore.ts";
import {
  callerKeyNamespace,
  launchCallerKeyNamespace,
  legacyLaunchKeyNamespaces,
  legacyLinkedLaunchKeyNamespace,
} from "../mcp/callerKeyNamespace.ts";

const isRuntimeMode = Schema.is(RuntimeMode);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isLinkedThreadOriginLink = Schema.is(LinkedThreadOriginLink);
const encodeDependencyRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type Scope = McpInvocationContext.McpInvocationScope;
export const make = Effect.gen(function* () {
  const linkedThreads = yield* Effect.serviceOption(LinkedThreads.LinkedThreads);
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const dependencySql = yield* Effect.serviceOption(SqlClient.SqlClient);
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
  const projects = yield* ProjectService.ProjectService;
  // Durable follow-ups keep their intents in the same database the dependency store reads;
  // without one (a fixture with no SQL), follow-ups stay off rather than borrowing another.
  const followUps = Option.isSome(dependencySql)
    ? yield* RemoteFollowUp.make.pipe(
        Effect.provideService(SqlClient.SqlClient, dependencySql.value),
      )
    : undefined;
  const originDelivery = yield* Effect.serviceOption(OriginDelivery.OriginDelivery);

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

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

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
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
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
      args.clientRequestId = yield* scopedRequestId(namespace, args.clientRequestId);
    }
    let followUpTarget:
      | {
          readonly createdAt: string;
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: import("@t3tools/contracts").ProviderInteractionMode;
        }
      | undefined;
    let launchObservation: ObservationRow | undefined;
    let launchGeneration: string | undefined;
    if (
      toolName === "t3_thread_launch" &&
      caller.caller !== undefined &&
      args.delegatedFrom === undefined
    ) {
      const originKey = (key: string) => `origin:${environmentId}:${key}`;
      const launchFingerprint = () =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(encodeDependencyRequest(args)))
          .pipe(Effect.map(Hex.encode), Effect.orDie);
      let legacyLaunch: ObservationRow | undefined;
      if (callerKey !== undefined && Option.isSome(originDelivery)) {
        // A prior intent still owns the launch after a run or link changes.
        const recorded = yield* originDelivery.value.recorded(
          originKey(String(args.clientRequestId)),
        );
        if (recorded !== undefined && intent(recorded).legacyWire) legacyLaunch = recorded;
        let ownsObservation = recorded !== undefined && legacyLaunch === undefined;
        for (const namespace of recorded === undefined ? legacyLaunchKeyNamespaces(scope) : []) {
          const alias = yield* originDelivery.value.recorded(
            originKey(yield* scopedRequestId(namespace, callerKey)),
          );
          if (alias === undefined || returnBinding(alias).originThreadId !== caller.caller.id)
            continue;
          ownsObservation = true;
          break;
        }
        if (ownsObservation)
          return yield* new OrchestratorMcpFailure({
            code: "request_conflict",
            message: OriginDelivery.linkedLaunchIntentRecorded,
          });
      }
      if (typeof args.clientRequestId !== "string")
        args.clientRequestId = yield* scopedRequestId(
          scope.requestNamespace,
          yield* random.uuidV4().pipe(Effect.mapError(unavailable)),
        );
      if (legacyLaunch !== undefined) {
        args.clientRequestId = legacyLaunch.client_request_id;
        if (
          returnBinding(legacyLaunch).originThreadId !== caller.caller.id ||
          intent(legacyLaunch).fingerprint !== (yield* launchFingerprint())
        )
          return yield* new OrchestratorMcpFailure({
            code: "request_conflict",
            message: "The linked launch key belongs to a different request.",
          });
        launchGeneration = legacyLaunch.link_generation;
      } else {
        const key = originKey(String(args.clientRequestId));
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
        if ((observes || rememberLegacy) && Option.isNone(originDelivery))
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Durable linked launch storage is not configured. Nothing was sent.",
          });
        if (!observes && callerKey !== undefined)
          args.clientRequestId = yield* scopedRequestId(
            legacyLinkedLaunchKeyNamespace(scope),
            callerKey,
          );
        if (Option.isSome(originDelivery) && (observes || rememberLegacy)) {
          const records = yield* threads
            .getThreadRecords(caller.caller.id, ["runs"])
            .pipe(Effect.mapError(unavailable));
          const prepared = yield* originDelivery.value.prepare({
            environmentId,
            clientRequestId: String(args.clientRequestId),
            limits,
            fingerprint: yield* launchFingerprint(),
            ...(rememberLegacy ? { legacyWire: true } : {}),
            binding: {
              rootObservationKey: key,
              originThreadId: caller.caller.id,
              returnRouteKey: key,
              waiterGeneration,
              waiterRunId:
                records.runs
                  .filter(ThreadManagement.isActiveRun)
                  .toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id ?? null,
            },
          });
          if (!prepared.transmit)
            return yield* new OrchestratorMcpFailure({
              code: "request_conflict",
              message: OriginDelivery.linkedLaunchIntentRecorded,
            });
          launchGeneration = prepared.link_generation;
          if (observes) launchObservation = prepared;
        }
      }
    }
    let origin: LinkedMessageOrigin | undefined;
    let tracked: Dependency | undefined;
    if (toolName === "t3_thread_send") {
      const observed = yield* peers.call({
        environmentId,
        tool: "t3_thread_read",
        arguments: { threadId: args.threadId, limit: 1, maxCharsPerItem: 1 },
        limits,
        success: OrchestratorMcpThreadReadResult,
      });
      followUpTarget = observed.thread;
      if (typeof args.clientRequestId !== "string")
        args.clientRequestId = yield* scopedRequestId(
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
          tool: "orchestrator_capabilities",
          arguments: {},
          limits,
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
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Follow-ups to a finished delegated child return a new task handle. Use task_status instead of awaitResult.",
          });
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
          args.clientRequestId = yield* scopedRequestId(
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
        tracked = yield* dependencySql.value
          .withTransaction(
            dependencies.prepare({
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
            }),
          )
          .pipe(Effect.mapError((error) => (isMcpFailure(error) ? error : unavailable())));
        if (tracked.state === "released") {
          return yield* new OrchestratorMcpFailure({
            code: "request_conflict",
            message: "This result dependency was released; it cannot be sent again.",
          });
        }
        delete args.awaitResult;
        args.resultRequest = {
          schemaVersion: "t3.thread-result-request/v1",
          operationId: tracked.operationId,
        };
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
    const context = yield* RequestContextSender.contextFor({
      scope,
      caller,
      toolName,
      args,
      readOnly,
    }).pipe(Effect.provideService(ProjectService.ProjectService, projects));
    let followUpIntent: FollowUpIntent | undefined;
    let replayedSend: OrchestratorMcpThreadSendResult | undefined;
    if (
      toolName === "t3_thread_send" &&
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
          ...(scope.registryIssued && callerKey !== undefined
            ? {
                directSend: {
                  requestDigest: yield* sendDigest(args),
                  legacyFollowUpKey: yield* scopedRequestId(scope.requestNamespace, callerKey),
                },
              }
            : {}),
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
    const generation = launchGeneration ?? expectedGeneration;
    const invoke =
      replayedSend !== undefined
        ? Schema.decodeEffect(success as Schema.Decoder<A>)(replayedSend).pipe(
            Effect.mapError(unavailable),
          )
        : followUpIntent === undefined
          ? peers.call({
              environmentId,
              tool: toolName,
              ...(generation === undefined ? {} : { expectedGeneration: generation }),
              arguments: args,
              limits,
              ...(origin === undefined ? {} : { origin }),
              ...(context === undefined ? {} : { context }),
              success: success as Schema.Decoder<A>,
            })
          : followUps!
              .send(followUpIntent, (capture, generation) =>
                peers.call({
                  environmentId,
                  expectedGeneration: generation,
                  tool: "t3_thread_send",
                  arguments: { ...capture.arguments },
                  limits: capture.limits,
                  origin: capture.origin,
                  ...(capture.context === undefined ? {} : { context: capture.context }),
                  success: OrchestratorMcpThreadSendResult,
                }),
              )
              .pipe(
                Effect.flatMap((sent) =>
                  Schema.decodeEffect(success as Schema.Decoder<A>)(sent).pipe(
                    Effect.mapError(unavailable),
                  ),
                ),
              );
    const result = yield* invoke.pipe(
      Effect.tap(() =>
        launchObservation && Option.isSome(originDelivery)
          ? originDelivery.value.release(launchObservation.observation_key)
          : Effect.void,
      ),
      Effect.tapError((error) =>
        !launchObservation || Option.isNone(originDelivery)
          ? Effect.void
          : error.code === "remote_admission_pending"
            ? originDelivery.value.pending(launchObservation.observation_key, "held")
            : ["invalid_request", "capability_denied", "remote_admission_denied"].includes(
                  error.code,
                )
              ? originDelivery.value.release(launchObservation.observation_key)
              : originDelivery.value.pending(launchObservation.observation_key, "sent_unknown"),
      ),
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
      return { ...result, originLink } as A;
    }
    return result;
  }, Effect.scoped);

  return forward;
});
