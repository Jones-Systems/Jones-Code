import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  hasUnknownRuntimeBinding,
  ProviderAdapterProtocolError,
  ProviderAdapterTurnStartError,
  type ProviderAdapterTurnInput,
  ProviderRuntimeBindingError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexPreDispatchError } from "@t3tools/provider-core/server/jones/startRefusal";
import * as CodexErrors from "effect-codex-app-server/errors";
import { withRequestAdmission } from "effect-codex-app-server/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { PromptNotApplied } from "./HistoryDeliveryOutcome.ts";
import * as ControlAdmission from "../../orchestration/ControlAdmission.ts";

// This is a caller budget, not a measured Codex latency or a process-exit deadline.
export const CODEX_STARTUP_BUDGET_MS = 60_000;

type StartupOperation = "ensure" | "resume" | "start" | "fork";
interface StartupProducer {
  readonly generation: string;
  readonly scope: Scope.Closeable;
}
interface StartupAttempt {
  readonly operation: StartupOperation;
  readonly deadlineAtMillis: number;
  stage: CodexPreDispatchError["stage"];
  producer: StartupProducer | undefined;
  target: ControlAdmission.ControlAdmissionTarget | undefined;
  hold: ControlAdmission.StartupHold | undefined;
  mayHaveIssued: boolean;
  abandoned: boolean;
  complete: boolean;
}
class StartupAttemptContext extends Context.Reference<StartupAttempt | undefined>(
  "jones/CodexStartup/Attempt",
  { defaultValue: () => undefined },
) {}
class CodexStartupNotDispatched extends Schema.TaggedError<CodexStartupNotDispatched>()(
  "CodexStartupNotDispatched",
  { operation: Schema.Literals(["ensure", "resume", "start", "fork"]), budgetMs: Schema.Number },
) {
  override get message(): string {
    return "Codex startup exceeded its caller budget before an unconfirmed native request.";
  }
}

const compiledIs1 = Schema.is(CodexErrors.CodexAppServerRequestError);

export const isNonApplyingStartupRejection = (error: unknown, method: string | undefined) =>
  method !== undefined &&
  compiledIs1(error) &&
  error.operation === "receive-response" &&
  error.method === method &&
  (error.code === -32600 || error.code === -32601 || error.code === -32602);

const compiledLatestSchema1 = Schema.is(ControlAdmission.ControlAdmissionHeld);

const isPreDispatchRefusal = (error: unknown) => {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (compiledLatestSchema1(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};

const replyNativeId = (reply: unknown) => {
  if (typeof reply !== "object" || reply === null || !("thread" in reply)) return undefined;
  const thread = reply.thread;
  return typeof thread === "object" &&
    thread !== null &&
    "id" in thread &&
    typeof thread.id === "string" &&
    thread.id.trim().length > 0
    ? thread.id
    : undefined;
};

const isProviderAdapterTurnStartError = Schema.is(ProviderAdapterTurnStartError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapterProtocolError);
const isCodexPreDispatchError = Schema.is(CodexPreDispatchError);
const isCodexAppServerProcessExitedError = Schema.is(CodexErrors.CodexAppServerProcessExitedError);

// Only the adapter can certify a refusal. A JSON-RPC rejection after enqueue,
// even a definitive rejection, never supplies this certificate.
export function codexTurnStartError(input: ProviderAdapterTurnInput, cause: unknown) {
  if (isProviderAdapterTurnStartError(cause)) return cause;
  const deadline = isProviderAdapterProtocolError(cause) && isCodexPreDispatchError(cause.cause);
  return new ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("codex"),
    threadId: input.threadId,
    providerThreadId: input.providerThread.id,
    runId: input.runId,
    ...(deadline
      ? { refusedBeforePrompt: true, cause: new PromptNotApplied({ cause: cause.cause }) }
      : { cause }),
  });
}

export function makeCodexStartup(
  budgetMs = CODEX_STARTUP_BUDGET_MS,
  admission?: ControlAdmission.ControlAdmission["Service"],
) {
  const uncertain = new WeakMap<StartupProducer, Set<StartupAttempt>>();
  const holdOwners = new Map<ControlAdmission.StartupHold, StartupAttempt>();
  const clearAttempt = (attempt: StartupAttempt) => {
    if (attempt.producer !== undefined) uncertain.get(attempt.producer)?.delete(attempt);
    if (attempt.hold !== undefined) holdOwners.delete(attempt.hold);
  };
  const holdAttempt = Effect.fn("CodexStartup.holdAttempt")(function* (attempt: StartupAttempt) {
    if (!attempt.mayHaveIssued || attempt.producer === undefined) return;
    const attempts = uncertain.get(attempt.producer) ?? new Set<StartupAttempt>();
    attempts.add(attempt);
    uncertain.set(attempt.producer, attempts);
    if (admission !== undefined && attempt.target !== undefined && attempt.hold === undefined) {
      const hold = yield* admission.holdStartup(attempt.target);
      if (!attempt.mayHaveIssued) {
        yield* admission.resolveStartup(hold, { kind: "not_applied" }).pipe(Effect.ignore);
        return;
      }
      attempt.hold = hold;
      holdOwners.set(attempt.hold, attempt);
    }
  });
  const abandon = Effect.fn("CodexStartup.abandon")(function* (attempt: StartupAttempt) {
    if (attempt.complete) return;
    attempt.abandoned = true;
    yield* holdAttempt(attempt);
  });
  const unknown = (cause?: unknown) =>
    new ProviderRuntimeBindingError({
      driver: ProviderDriverKind.make("codex"),
      detail:
        "Codex startup has an unconfirmed native effect for this conversation; another admission is not safe.",
      ...(cause === undefined ? {} : { cause }),
    });
  const budgetFailure = (attempt: StartupAttempt) =>
    attempt.mayHaveIssued
      ? unknown()
      : new ProviderAdapterProtocolError({
          driver: ProviderDriverKind.make("codex"),
          detail: "Codex startup exceeded its caller budget before native dispatch",
          cause:
            attempt.operation === "start"
              ? new CodexPreDispatchError({ stage: attempt.stage, reason: "deadline" })
              : new CodexStartupNotDispatched({ operation: attempt.operation, budgetMs }),
        });
  const completeWith = Effect.fn("CodexStartup.completeWith")(function* <A>(handoff: () => A) {
    const attempt = yield* StartupAttemptContext;
    return yield* Effect.suspend(() => {
      if (attempt?.abandoned) return Effect.fail(unknown());
      const value = handoff();
      if (attempt !== undefined) {
        attempt.complete = true;
        attempt.mayHaveIssued = false;
      }
      return Effect.succeed(value);
    });
  });

  const queueGuard = (attempt: StartupAttempt, clock: Clock.Clock) => {
    attempt.stage = "outgoing queue";
    return () =>
      !attempt.abandoned &&
      !attempt.complete &&
      clock.currentTimeMillisUnsafe() < attempt.deadlineAtMillis;
  };

  return {
    stage: (stage: CodexPreDispatchError["stage"]) =>
      Effect.map(StartupAttemptContext, (attempt) => {
        if (attempt !== undefined && !attempt.complete) attempt.stage = stage;
      }),
    beforePrompt: Effect.gen(function* () {
      const attempt = yield* StartupAttemptContext;
      // A goal mutation can precede turn/start. Even a confirmed write rules
      // out certifying that the command had no effect.
      if (attempt?.mayHaveIssued) return undefined;
      return (cause: unknown) =>
        new PromptNotApplied({
          cause: isCodexAppServerProcessExitedError(cause)
            ? new CodexPreDispatchError({
                stage: attempt?.stage ?? "producer preparation",
                reason: "process_exit",
              })
            : cause,
        });
    }),
    // The producer owns the ACK observer. Seal its caller synchronously in the
    // same queue offer that marks startSent, even when the timer is scheduled late.
    dispatch: Effect.gen(function* () {
      const attempt = yield* StartupAttemptContext;
      if (attempt?.operation !== "start" || attempt.complete) return undefined;
      return {
        canEnqueue: queueGuard(attempt, yield* Clock.Clock),
        enqueued: () => {
          attempt.complete = true;
        },
      };
    }),
    isUncertain: (producer: StartupProducer) => (uncertain.get(producer)?.size ?? 0) > 0,
    run: Effect.fn("CodexStartup.run")(function* <A, E, R>(
      operation: StartupOperation,
      effect: Effect.Effect<A, E, R>,
      target?: ControlAdmission.ControlAdmissionTarget,
    ) {
      const attempt: StartupAttempt = {
        operation,
        stage: "lifecycle admission",
        deadlineAtMillis: (yield* Clock.currentTimeMillis) + budgetMs,
        producer: undefined,
        target,
        hold: undefined,
        mayHaveIssued: false,
        abandoned: false,
        complete: false,
      };
      const deadline = Effect.sleep(budgetMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (attempt.complete) return yield* Effect.never;
            yield* abandon(attempt);
            return yield* budgetFailure(attempt);
          }),
        ),
      );
      return yield* effect.pipe(
        Effect.provideService(StartupAttemptContext, attempt),
        Effect.raceFirst(deadline),
        // oxlint-disable-next-line effecttsgo/on-exit-failure-to-on-error -- legacy Jones finalizer inspects the whole exit
        Effect.onExit((exit) => (Exit.isFailure(exit) ? abandon(attempt) : Effect.void)),
      );
    }),
    completeWith,
    // Metadata-only resume has no app owner to publish. Seal the original live
    // attempt before dispatch; its reply cannot settle another attempt or hold.
    captureUnmanagedResume: Effect.fn("CodexStartup.captureUnmanagedResume")(function* (
      producer: StartupProducer,
      expectedNativeId: string,
      isCurrent: () => boolean,
    ) {
      const attempt = yield* StartupAttemptContext;
      const generation = producer.generation;
      const target = attempt?.target;
      const valid = () =>
        attempt !== undefined &&
        attempt.operation === "resume" &&
        !attempt.abandoned &&
        !attempt.complete &&
        attempt.hold === undefined &&
        (attempt.producer === undefined || attempt.producer === producer) &&
        (uncertain.get(producer)?.size ?? 0) === 0 &&
        ![...holdOwners.values()].some((owner) => owner.producer === producer) &&
        producer.generation === generation &&
        isCurrent() &&
        target !== undefined &&
        target.nativeThreadId === expectedNativeId &&
        attempt.target?.nativeThreadId === expectedNativeId &&
        attempt.target.instanceId === target.instanceId &&
        attempt.target.threadId === target.threadId &&
        attempt.target.producer?.instanceId === target.producer?.instanceId &&
        attempt.target.producer?.providerSessionId === target.producer?.providerSessionId &&
        attempt.target.producer?.runtimeGeneration === generation;
      if (!valid() || (yield* Clock.currentTimeMillis) >= attempt!.deadlineAtMillis)
        return yield* unknown();
      if (admission !== undefined) yield* admission.assertOpen(target!);
      return Effect.fn("CodexStartup.completeUnmanagedResume")(function* <A>(
        nativeId: string,
        value: A,
      ) {
        const current = yield* StartupAttemptContext;
        if (
          current !== attempt ||
          !valid() ||
          attempt!.producer !== producer ||
          !attempt!.mayHaveIssued ||
          nativeId !== expectedNativeId ||
          (yield* Clock.currentTimeMillis) >= attempt!.deadlineAtMillis
        )
          return yield* unknown();
        if (admission !== undefined) yield* admission.assertOpen(attempt!.target!);
        return yield* Effect.suspend(() =>
          valid() ? completeWith(() => value) : Effect.fail(unknown()),
        );
      });
    }),
    // Fork follow-ups inherit the original issuance uncertainty. Keep their
    // raw observers without adding a binding error to the native client port.
    retainRequest: Effect.fn("CodexStartup.retainRequest")(function* <A, E, R>(
      producer: StartupProducer,
      request: Effect.Effect<A, E, R>,
    ) {
      const attempt = yield* StartupAttemptContext;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (attempt?.abandoned) return yield* Effect.interrupt;
          const observation = yield* restore(request).pipe(
            Effect.forkIn(producer.scope, { startImmediately: true }),
          );
          return yield* restore(Fiber.join(observation));
        }),
      );
    }),
    // Install the hold before interruption releases the lifecycle permit.
    withinPermit: Effect.fn("CodexStartup.withinPermit")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      const attempt = yield* StartupAttemptContext;
      if (attempt === undefined) return yield* effect;
      // A simultaneous owner timeout can hand off the permit before this caller's timer runs.
      if (!attempt.complete && (yield* Clock.currentTimeMillis) >= attempt.deadlineAtMillis) {
        yield* abandon(attempt);
        return yield* budgetFailure(attempt);
      }
      const clock = yield* Clock.Clock;
      return yield* effect.pipe(
        Effect.mapError((cause) =>
          attempt.operation === "start" &&
          attempt.stage === "outgoing queue" &&
          !attempt.complete &&
          !attempt.mayHaveIssued &&
          clock.currentTimeMillisUnsafe() >= attempt.deadlineAtMillis
            ? budgetFailure(attempt)
            : cause,
        ),
        // oxlint-disable-next-line effecttsgo/on-exit-failure-to-on-error -- legacy Jones finalizer inspects the whole exit
        Effect.onExit((exit) => (Exit.isFailure(exit) ? abandon(attempt) : Effect.void)),
        Effect.mapError((cause) =>
          attempt.mayHaveIssued && !attempt.complete && !hasUnknownRuntimeBinding(cause)
            ? unknown(cause)
            : cause,
        ),
      );
    }),
    observe: Effect.fn("CodexStartup.observe")(function* <A, E, R>(
      producer: StartupProducer,
      request: Effect.Effect<A, E, R>,
      confirmation:
        | "reply"
        | "binding"
        | { readonly goalMutationIsCurrent: () => boolean } = "binding",
      method?: string,
    ) {
      const attempt = yield* StartupAttemptContext;
      if (typeof confirmation === "object" && (attempt?.operation !== "start" || attempt.complete))
        return yield* unknown();
      if (attempt === undefined || attempt.complete) return yield* request;
      if (attempt.abandoned || (attempt.producer !== undefined && attempt.producer !== producer))
        return yield* unknown();
      if (attempt.target?.producer != null) {
        attempt.target = {
          ...attempt.target,
          producer: {
            ...attempt.target.producer,
            runtimeGeneration: producer.generation,
          },
        };
      }
      if (admission !== undefined && attempt.target !== undefined)
        yield* admission.assertOpen(attempt.target);
      else if ((uncertain.get(producer)?.size ?? 0) > 0) return yield* unknown();
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (attempt.abandoned) return yield* unknown();
          attempt.producer = producer;
          if (typeof confirmation === "object") {
            // A goal write keeps the caller budget running. Only the queue offer
            // can add issuance uncertainty, and a later refusal cannot erase it.
            const open = queueGuard(attempt, yield* Clock.Clock);
            const issued = () => {
              attempt.mayHaveIssued = true;
            };
            const mutation = withRequestAdmission(request, {
              canEnqueue: () => open() && confirmation.goalMutationIsCurrent(),
              onEnqueued: issued,
            });
            const observer = yield* restore(mutation).pipe(
              Effect.tap(() => Effect.sync(issued)),
              Effect.forkIn(producer.scope, { startImmediately: true }),
            );
            return yield* restore(Fiber.join(observer));
          }
          // A follow-up reply or rejection cannot settle an earlier fork before its handoff.
          const previouslyIssued = attempt.mayHaveIssued;
          attempt.mayHaveIssued = true;
          // Only this native observer outlives the caller. Its late result cannot run publication or a prompt.
          const observation = yield* restore(request).pipe(
            Effect.tap((reply) =>
              Effect.gen(function* () {
                // Only an active caller may use a handshake or unarchive reply to release its fence.
                if (confirmation === "reply") {
                  if (attempt.abandoned) return;
                  attempt.mayHaveIssued = previouslyIssued;
                  if (!previouslyIssued && attempt.hold !== undefined && admission !== undefined) {
                    yield* admission.resolveStartup(attempt.hold, { kind: "not_applied" });
                    clearAttempt(attempt);
                    attempt.hold = undefined;
                  }
                  return;
                }
                const nativeId = replyNativeId(reply);
                if (
                  nativeId !== undefined &&
                  attempt.target?.nativeThreadId != null &&
                  attempt.target.nativeThreadId !== nativeId
                ) {
                  attempt.target = { ...attempt.target, nativeThreadId: null };
                  if (attempt.hold !== undefined && admission !== undefined) {
                    attempt.hold = yield* admission.holdStartup(attempt.target);
                    holdOwners.set(attempt.hold, attempt);
                  }
                  return;
                }
                if (
                  nativeId !== undefined &&
                  attempt.target !== undefined &&
                  (attempt.target.nativeThreadId === null ||
                    attempt.target.nativeThreadId === nativeId)
                ) {
                  attempt.target = { ...attempt.target, nativeThreadId: nativeId };
                  if (attempt.hold !== undefined && admission !== undefined)
                    yield* admission.identifyStartup(attempt.hold, nativeId);
                }
              }),
            ),
            Effect.tapError((error) =>
              Effect.gen(function* () {
                // The exact native rejection can resolve this attempt even after its caller stops.
                if (
                  !isNonApplyingStartupRejection(error, method) &&
                  (attempt.abandoned || !isPreDispatchRefusal(error))
                )
                  return;
                attempt.mayHaveIssued = previouslyIssued;
                if (previouslyIssued) return;
                if (attempt.hold !== undefined && admission !== undefined) {
                  yield* admission.resolveStartup(attempt.hold, { kind: "not_applied" });
                }
                clearAttempt(attempt);
                attempt.hold = undefined;
              }),
            ),
            Effect.forkIn(producer.scope, { startImmediately: true }),
          );
          return yield* restore(Fiber.join(observation)).pipe(
            Effect.mapError((cause) =>
              attempt.mayHaveIssued && !hasUnknownRuntimeBinding(cause) ? unknown(cause) : cause,
            ),
          );
        }),
      );
    }),
    retainValidated: Effect.fn("CodexStartup.retainValidated")(function* (
      target: ControlAdmission.ControlAdmissionTarget,
    ) {
      const attempt = yield* StartupAttemptContext;
      if (attempt?.abandoned) return yield* unknown();
      if (admission === undefined) return undefined;
      if (attempt !== undefined) {
        attempt.target = target;
        attempt.hold ??= yield* admission.holdStartup(target);
        holdOwners.set(attempt.hold, attempt);
        return attempt.hold;
      }
      return yield* admission.holdStartup(target);
    }),
    published: Effect.fn("CodexStartup.published")(function* (
      hold: ControlAdmission.StartupHold | undefined,
      binding: ProviderRuntimeBinding,
    ) {
      if (hold !== undefined && admission !== undefined) {
        yield* admission.resolveStartup(hold, { kind: "bound", binding });
        const owner = holdOwners.get(hold);
        if (owner !== undefined) {
          owner.mayHaveIssued = false;
          clearAttempt(owner);
          owner.hold = undefined;
        }
        holdOwners.delete(hold);
      }
      const attempt = yield* StartupAttemptContext;
      if (attempt !== undefined) {
        attempt.mayHaveIssued = false;
        clearAttempt(attempt);
        attempt.hold = undefined;
      }
    }),
    // Finish a synthetic goal turn here. Goals that start a native turn finish at enqueue.
    complete: completeWith(() => undefined),
  };
}
