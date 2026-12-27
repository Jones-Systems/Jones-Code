import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterTurnInput,
  type ProviderAdapterError,
} from "../ProviderAdapter.ts";
import type { ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const CurrentRevalidation = Context.Reference<
  Effect.Effect<void, ProviderAdapterError> | undefined
>("jones/provider/CurrentStartRevalidation", { defaultValue: () => undefined });

// After a running turn is published, Stop can target that turn without
// cancelling its start claim. Only the owner of this turn can check that intent.
export const CurrentPromptStop = Context.Reference<
  ((providerTurnId: ProviderTurnId) => Effect.Effect<boolean, ProviderAdapterError>) | undefined
>("jones/provider/CurrentPromptStop", { defaultValue: () => undefined });

type Check = Effect.Effect<void, ProviderAdapterError>;

// The owning event sink holds entry while a matching Stop is committing.
// A rolled-back Stop requires fresh checks. Never retry the native operation.
export const CurrentEntry = Context.Reference<
  ((checks: Check, turnId?: ProviderTurnId) => Check) | undefined
>("jones/provider/CurrentStartEntry", { defaultValue: () => undefined });

export const beforeNativeStart = Effect.gen(function* () {
  const check = yield* CurrentRevalidation;
  if (!check) return;
  const enter = yield* CurrentEntry;
  yield* enter ? enter(check) : check;
});

// In-process proof only. A failure from the native call itself may have an unknown outcome.
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class UnappliedThreadLoad extends Error {
  readonly threadId: ThreadId;
  readonly operation: "ensure" | "fork";

  constructor(
    threadId: ThreadId,
    cause: ProviderAdapterError,
    operation: "ensure" | "fork" = "ensure",
  ) {
    super(cause.message, { cause });
    this.threadId = threadId;
    this.operation = operation;
  }
}

export const beforeLoad = (threadId: ThreadId, operation: "ensure" | "fork") =>
  beforeNativeStart.pipe(
    Effect.mapError((cause) => new UnappliedThreadLoad(threadId, cause, operation)),
  );

const promptStopped = Object.freeze({ reason: "Stopped before prompt delivery" });
const isTurnStartError = Schema.is(ProviderAdapterTurnStartError);

export const isPromptStop = (cause: unknown) =>
  isTurnStartError(cause) && cause.cause === promptStopped;

export const beforePrompt = Effect.fnUntraced(function* (
  input: ProviderAdapterTurnInput,
  turnId: ProviderTurnId,
) {
  const check = input.revalidateStartAdmission ?? (yield* CurrentRevalidation);
  const stopped = yield* CurrentPromptStop;
  const enter = yield* CurrentEntry;

  const ids = {
    driver: input.providerThread.driver,
    threadId: input.threadId,
    providerThreadId: input.providerThread.id,
    runId: input.runId,
    refusedBeforePrompt: true,
  };
  const checks = Effect.gen(function* () {
    yield* check ?? Effect.void;
    if (stopped && (yield* stopped(turnId))) {
      return yield* new ProviderAdapterTurnStartError({ ...ids, cause: promptStopped });
    }
  });
  const result = yield* Effect.result(enter ? enter(checks, turnId) : checks);
  if (result._tag === "Success") return;
  if (isPromptStop(result.failure)) return yield* result.failure;
  // A Stop may have committed during a negative read. Claim loss or a failed
  // read alone is insufficient evidence of an interrupted turn.
  const latest = stopped && (yield* Effect.result(stopped(turnId)));
  return yield* new ProviderAdapterTurnStartError({
    ...ids,
    cause: latest?._tag === "Success" && latest.success ? promptStopped : result.failure,
  });
});
