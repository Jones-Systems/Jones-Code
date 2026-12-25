import { CommandId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_RESTART_HELD_FAILURE_CODE,
  StartWithoutRestartProofError,
  type StartWithoutRestartProofInput,
  type StartWithoutRestartProofResult,
} from "@t3tools/contracts/jones/restartHoldRelease";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  classifyIngressSession,
  type IngressSessionIdentity,
  mayResolveDestructiveHold,
} from "../ingressProvenance/principal.ts";
import * as ControlAdmission from "./ControlAdmission.ts";
import * as RestartPreparation from "./RestartPreparation.ts";

const isReleaseError = Schema.is(StartWithoutRestartProofError);
const refuse = (code: StartWithoutRestartProofError["code"]) =>
  new StartWithoutRestartProofError({ code });

/** One message per refused run, so a repeated request replays its receipt. */
const resendId = (runId: RunId) => `restart-hold-start:${runId}`;

export class RestartHoldRelease extends Context.Service<
  RestartHoldRelease,
  {
    /**
     * Sends a held message once: on fresh proof that the previous agent stopped or, without it,
     * on the word of the person who confirmed that exact hold. The caller is checked here, so no
     * entry point can skip it.
     */
    readonly start: (
      session: IngressSessionIdentity & { readonly sessionId: string },
      input: StartWithoutRestartProofInput,
    ) => Effect.Effect<StartWithoutRestartProofResult, StartWithoutRestartProofError>;
  }
>()("t3/jones/orchestration/RestartHoldRelease") {}

const make = Effect.gen(function* () {
  const restarts = yield* RestartPreparation.RestartPreparation;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const control = yield* ControlAdmission.ControlAdmission;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scope = yield* Effect.scope;
  const lanes = yield* KeyedLock.make<string>();

  const readHeldMessage = Effect.fn("RestartHoldRelease.readHeldMessage")(function* ({
    threadId,
    runId,
  }: StartWithoutRestartProofInput) {
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const run = runs.find((candidate) => candidate.id === runId);
    if (
      run === undefined ||
      run.status !== "failed" ||
      run.startedAt !== null ||
      runs.some((other) => other.ordinal > run.ordinal) ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null
    )
      return yield* refuse("run_replaced");
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
    });
    if (
      !turnItems.some(
        (item) => item.type === "error" && item.failure.code === PROVIDER_RESTART_HELD_FAILURE_CODE,
      )
    )
      return yield* refuse("run_replaced");
    const message = (yield* threads.getMessagesById(threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    // Wakes, schedules and other agents have their own delivery; a person speaks only for people.
    if (
      message === undefined ||
      message.role !== "user" ||
      message.createdBy !== "user" ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.scheduledTaskId !== undefined ||
      message.senderThreadId !== undefined ||
      message.linkedSender !== undefined ||
      message.idleCompaction !== undefined ||
      message.workflowScript === true
    )
      return yield* refuse("message_not_resendable");
    return { run, message };
  });

  const start = Effect.fn("RestartHoldRelease.start")(
    function* (
      session: IngressSessionIdentity & { readonly sessionId: string },
      input: StartWithoutRestartProofInput,
    ): Effect.fn.Return<
      StartWithoutRestartProofResult,
      | StartWithoutRestartProofError
      | Effect.Error<ReturnType<typeof readHeldMessage>>
      | Effect.Error<ReturnType<typeof restarts.releaseWithoutProof>>
      | Effect.Error<ReturnType<typeof threads.dispatch>>
    > {
      if (!mayResolveDestructiveHold(classifyIngressSession(session)))
        return yield* refuse("owner_only");
      const { threadId } = input;
      const commandId = CommandId.make(resendId(input.runId));
      if (yield* threads.hasAcceptedReceipt(commandId)) return { status: "started" };
      const { run, message } = yield* readHeldMessage(input);
      const hold = yield* restarts.readHold(threadId);
      if (hold !== null) {
        if (input.holdId === null) return { status: "held", holdId: hold.holdId };
        const released = yield* Effect.uninterruptible(
          restarts
            .releaseWithoutProof({
              threadId,
              holdId: input.holdId,
              refusedRun: run,
              releasedBy: {
                sessionId: session.sessionId,
                subject: session.subject,
                method: session.method,
              },
            })
            .pipe(
              Effect.tap((released) => {
                const providerSessionId = released?.providerSessionId;
                if (providerSessionId === undefined) return Effect.void;
                return Effect.all([
                  control.abandonProducer(providerSessionId, threadId),
                  sessions.abandonThreadWriter?.({ providerSessionId, threadId }) ?? Effect.void,
                ]).pipe(
                  // The thread no longer waits for this. It only keeps a live agent from running on.
                  Effect.andThen(
                    sessions
                      .detach({
                        providerSessionId,
                        threadId,
                        detail: "Started again without proof that this session's agent stopped.",
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning("Could not close an agent that was started over", {
                            threadId,
                            providerSessionId,
                            cause,
                          }),
                        ),
                        Effect.forkIn(scope),
                      ),
                  ),
                );
              }),
            ),
        );
        if (released === null) return yield* refuse("hold_changed");
        // Another hold needs its own answer.
        const next = yield* restarts.readHold(threadId);
        if (next !== null) return { status: "held", holdId: next.holdId };
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make(resendId(run.id)),
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        text: message.text,
        attachments: message.attachments,
        ...(message.context === undefined ? {} : { context: message.context }),
        ...(run.freshContext === undefined ? {} : { freshContext: run.freshContext }),
        ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
        ...(run.sourcePlanRef === undefined ? {} : { sourcePlanRef: run.sourcePlanRef }),
        modelSelection: run.modelSelection,
        modelSelectionExplicit: false,
        // Never beside other work: a message that got in first goes first.
        dispatchMode: { type: "queue_after_active" },
      });
      return { status: "started" };
    },
    (effect, _session, { threadId, runId }) =>
      lanes.withLock(threadId, effect).pipe(
        Effect.catchIf(
          (cause) => !isReleaseError(cause),
          (cause) =>
            Effect.logWarning("Could not start a held message", { threadId, runId, cause }).pipe(
              Effect.andThen(refuse("unavailable")),
            ),
        ),
      ),
  );
  return RestartHoldRelease.of({ start });
});

export const layer = Layer.effect(RestartHoldRelease, make);

/** Reduced server fixtures can use the same RPC group without this service. */
export const restartHoldRpcHandlers = Effect.fn("restartHoldRpcHandlers")(function* (
  session: IngressSessionIdentity & { readonly sessionId: string },
) {
  const release = Option.getOrUndefined(yield* Effect.serviceOption(RestartHoldRelease));
  return {
    "restartHold.startWithoutProof": (input: StartWithoutRestartProofInput) =>
      release?.start(session, input) ?? Effect.fail(refuse("unavailable")),
  };
});
