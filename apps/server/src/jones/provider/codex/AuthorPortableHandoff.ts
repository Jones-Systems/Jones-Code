import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2HistoricalMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectionStoreV2Shape } from "../../../orchestration-v2/ProjectionStore.ts";
import type { ProviderSessionManagerV2Shape } from "../../../orchestration-v2/ProviderSessionManager.ts";
import { contextBoundaryOrdinal } from "../../../orchestration-v2/contextBoundary.ts";
import { managedHandoffAuthor } from "./ManagedSourceHandoffs.ts";
import { MAX_AUTHORED_SOURCE_ITEMS, sameLocalTurn } from "./SourceHandoffCustody.ts";

type TurnStartContext = Effect.Success<ReturnType<ProjectionStoreV2Shape["getTurnStartContext"]>>;

const currentSourceRun = Effect.fn("CodexManagedSourceHandoffs.currentSourceRun")(function* (
  store: ProjectionStoreV2Shape,
  current: TurnStartContext,
  source: OrchestrationV2Run,
) {
  if (source.rootNodeId === null) return false;
  const laterFresh = current.runs.filter(
    (run) => run.ordinal > source.ordinal && run.freshContext === true,
  );
  if (laterFresh.length > MAX_AUTHORED_SOURCE_ITEMS) return false;
  const { nodes, turnItems } = yield* store.getThreadRecords(
    source.threadId,
    ["nodes", "turnItems"],
    {
      nodeIds: [source.rootNodeId],
      turnItemRunIds: laterFresh.map(({ id }) => id),
      turnItemTypes: ["user_message"],
    },
  );
  const root = nodes[0];
  const turn = latestProviderTurnForAttempt(current.providerTurns, source.activeAttemptId);
  return (
    root?.status === "completed" &&
    root.kind === "root_turn" &&
    root.runId === source.id &&
    root.rootNodeId === source.rootNodeId &&
    root.providerThreadId === source.providerThreadId &&
    turn?.status === "completed" &&
    turn.providerThreadId === source.providerThreadId &&
    turn.nodeId === root.id &&
    (root.providerTurnId === null || root.providerTurnId === turn.id) &&
    contextBoundaryOrdinal({ runs: laterFresh, turnItems }) <= source.ordinal
  );
});

const visibleLocalResponses = Effect.fn("CodexManagedSourceHandoffs.visibleResponses")(function* (
  store: ProjectionStoreV2Shape,
  threadId: OrchestrationV2Run["threadId"],
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
) {
  const pages = yield* store.getTimelinePages(
    threadId,
    messages.map(({ itemId }) => ({ itemId, view: "activity", limit: 1 })),
  );
  return pages.flatMap((page, index) =>
    page.items.flatMap((row) =>
      row.visibility === "local" &&
      row.sourceThreadId === threadId &&
      row.sourceItemId === messages[index]!.itemId &&
      row.item.type === "assistant_message" &&
      row.item.status === "completed" &&
      !row.item.streaming &&
      !row.item.textOmitted &&
      row.item.runId === messages[index]!.runId &&
      row.item.providerThreadId === messages[index]!.providerThreadId &&
      row.item.text === messages[index]!.text
        ? [row.item]
        : [],
    ),
  );
});

/** Keep the outgoing managed producer available until the accepted start can use it. */
export const keepsManagedSourceForPortableHandoff = (
  sessions: ProviderSessionManagerV2Shape,
  session: OrchestrationV2ProviderSession,
) =>
  session.driver === "codex"
    ? sessions.get(session.id, { touchActivity: false }).pipe(
        Effect.map(Option.exists((runtime) => managedHandoffAuthor(runtime) !== undefined)),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);

function acceptedPortableSource(
  projection: TurnStartContext,
  run: OrchestrationV2Run,
  destination: OrchestrationV2ProviderThread,
) {
  const target = projection.providerThreads.find(({ id }) => id === destination.id);
  if (target?.nativeThreadRef !== null || run.freshContext === true) return null;
  const handoff = projection.contextHandoffs.find(
    (candidate) => candidate.id === run.contextHandoffId,
  );
  if (
    handoff?.history === undefined ||
    handoff.history.authoredSummary !== undefined ||
    handoff.delivery !== undefined ||
    handoff.status !== "ready" ||
    handoff.strategy !== "full_thread_summary" ||
    handoff.threadId !== run.threadId ||
    handoff.targetRunId !== run.id ||
    handoff.toProviderThreadId !== destination.id
  )
    return null;
  const transfer = projection.contextTransfers.find(({ id }) => id === handoff.transferId);
  if (
    transfer?.type !== "provider_handoff" ||
    transfer.status !== "consumed" ||
    transfer.resolution?.strategy !== "portable_context" ||
    transfer.resolution.contextHandoffId !== handoff.id ||
    transfer.sourceThreadId !== run.threadId ||
    transfer.sourcePoint.threadId !== run.threadId ||
    transfer.targetThreadId !== run.threadId ||
    transfer.targetRunId !== run.id ||
    transfer.targetProviderInstanceId !== run.providerInstanceId ||
    transfer.sourceProviderInstanceId === run.providerInstanceId
  )
    return null;
  const source = projection.runs.find(({ id }) => id === transfer.sourcePoint.runId);
  if (
    source?.status !== "completed" ||
    source.startedAt === null ||
    source.ordinal !== handoff.coveredRunOrdinals.to ||
    source.providerInstanceId !== transfer.sourceProviderInstanceId
  )
    return null;
  const writer = projection.providerThreads.find(({ id }) => id === source.providerThreadId);
  const attempt = projection.attempts.find(({ id }) => id === source.activeAttemptId);
  const turn = latestProviderTurnForAttempt(projection.providerTurns, attempt?.id);
  const nativeThread = writer?.nativeThreadRef;
  const nativeTurn = turn?.nativeTurnRef;
  if (
    writer === undefined ||
    writer.ownerNodeId !== null ||
    writer.appThreadId !== run.threadId ||
    writer.providerInstanceId !== source.providerInstanceId ||
    writer.providerSessionId === null ||
    writer.runtimeIdentity?.runtimeGeneration === undefined ||
    writer.driver !== "codex" ||
    !handoff.fromProviderThreadIds.includes(writer.id) ||
    nativeThread?.driver !== "codex" ||
    nativeThread.strength !== "strong" ||
    nativeThread.nativeId === null ||
    transfer.sourcePoint.providerThreadRef?.nativeId !== nativeThread.nativeId ||
    attempt?.status !== "completed" ||
    attempt.runId !== source.id ||
    attempt.rootNodeId !== source.rootNodeId ||
    attempt.providerInstanceId !== writer.providerInstanceId ||
    attempt.providerThreadId !== writer.id ||
    attempt.nativeThreadId !== nativeThread.nativeId ||
    turn?.status !== "completed" ||
    turn.providerThreadId !== writer.id ||
    turn.nodeId !== attempt.rootNodeId ||
    turn.promptDropped === true ||
    (attempt.providerSettlement != null &&
      (attempt.providerSettlement.runAttemptId !== attempt.id ||
        attempt.providerSettlement.providerTurnId !== turn.id ||
        attempt.providerSettlement.status !== "completed")) ||
    nativeTurn?.driver !== "codex" ||
    nativeTurn.strength !== "strong" ||
    nativeTurn.nativeId === null ||
    transfer.sourcePoint.providerTurnRef?.nativeId !== nativeTurn.nativeId
  )
    return null;
  return {
    handoff,
    history: handoff.history,
    sourceRun: source,
    source: {
      instanceId: writer.providerInstanceId,
      sessionId: writer.providerSessionId,
      generation: writer.runtimeIdentity.runtimeGeneration,
      threadId: run.threadId,
      providerThreadId: writer.id,
      nativeThreadId: nativeThread.nativeId,
      runId: source.id,
      attemptId: attempt.id,
      rootNodeId: attempt.rootNodeId,
      providerTurnId: turn.id,
      nativeTurnId: nativeTurn.nativeId,
    },
  };
}

/** Optional enrichment of a durable transcript handoff, before admission retires its producer. */
export const authorPortableHandoff = Effect.fn("CodexManagedSourceHandoffs.authorPortable")(
  function* <RevalidationError, PersistError>(input: {
    readonly projection: TurnStartContext;
    readonly run: OrchestrationV2Run;
    readonly destination: OrchestrationV2ProviderThread;
    readonly projectionStore: ProjectionStoreV2Shape;
    readonly sessions: ProviderSessionManagerV2Shape;
    readonly revalidate: Effect.Effect<void, RevalidationError>;
    readonly persist: (
      handoff: OrchestrationV2ContextHandoff,
    ) => Effect.Effect<boolean, PersistError>;
  }) {
    const { projection, run, destination, projectionStore, sessions } = input;
    const accepted = acceptedPortableSource(projection, run, destination);
    if (accepted === null) return null;
    const { handoff, history, source } = accepted;
    const getAuthor = sessions
      .get(source.sessionId, { touchActivity: false })
      .pipe(
        Effect.map(
          Option.flatMap((runtime) => Option.fromNullishOr(managedHandoffAuthor(runtime))),
        ),
      );
    const author = yield* getAuthor;
    if (Option.isNone(author)) return null;
    const revalidate = input.revalidate.pipe(
      Effect.andThen(projectionStore.getTurnStartContext(run.threadId, run.id)),
      Effect.flatMap((current) => {
        const match = acceptedPortableSource(current, run, destination);
        return match?.handoff.id === handoff.id && sameLocalTurn(match.source, source)
          ? currentSourceRun(projectionStore, current, match.sourceRun)
          : Effect.succeed(false);
      }),
      Effect.flatMap((valid) =>
        valid
          ? getAuthor.pipe(Effect.map(Option.exists((current) => current === author.value)))
          : Effect.succeed(false),
      ),
      Effect.orElseSucceed(() => false),
    );
    const visibleCandidates = history.messages.filter(
      (message) =>
        message.threadId === run.threadId &&
        message.runId === source.runId &&
        message.providerThreadId === source.providerThreadId &&
        message.kind === "assistant_message" &&
        message.status === "completed",
    );
    if (visibleCandidates.length === 0 || visibleCandidates.length > MAX_AUTHORED_SOURCE_ITEMS)
      return null;
    const items = yield* visibleLocalResponses(projectionStore, run.threadId, visibleCandidates);
    const nodeIds = items.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId]));
    if (nodeIds.length === 0) return null;
    const { nodes } = yield* projectionStore.getThreadRecords(run.threadId, ["nodes"], { nodeIds });
    const result = yield* author.value(source, { items, nodes }, revalidate);
    if (result === null) return null;
    const summarized = new Set(result.summary.sourceItemIds);
    const verified = yield* visibleLocalResponses(
      projectionStore,
      run.threadId,
      visibleCandidates.filter((message) => summarized.has(message.itemId)),
    );
    if (
      verified.length !== summarized.size ||
      !(yield* revalidate) ||
      !(yield* result.profileCurrent)
    )
      return null;
    const authored = {
      ...handoff,
      history: {
        ...history,
        authoredSummary: {
          ...result.summary,
          sourceRunId: source.runId,
          sourceAttemptId: source.attemptId,
        },
      },
    };
    return (yield* input.persist(authored)) ? authored : null;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
);

/** A committed summary survives retirement and unsent retries, subject to current history. */
export const revalidateAuthoredHandoffs = Effect.fn(
  "CodexManagedSourceHandoffs.revalidateDelivery",
)(function* (
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  store: ProjectionStoreV2Shape,
  run: OrchestrationV2Run,
) {
  if (!handoffs.some((handoff) => handoff.history?.authoredSummary !== undefined)) return handoffs;
  const current = yield* store
    .getTurnStartContext(run.threadId, run.id)
    .pipe(Effect.orElseSucceed(() => null));
  return yield* Effect.forEach(handoffs, (handoff) =>
    Effect.gen(function* () {
      if (handoff.history?.authoredSummary === undefined) return handoff;
      const { authoredSummary, ...history } = handoff.history;
      const source = current?.runs.find(({ id }) => id === authoredSummary.sourceRunId);
      const sourceIds = new Set(authoredSummary.sourceItemIds);
      const matches = history.messages.filter(
        (message) =>
          sourceIds.has(message.itemId) &&
          message.threadId === run.threadId &&
          message.runId === authoredSummary.sourceRunId &&
          message.providerThreadId === source?.providerThreadId,
      );
      if (
        current !== null &&
        source?.status === "completed" &&
        source.activeAttemptId === authoredSummary.sourceAttemptId &&
        sourceIds.size <= MAX_AUTHORED_SOURCE_ITEMS &&
        matches.length === sourceIds.size &&
        (yield* currentSourceRun(store, current, source).pipe(Effect.orElseSucceed(() => false))) &&
        (yield* visibleLocalResponses(store, run.threadId, matches).pipe(
          Effect.map((visible) => visible.length === sourceIds.size),
          Effect.orElseSucceed(() => false),
        ))
      )
        return handoff;
      return { ...handoff, history };
    }),
  );
});
