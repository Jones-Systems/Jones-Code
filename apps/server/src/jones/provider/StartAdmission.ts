import {
  CurrentEntry,
  UnappliedThreadLoad,
} from "@t3tools/provider-core/server/jones/StartAdmission";
import {
  ProviderAdapterTurnStartError,
  resumeTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTurnId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type {
  OrchestrationV2Run,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderAdapterError,
  ProviderAdapterEvent,
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { GoalContinuityContext } from "@t3tools/provider-core/server/jones/GoalContinuityContext";
import type { NativeProviderExecutionGuard } from "@t3tools/provider-core/server/jones/runtimeTypes";
import type { RecordedStoredLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import { CurrentEffectClaim } from "../workspaceLifecycle/ActiveEffectClaim.ts";

export {
  UnappliedThreadLoad as UnappliedEnsureThread,
  CurrentPromptStop,
  CurrentRevalidation,
} from "@t3tools/provider-core/server/jones/StartAdmission";

// Only the exact pre-dispatch refusal frees a retained load. A source that
// still exists must not be reported missing to trigger conversation recovery.
export function isUnappliedLoad(
  cause: ProviderAdapterError,
  threadId: ThreadId,
  forkSource: OrchestrationV2ProviderThread | undefined,
) {
  if (
    cause._tag !== "ProviderAdapterEnsureThreadError" &&
    cause._tag !== "ProviderAdapterForkThreadError"
  )
    return false;
  const proof = cause.cause;
  if (!(proof instanceof UnappliedThreadLoad) || proof.threadId !== threadId) return false;
  return cause._tag === "ProviderAdapterEnsureThreadError"
    ? forkSource === undefined &&
        cause.threadId === threadId &&
        (cause.driver === "codex" || cause.driver === "opencode") &&
        proof.operation === "ensure"
    : cause.driver === "opencode" &&
        cause.providerThreadId === forkSource?.id &&
        proof.operation === "fork";
}

// A running publication leaves its start claim live. The synchronous gate is scoped
// to one start in one event sink, including any in-flight SDK reopen in that start.
export interface ClaudeStart {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly claim?: { readonly id: string; readonly lost: () => boolean };
  turnId?: ProviderTurnId;
  stopped: boolean;
  writingStop?: Deferred.Deferred<void>;
}

export const CurrentClaudeStart = Context.Reference<ClaudeStart | undefined>(
  "jones/provider/CurrentClaudeStart",
  { defaultValue: () => undefined },
);

export const claudeStartCancelled = (start: ClaudeStart | undefined) =>
  start?.stopped === true || start?.claim?.lost() === true;

// A resumed query can publish a new generation during start. If Stop wins,
// ingestion may never adopt the running-thread update. Capture only the
// binding published by this start, never a later projection's generation.
export const CurrentStartThread = Context.Reference<
  Ref.Ref<OrchestrationV2ProviderThread> | undefined
>("jones/provider/CurrentStartThread", { defaultValue: () => undefined });

export const captureClaudeBinding = Effect.fnUntraced(function* (
  bound: OrchestrationV2ProviderThread,
) {
  if (bound.driver !== "claudeAgent") return;
  const current = yield* CurrentStartThread;
  if (current === undefined) return;
  yield* Ref.update(current, (previous) =>
    previous.id === bound.id &&
    previous.appThreadId === bound.appThreadId &&
    previous.providerSessionId === bound.providerSessionId &&
    previous.providerInstanceId === bound.providerInstanceId &&
    previous.nativeThreadRef?.nativeId === bound.nativeThreadRef?.nativeId
      ? bound
      : previous,
  );
});

// A writer can yield between SQLite COMMIT and publication. Fence matching
// attempts before COMMIT, and release the fence on either publication or rollback.
export const ClaudeStopWrites = Context.Reference<Array<(committed: boolean) => void> | undefined>(
  "jones/provider/ClaudeStopWrites",
  { defaultValue: () => undefined },
);

// Only a synchronous refusal before entry permits another try. If the Stop
// rolled back, repeat admission and Auto checks after the wait.
export const atClaudeEntry = Effect.fnUntraced(function* <A, E, E2>(
  start: ClaudeStart | undefined,
  refresh: Effect.Effect<void, E2>,
  enter: (allowed: () => boolean) => Effect.Effect<A, E>,
) {
  let blocked: Deferred.Deferred<void> | undefined;
  const action = enter(() => {
    if (claudeStartCancelled(start)) return false;
    blocked = start?.writingStop;
    return blocked === undefined;
  });
  while (true) {
    const result = yield* Effect.result(action);
    if (result._tag === "Success") return result.success;
    if (!blocked) return yield* Effect.fail(result.failure);
    yield* Deferred.await(blocked);
    if (claudeStartCancelled(start)) return yield* Effect.fail(result.failure);
    blocked = undefined;
    yield* refresh;
  }
});

export const makeClaudeStarts = () => {
  const pending = new Set<ClaudeStart>();
  return {
    during: <A, E, R>(
      attempt: Pick<ClaudeStart, "threadId" | "runId" | "attemptId" | "claim">,
      effect: Effect.Effect<A, E, R>,
    ) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const start: ClaudeStart = { ...attempt, stopped: false };
          pending.add(start);
          return start;
        }),
        (start) => Effect.provideService(effect, CurrentClaudeStart, start),
        (start) =>
          Effect.sync(() => {
            pending.delete(start);
          }),
      ),
    stage: Effect.fnUntraced(function* (
      events: ReadonlyArray<RecordedStoredLifecycleEvent>,
      cancelled: ReadonlyArray<string>,
    ) {
      const matched: ClaudeStart[] = [];
      for (const start of pending) {
        if (
          (start.claim && cancelled.includes(start.claim.id)) ||
          events.some(
            ({ event }) =>
              event.threadId === start.threadId &&
              ((event.type === "run.updated" &&
                event.payload.id === start.runId &&
                (event.payload.activeAttemptId !== start.attemptId ||
                  event.payload.status === "interrupted")) ||
                (event.type === "turn-item.updated" &&
                  event.payload.type === "run_interrupt_request" &&
                  event.payload.status !== "cancelled" &&
                  event.payload.runId === start.runId &&
                  start.turnId !== undefined &&
                  event.payload.providerTurnId === start.turnId)),
          )
        )
          matched.push(start);
      }
      if (!matched.length) return;
      const writes = yield* ClaudeStopWrites;
      if (!writes) return yield* Effect.die("Missing Claude start transaction");
      const fence = Deferred.makeUnsafe<void>();
      for (const start of matched) start.writingStop = fence;
      writes.push((committed) => {
        for (const start of matched) {
          if (committed) start.stopped = true;
          if (start.writingStop === fence) delete start.writingStop;
        }
        Deferred.doneUnsafe(fence, Effect.void);
      });
    }),
  };
};

export const withProviderStart =
  (
    starts: ReturnType<typeof makeClaudeStarts> | undefined,
    run: Pick<OrchestrationV2Run, "id" | "threadId">,
    attemptId: RunAttemptId,
    refused: () => ProviderAdapterError,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    if (!starts?.during) return effect;
    return Effect.flatMap(Effect.serviceOption(CurrentEffectClaim), (current) => {
      const claim = Option.isSome(current) ? current.value.cancellation : undefined;
      return starts.during(
        { threadId: run.threadId, runId: run.id, attemptId, ...(claim && { claim }) },
        Effect.gen(function* () {
          const start = yield* CurrentClaudeStart;
          return yield* Effect.provideService(effect, CurrentEntry, (checks, turnId) => {
            if (start && turnId !== undefined) start.turnId = turnId;
            return checks.pipe(
              Effect.andThen(
                atClaudeEntry(start, checks, (allowed) =>
                  Effect.suspend(() => (allowed() ? Effect.void : Effect.fail(refused()))),
                ),
              ),
            );
          });
        }),
      );
    });
  };

// This local fact belongs to the exact attempt even if its producer retires
// before publication. Both guarded writes still require the current run.
export function unofferedClaudePrompt(
  terminal: Extract<ProviderAdapterEvent, { type: "turn.terminal" }>,
) {
  return terminal.status === "interrupted" &&
    terminal.driver === "claudeAgent" &&
    terminal.evidenceKind === "local_failure" &&
    terminal.promptNeverOffered &&
    terminal.promptDropped
    ? { unofferedClaudeTurnId: terminal.providerTurnId }
    : {};
}

const isStartError = Schema.is(ProviderAdapterTurnStartError);

// A published turn cannot be detached from the event log. End only this
// attempt's proven unsent prompt, without claiming a native settlement.
export const refusedClaudePrompt = Effect.fnUntraced(function* (
  error: unknown,
  run: OrchestrationV2Run,
  turn: OrchestrationV2ProviderTurn | null,
) {
  if (
    turn?.status !== "running" ||
    turn.runAttemptId !== run.activeAttemptId ||
    turn.nodeId !== run.rootNodeId ||
    !isStartError(error) ||
    error.driver !== "claudeAgent" ||
    !error.refusedBeforePrompt ||
    error.threadId !== run.threadId ||
    error.runId !== run.id ||
    error.providerThreadId !== turn.providerThreadId
  )
    return {};
  const completedAt = yield* DateTime.now;
  return {
    completedAt,
    abandonedProviderTurn: {
      ...turn,
      completedAt,
      status: "failed" as const,
      promptDropped: true as const,
    },
  };
});

// Issued only by the manager's original lifecycle reservation while publishing
// its actual native result. It permits one exact predecessor-bound successor.
export const CurrentBindingPublication = Context.Reference<
  | {
      readonly previousGeneration: string | null;
      readonly binding: ProviderRuntimeBinding;
    }
  | undefined
>("jones/provider/CurrentBindingPublication", { defaultValue: () => undefined });

// A same-thread restart commits the new session ID before it interrupts the old writer.
// Only the interrupt for that exact turn may observe the projected replacement.
export const CurrentRestartInterrupt = Context.Reference<
  | {
      readonly binding: ProviderRuntimeBinding;
      readonly providerTurnId: ProviderTurnId;
      readonly replacementProviderSessionId: ProviderRuntimeBinding["providerSessionId"];
    }
  | undefined
>("jones/provider/CurrentRestartInterrupt", { defaultValue: () => undefined });

// Scoped to the turn-start owner's explicit fresh load after native handoff recovery.
export const CurrentHandoffReplacement = Context.Reference<
  | {
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly providerThreadId: ProviderRuntimeBinding["providerThreadId"];
      readonly previousNativeId: string;
      readonly expectedStatus: "starting" | "running";
    }
  | undefined
>("jones/provider/CurrentHandoffReplacement", { defaultValue: () => undefined });

// Only the provider owning an acknowledged turn may continue it after the start claim settles.
export const CurrentStartedTurnContinuation = Context.Reference<
  | {
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly binding: ProviderRuntimeBinding;
    }
  | undefined
>("jones/provider/CurrentStartedTurnContinuation", { defaultValue: () => undefined });

export interface CapturedStartAdmission {
  readonly revalidate: Effect.Effect<void, ProviderAdapterError>;
  readonly revalidateCheckout?: (
    cwd: string | null | undefined,
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly nativeCreationGuard?: NativeProviderExecutionGuard;
  // Only durable original-prefix/no-effect evidence may authorize resending input.
  readonly classifyResume: Effect.Effect<"unsent" | "native_resume" | "held", ProviderAdapterError>;
}

// The durable command owner supplies this port. There is deliberately no permissive layer.
export class StartAdmission extends Context.Service<
  StartAdmission,
  {
    readonly capture: (input: {
      readonly threadId: ThreadId;
      readonly run: OrchestrationV2Run;
      readonly attemptId: RunAttemptId;
      readonly providerThread: OrchestrationV2ProviderThread;
    }) => Effect.Effect<CapturedStartAdmission, ProviderAdapterError>;
  }
>()("t3/jones/provider/StartAdmission") {}

export function withStartAdmission(
  session: ProviderAdapterSessionRuntime,
  revalidate: Effect.Effect<void, ProviderAdapterError>,
  continuity: GoalContinuityContext,
  nativeCreationGuard?: NativeProviderExecutionGuard,
): ProviderAdapterSessionRuntime {
  const input = (value: ProviderAdapterTurnInput): ProviderAdapterTurnInput => ({
    ...value,
    goalContinuityContext: continuity,
    ...(nativeCreationGuard === undefined ? {} : { nativeCreationGuard }),
    revalidateStartAdmission: revalidate.pipe(
      Effect.andThen(value.revalidateStartAdmission ?? Effect.void),
    ),
  });
  return {
    ...session,
    get providerSession() {
      return session.providerSession;
    },
    startTurn: (value) => revalidate.pipe(Effect.andThen(session.startTurn(input(value)))),
    ...(session.resumeTurn === undefined
      ? {}
      : {
          resumeTurn: (value) => {
            const guarded = input(resumeTurnInput(value));
            const { message: _message, resume: _resume, ...rest } = guarded;
            return revalidate.pipe(
              Effect.andThen(
                session.resumeTurn!({
                  ...rest,
                  messageId: value.messageId,
                }),
              ),
            );
          },
        }),
    ...(session.compactThread === undefined
      ? {}
      : {
          compactThread: (value) =>
            revalidate.pipe(Effect.andThen(session.compactThread!(input(value)))),
        }),
  };
}
