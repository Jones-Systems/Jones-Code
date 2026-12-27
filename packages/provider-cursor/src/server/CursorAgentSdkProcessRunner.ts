import * as Admission from "@t3tools/provider-core/server/jones/StartAdmission";
import type { AgentMessage, InteractionUpdate, RunResult, SteerAckOutcome } from "@cursor/sdk";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { trackAgentProcess, AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  isCursorWorkerTimeout,
  makeRunSilence,
  withSendReplyDeadline,
} from "../jones/cursorWorkerDeadlines.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import {
  type CursorWorkerMessage,
  type CursorWorkerRequest,
  type CursorWorkerResponsePayload,
  type SerializedRunResult,
  type SerializedRunnerFailure,
  decodeWorkerFrame,
  deserializeRunResult,
  deserializeWorkerError,
  encodeWorkerFrame,
} from "./CursorAgentSdkWorkerProtocol.ts";

const WORKER_CLOSE_TIMEOUT = Duration.seconds(3);
// Allow the worker's three-second close grace plus time to deliver the reply.
const SILENT_SESSION_CLOSE_TIMEOUT = Duration.seconds(5);
const WORKER_EXIT_TIMEOUT = Duration.seconds(2);
const RUN_CALLBACK_DRAIN_TIMEOUT = Duration.seconds(1);
const MAX_STDERR_CHARS = 8_192;
const RECENT_SHELL_SENDS = 64;

type BackgroundShellListener = (
  event: CursorAgentSdk.CursorBackgroundShellEvent,
) => Effect.Effect<void>;
type BackgroundShellDelivery =
  | { readonly barrier: Deferred.Deferred<void> }
  | {
      readonly listener: BackgroundShellListener;
      readonly event: CursorAgentSdk.CursorBackgroundShellEvent;
      readonly startingRun?: ActiveWorkerRun | undefined;
    };

export interface CursorSdkWorkerLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly registerProcess?: ((pid: number) => () => void) | undefined;
}

type RunQueueItem =
  | { readonly _tag: "delta"; readonly update: InteractionUpdate }
  | {
      readonly _tag: "done";
      readonly ok: true;
      readonly result: RunResult;
      readonly shellBarrier?: Deferred.Deferred<void>;
    }
  | {
      readonly _tag: "done";
      readonly ok: false;
      readonly error: CursorAgentSdk.CursorAgentSdkRunnerError;
    };

interface ActiveWorkerRun {
  readonly sessionId: number;
  readonly queue: Queue.Queue<RunQueueItem>;
  readonly silence: Effect.Success<typeof makeRunSilence>;
  readonly nativeWaitDeferred: Deferred.Deferred<
    RunResult,
    CursorAgentSdk.CursorAgentSdkRunnerError
  >;
  readonly waitDeferred: Deferred.Deferred<RunResult, CursorAgentSdk.CursorAgentSdkRunnerError>;
  readonly stopDelivery: Deferred.Deferred<void>;
  readonly onStartupPhase: ((phase: string) => Effect.Effect<void>) | undefined;
  readonly promptReady: Deferred.Deferred<void>;
  doneEnqueued: boolean;
  backgroundShellRosterClosed: boolean;
  shellStartDeliveryFailed: boolean;
}

// Synchronously latches delivery and discards queued frames. The consumer checks the latch
// before every callback, so a callback that blocked uninterruptibly cannot resume delivery later.
const stopRunDelivery = (run: ActiveWorkerRun, error: CursorAgentSdk.CursorAgentSdkRunnerError) =>
  Effect.sync(() => {
    run.doneEnqueued = true;
    Deferred.doneUnsafe(run.stopDelivery, Exit.void);
    Queue.shutdownUnsafe(run.queue);
    Deferred.doneUnsafe(run.nativeWaitDeferred, Exit.fail(error));
    Deferred.doneUnsafe(run.waitDeferred, Exit.fail(error));
  });

const isRunDeliveryStopped = (run: ActiveWorkerRun) => Deferred.isDoneUnsafe(run.stopDelivery);

// Received terminal frames get a bounded drain; either way, nothing is delivered once it returns.
const drainRunCallbacks = (run: ActiveWorkerRun) =>
  Deferred.await(run.waitDeferred).pipe(
    Effect.ignore,
    Effect.timeoutOption(RUN_CALLBACK_DRAIN_TIMEOUT),
    Effect.ensuring(
      Effect.suspend(() =>
        stopRunDelivery(
          run,
          toRunnerError(
            "run.wait",
            new Error("Cursor SDK run callbacks did not finish before teardown."),
          ),
        ),
      ),
    ),
  );

function toRunnerError(method: string, cause: unknown): CursorAgentSdk.CursorAgentSdkRunnerError {
  return CursorAgentSdk.isCursorAgentSdkRunnerError(cause)
    ? cause
    : new CursorAgentSdk.CursorAgentSdkRunnerError({ method, cause });
}

function fromSerializedFailure(
  failure: SerializedRunnerFailure,
): CursorAgentSdk.CursorAgentSdkRunnerError {
  return new CursorAgentSdk.CursorAgentSdkRunnerError({
    method: failure.method,
    cause: deserializeWorkerError(failure.cause),
  });
}

function workerExitError(method: string, exitCode: number | undefined, stderr: string) {
  const trimmedStderr = stderr.trim();
  const detail = `Cursor SDK worker exited unexpectedly${exitCode === undefined ? "" : ` (code ${exitCode})`}.`;
  return new CursorAgentSdk.CursorAgentSdkRunnerError({
    method,
    cause: new Error(
      detail,
      trimmedStderr.length > 0 ? { cause: new Error(trimmedStderr) } : undefined,
    ),
  });
}

interface SpawnedCursorWorker {
  /** Routes worker-side protocol logs to the session that produced them. */
  readonly protocolLoggers: Map<string, CursorAgentSdk.CursorAgentSdkProtocolLogger>;
  readonly sessionProtocolLoggers: Map<number, CursorAgentSdk.CursorAgentSdkProtocolLogger>;
  readonly nextId: () => number;
  readonly requestWithId: (
    id: number,
    frame: CursorWorkerRequest,
    method: string,
    callbacks?: {
      readonly onTransmitting?: () => void;
      readonly onWorkerRejected?: () => void;
    },
  ) => Effect.Effect<CursorWorkerResponsePayload, CursorAgentSdk.CursorAgentSdkRunnerError>;
  readonly request: (
    build: (id: number) => CursorWorkerRequest,
    method: string,
  ) => Effect.Effect<CursorWorkerResponsePayload, CursorAgentSdk.CursorAgentSdkRunnerError>;
  readonly registerRun: (
    sessionId: number,
    sendId: number,
    onStartupPhase: ActiveWorkerRun["onStartupPhase"],
  ) => Effect.Effect<ActiveWorkerRun>;
  readonly unregisterRun: (sendId: number) => Effect.Effect<void>;
  readonly settleSessionRuns: (sessionId: number) => Effect.Effect<void>;
  readonly setBackgroundShellListener: (
    sessionId: number,
    sendId: number,
    listener: BackgroundShellListener,
  ) => Effect.Effect<void>;
  readonly drainBackgroundShellStops: (sessionId: number) => Effect.Effect<void>;
  readonly closeBackgroundShellSession: (sessionId: number) => void;
  readonly isAlive: () => boolean;
  readonly ended: Effect.Effect<void>;
  readonly close: (graceful: boolean) => Effect.Effect<void>;
}

export const makeCursorAgentSdkProcessRunner = Effect.fn("makeCursorAgentSdkProcessRunner")(
  function* (options: {
    readonly resolveLaunch: Effect.Effect<CursorSdkWorkerLaunch>;
    readonly protocolLoggerFor: (
      input: CursorAgentSdk.CursorAgentSdkOpenInput,
    ) => CursorAgentSdk.CursorAgentSdkProtocolLogger | undefined;
    readonly onWorkerTerminated?: (exitCode: number | undefined) => void;
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const agentScope = yield* AgentScope;
    const hostEnvironment = yield* HostProcess.Environment;
    const runnerContext = yield* Effect.context<never>();
    const activeCleanups = new Set<Effect.Effect<void>>();
    // A worker can finish reaping before its terminal callbacks finish draining.
    const pendingRunDeliveries = new Set<ActiveWorkerRun>();

    yield* Effect.addFinalizer(() =>
      Effect.forEach(Array.from(activeCleanups), (cleanup) => cleanup.pipe(Effect.ignore), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            Effect.forEach(Array.from(pendingRunDeliveries), drainRunCallbacks, {
              concurrency: "unbounded",
              discard: true,
            }),
          ),
        ),
      ),
    );

    const spawnWorker = Effect.fn("CursorAgentSdkProcessRunner.spawnWorker")(
      function* (): Effect.fn.Return<
        SpawnedCursorWorker,
        CursorAgentSdk.CursorAgentSdkRunnerError
      > {
        const workerScope = yield* Scope.make();
        let activeCleanup: Effect.Effect<void> = Scope.close(workerScope, Exit.void).pipe(
          Effect.ignore,
        );
        activeCleanups.add(activeCleanup);

        const teardownScope = () =>
          Scope.close(workerScope, Exit.void).pipe(
            Effect.ignore,
            Effect.ensuring(
              Effect.sync(() => {
                activeCleanups.delete(activeCleanup);
              }),
            ),
          );

        const launch = yield* options.resolveLaunch.pipe(
          Effect.onError(() => teardownScope()),
          Effect.mapError((cause) => toRunnerError("worker.launch", cause)),
        );
        const env: NodeJS.ProcessEnv = {
          ...hostEnvironment,
          ...launch.env,
          ELECTRON_RUN_AS_NODE: "1",
        };
        const wrapped = yield* agentScope.wrap({
          command: launch.command,
          args: launch.args,
          name: "cursor-sdk",
          env,
          shared: true,
        });

        yield* Admission.beforeProducerOpen.pipe(
          Effect.onError(() => teardownScope()),
          Effect.mapError((cause) => toRunnerError("worker.spawn", cause)),
        );
        const handle = yield* Scope.provide(
          Effect.acquireRelease(
            spawner.spawn(
              ChildProcess.make(wrapped.command, wrapped.args, {
                stdin: { stream: "pipe", endOnDone: false },
                stdout: "pipe",
                stderr: "pipe",
                env,
                killSignal: "SIGTERM",
                forceKillAfter: WORKER_EXIT_TIMEOUT,
              }),
            ),
            (child) =>
              child
                .kill()
                .pipe(
                  Effect.ignore,
                  Effect.andThen(
                    wrapped.unit === undefined ? Effect.void : agentScope.stop(wrapped.unit),
                  ),
                ),
          ),
          workerScope,
        ).pipe(
          Effect.onError(() => teardownScope()),
          Effect.mapError((cause) => toRunnerError("worker.spawn", cause)),
        );

        yield* trackAgentProcess(agentScope, workerScope, handle.pid, "cursor");
        if (wrapped.unit !== undefined) yield* agentScope.hold(wrapped.unit, handle.pid);
        if (launch.registerProcess !== undefined) {
          const unregister = yield* Effect.try({
            try: () => launch.registerProcess!(handle.pid),
            catch: (cause) => toRunnerError("worker.register", cause),
          }).pipe(Effect.onError(() => teardownScope()));
          yield* Scope.addFinalizer(workerScope, Effect.sync(unregister));
        }

        const writeMutex = yield* Semaphore.make(1);
        const closed = yield* Ref.make(false);
        const protocolLoggers = new Map<string, CursorAgentSdk.CursorAgentSdkProtocolLogger>();
        const sessionProtocolLoggers = new Map<
          number,
          CursorAgentSdk.CursorAgentSdkProtocolLogger
        >();
        const closedDone = yield* Deferred.make<void>();
        const endedDone = yield* Deferred.make<void>();
        const stdoutDone = yield* Deferred.make<void>();
        const stderrDone = yield* Deferred.make<void>();
        let nextRequestId = 0;
        let stderrTail = "";
        let closing = false;
        let terminated: { readonly exitCode: number | undefined } | undefined;

        const pendingRequests = new Map<
          number,
          {
            readonly method: string;
            readonly deferred: Deferred.Deferred<
              CursorWorkerResponsePayload,
              CursorAgentSdk.CursorAgentSdkRunnerError
            >;
            readonly onWorkerRejected?: (() => void) | undefined;
          }
        >();
        const activeRuns = new Map<number, ActiveWorkerRun>();
        const backgroundShellSessions = new Map<
          number,
          {
            readonly listeners: Map<number, BackgroundShellListener>;
            readonly queue: Queue.Queue<BackgroundShellDelivery | null>;
            closed: boolean;
          }
        >();
        const activeBackgroundShells = new Map<
          string,
          {
            readonly sessionId: number;
            readonly id: string;
            readonly pid: number | undefined;
            readonly command: string;
            readonly listener: BackgroundShellListener;
          }
        >();
        const pendingShellStops = new Map<string, Fiber.Fiber<void, never>>();

        // Untraced: internal shutdown helper already covered by the enclosing operation span.
        const failAllPending = Effect.fnUntraced(function* (exitCode: number | undefined) {
          const wasTerminated = terminated !== undefined;
          if (!wasTerminated) {
            terminated = { exitCode };
          }
          yield* Deferred.succeed(endedDone, undefined);
          const pending = Array.from(pendingRequests.entries());
          pendingRequests.clear();
          for (const [, entry] of pending) {
            yield* Deferred.fail(
              entry.deferred,
              workerExitError(entry.method, exitCode, stderrTail),
            );
          }
          const runError = workerExitError("run.wait", exitCode, stderrTail);
          for (const run of activeRuns.values()) {
            if (!run.doneEnqueued) {
              yield* stopRunDelivery(run, runError);
            } else if (!wasTerminated) {
              // Reaping the worker can proceed while already-received frames drain locally.
              yield* Effect.forkDetach(drainRunCallbacks(run));
            }
          }
          // Background shells live in the worker's process tree, so a dead worker ends them too.
          for (const [key, shell] of activeBackgroundShells) {
            activeBackgroundShells.delete(key);
            const sessionState = backgroundShellSessions.get(shell.sessionId);
            if (sessionState !== undefined && !sessionState.closed) {
              Queue.offerUnsafe(sessionState.queue, {
                listener: shell.listener,
                event: {
                  type: "ended",
                  id: shell.id,
                  pid: shell.pid,
                  command: shell.command,
                  completionUnconfirmed: true,
                  stopped: true,
                  exitCode: undefined,
                  outputPath: undefined,
                },
              });
            }
          }
          for (const sessionState of backgroundShellSessions.values()) {
            if (!sessionState.closed) {
              sessionState.closed = true;
              Queue.offerUnsafe(sessionState.queue, null);
            }
          }
          if (!wasTerminated && options.onWorkerTerminated !== undefined) {
            const notify = options.onWorkerTerminated;
            yield* Effect.try({
              try: () => notify(exitCode),
              catch: () => undefined,
            }).pipe(Effect.ignore);
          }
          if (!wasTerminated && !closing) {
            // Reap the dead worker's scope immediately instead of waiting for old sessions to idle out.
            yield* Effect.forkDetach(close(false).pipe(Effect.ignore));
          }
        });

        const handleLine = (line: string): Effect.Effect<void> => {
          if (line.trim().length === 0) return Effect.void;
          let parsed: CursorWorkerMessage;
          try {
            parsed = decodeWorkerFrame(line) as CursorWorkerMessage;
          } catch {
            return Effect.void;
          }
          switch (parsed.type) {
            case "response": {
              const entry = pendingRequests.get(parsed.id);
              if (entry === undefined) return Effect.void;
              pendingRequests.delete(parsed.id);
              if (parsed.ok) {
                return Deferred.succeed(entry.deferred, parsed.result).pipe(Effect.asVoid);
              }
              entry.onWorkerRejected?.();
              return Deferred.fail(entry.deferred, fromSerializedFailure(parsed.error)).pipe(
                Effect.asVoid,
              );
            }
            case "delta": {
              const run = activeRuns.get(parsed.sendId);
              if (run !== undefined && !run.doneEnqueued) {
                run.silence.progress(parsed.update);
                Queue.offerUnsafe(run.queue, { _tag: "delta", update: parsed.update });
              }
              return Effect.void;
            }
            case "promptReady": {
              const run = activeRuns.get(parsed.sendId);
              // A stopped run never confirms, so its prepared prompt is not sent.
              return run === undefined || isRunDeliveryStopped(run)
                ? Effect.void
                : Deferred.succeed(run.promptReady, undefined).pipe(Effect.asVoid);
            }
            case "startupPhase": {
              const run = activeRuns.get(parsed.sendId);
              if (run === undefined || isRunDeliveryStopped(run)) return Effect.void;
              return run.onStartupPhase?.(parsed.phase) ?? Effect.void;
            }
            case "runNativeDone": {
              const run = activeRuns.get(parsed.sendId);
              if (run === undefined || run.doneEnqueued) return Effect.void;
              run.silence.progress();
              return (
                parsed.ok
                  ? Deferred.succeed(run.nativeWaitDeferred, deserializeRunResult(parsed.result))
                  : Deferred.fail(run.nativeWaitDeferred, fromSerializedFailure(parsed.error))
              ).pipe(Effect.asVoid);
            }
            case "runDone": {
              const run = activeRuns.get(parsed.sendId);
              if (run !== undefined && !run.doneEnqueued) {
                run.doneEnqueued = true;
                if (!Deferred.isDoneUnsafe(run.nativeWaitDeferred)) {
                  Deferred.doneUnsafe(
                    run.nativeWaitDeferred,
                    Effect.fail(
                      toRunnerError(
                        "run.wait",
                        new Error("Cursor SDK native run result is missing."),
                      ),
                    ),
                  );
                }
                const shells = backgroundShellSessions.get(run.sessionId);
                const shellBarrier =
                  parsed.ok &&
                  parsed.backgroundShellRosterClosed === true &&
                  shells !== undefined &&
                  !shells.closed &&
                  shells.listeners.has(parsed.sendId)
                    ? Deferred.makeUnsafe<void>()
                    : undefined;
                if (shellBarrier !== undefined)
                  Queue.offerUnsafe(shells!.queue, { barrier: shellBarrier });
                Queue.offerUnsafe(
                  run.queue,
                  parsed.ok
                    ? {
                        _tag: "done",
                        ok: true,
                        result: deserializeRunResult(parsed.result),
                        ...(shellBarrier === undefined ? {} : { shellBarrier }),
                      }
                    : { _tag: "done", ok: false, error: fromSerializedFailure(parsed.error) },
                );
              }
              return Effect.void;
            }
            case "protocolLog": {
              const logger =
                (parsed.sessionId === undefined
                  ? undefined
                  : sessionProtocolLoggers.get(parsed.sessionId)) ??
                protocolLoggers.get(parsed.providerSessionId);
              return logger === undefined ? Effect.void : logger(parsed.event).pipe(Effect.ignore);
            }
            case "backgroundShell": {
              const sessionState = backgroundShellSessions.get(parsed.sessionId);
              if (sessionState === undefined || sessionState.closed) return Effect.void;
              const key = `${parsed.sessionId}:${parsed.sendId}:${parsed.event.id}`;
              if (parsed.event.type === "started") {
                const listener = sessionState.listeners.get(parsed.sendId);
                if (listener === undefined || activeBackgroundShells.has(key)) return Effect.void;
                activeRuns.get(parsed.sendId)?.silence.progress();
                const { id, pid, command } = parsed.event;
                activeBackgroundShells.set(key, {
                  sessionId: parsed.sessionId,
                  id,
                  pid,
                  command,
                  listener,
                });
                const stop = () => {
                  const stopFiber = Effect.runForkWith(runnerContext)(
                    request(
                      (reqId) => ({
                        id: reqId,
                        type: "stopBackgroundShell",
                        sessionId: parsed.sessionId,
                        sendId: parsed.sendId,
                        shellId: id,
                      }),
                      "shell.stop",
                    ).pipe(Effect.ignore),
                  );
                  pendingShellStops.set(key, stopFiber);
                  stopFiber.addObserver(() => {
                    if (pendingShellStops.get(key) === stopFiber) {
                      pendingShellStops.delete(key);
                    }
                  });
                };
                Queue.offerUnsafe(sessionState.queue, {
                  listener,
                  event: { type: "started", id, pid, command, stop },
                  startingRun: activeRuns.get(parsed.sendId),
                });
                return Effect.void;
              }
              const shell = activeBackgroundShells.get(key);
              if (shell === undefined) return Effect.void;
              activeRuns.get(parsed.sendId)?.silence.progress();
              activeBackgroundShells.delete(key);
              Queue.offerUnsafe(sessionState.queue, {
                listener: shell.listener,
                event: {
                  type: "ended",
                  id: parsed.event.id,
                  ...(parsed.event.completionUnconfirmed === true
                    ? { completionUnconfirmed: true }
                    : {}),
                  pid: parsed.event.pid,
                  command: parsed.event.command,
                  stopped: parsed.event.stopped,
                  exitCode: parsed.event.exitCode,
                  outputPath: parsed.event.outputPath,
                },
              });
              return Effect.void;
            }
          }
        };

        yield* handle.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stderrTail += chunk;
              if (stderrTail.length > MAX_STDERR_CHARS) {
                stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
              }
            }),
          ),
          Effect.ignore,
          Effect.ensuring(Deferred.succeed(stderrDone, undefined).pipe(Effect.asVoid)),
          Effect.forkIn(workerScope),
        );

        yield* handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(handleLine),
          Effect.ignore,
          Effect.ensuring(
            Deferred.succeed(stdoutDone, undefined).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (terminated !== undefined) return Effect.void;
                  return handle.exitCode.pipe(
                    Effect.map((code) => Number(code)),
                    Effect.timeoutOption(Duration.millis(250)),
                    Effect.orElseSucceed(() => Option.none<number>()),
                    Effect.flatMap((exitCode) =>
                      Deferred.await(stderrDone).pipe(
                        Effect.timeoutOption(Duration.millis(500)),
                        Effect.andThen(failAllPending(Option.getOrUndefined(exitCode))),
                      ),
                    ),
                  );
                }),
              ),
            ),
          ),
          Effect.forkIn(workerScope),
        );

        yield* handle.exitCode.pipe(
          Effect.map((code) => Number(code)),
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap((exitCode) =>
            // Drain buffered stdout replies and stderr tail before failing remaining requests.
            Effect.all([Deferred.await(stdoutDone), Deferred.await(stderrDone)], {
              concurrency: "unbounded",
              discard: true,
            }).pipe(
              Effect.timeoutOption(Duration.millis(500)),
              Effect.andThen(failAllPending(exitCode)),
            ),
          ),
          Effect.forkIn(workerScope),
        );

        const writeFrame = (
          frame: CursorWorkerRequest,
          method: string,
          onTransmitting?: () => void,
        ) =>
          writeMutex.withPermits(1)(
            Effect.suspend(() => {
              if (terminated !== undefined) {
                return Effect.fail(workerExitError(method, terminated.exitCode, stderrTail));
              }
              onTransmitting?.();
              return Stream.run(
                Stream.encodeText(Stream.make(encodeWorkerFrame(frame))),
                handle.stdin,
              ).pipe(Effect.mapError((cause) => toRunnerError(method, cause)));
            }),
          );

        // Untraced: callers own the enclosing RPC operation span.
        const requestWithId = Effect.fnUntraced(function* (
          id: number,
          frame: CursorWorkerRequest,
          method: string,
          callbacks?: {
            readonly onTransmitting?: () => void;
            readonly onWorkerRejected?: () => void;
          },
        ) {
          if (terminated !== undefined) {
            return yield* workerExitError(method, terminated.exitCode, stderrTail);
          }
          const deferred = yield* Deferred.make<
            CursorWorkerResponsePayload,
            CursorAgentSdk.CursorAgentSdkRunnerError
          >();
          pendingRequests.set(id, {
            method,
            deferred,
            ...(callbacks?.onWorkerRejected === undefined
              ? {}
              : { onWorkerRejected: callbacks.onWorkerRejected }),
          });
          return yield* writeFrame(frame, method, callbacks?.onTransmitting).pipe(
            Effect.andThen(Deferred.await(deferred)),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                pendingRequests.delete(id);
              }),
            ),
            Effect.onError(() =>
              Effect.sync(() => {
                pendingRequests.delete(id);
              }),
            ),
          );
        });

        const nextId = () => ++nextRequestId;

        const request = (
          build: (id: number) => CursorWorkerRequest,
          method: string,
        ): Effect.Effect<CursorWorkerResponsePayload, CursorAgentSdk.CursorAgentSdkRunnerError> =>
          Effect.suspend(() => {
            const id = nextId();
            return requestWithId(id, build(id), method);
          });

        // Untraced: called from close/finalizer boundaries that already hold a span.
        const close: (graceful: boolean) => Effect.Effect<void> = Effect.fnUntraced(function* (
          graceful: boolean,
        ) {
          closing = true;
          if (yield* Ref.getAndSet(closed, true)) {
            return yield* Deferred.await(closedDone);
          }
          const gracefulShutdown =
            graceful && terminated === undefined
              ? request((id) => ({ id, type: "close" }), "agent.close").pipe(
                  Effect.timeoutOption(WORKER_CLOSE_TIMEOUT),
                  Effect.ignore,
                  Effect.andThen(
                    handle.exitCode.pipe(Effect.timeoutOption(WORKER_EXIT_TIMEOUT), Effect.ignore),
                  ),
                )
              : Effect.void;
          yield* gracefulShutdown.pipe(
            Effect.ensuring(
              failAllPending(terminated?.exitCode).pipe(
                Effect.andThen(Effect.suspend(teardownScope)),
                Effect.ensuring(Deferred.succeed(closedDone, undefined).pipe(Effect.asVoid)),
              ),
            ),
          );
        });

        // Replace the raw scope closer with forced worker teardown so runner shutdown settles runs.
        activeCleanups.delete(activeCleanup);
        activeCleanup = close(false);
        activeCleanups.add(activeCleanup);

        // Untraced: per-send registration inside CursorAgentSdkSession.send.
        const registerRun = Effect.fnUntraced(function* (
          sessionId: number,
          sendId: number,
          onStartupPhase: ActiveWorkerRun["onStartupPhase"],
        ) {
          const queue = yield* Queue.unbounded<RunQueueItem>();
          const nativeWaitDeferred = yield* Deferred.make<
            RunResult,
            CursorAgentSdk.CursorAgentSdkRunnerError
          >();
          const waitDeferred = yield* Deferred.make<
            RunResult,
            CursorAgentSdk.CursorAgentSdkRunnerError
          >();
          const state: ActiveWorkerRun = {
            sessionId,
            queue,
            silence: yield* makeRunSilence,
            nativeWaitDeferred,
            waitDeferred,
            stopDelivery: yield* Deferred.make<void>(),
            onStartupPhase,
            promptReady: yield* Deferred.make<void>(),
            doneEnqueued: false,
            backgroundShellRosterClosed: false,
            shellStartDeliveryFailed: false,
          };
          activeRuns.set(sendId, state);
          pendingRunDeliveries.add(state);
          return state;
        });

        // Untraced: settles only runs belonging to a closed session without disturbing peers.
        const settleSessionRuns = (sessionId: number) =>
          Effect.suspend(() => {
            const error = new CursorAgentSdk.CursorAgentSdkRunnerError({
              method: "run.wait",
              cause: new Error("Cursor SDK session was closed."),
            });
            return Effect.forEach(
              Array.from(activeRuns.values()).filter((run) => run.sessionId === sessionId),
              (run) => (run.doneEnqueued ? drainRunCallbacks(run) : stopRunDelivery(run, error)),
              { concurrency: "unbounded", discard: true },
            );
          });

        return {
          protocolLoggers,
          sessionProtocolLoggers,
          nextId,
          requestWithId,
          request,
          registerRun,
          unregisterRun: (sendId) =>
            Effect.sync(() => {
              const run = activeRuns.get(sendId);
              if (run !== undefined) pendingRunDeliveries.delete(run);
              activeRuns.delete(sendId);
            }),
          settleSessionRuns,
          // Untraced: called inside session.send which already carries a span.
          setBackgroundShellListener: Effect.fnUntraced(function* (
            sessionId: number,
            sendId: number,
            listener: BackgroundShellListener,
          ) {
            const existing = backgroundShellSessions.get(sessionId);
            if (existing !== undefined && !existing.closed) {
              // Start callbacks can arrive after runDone. Active shells keep their own listener.
              existing.listeners.set(sendId, listener);
              if (existing.listeners.size > RECENT_SHELL_SENDS) {
                const oldest = existing.listeners.keys().next();
                if (!oldest.done) existing.listeners.delete(oldest.value);
              }
              return;
            }
            const queue = yield* Queue.unbounded<BackgroundShellDelivery | null>();
            const state = { listeners: new Map([[sendId, listener]]), queue, closed: false };
            backgroundShellSessions.set(sessionId, state);
            // Detached from workerScope so synthesized ended events finish draining on worker crash.
            yield* Effect.forkDetach(
              Effect.gen(function* () {
                while (true) {
                  const delivery = yield* Queue.take(queue);
                  if (delivery === null) return;
                  if ("barrier" in delivery) yield* Deferred.succeed(delivery.barrier, undefined);
                  else {
                    const delivered = yield* Effect.exit(delivery.listener(delivery.event));
                    if (Exit.isFailure(delivered) && delivery.startingRun !== undefined)
                      delivery.startingRun.shellStartDeliveryFailed = true;
                  }
                }
              }),
            );
          }),
          drainBackgroundShellStops: (sessionId) =>
            Effect.suspend(() => {
              const prefix = `${sessionId}:`;
              const fibers: Array<Fiber.Fiber<void, never>> = [];
              for (const [key, fiber] of pendingShellStops) {
                if (key.startsWith(prefix)) fibers.push(fiber);
              }
              if (fibers.length === 0) return Effect.void;
              return Effect.forEach(fibers, (fiber) => Fiber.await(fiber), {
                concurrency: "unbounded",
                discard: true,
              }).pipe(Effect.timeoutOption(WORKER_CLOSE_TIMEOUT), Effect.asVoid);
            }),
          closeBackgroundShellSession: (sessionId) => {
            const prefix = `${sessionId}:`;
            for (const key of activeBackgroundShells.keys()) {
              if (key.startsWith(prefix)) activeBackgroundShells.delete(key);
            }
            const state = backgroundShellSessions.get(sessionId);
            if (state !== undefined) {
              backgroundShellSessions.delete(sessionId);
              if (!state.closed) {
                state.closed = true;
                Queue.offerUnsafe(state.queue, null);
              }
            }
          },
          isAlive: () => terminated === undefined && !closing,
          ended: Deferred.await(endedDone),
          close,
        };
      },
    );

    // Every session and text generation shares one worker: a process per session duplicates the
    // SDK's ~250 MB baseline and pages the host under concurrent threads. Idle, the worker exits.
    interface WorkerLease {
      readonly worker: SpawnedCursorWorker;
      users: number;
    }
    let shared: WorkerLease | undefined;
    const sharedLock = yield* Semaphore.make(1);
    const acquireWorker = sharedLock.withPermits(1)(
      Effect.suspend(() => {
        if (shared !== undefined && shared.worker.isAlive()) {
          shared.users += 1;
          return Effect.succeed(shared);
        }
        return spawnWorker().pipe(
          Effect.map((worker) => {
            const lease: WorkerLease = { worker, users: 1 };
            shared = lease;
            return lease;
          }),
        );
      }),
    );
    const releaseWorker = (lease: WorkerLease) =>
      sharedLock
        .withPermits(1)(
          Effect.sync(() => {
            lease.users -= 1;
            if (lease.users > 0) return false;
            if (shared === lease) shared = undefined;
            return true;
          }),
        )
        .pipe(
          Effect.flatMap((shouldClose) => (shouldClose ? lease.worker.close(true) : Effect.void)),
        );

    return CursorAgentSdk.CursorAgentSdkRunner.of({
      open: Effect.fn("CursorAgentSdkProcessRunner.open")(function* (input) {
        const protocolLogger = options.protocolLoggerFor(input);
        const log = (event: CursorAgentSdk.CursorAgentSdkProtocolLogEvent) =>
          protocolLogger === undefined ? Effect.void : protocolLogger(event);

        yield* log({
          direction: "outgoing",
          stage: "decoded",
          payload: {
            type: "agent.open",
            operation: input.operation,
            ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
            options: CursorAgentSdk.loggedCursorAgentOptions(input.options),
          },
        });

        const lease = yield* acquireWorker;
        const { worker } = lease;
        // A stalled writer may still hold the agent. Reap the owned worker before returning
        // a timeout, so it cannot publish late output or accept another send.
        const closeStalledWorker = (error: CursorAgentSdk.CursorAgentSdkRunnerError) =>
          isCursorWorkerTimeout(error.cause) ? worker.close(false) : Effect.void;
        const sessionId = worker.nextId();
        if (protocolLogger !== undefined) {
          worker.protocolLoggers.set(input.providerSessionId, protocolLogger);
          worker.sessionProtocolLoggers.set(sessionId, protocolLogger);
        }
        let openTransmitted = false;
        let openRejected = false;
        let opened = false;
        let sessionClosed = false;
        let handedOff = false;
        const forgetLogger = Effect.sync(() => {
          worker.closeBackgroundShellSession(sessionId);
          worker.sessionProtocolLoggers.delete(sessionId);
          if (worker.protocolLoggers.get(input.providerSessionId) === protocolLogger) {
            worker.protocolLoggers.delete(input.providerSessionId);
          }
        });
        const sessionClosedDone = yield* Deferred.make<void>();
        const sessionCloseAcknowledged = yield* Deferred.make<boolean>();
        const settleClosedSession = worker
          .settleSessionRuns(sessionId)
          .pipe(Effect.ensuring(Deferred.succeed(sessionClosedDone, undefined)));
        const requestWorkerSessionClose = (timeout: Duration.Duration) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              // Only the first request can prove closure: a second would find the session removed.
              if (sessionClosed) {
                const reply = yield* restore(
                  Deferred.await(sessionCloseAcknowledged).pipe(Effect.timeoutOption(timeout)),
                );
                return Option.getOrElse(reply, () => false);
              }
              sessionClosed = true;
              return yield* restore(
                worker.drainBackgroundShellStops(sessionId).pipe(
                  Effect.andThen(
                    worker.request(
                      (id) => ({ id, type: "closeSession", sessionId }),
                      "agent.close",
                    ),
                  ),
                  Effect.timeoutOption(timeout),
                  Effect.map(Option.isSome),
                  Effect.orElseSucceed(() => false),
                ),
              ).pipe(
                Effect.onExit((exit) =>
                  Deferred.succeed(sessionCloseAcknowledged, Exit.isSuccess(exit) && exit.value),
                ),
              );
            }),
          );
        const closeWorkerSession = requestWorkerSessionClose(WORKER_CLOSE_TIMEOUT).pipe(
          Effect.asVoid,
          Effect.ensuring(settleClosedSession),
        );
        const retireSilentSession = yield* Effect.cached(
          Effect.suspend(() =>
            lease.users > 1
              ? requestWorkerSessionClose(SILENT_SESSION_CLOSE_TIMEOUT).pipe(
                  Effect.flatMap((acknowledged) =>
                    acknowledged ? Effect.void : worker.close(false),
                  ),
                  Effect.ensuring(settleClosedSession),
                )
              : worker.close(false),
          ),
        );
        const release = (closeInWorker: boolean) =>
          (closeInWorker ? closeWorkerSession : Effect.void).pipe(
            Effect.ensuring(forgetLogger),
            Effect.ensuring(releaseWorker(lease)),
          );
        return yield* Effect.gen(function* () {
          yield* Admission.beforeProducerOpen.pipe(
            Effect.mapError((cause) => toRunnerError(`agent.${input.operation}`, cause)),
          );
          const openedAgent = (yield* worker.requestWithId(
            sessionId,
            {
              id: sessionId,
              type: "open",
              operation: input.operation,
              ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
              ...(input.storeCwd === undefined ? {} : { storeCwd: input.storeCwd }),
              options: input.options,
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
            },
            `agent.${input.operation}`,
            {
              onTransmitting: () => {
                openTransmitted = true;
              },
              onWorkerRejected: () => {
                openRejected = true;
              },
            },
          )) as { readonly agentId: string };
          opened = true;

          const agentId = openedAgent.agentId;
          yield* log({
            direction: "incoming",
            stage: "decoded",
            payload: {
              type: "agent.opened",
              agentId,
            },
          });

          const closeSession = yield* Effect.cached(
            log({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "agent.close",
                agentId,
              },
            }).pipe(Effect.andThen(release(true))),
          );

          const session = {
            agentId,
            send: Effect.fn("CursorAgentSdkSession.send")(function* (sendInput) {
              const loggedOptions = CursorAgentSdk.loggedCursorSendOptions(sendInput.options);
              yield* sendInput.resume === true
                ? log({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: { type: "run.resume", options: loggedOptions },
                  })
                : log({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "run.start",
                      message: sendInput.message,
                      options: loggedOptions,
                    },
                  });

              const sendId = worker.nextId();
              if (sendInput.onBackgroundShell !== undefined) {
                yield* worker.setBackgroundShellListener(
                  sessionId,
                  sendId,
                  sendInput.onBackgroundShell,
                );
              }
              const runState = yield* worker.registerRun(
                sessionId,
                sendId,
                sendInput.onStartupPhase,
              );
              let transmitted = false;
              let acknowledged = false;
              let rejectedByWorker = false;
              let runHandedOff = false;
              const sendMethod = sendInput.resume === true ? "run.resume" : "run.start";
              const { onPromptReady } = sendInput;
              // Fails the send, or never ends: only the worker's answer says the run started.
              const confirmPrompt =
                onPromptReady === undefined
                  ? Effect.never
                  : Deferred.await(runState.promptReady).pipe(
                      Effect.andThen(onPromptReady),
                      Effect.andThen(
                        worker.request((id) => ({ id, type: "confirmPrompt", sendId }), sendMethod),
                      ),
                      Effect.mapError((cause) => toRunnerError(sendMethod, cause)),
                      Effect.andThen(Effect.never),
                    );
              return yield* Effect.gen(function* () {
                const sendRequest = worker.requestWithId(
                  sendId,
                  {
                    id: sendId,
                    type: "send",
                    sessionId,
                    message: sendInput.message,
                    ...(sendInput.options === undefined ? {} : { options: sendInput.options }),
                    ...(sendInput.summarize === undefined
                      ? {}
                      : { summarize: sendInput.summarize }),
                    ...(sendInput.resume === undefined ? {} : { resume: sendInput.resume }),
                    ...(sendInput.onBackgroundShell === undefined
                      ? {}
                      : { listenBackgroundShells: true }),
                    ...(onPromptReady === undefined ? {} : { confirmPrompt: true }),
                  },
                  sendMethod,
                  {
                    onTransmitting: () => {
                      transmitted = true;
                    },
                    onWorkerRejected: () => {
                      rejectedByWorker = true;
                    },
                  },
                );
                const started = (yield* (
                  onPromptReady === undefined
                    ? sendRequest
                    : Effect.raceFirst(sendRequest, confirmPrompt)
                ).pipe(
                  withSendReplyDeadline,
                  Effect.mapError((cause) => toRunnerError(sendMethod, cause)),
                  Effect.tapError(closeStalledWorker),
                )) as { readonly runId: string; readonly agentId: string };
                acknowledged = true;
                runState.silence.progress();

                const { runId } = started;
                yield* log({
                  direction: "incoming",
                  stage: "decoded",
                  payload: {
                    type: "run.started",
                    runId,
                    agentId: started.agentId,
                  },
                });

                // Consume deltas and terminal completion sequentially from one FIFO queue so every
                // preceding onDelta finishes before run.wait resolves, matching the in-process runner.
                yield* Effect.gen(function* () {
                  let callbackFailure: { readonly cause: unknown } | undefined;
                  // Every callback re-checks the latch right before it starts: an earlier callback
                  // may have blocked uninterruptibly past session.close.
                  const stopped = () => isRunDeliveryStopped(runState);
                  while (!stopped()) {
                    const item = yield* Queue.take(runState.queue);
                    if (stopped()) return;
                    if (item._tag === "delta") {
                      if (callbackFailure !== undefined) continue;
                      const deltaExit = yield* Effect.exit(
                        log({
                          direction: "incoming",
                          stage: "decoded",
                          payload: {
                            type: "interaction.update",
                            runId,
                            update: item.update,
                          },
                        }).pipe(
                          Effect.andThen(
                            Effect.suspend(() =>
                              stopped()
                                ? Effect.void
                                : (sendInput.onDelta?.(item.update) ?? Effect.void),
                            ),
                          ),
                        ),
                      );
                      if (Exit.isFailure(deltaExit)) {
                        callbackFailure = { cause: Cause.squash(deltaExit.cause) };
                      }
                      continue;
                    }
                    if (!item.ok) {
                      yield* Deferred.fail(runState.waitDeferred, item.error);
                      return;
                    }
                    if (callbackFailure !== undefined) {
                      yield* Deferred.fail(
                        runState.waitDeferred,
                        toRunnerError("run.wait", callbackFailure.cause),
                      );
                      return;
                    }
                    if (item.shellBarrier !== undefined) {
                      yield* Deferred.await(item.shellBarrier);
                      if (stopped()) return;
                      runState.backgroundShellRosterClosed = !runState.shellStartDeliveryFailed;
                    }
                    yield* log({
                      direction: "incoming",
                      stage: "decoded",
                      payload: {
                        type: "run.completed",
                        result: item.result,
                      },
                    });
                    yield* Deferred.succeed(runState.waitDeferred, item.result);
                    return;
                  }
                }).pipe(
                  Effect.raceFirst(Deferred.await(runState.stopDelivery)),
                  Effect.ensuring(worker.unregisterRun(sendId)),
                  Effect.forkDetach,
                );

                const matchRunResult = Effect.flatMap((result: RunResult) =>
                  result.id === runId
                    ? Effect.succeed(result)
                    : Effect.fail(
                        toRunnerError(
                          "run.wait",
                          new Error("Cursor SDK worker returned a different run."),
                        ),
                      ),
                );
                const run = {
                  runId,
                  agentId: started.agentId,
                  nativeWait: Deferred.await(runState.nativeWaitDeferred).pipe(matchRunResult),
                  backgroundShellRosterClosed: Effect.sync(
                    () => runState.backgroundShellRosterClosed,
                  ),
                  wait: Deferred.await(runState.waitDeferred).pipe(
                    Effect.raceFirst(
                      runState.silence
                        .untilSilent(() => runState.doneEnqueued)
                        .pipe(Effect.mapError((cause) => toRunnerError("run.wait", cause))),
                    ),
                    Effect.tapError((error) =>
                      isCursorWorkerTimeout(error.cause)
                        ? Deferred.fail(runState.waitDeferred, error).pipe(
                            Effect.andThen(retireSilentSession),
                            Effect.uninterruptible,
                          )
                        : Effect.void,
                    ),
                    matchRunResult,
                  ),
                  steer: Effect.fn("CursorAgentSdkRun.steer")((text: string) =>
                    log({
                      direction: "outgoing",
                      stage: "decoded",
                      payload: {
                        type: "run.steer",
                        runId,
                        text,
                      },
                    }).pipe(
                      Effect.andThen(
                        worker.request(
                          (id) => ({ id, type: "steer", sendId, text }),
                          "run.steer",
                        ) as Effect.Effect<
                          SteerAckOutcome,
                          CursorAgentSdk.CursorAgentSdkRunnerError
                        >,
                      ),
                      Effect.tap((outcome) =>
                        log({
                          direction: "incoming",
                          stage: "decoded",
                          payload: {
                            type: "run.steered",
                            runId,
                            outcome,
                          },
                        }),
                      ),
                    ),
                  ),
                  cancel: log({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "run.cancel",
                      runId,
                    },
                  }).pipe(
                    Effect.andThen(
                      worker.request((id) => ({ id, type: "cancel", sendId }), "run.cancel"),
                    ),
                    Effect.asVoid,
                  ),
                } satisfies CursorAgentSdk.CursorAgentSdkRun;
                runHandedOff = true;
                return run;
              }).pipe(
                Effect.ensuring(
                  Effect.suspend(() => {
                    if (runHandedOff) return Effect.void;
                    const stopRun = acknowledged
                      ? worker
                          .request((id) => ({ id, type: "cancel", sendId }), "run.cancel")
                          .pipe(
                            Effect.timeoutOption(WORKER_CLOSE_TIMEOUT),
                            // Other threads share the worker; closing this agent stops the run.
                            Effect.flatMap(
                              Option.match({
                                onNone: () => closeWorkerSession,
                                onSome: () => Effect.void,
                              }),
                            ),
                            Effect.catch(() => closeWorkerSession),
                          )
                      : transmitted && !rejectedByWorker
                        ? // A send interrupted after hitting stdin may still start in the worker.
                          closeWorkerSession
                        : Effect.void;
                    return stopRun.pipe(Effect.ensuring(worker.unregisterRun(sendId)));
                  }),
                ),
              );
            }),
            listMessages: log({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "agent.messages.list",
                agentId,
              },
            }).pipe(
              Effect.andThen(
                worker.request(
                  (id) => ({ id, type: "listMessages", sessionId }),
                  "agent.messages.list",
                ) as Effect.Effect<
                  ReadonlyArray<AgentMessage>,
                  CursorAgentSdk.CursorAgentSdkRunnerError
                >,
              ),
              Effect.tap((messages) =>
                log({
                  direction: "incoming",
                  stage: "decoded",
                  payload: {
                    type: "agent.messages",
                    agentId,
                    messages,
                  },
                }),
              ),
            ),
            readContextUsage: worker
              .request(
                (id) => ({ id, type: "readContextUsage", sessionId }),
                "agent.checkpoint.load",
              )
              .pipe(
                Effect.map((result) =>
                  result === null ? undefined : (result as CursorAgentSdk.CursorContextUsage),
                ),
              ),
            runCheckpointed: Effect.fn("CursorAgentSdkSession.runCheckpointed")(function* (
              runId?: string,
            ) {
              const sessionClosedError = () =>
                toRunnerError("agent.run.get", new Error("Cursor SDK session was closed."));
              if (sessionClosed) return yield* sessionClosedError();
              const result = yield* worker.request(
                (id) => ({
                  id,
                  type: "runCheckpointed",
                  sessionId,
                  ...(runId === undefined ? {} : { runId }),
                }),
                "agent.run.get",
              );
              if (sessionClosed) return yield* sessionClosedError();
              if (typeof result !== "boolean") {
                return yield* toRunnerError(
                  "agent.run.get",
                  new Error("Cursor SDK worker did not return a checkpoint-presence result."),
                );
              }
              return result;
            }),
            rewindAfterRun: (runId) =>
              log({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "agent.rewind", agentId, afterRunId: runId },
              }).pipe(
                Effect.andThen(
                  worker.request(
                    (id) => ({ id, type: "rewindAfterRun", sessionId, runId }),
                    "agent.rewind",
                  ),
                ),
                Effect.asVoid,
              ),
            isAlive: () => !sessionClosed && worker.isAlive(),
            ended: Effect.raceFirst(Deferred.await(sessionClosedDone), worker.ended),
            close: closeSession,
          } satisfies CursorAgentSdk.CursorAgentSdkSession;
          handedOff = true;
          return session;
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              handedOff ? Effect.void : release(opened || (openTransmitted && !openRejected)),
            ),
          ),
        );
      }),
      textGenerate: Effect.fn("CursorAgentSdkProcessRunner.textGenerate")(function* (input) {
        const lease = yield* acquireWorker;
        const { worker } = lease;
        const textGenerateId = worker.nextId();
        return yield* worker
          .requestWithId(
            textGenerateId,
            {
              id: textGenerateId,
              type: "textGenerate",
              prompt: input.prompt,
              apiKey: input.apiKey,
              model: input.model,
              cwd: input.cwd,
              stateRoot: input.stateRoot,
            },
            "textGenerate",
          )
          .pipe(
            Effect.map((result) => deserializeRunResult(result as SerializedRunResult)),
            Effect.onInterrupt(() =>
              worker
                .request(
                  (id) => ({ id, type: "cancelTextGenerate", textGenerateId }),
                  "textGenerate",
                )
                .pipe(Effect.timeoutOption(WORKER_CLOSE_TIMEOUT), Effect.ignore),
            ),
            Effect.ensuring(releaseWorker(lease)),
          );
      }),
      assertComplete: Effect.void,
    });
  },
);

export const layer = (resolveLaunch: Effect.Effect<CursorSdkWorkerLaunch>) =>
  Layer.effect(
    CursorAgentSdk.CursorAgentSdkRunner,
    Effect.gen(function* () {
      const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
      return yield* makeCursorAgentSdkProcessRunner({
        resolveLaunch,
        protocolLoggerFor: (input) =>
          CursorAgentSdk.makeCursorAgentSdkProtocolLogger({
            nativeEventLogger,
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
          }),
      });
    }),
  );
