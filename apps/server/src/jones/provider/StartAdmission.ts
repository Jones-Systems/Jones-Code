import { resumeTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  ProviderRuntimeBinding,
  OrchestrationV2Run,
  OrchestrationV2ProviderThread,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  ProviderAdapterV2Error,
  ProviderAdapterV2SessionRuntime,
  ProviderAdapterV2TurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { GoalContinuityContext } from "@t3tools/provider-core/server/jones/GoalContinuityContext";
import type { NativeProviderExecutionGuard } from "@t3tools/provider-core/server/jones/runtimeTypes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

// Codex emits this locally when admission fails before thread/start enqueue.
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class UnappliedEnsureThread extends Error {
  readonly threadId: ThreadId;

  constructor(threadId: ThreadId, cause: ProviderAdapterV2Error) {
    super(cause.message, { cause });
    this.threadId = threadId;
  }
}

export const CurrentRevalidation = Context.Reference<
  Effect.Effect<void, ProviderAdapterV2Error> | undefined
>("jones/provider/CurrentStartRevalidation", { defaultValue: () => undefined });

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
  readonly revalidate: Effect.Effect<void, ProviderAdapterV2Error>;
  readonly revalidateCheckout?: (
    cwd: string | null | undefined,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly nativeCreationGuard?: NativeProviderExecutionGuard;
  // Only durable original-prefix/no-effect evidence may authorize resending input.
  readonly classifyResume: Effect.Effect<
    "unsent" | "native_resume" | "held",
    ProviderAdapterV2Error
  >;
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
    }) => Effect.Effect<CapturedStartAdmission, ProviderAdapterV2Error>;
  }
>()("t3/jones/provider/StartAdmission") {}

export function withStartAdmission(
  session: ProviderAdapterV2SessionRuntime,
  revalidate: Effect.Effect<void, ProviderAdapterV2Error>,
  continuity: GoalContinuityContext,
  nativeCreationGuard?: NativeProviderExecutionGuard,
): ProviderAdapterV2SessionRuntime {
  const input = (value: ProviderAdapterV2TurnInput): ProviderAdapterV2TurnInput => ({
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
