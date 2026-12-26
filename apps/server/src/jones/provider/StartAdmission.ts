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
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { GoalContinuityContext } from "@t3tools/provider-core/server/jones/GoalContinuityContext";
import type { NativeProviderExecutionGuard } from "@t3tools/provider-core/server/jones/runtimeTypes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

// Codex emits this locally when admission fails before thread/start enqueue.
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class UnappliedEnsureThread extends Error {
  readonly threadId: ThreadId;

  constructor(threadId: ThreadId, cause: ProviderAdapterError) {
    super(cause.message, { cause });
    this.threadId = threadId;
  }
}

export const CurrentRevalidation = Context.Reference<
  Effect.Effect<void, ProviderAdapterError> | undefined
>("jones/provider/CurrentStartRevalidation", { defaultValue: () => undefined });

// After a running turn is published, Stop can target that turn without
// cancelling its start claim. Only the owner of this turn can check that intent.
export const CurrentPromptStop = Context.Reference<
  ((providerTurnId: ProviderTurnId) => Effect.Effect<boolean, ProviderAdapterError>) | undefined
>("jones/provider/CurrentPromptStop", { defaultValue: () => undefined });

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
