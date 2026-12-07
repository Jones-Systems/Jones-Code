import {
  type IngressChannel,
  type IngressProvenance,
  type IngressTrustTier,
  type MessageId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
  isTaintedIngressTrustTier,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { type IngressPrincipal, effectiveIngressProvenance } from "./principal.ts";
import * as Store from "./store.ts";

export class IngressProvenanceError extends Schema.TaggedError<IngressProvenanceError>()(
  "IngressProvenanceError",
  { code: Schema.Literals(["storage_unavailable"]) },
) {
  override get message() {
    return "Ingress provenance could not be recorded or read.";
  }
}

/** Where a run's instruction came from, however many hops ago. */
export interface ResolvedRunLineage {
  readonly rootIngressId: string;
  readonly channel: IngressChannel;
  readonly trustTier: IngressTrustTier;
  readonly originLabel: string;
  /** Present when the root ingress row is kept, which carries a voice excerpt. */
  readonly provenance: IngressProvenance | undefined;
  readonly externalRequestId?: string;
  readonly viaTool: string | null;
}

export interface RecordQueueIngressInput {
  readonly commandId: string;
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly claimed: IngressProvenance | undefined;
  readonly principal: IngressPrincipal;
}

export interface PropagateLineageInput {
  readonly fromRunId: RunId;
  readonly from: ResolvedRunLineage;
  readonly toThreadId: ThreadId;
  readonly toRunId: RunId;
  readonly viaTool: string;
}

export const scheduledTaskSeedKey = (scheduledTaskId: string) =>
  `scheduled-task:${scheduledTaskId}`;

export interface SeedScheduledTaskInput {
  readonly scheduledTaskId: string;
  readonly from: ResolvedRunLineage;
  readonly viaTool: string;
}

export class IngressProvenanceService extends Context.Service<
  IngressProvenanceService,
  {
    /** Records what a queue dispatch carried, capped by who sent it, before the command runs. */
    readonly recordQueueIngress: (
      input: RecordQueueIngressInput,
    ) => Effect.Effect<IngressProvenance, IngressProvenanceError>;
    /** `undefined` means no tainted ingress reached the run: it started clean. */
    readonly lineageForRun: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<ResolvedRunLineage | undefined, IngressProvenanceError>;
    /** The run a thread is on now, or last ran, with where it came from. */
    readonly currentRun: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly runId: RunId; readonly lineage: ResolvedRunLineage | undefined } | undefined,
      IngressProvenanceError
    >;
    /** Where the run behind a pending request came from; `undefined` when it started clean. */
    readonly lineageForRequest: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<ResolvedRunLineage | undefined, IngressProvenanceError>;
    /** Hands a tainted run's root lineage to a run it started or steered. Clean runs write nothing. */
    readonly propagate: (
      input: PropagateLineageInput,
    ) => Effect.Effect<void, IngressProvenanceError>;
    /** Marks work an agent scheduled from a tainted run, so the runs it later makes start tainted. */
    readonly seedScheduledTask: (
      input: SeedScheduledTaskInput,
    ) => Effect.Effect<void, IngressProvenanceError>;
  }
>()("t3/jones/ingressProvenance/IngressProvenanceService") {}

const storageError = () => new IngressProvenanceError({ code: "storage_unavailable" });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStoreV2;
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);
  const nowIso = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  const fromIngress = (row: Store.IngressRow): ResolvedRunLineage => ({
    rootIngressId: row.commandId,
    channel: row.provenance.channel,
    trustTier: row.provenance.trustTier,
    originLabel: row.provenance.originLabel,
    provenance: row.provenance,
    ...(row.provenance.externalRequestId === undefined
      ? {}
      : { externalRequestId: row.provenance.externalRequestId }),
    viaTool: null,
  });

  const recordQueueIngress = Effect.fn("IngressProvenanceService.recordQueueIngress")(
    function* (input: RecordQueueIngressInput) {
      const provenance = effectiveIngressProvenance(input.claimed, input.principal);
      const row = yield* Store.recordIngress({
        commandId: input.commandId,
        messageId: input.messageId,
        threadId: input.threadId,
        principalKind: input.principal.kind,
        provenance,
        recordedAt: yield* nowIso,
      });
      // A replay returns what its first delivery recorded, never a later, stronger claim.
      return row?.provenance ?? provenance;
    },
    withSql,
    Effect.mapError(storageError),
  );

  const lineageForRun = Effect.fn("IngressProvenanceService.lineageForRun")(
    function* (threadId: ThreadId, runId: RunId) {
      const recorded = yield* Store.readRunLineage(runId);
      const root =
        recorded === undefined ? undefined : yield* Store.readIngress(recorded.rootIngressId);
      const inherited =
        recorded === undefined
          ? undefined
          : ({
              rootIngressId: recorded.rootIngressId,
              channel: recorded.channel,
              trustTier: recorded.trustTier,
              originLabel: recorded.originLabel,
              provenance: root?.provenance,
              ...(root?.provenance.externalRequestId === undefined
                ? {}
                : { externalRequestId: root.provenance.externalRequestId }),
              viaTool: recorded.viaTool,
            } satisfies ResolvedRunLineage);
      if (inherited?.externalRequestId !== undefined) return inherited;
      const run = yield* projections.getRun(threadId, runId);
      if (run === undefined) return inherited;
      const byMessage = yield* Store.readIngressByMessage(run.userMessageId);
      if (byMessage?.provenance.externalRequestId !== undefined) return fromIngress(byMessage);
      const messages = yield* projections.getMessagesById(threadId, [run.userMessageId]);
      const scheduledTaskId = messages.get(run.userMessageId)?.scheduledTaskId;
      const seed =
        scheduledTaskId === undefined
          ? undefined
          : yield* Store.readIngress(scheduledTaskSeedKey(scheduledTaskId));
      if (seed?.provenance.externalRequestId !== undefined) return fromIngress(seed);
      if (inherited !== undefined) return inherited;
      if (byMessage !== undefined) return fromIngress(byMessage);
      return seed === undefined ? undefined : fromIngress(seed);
    },
    withSql,
    Effect.mapError(storageError),
  );

  const currentRun = Effect.fn("IngressProvenanceService.currentRun")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* projections.getThreadShell(threadId).pipe(Effect.mapError(storageError));
    const runId = shell?.activeRunId ?? shell?.latestRunId ?? null;
    if (runId === null) return undefined;
    return { runId, lineage: yield* lineageForRun(threadId, runId) };
  });

  const lineageForRequest = Effect.fn("IngressProvenanceService.lineageForRequest")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const context = yield* projections
      .getRuntimeResponseContext(threadId, requestId)
      .pipe(Effect.mapError(storageError));
    const runId = context.item?.runId ?? null;
    return runId === null ? undefined : yield* lineageForRun(threadId, runId);
  });

  const propagate = Effect.fn("IngressProvenanceService.propagate")(
    function* (input: PropagateLineageInput) {
      if (!isTaintedIngressTrustTier(input.from.trustTier)) return;
      yield* Store.recordRunLineage({
        runId: input.toRunId,
        threadId: input.toThreadId,
        rootIngressId: input.from.rootIngressId,
        channel: input.from.channel,
        trustTier: input.from.trustTier,
        originLabel: input.from.originLabel,
        parentRunId: input.fromRunId,
        viaTool: input.viaTool,
        recordedAt: yield* nowIso,
      });
    },
    withSql,
    Effect.mapError(storageError),
  );

  const seedScheduledTask = Effect.fn("IngressProvenanceService.seedScheduledTask")(
    function* (input: SeedScheduledTaskInput) {
      if (!isTaintedIngressTrustTier(input.from.trustTier)) return;
      yield* Store.recordIngress({
        commandId: scheduledTaskSeedKey(input.scheduledTaskId),
        messageId: null,
        threadId: null,
        principalKind: "mcp_agent",
        provenance: {
          channel: input.from.channel,
          trustTier: input.from.trustTier,
          originLabel: input.from.originLabel,
          ...(input.from.externalRequestId === undefined
            ? {}
            : { externalRequestId: input.from.externalRequestId }),
          ...(input.from.provenance?.transcriptExcerpt === undefined
            ? {}
            : { transcriptExcerpt: input.from.provenance.transcriptExcerpt }),
        },
        recordedAt: yield* nowIso,
      });
    },
    withSql,
    Effect.mapError(storageError),
  );

  return IngressProvenanceService.of({
    recordQueueIngress,
    lineageForRun,
    currentRun,
    lineageForRequest,
    propagate,
    seedScheduledTask,
  });
});

export const layer = Layer.effect(IngressProvenanceService, make);
