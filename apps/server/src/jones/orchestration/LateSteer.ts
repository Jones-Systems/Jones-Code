import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type {
  CodexSteerState,
  CodexSteerUpdate,
} from "../../orchestration-v2/Adapters/CodexSteerReceipts.ts";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ControlAdmission from "./ControlAdmission.ts";

export const CODEX_STEER_TIMEOUT_MS = 30_000;
export const CodexSteerTimeout = Context.Reference<number>(
  "t3/jones/orchestration/CodexSteerTimeout",
  { defaultValue: () => CODEX_STEER_TIMEOUT_MS },
);

export type SteerOrigin = {
  readonly providerThread: ProviderAdapterTurnInput["providerThread"];
  readonly providerTurnId: ProviderTurnId;
  readonly input: Pick<ProviderAdapterTurnInput, "runId" | "attemptId">;
};

/** A sparse interrupt can precede the original user item. Until the next terminal
 * keep just receipt IDs and origin, never the previous prompt or active resources. */
export function makeInterruptedSteerReads() {
  const prior = new Map<
    string,
    {
      generation: string;
      turnId: string;
      origin: SteerOrigin;
      updates: Map<string, CodexSteerUpdate>;
    }
  >();
  const close = (generation: string, threadId: string) => {
    if (prior.get(threadId)?.generation === generation) prior.delete(threadId);
  };
  return {
    close,
    terminal(
      generation: string,
      threadId: string,
      turnId: string,
      interrupted?: SteerOrigin & CodexSteerState,
    ) {
      close(generation, threadId);
      if (!interrupted?.pendingSteers?.size) return;
      const {
        providerThread,
        providerTurnId,
        input: { runId, attemptId },
      } = interrupted;
      prior.set(threadId, {
        generation,
        turnId,
        origin: { providerThread, providerTurnId, input: { runId, attemptId } },
        updates: new Map([...interrupted.pendingSteers].map(([id, steer]) => [id, steer.update])),
      });
    },
    take(
      generation: string,
      threadId: string,
      turnId: string,
      clientId: string | null | undefined,
      owns: (providerThreadId: string) => boolean,
    ) {
      if (clientId == null) return;
      const offer = prior.get(threadId);
      if (
        !offer ||
        offer.generation !== generation ||
        offer.turnId !== turnId ||
        !owns(offer.origin.providerThread.id)
      )
        return;
      const update = offer.updates.get(clientId);
      if (!update || update.status === "completed") return;
      const completed = { ...update, status: "completed" as const };
      offer.updates.set(clientId, completed);
      return { origin: offer.origin, update: completed };
    },
    // The original subscriber can close before Restart subscribes. Repeat only
    // confirmed, idempotent read updates for the same run on its replacement.
    replacementReads(generation: string, threadId: string, next: SteerOrigin) {
      const offer = prior.get(threadId);
      if (
        !offer ||
        offer.generation !== generation ||
        offer.origin.providerThread.id !== next.providerThread.id ||
        offer.origin.input.runId !== next.input.runId ||
        offer.origin.input.attemptId === next.input.attemptId
      )
        return [];
      const reads = [];
      for (const [id, update] of offer.updates) {
        if (update.status !== "completed") continue;
        offer.updates.delete(id);
        reads.push({ origin: offer.origin, update: { ...update } });
      }
      if (!offer.updates.size) prior.delete(threadId);
      return reads;
    },
  };
}

export const verifyCodexProcessExit = Effect.fn("LateSteer.verifyCodexProcessExit")(
  function* (handle: Pick<ChildProcessSpawner.ChildProcessHandle, "exitCode" | "isRunning">) {
    // A signal exit rejects exitCode. The captured Node handle's isRunning reads
    // its native exit-event Deferred, independently of the protocol's scope.
    yield* handle.exitCode.pipe(Effect.catch(() => Effect.void));
    if (yield* handle.isRunning)
      return yield* new CodexErrors.CodexAppServerTransportError({
        operation: "read-process-exit-status",
        cause: "The captured child has no confirmed exit.",
      });
  },
  Effect.mapError(
    (cause) =>
      new CodexErrors.CodexAppServerTransportError({
        operation: "read-process-exit-status",
        cause,
      }),
  ),
);

export class SteerNotDispatched extends Schema.TaggedError<SteerNotDispatched>()(
  "SteerNotDispatched",
  { instanceId: Schema.String },
) {
  override get message(): string {
    return "The steering deadline expired before the native request was sent.";
  }
}

export class SteerOutcomeUnknown extends Schema.TaggedError<SteerOutcomeUnknown>()(
  "SteerOutcomeUnknown",
  {
    instanceId: Schema.String,
    nativeThreadId: Schema.String,
    nativeTurnId: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return "The steering request was sent but its outcome is unknown; it will not be sent again.";
  }
}

const compiledIs1 = Schema.is(SteerNotDispatched);
const compiledIs2 = Schema.is(SteerOutcomeUnknown);
const compiledIs3 = Schema.is(ControlAdmission.ControlAdmissionHeld);

export function findSteerFailure(
  error: unknown,
): SteerNotDispatched | SteerOutcomeUnknown | ControlAdmission.ControlAdmissionHeld | undefined {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (compiledIs1(current) || compiledIs2(current) || compiledIs3(current)) return current;
    if (Cause.isCause(current)) {
      const failure = Cause.findErrorOption(current);
      current = Option.isSome(failure) ? failure.value : undefined;
    } else current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

// These protocol validation errors reject the request before the method applies.
// Decode failures, transport loss and arbitrary server errors provide no such proof.
export const isNonApplyingRejection = (error: CodexErrors.CodexAppServerError) =>
  error._tag === "CodexAppServerRequestError" &&
  error.operation === "receive-response" &&
  error.method === "turn/steer" &&
  (error.code === -32600 || error.code === -32601 || error.code === -32602);

export const boundedSteer = Effect.fn("LateSteer.boundedSteer")(function* <E, R>(input: {
  readonly instanceId: string;
  readonly target: ControlAdmission.ControlAdmissionTarget;
  readonly prepare: Effect.Effect<
    {
      readonly binding: ControlAdmission.ControlDispatchBinding;
      readonly producerScope: Scope.Scope;
      readonly send: Effect.Effect<{ readonly turnId: string }, CodexErrors.CodexAppServerError>;
    },
    E,
    R
  >;
}) {
  const admission = yield* ControlAdmission.ControlAdmission;
  let dispatch: ControlAdmission.ControlDispatch | undefined;
  const unknown = (cause?: unknown) =>
    new SteerOutcomeUnknown({
      instanceId: input.instanceId,
      nativeThreadId: dispatch!.binding.nativeThreadId,
      nativeTurnId: dispatch!.binding.nativeTurnId,
      ...(cause === undefined ? {} : { cause }),
    });
  return yield* Effect.gen(function* () {
    yield* admission.assertOpen(input.target);
    const prepared = yield* input.prepare;
    yield* admission.assertOpen(ControlAdmission.targetFromDispatch(prepared.binding));
    // Begin and fork cannot be interrupted between recording ownership and sending.
    const pending = yield* Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        const owned = yield* admission.begin(prepared.binding);
        dispatch = owned;
        return yield* prepared.send.pipe(
          Effect.interruptible,
          Effect.flatMap((response) =>
            admission
              .acknowledge(owned, {
                ...prepared.binding,
                nativeTurnId: response.turnId,
              })
              .pipe(Effect.flatMap((matched) => (matched ? Effect.void : Effect.fail(unknown())))),
          ),
          Effect.catch(
            (error): Effect.Effect<void, CodexErrors.CodexAppServerError | SteerOutcomeUnknown> => {
              if (error._tag !== "SteerOutcomeUnknown" && isNonApplyingRejection(error))
                return admission.rejectNonApplying(owned).pipe(Effect.andThen(Effect.fail(error)));
              return admission.markUnknown(owned).pipe(Effect.andThen(Effect.fail(unknown(error))));
            },
          ),
          // Keep the original waiter alive after the caller times out or is cancelled.
          Effect.forkIn(prepared.producerScope, { startImmediately: true }),
        );
      }),
    );
    yield* Fiber.join(pending);
  }).pipe(
    Effect.timeoutOrElse({
      duration: yield* CodexSteerTimeout,
      orElse: () =>
        Effect.fail(
          dispatch === undefined
            ? new SteerNotDispatched({ instanceId: input.instanceId })
            : unknown(),
        ),
    }),
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && dispatch !== undefined
        ? admission.markUnknown(dispatch)
        : Effect.void,
    ),
  );
});
