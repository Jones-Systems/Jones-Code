import * as CodexErrors from "effect-codex-app-server/errors";
import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isNonApplyingStartupRejection } from "./CodexStartup.ts";

interface CodexRetirementReceipt {
  readonly binding: ProviderRuntimeBinding;
  readonly evidence: "thread_closed" | "producer_exited";
}

const decodeLoaded = Schema.decodeUnknownEffect(
  Schema.Struct({
    data: Schema.Array(Schema.String),
    nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeThread = Schema.decodeUnknownEffect(
  Schema.Struct({
    thread: Schema.Struct({ id: Schema.String, status: Schema.Struct({ type: Schema.String }) }),
  }),
);
const decodeGoal = Schema.decodeUnknownEffect(
  Schema.Struct({
    goal: Schema.NullOr(Schema.Struct({ threadId: Schema.String, status: Schema.String })),
  }),
);
const decodeTerminals = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.Array(Schema.Unknown), nextCursor: Schema.NullOr(Schema.String) }),
);

/** Missing native ownership coverage cannot authorize terminating a shared process. */
export const codexProducerOwnershipIsExclusive = Effect.fn("codexProducerOwnershipIsExclusive")(
  function* (input: {
    readonly nativeThreadId: string;
    readonly request: (
      method: string,
      params: { readonly threadId?: string; readonly includeTurns?: boolean },
    ) => Effect.Effect<unknown, CodexErrors.CodexAppServerError>;
  }) {
    const loaded = yield* input
      .request("thread/loaded/list", {})
      .pipe(Effect.flatMap(decodeLoaded));
    if (
      loaded.nextCursor != null ||
      loaded.data.length !== 1 ||
      loaded.data[0] !== input.nativeThreadId
    )
      return false;
    const thread = yield* input
      .request("thread/read", { threadId: input.nativeThreadId, includeTurns: false })
      .pipe(Effect.flatMap(decodeThread));
    if (thread.thread.id !== input.nativeThreadId || thread.thread.status.type !== "idle")
      return false;
    const goal = yield* input
      .request("thread/goal/get", { threadId: input.nativeThreadId })
      .pipe(Effect.flatMap(decodeGoal));
    if (
      goal.goal !== null &&
      (goal.goal.threadId !== input.nativeThreadId ||
        !["paused", "complete"].includes(goal.goal.status))
    )
      return false;
    const terminals = yield* input
      .request("thread/backgroundTerminals/list", { threadId: input.nativeThreadId })
      .pipe(Effect.flatMap(decodeTerminals));
    return terminals.data.length === 0 && terminals.nextCursor === null;
  },
  Effect.timeout("1 second"),
  Effect.orElseSucceed(() => false),
);

/** Scope closure has one retained worker; exit observation retries never close it again. */
export const makeCodexProducerRetirement = Effect.fn("makeCodexProducerRetirement")(function* (
  closeScope: Effect.Effect<void>,
  afterExit: Effect.Effect<void> = Effect.void,
) {
  let exited = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
  const closed = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  let completion = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
  let readProcessExit: Effect.Effect<void, CodexErrors.CodexAppServerError> | undefined;
  let observing = false;
  let attempted = false;
  let verified = false;
  let closing = false;
  let releasing = false;
  let completing = false;
  let completionAttempted = false;
  let completed = false;
  const observeProcessExit = Effect.uninterruptible(
    Effect.gen(function* () {
      if (observing || verified || readProcessExit === undefined) return;
      if (attempted) exited = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      attempted = true;
      observing = true;
      const observation = exited;
      yield* Deferred.complete(
        observation,
        readProcessExit.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              verified = true;
            }),
          ),
          Effect.onExit(() =>
            Effect.sync(() => {
              observing = false;
            }),
          ),
        ),
      ).pipe(Effect.forkDetach({ startImmediately: true }));
    }),
  );
  const awaitProcessExit = Effect.gen(function* () {
    yield* observeProcessExit;
    yield* Deferred.await(exited);
  });
  return {
    captureProcessExit: (readback: Effect.Effect<void, CodexErrors.CodexAppServerError>) => {
      readProcessExit ??= readback;
    },
    observeProcessExit,
    get closing() {
      return closing;
    },
    get processExit() {
      return readProcessExit === undefined ? undefined : awaitProcessExit;
    },
    close: Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* observeProcessExit;
        if (!closing) {
          closing = true;
          yield* Deferred.complete(closed, closeScope).pipe(
            Effect.forkDetach({ startImmediately: true }),
          );
        }
        if (!completing && !completed) {
          if (completionAttempted)
            completion = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
          completionAttempted = true;
          completing = true;
          const owned = completion;
          yield* Deferred.complete(
            owned,
            Effect.gen(function* () {
              yield* Deferred.await(closed);
              if (readProcessExit !== undefined) {
                yield* awaitProcessExit;
                if (!releasing) {
                  releasing = true;
                  yield* Deferred.complete(released, afterExit).pipe(
                    Effect.forkDetach({ startImmediately: true }),
                  );
                }
                yield* Deferred.await(released);
              }
              completed = true;
            }).pipe(
              Effect.onExit(() =>
                Effect.sync(() => {
                  completing = false;
                }),
              ),
            ),
          ).pipe(Effect.forkDetach({ startImmediately: true }));
        }
        yield* restore(Deferred.await(completion));
      }),
    ),
  };
});

interface ThreadRetirement {
  readonly binding: ProviderRuntimeBinding;
  readonly closed: Deferred.Deferred<void>;
  readonly wait: Effect.Effect<CodexRetirementReceipt>;
}

interface IdleThreadClosure {
  readonly binding: ProviderRuntimeBinding | undefined;
  readonly outcome: Deferred.Deferred<"closed" | "rejected">;
}

interface IdleThreadArchive {
  readonly binding: ProviderRuntimeBinding | undefined;
  readonly proven: Deferred.Deferred<void>;
  acknowledged: boolean;
  notified: boolean;
}

interface ThreadLoad {
  idleClosure: IdleThreadClosure | undefined;
  idleArchive: IdleThreadArchive | undefined;
  retirement: ThreadRetirement | undefined;
  reloading: number;
  closureAmbiguous: boolean;
  archiveNotificationAmbiguous: boolean;
}

// Only the pinned local store excludes live rollout writers when archiving.
export const CODEX_LOCAL_THREAD_STORE_OVERRIDE = 'experimental_thread_store={type="local"}';

const isCodexRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

const sameBinding = (left: ProviderRuntimeBinding, right: ProviderRuntimeBinding) =>
  left.driver === right.driver &&
  left.providerInstanceId === right.providerInstanceId &&
  left.providerSessionId === right.providerSessionId &&
  left.providerThreadId === right.providerThreadId &&
  left.threadId === right.threadId &&
  left.runtimeGeneration === right.runtimeGeneration &&
  left.nativeThreadId === right.nativeThreadId;

export function makeCodexThreadRetirements<Producer extends object>() {
  const loads = new WeakMap<Producer, Map<string, ThreadLoad>>();
  const findLoad = (producer: Producer, nativeThreadId: string) =>
    loads.get(producer)?.get(nativeThreadId);
  const find = (producer: Producer, nativeThreadId: string) =>
    findLoad(producer, nativeThreadId)?.retirement;
  const captureLoad = (producer: Producer, nativeThreadId: string) => {
    const existing = findLoad(producer, nativeThreadId);
    if (existing !== undefined) return existing;
    const load: ThreadLoad = {
      idleClosure: undefined,
      idleArchive: undefined,
      retirement: undefined,
      reloading: 0,
      closureAmbiguous: false,
      archiveNotificationAmbiguous: false,
    };
    const threads = loads.get(producer) ?? new Map<string, ThreadLoad>();
    threads.set(nativeThreadId, load);
    loads.set(producer, threads);
    return load;
  };
  const archiveProofFor = (load: ThreadLoad, binding: ProviderRuntimeBinding | undefined) => {
    const archive = load.idleArchive;
    return archive?.binding !== undefined &&
      binding !== undefined &&
      sameBinding(archive.binding, binding)
      ? archive.proven
      : undefined;
  };
  const idleClosureFor = (load: ThreadLoad, binding: ProviderRuntimeBinding) => {
    const idle = load.idleClosure;
    return idle?.binding !== undefined && sameBinding(idle.binding, binding) ? idle : undefined;
  };
  return {
    find,
    canCaptureWriterRetirement: (
      producer: Producer,
      binding: ProviderRuntimeBinding,
      nativeLoaded: boolean,
    ) => {
      const load = findLoad(producer, binding.nativeThreadId);
      if ((load?.reloading ?? 0) > 0) return false;
      if (nativeLoaded) return true;
      if (load === undefined) return false;
      const archiveProof = archiveProofFor(load, binding);
      return (
        (!load.closureAmbiguous && idleClosureFor(load, binding) !== undefined) ||
        (archiveProof !== undefined && Deferred.isDoneUnsafe(archiveProof))
      );
    },
    // A committed transfer permanently fences this producer/thread incarnation.
    // Codex thread/closed carries no incarnation ID with which to distinguish a rejoin.
    owns: (producer: Producer, nativeThreadId: string) =>
      find(producer, nativeThreadId) !== undefined,
    trackIdleUnsubscribe: <A, E, R>(
      producer: Producer,
      nativeThreadId: string,
      binding: ProviderRuntimeBinding | undefined,
      request: Effect.Effect<A, E, R>,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const load = captureLoad(producer, nativeThreadId);
          // Existing bound controls remain usable during an observed resume. Transfer
          // cannot capture during reload, and its completion invalidates crossing proof.
          if (load.retirement !== undefined || load.idleClosure !== undefined) return false;
          const archiveProof = archiveProofFor(load, binding);
          if (archiveProof !== undefined && Deferred.isDoneUnsafe(archiveProof)) return false;
          const idle: IdleThreadClosure = { binding, outcome: Deferred.makeUnsafe() };
          load.idleClosure = idle;
          yield* restore(request).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                // The pinned unsubscribe handler rejects before modifying the subscription.
                // Clear the exact record before waking a joined transfer to send its own request.
                if (
                  load.idleClosure === idle &&
                  !Deferred.isDoneUnsafe(idle.outcome) &&
                  Exit.isFailure(exit) &&
                  exit.cause.reasons.length === 1 &&
                  Option.exists(Exit.findErrorOption(exit), (error) =>
                    isNonApplyingStartupRejection(error, "thread/unsubscribe"),
                  )
                ) {
                  load.idleClosure = undefined;
                  Deferred.doneUnsafe(idle.outcome, Effect.succeed("rejected"));
                }
              }),
            ),
          );
          return load.idleClosure === idle && load.reloading === 0;
        }),
      ),
    trackIdleArchive: <A, E, R>(
      producer: Producer,
      nativeThreadId: string,
      binding: ProviderRuntimeBinding | undefined,
      request: Effect.Effect<A, E, R>,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const load = captureLoad(producer, nativeThreadId);
          if (load.retirement !== undefined || load.reloading > 0 || load.idleArchive !== undefined)
            return false;
          const archive: IdleThreadArchive = {
            binding,
            proven: Deferred.makeUnsafe(),
            acknowledged: false,
            notified: false,
          };
          load.idleArchive = archive;
          yield* restore(request).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (load.idleArchive !== archive) return;
                if (Exit.isSuccess(exit)) {
                  archive.acknowledged = true;
                  if (archive.notified) Deferred.doneUnsafe(archive.proven, Effect.void);
                } else if (
                  exit.cause.reasons.length === 1 &&
                  Option.exists(
                    Exit.findErrorOption(exit),
                    (error) =>
                      isCodexRequestError(error) &&
                      error.operation === "receive-response" &&
                      error.method === "thread/archive",
                  )
                ) {
                  // The native handler sends archive events only on success.
                  load.idleArchive = undefined;
                }
              }),
            ),
          );
          return load.idleArchive === archive && load.reloading === 0;
        }),
      ),
    awaitIdleClose: (producer: Producer, nativeThreadId: string) =>
      Effect.suspend(() => {
        const closure = findLoad(producer, nativeThreadId)?.idleClosure;
        return closure === undefined
          ? Effect.void
          : Deferred.await(closure.outcome).pipe(Effect.asVoid);
      }),
    confirmIdleClose: (producer: Producer, binding: ProviderRuntimeBinding) =>
      Effect.suspend(() => {
        const load = findLoad(producer, binding.nativeThreadId);
        const closure = load === undefined ? undefined : idleClosureFor(load, binding);
        return closure === undefined
          ? Effect.succeed(false)
          : Deferred.await(closure.outcome).pipe(Effect.map((outcome) => outcome === "closed"));
      }),
    trackReload: <A, E, R>(
      producer: Producer,
      nativeThreadId: string,
      request: Effect.Effect<A, E, R>,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const load = captureLoad(producer, nativeThreadId);
          load.reloading++;
          return restore(request).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                load.reloading--;
                if (
                  Option.exists(Exit.findErrorOption(exit), (error) =>
                    isNonApplyingStartupRejection(error, "thread/resume"),
                  )
                )
                  return;
                // After reload, a close with only the native ID could describe the old load.
                // If that close was still outstanding, this producer can only prove exit.
                load.closureAmbiguous ||=
                  Exit.isFailure(exit) ||
                  (load.idleClosure !== undefined &&
                    !Deferred.isDoneUnsafe(load.idleClosure.outcome));
                load.idleClosure = undefined;
                // An archive notification has a native ID and no request or load ID.
                // A late archive event or an unconfirmed resume can outlive this load.
                load.archiveNotificationAmbiguous ||=
                  Exit.isFailure(exit) ||
                  (load.idleArchive !== undefined && !load.idleArchive.notified);
                load.idleArchive = undefined;
              }),
            ),
          );
        }),
      ),
    observeClosed: Effect.fn("CodexThreadRetirements.observeClosed")(function* (
      producer: Producer,
      nativeThreadId: string,
      beforeClose?: (owned: boolean) => Effect.Effect<void>,
    ) {
      const load = findLoad(producer, nativeThreadId);
      if (load?.closureAmbiguous) return false;
      const idle = load?.idleClosure;
      const closed = load?.retirement?.closed;
      if (beforeClose !== undefined) yield* beforeClose(idle !== undefined || closed !== undefined);
      // Cleanup may yield. Never let this frame settle a record created after it arrived.
      if (load?.closureAmbiguous) return false;
      if (idle !== undefined && load?.idleClosure === idle)
        yield* Deferred.succeed(idle.outcome, "closed");
      else if (idle === undefined && closed !== undefined)
        yield* Deferred.succeed(closed, undefined);
      return true;
    }),
    // An unarchived thread can be archived again, even if the resume that followed failed.
    observeUnarchived: (producer: Producer, nativeThreadId: string) =>
      Effect.sync(() => {
        const load = findLoad(producer, nativeThreadId);
        const archive = load?.idleArchive;
        if (load === undefined || archive === undefined) return;
        // A late notification for the earlier archive carries no load ID.
        load.archiveNotificationAmbiguous ||= !archive.notified;
        load.idleArchive = undefined;
      }),
    observeArchived: (producer: Producer, nativeThreadId: string) =>
      Effect.sync(() => {
        const load = findLoad(producer, nativeThreadId);
        const archive = load?.idleArchive;
        if (archive === undefined || load?.archiveNotificationAmbiguous) return;
        // An empty archive ACK can be a no-op. Only an affected root from the
        // local store's writer-locked mutation proves this native load retired.
        archive.notified = true;
        if (archive.acknowledged) Deferred.doneUnsafe(archive.proven, Effect.void);
      }),
    begin: Effect.fn("CodexThreadRetirements.begin")(function* (input: {
      readonly producer: Producer;
      readonly binding: ProviderRuntimeBinding;
      readonly dispatch: Effect.Effect<"thread" | "producer", CodexErrors.CodexAppServerError>;
      readonly processExit: Effect.Effect<void, CodexErrors.CodexAppServerError> | undefined;
    }) {
      const { nativeThreadId } = input.binding;
      const load = captureLoad(input.producer, nativeThreadId);
      const existing = load.retirement;
      if (existing !== undefined)
        return sameBinding(existing.binding, input.binding) ? existing : undefined;
      if (load.reloading > 0) return undefined;
      const closure = idleClosureFor(load, input.binding);
      const archiveProof = archiveProofFor(load, input.binding);
      const awaitArchive = archiveProof === undefined ? Effect.never : Deferred.await(archiveProof);
      const closed = Deferred.makeUnsafe<void>();
      const done = Deferred.makeUnsafe<CodexRetirementReceipt>();
      const request: ThreadRetirement = {
        binding: input.binding,
        closed,
        wait:
          input.processExit === undefined
            ? Deferred.await(done)
            : Effect.race(
                Deferred.await(done),
                input.processExit.pipe(
                  Effect.flatMap(() => {
                    const receipt: CodexRetirementReceipt = {
                      binding: input.binding,
                      evidence: "producer_exited",
                    };
                    return Deferred.succeed(done, receipt).pipe(Effect.as(receipt));
                  }),
                  Effect.catch(() => Deferred.await(done)),
                ),
              ),
      };
      load.retirement = request;
      const awaitThreadRetirement = Effect.gen(function* () {
        if (archiveProof !== undefined && Deferred.isDoneUnsafe(archiveProof)) return;
        if (closure !== undefined) {
          const outcome = yield* Effect.race(
            Deferred.await(closure.outcome),
            awaitArchive.pipe(Effect.as("closed" as const)),
          );
          if (outcome === "closed") return;
        }
        // The retirement owns dispatch even if the idle observer was cleared while we waited.
        const mode = yield* input.dispatch.pipe(Effect.orElseSucceed(() => "thread" as const));
        if (mode === "producer") return yield* Effect.never;
        yield* Effect.race(
          load.closureAmbiguous ? Effect.never : Deferred.await(closed),
          awaitArchive,
        );
      });
      yield* Effect.race(
        awaitThreadRetirement.pipe(Effect.as("thread_closed" as const)),
        input.processExit === undefined
          ? Effect.never
          : input.processExit.pipe(
              Effect.as("producer_exited" as const),
              Effect.catch(() => Effect.never),
            ),
      ).pipe(
        Effect.flatMap((evidence) => Deferred.succeed(done, { binding: input.binding, evidence })),
        Effect.forkDetach({ startImmediately: true }),
      );
      return request;
    }, Effect.uninterruptible),
  };
}
