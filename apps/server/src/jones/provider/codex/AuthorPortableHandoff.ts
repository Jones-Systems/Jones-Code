import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2HistoricalMessage,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  handoffCoverage,
  historicalMessage,
  renderHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import type { ProjectionStoreV2Shape } from "../../../orchestration-v2/ProjectionStore.ts";
import type { ProviderSessionManagerV2Shape } from "../../../orchestration-v2/ProviderSessionManager.ts";
import { contextBoundaryOrdinal } from "../../../orchestration-v2/contextBoundary.ts";
import { managedHandoffAuthor, retainsManagedHandoffSource } from "./ManagedSourceHandoffs.ts";
import {
  MAX_AUTHORED_SOURCE_ITEMS,
  sameLocalTurn,
  type SourceHandoffDispatch,
} from "./SourceHandoffCustody.ts";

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
  writer: OrchestrationV2ProviderThread | undefined,
) => {
  const nativeThreadId = writer?.nativeThreadRef?.nativeId;
  const generation = writer?.runtimeIdentity?.runtimeGeneration;
  const threadId = writer?.appThreadId;
  return session.driver === "codex" &&
    writer?.providerSessionId === session.id &&
    threadId != null &&
    nativeThreadId != null &&
    generation !== undefined
    ? sessions.get(session.id, { touchActivity: false }).pipe(
        Effect.map(
          Option.exists((runtime) =>
            retainsManagedHandoffSource(runtime, {
              threadId,
              providerThreadId: writer.id,
              nativeThreadId,
              generation,
            }),
          ),
        ),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);
};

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
  function* <RevalidationError, StopError, PersistError>(input: {
    readonly projection: TurnStartContext;
    readonly run: OrchestrationV2Run;
    readonly destination: OrchestrationV2ProviderThread;
    readonly projectionStore: ProjectionStoreV2Shape;
    readonly sessions: ProviderSessionManagerV2Shape;
    readonly revalidate: Effect.Effect<void, RevalidationError>;
    readonly assertStartAllowed: Effect.Effect<void, StopError>;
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
    const getCurrentSource = Effect.gen(function* () {
      const current = yield* projectionStore.getTurnStartContext(run.threadId, run.id);
      const target = current.runs.find(({ id }) => id === run.id);
      const attempt = current.attempts.find(({ id }) => id === run.activeAttemptId);
      const targetWriter = current.providerThreads.find(({ id }) => id === destination.id);
      if (
        target?.status !== "starting" ||
        target.activeAttemptId !== run.activeAttemptId ||
        target.providerThreadId !== destination.id ||
        target.providerInstanceId !== run.providerInstanceId ||
        target.userMessageId !== run.userMessageId ||
        attempt?.runId !== run.id ||
        attempt.status !== "pending" ||
        attempt.rootNodeId !== run.rootNodeId ||
        attempt.providerInstanceId !== run.providerInstanceId ||
        attempt.providerThreadId !== destination.id ||
        targetWriter?.appThreadId !== run.threadId ||
        targetWriter.providerSessionId !== destination.providerSessionId ||
        targetWriter.providerInstanceId !== destination.providerInstanceId ||
        targetWriter.driver !== destination.driver ||
        targetWriter.runtimeIdentity?.runtimeGeneration !==
          destination.runtimeIdentity?.runtimeGeneration ||
        !modelSelectionsEqual(target.modelSelection, run.modelSelection) ||
        current.thread.archivedAt !== null ||
        current.thread.deletedAt !== null ||
        current.thread.settledAt !== null
      )
        return null;
      const match = acceptedPortableSource(current, target, destination);
      return match?.handoff.id === handoff.id &&
        match.handoff.transferId === handoff.transferId &&
        sameLocalTurn(match.source, source) &&
        current.providerSessions.some(({ id }) => id === source.sessionId) &&
        (yield* currentSourceRun(projectionStore, current, match.sourceRun))
        ? match
        : null;
    });
    const revalidate = input.revalidate.pipe(
      Effect.andThen(getCurrentSource),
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
    const fence = projectionStore.fenceHandoffDispatch;
    if (fence === undefined) return null;
    const refused = () => new Error("The saved handoff source is no longer current.");
    const dispatch: SourceHandoffDispatch = (itemIds, matches, send) =>
      fence(
        Effect.gen(function* () {
          yield* input.assertStartAllowed;
          const current = yield* getCurrentSource;
          if (current === null) return yield* Effect.fail(refused());
          const selected = new Set(itemIds);
          const messages = current.history.messages.filter(({ itemId }) => selected.has(itemId));
          if (messages.length !== selected.size) return yield* Effect.fail(refused());
          const items = yield* visibleLocalResponses(projectionStore, run.threadId, messages);
          const nodeIds = items.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId]));
          if (nodeIds.length === 0) return yield* Effect.fail(refused());
          const { nodes } = yield* projectionStore.getThreadRecords(run.threadId, ["nodes"], {
            nodeIds,
          });
          if (!matches({ items, nodes })) return yield* Effect.fail(refused());
          return { response: send() };
        }),
      ).pipe(Effect.mapError(refused));
    const result = yield* author.value(source, { items, nodes }, revalidate, dispatch);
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

/** An accepted switch can wait behind a rewind. Check saved rows in the receiving app thread's view. */
export const revalidatePortableHandoffs = Effect.fn(
  "CodexManagedSourceHandoffs.revalidateDelivery",
)(function* (
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  store: ProjectionStoreV2Shape,
  run: OrchestrationV2Run,
) {
  const hasPortableHistory = (handoff: OrchestrationV2ContextHandoff) =>
    handoff.threadId === run.threadId &&
    (handoff.strategy === "full_thread_summary" ||
      handoff.strategy === "delta_since_target_last_seen") &&
    handoff.history !== undefined;
  if (!handoffs.some(hasPortableHistory)) return handoffs;
  const current = yield* store.getTurnStartContext(run.threadId, run.id);
  const localTransfers = new Set(
    current.contextTransfers.flatMap((transfer) =>
      transfer.type === "provider_handoff" &&
      transfer.sourceThreadId === run.threadId &&
      transfer.targetThreadId === run.threadId
        ? [transfer.id]
        : [],
    ),
  );
  const isPortable = (handoff: OrchestrationV2ContextHandoff) =>
    hasPortableHistory(handoff) &&
    (handoff.history?.authoredSummary !== undefined ||
      (handoff.transferId != null && localTransfers.has(handoff.transferId)));
  if (!handoffs.some(isPortable)) return handoffs;
  const freshRuns = current.runs.filter(({ freshContext }) => freshContext === true);
  const { turnItems } =
    freshRuns.length === 0
      ? { turnItems: [] }
      : yield* store.getThreadRecords(run.threadId, ["turnItems"], {
          turnItemRunIds: freshRuns.map(({ id }) => id),
          turnItemTypes: ["user_message"],
        });
  const boundary = contextBoundaryOrdinal({ runs: freshRuns, turnItems });
  const sideChat = current.thread.lineage.sideChat === true;
  const eligibleRuns = new Map(
    current.runs
      .filter(({ status, ordinal }) => status !== "rolled_back" && ordinal >= boundary)
      .map((run) => [run.id, run]),
  );
  const itemIds = [
    ...new Set(
      handoffs
        .filter(isPortable)
        .flatMap(({ history }) => [
          ...history!.messages.map(({ itemId }) => itemId),
          ...(history!.omittedItemIds ?? []),
        ]),
    ),
  ];
  const pages = yield* store.getTimelinePages(
    run.threadId,
    itemIds.map((itemId) => ({ itemId, view: "activity", limit: 1 })),
  );
  const visible = new Map(
    pages.flatMap((page, index) =>
      page.items.flatMap((row) => {
        if (row.sourceItemId !== itemIds[index]) return [];
        if (row.visibility === "local") {
          const itemRun = row.item.runId;
          if (itemRun === null ? boundary !== 0 : !eligibleRuns.has(itemRun)) return [];
        } else if (row.visibility !== "inherited" || boundary !== 0) return [];
        return [[row.sourceItemId, row] as const];
      }),
    ),
  );
  return yield* Effect.forEach(handoffs, (handoff) =>
    Effect.gen(function* () {
      if (!isPortable(handoff) || handoff.history === undefined) return handoff;
      const { authoredSummary, ...history } = handoff.history;
      const messages = history.messages.filter((message) => {
        const row = visible.get(message.itemId);
        // A side chat keeps its parent's rows out of its timeline; they were read at preparation.
        if (row === undefined && sideChat && message.threadId !== run.threadId) return true;
        if (row?.sourceThreadId !== message.threadId) return false;
        if (row.visibility === "inherited") return true;
        const live = historicalMessage(row.item);
        return (
          live !== null &&
          live.runId === message.runId &&
          live.kind === message.kind &&
          live.providerThreadId === message.providerThreadId &&
          live.text === message.text
        );
      });
      const omittedItemIds = (history.omittedItemIds ?? []).filter((id) => visible.has(id));
      const { from, to } = handoff.coveredRunOrdinals;
      const covered = current.runs.filter(
        ({ id, ordinal }) => ordinal >= from && ordinal <= to && eligibleRuns.has(id),
      );
      const changed =
        messages.length !== history.messages.length ||
        omittedItemIds.length !== (history.omittedItemIds?.length ?? 0) ||
        covered.length !== to - from + 1;
      const keptIds = new Set([...messages.map(({ itemId }) => itemId), ...omittedItemIds]);
      const coveredRunOrdinals =
        covered.length === 0
          ? handoff.coveredRunOrdinals
          : {
              from: covered[0]!.ordinal,
              to: covered.at(-1)!.ordinal,
            };
      const coverage = !changed
        ? history.coverage
        : covered.length === 0
          ? "Provider context handoff. No local app runs remain in the saved range."
          : handoffCoverage({
              threadId: run.threadId,
              coveredRunOrdinals,
              items: [...visible.values()]
                .filter(({ sourceItemId }) => keptIds.has(sourceItemId))
                .toSorted((a, b) => a.position - b.position)
                .map(({ item }) => item),
            });
      const source =
        authoredSummary === undefined ? undefined : eligibleRuns.get(authoredSummary.sourceRunId);
      const sourceIds = new Set(authoredSummary?.sourceItemIds ?? []);
      const summarizedMessages = messages.filter(
        ({ itemId, threadId, runId, providerThreadId }) =>
          sourceIds.has(itemId) &&
          threadId === run.threadId &&
          source !== undefined &&
          runId === source.id &&
          providerThreadId === source.providerThreadId,
      );
      const summaryCurrent =
        authoredSummary !== undefined &&
        source?.status === "completed" &&
        source.activeAttemptId === authoredSummary.sourceAttemptId &&
        sourceIds.size <= MAX_AUTHORED_SOURCE_ITEMS &&
        summarizedMessages.length === sourceIds.size &&
        (yield* currentSourceRun(store, current, source).pipe(Effect.orElseSucceed(() => false))) &&
        (yield* visibleLocalResponses(store, run.threadId, summarizedMessages).pipe(
          Effect.map((items) => items.length === sourceIds.size),
          Effect.orElseSucceed(() => false),
        ));
      return {
        ...handoff,
        coveredRunOrdinals,
        summaryText: changed ? renderHistory(messages, coverage) : handoff.summaryText,
        history: {
          ...history,
          messages,
          coverage,
          // Tool items covered by `omittedRuns` are counted there without an ID.
          omittedItems: changed
            ? omittedItemIds.length +
              Math.max(0, history.omittedItems - (history.omittedItemIds?.length ?? 0))
            : history.omittedItems,
          omittedItemIds,
          ...(summaryCurrent ? { authoredSummary } : {}),
        },
      };
    }),
  );
});
