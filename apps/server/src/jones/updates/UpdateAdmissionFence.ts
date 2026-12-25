import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { PROCESS_BOUND_EFFECT_TYPES } from "../../orchestration-v2/EffectOutbox.ts";
import { AutomaticActivationWithdrawn } from "./followerPolicy.ts";

/**
 * An automatic installation withdraws when work arrives after its final check; a manual one is
 * explicit intent, so it refuses new work instead.
 */
export type AdmissionFenceMode = "automatic" | "manual";

/**
 * New work refused while this process hands off to an update. A client's command can be sent
 * again, here if the handoff fails or to the next server once it starts. Work the server starts
 * itself, such as a queued run or a delegated result, stays pending for the next server.
 */
export class UpdateAdmissionRefused extends Schema.TaggedError<UpdateAdmissionRefused>()(
  "UpdateAdmissionRefused",
  { phase: Schema.Literals(["installing", "handing-off", "accepted"]) },
) {
  override get message(): string {
    return this.phase === "accepted"
      ? "This host is restarting to install an update, so this was not started. Send it again once the host reconnects."
      : "This host is starting an update, so this was not started. Send it again in a moment.";
  }
}

export class UpdateAdmissionBusy extends Schema.TaggedError<UpdateAdmissionBusy>()(
  "UpdateAdmissionBusy",
  {},
) {
  override get message(): string {
    return "Another installation is already handing off on this host.";
  }
}

/** One installation's hold on the fence. Every method ignores a ticket that no longer holds it. */
export interface AdmissionTicket {
  /**
   * Closes admission until acceptance or release. Returns false if the ticket cannot hand off,
   * including when existing native work fails to drain before the deadline.
   */
  readonly handOff: Effect.Effect<boolean>;
  /** The launcher accepted: new work stays refused until this process exits. */
  readonly accept: Effect.Effect<void>;
  /**
   * Reopens admission unless the launcher accepted, and tells whether work was refused while the
   * ticket held it, so held queued runs can be started again.
   */
  readonly release: Effect.Effect<boolean>;
  /**
   * Runs `decide` in the fence's own scope, outliving the installation that handed off, while
   * admission stays closed. It ends with this process if no proof arrives.
   */
  readonly settle: (decide: Effect.Effect<void>) => Effect.Effect<void>;
}

export interface NativeAdmissionUse {
  readonly checkCurrent: Effect.Effect<void, UpdateAdmissionRefused>;
  readonly invalidated: Effect.Effect<void>;
}
// Only fencedInstall binds a ticket for its qualified low-level handoff.
const LauncherTicket = Context.Reference<{ ticket?: AdmissionTicket } | undefined>(
  "jones/updates/UpdateAdmissionFence/LauncherTicket",
  { defaultValue: () => undefined },
);

type FenceState =
  | { readonly phase: "open" }
  | {
      readonly phase: "raised";
      readonly ticket: number;
      readonly mode: AdmissionFenceMode;
      readonly tripped: boolean;
      readonly refused: boolean;
    }
  | { readonly phase: "handing-off"; readonly ticket: number; readonly refused: boolean }
  | { readonly phase: "accepted"; readonly ticket: number };

type EffectRequests = ReadonlyArray<{ readonly request: { readonly type: string } }>;
type RecordedEvents = ReadonlyArray<{ readonly type: string; readonly payload?: unknown }>;

const processBound = new Set<string>(PROCESS_BOUND_EFFECT_TYPES);
/**
 * A process-bound effect, or a run created to prepare its workspace first. That run has no
 * effect yet: this process provisions its worktree and then starts it.
 */
const startsProviderWork = (effects: EffectRequests, events: RecordedEvents) =>
  effects.some((effect) => processBound.has(effect.request.type)) ||
  events.some(
    (event) =>
      event.type === "run.created" &&
      (event.payload as { readonly status?: unknown } | undefined)?.status === "preparing",
  );

/**
 * Fence process-bound effects and workspace-preparing runs inside the event-sink write transaction for every origin.
 * Durable queued messages and settlement-only writes bypass it; an open check reads one reference without waiting.
 * Scheduled dispatches wait via holdScheduledDispatch rather than fail. Installation's final SQLite writer check
 * runs after fencing, waits for pre-fence transactions and observes their work; later transactions are refused.
 */
export class UpdateAdmissionFence extends Context.Service<
  UpdateAdmissionFence,
  {
    /**
     * Admits a write recording `effects` and `events`. New provider work is refused while an
     * installation holds the fence, and withdraws an automatic installation that has not yet
     * handed off.
     */
    readonly admit: (
      effects: EffectRequests,
      events?: RecordedEvents,
    ) => Effect.Effect<void, UpdateAdmissionRefused>;
    /**
     * Waits until new provider work would be admitted again: the installation released the fence
     * or is still in its final check. Once the launcher accepts, only this process's exit ends it.
     */
    readonly awaitAdmission: Effect.Effect<void>;
    readonly isOpen: Effect.Effect<boolean>;
    readonly awaitOpen: Effect.Effect<void>;
    readonly activeProviderUpdateCount: Effect.Effect<number>;
    /** Protects the command and subsequent verification while the installer holds its lock. */
    readonly providerUpdateUse: Effect.Effect<void, UpdateAdmissionRefused, Scope.Scope>;
    /** Called by each event sink that consults the fence. */
    readonly attach: Effect.Effect<void>;
    /** Whether any event sink consults the fence; automatic installations hold without one. */
    readonly attached: Effect.Effect<boolean>;
    readonly raise: (
      mode: AdmissionFenceMode,
    ) => Effect.Effect<AdmissionTicket, UpdateAdmissionBusy>;
    readonly nativeUse: Effect.Effect<NativeAdmissionUse, UpdateAdmissionRefused, Scope.Scope>;
    /** A PTY launch or write that withdraws an automatic update while its quiet check is pending. */
    readonly terminalUse: Effect.Effect<void, UpdateAdmissionRefused, Scope.Scope>;
    readonly activeCloneCount: Effect.Effect<number>;
    /**
     * Held for as long as a repository is cloned, which can take hours. The next server knows
     * nothing of a clone cut by a restart, so an automatic update waits for it to end.
     */
    readonly cloneUse: Effect.Effect<void, UpdateAdmissionRefused, Scope.Scope>;
    readonly withLauncherHandoff: <A, E, R>(
      handoff: Effect.Effect<A, E, R>,
      isKnownRejection: (error: E) => boolean,
    ) => Effect.Effect<A, E | UpdateAdmissionBusy, R>;
  }
>()("t3/jones/updates/UpdateAdmissionFence") {}

export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const state = yield* Ref.make<FenceState>({ phase: "open" });
  /** Completed, and replaced, each time a release reopens admission. */
  const reopenedSignal = yield* Ref.make(Deferred.makeUnsafe<void>());
  const sinks = yield* Ref.make(0);
  let tickets = 0;
  let terminalUses = 0;
  let clones = 0;
  let providerUpdates = 0;
  let nativeEpoch = 0;
  const uses = new Set<{ epoch: number; invalidated: Deferred.Deferred<void> }>();
  let nativeDrained = Deferred.makeUnsafe<void>();
  const ownedTickets = new WeakSet<AdmissionTicket>();
  const invalidateNative = () => {
    nativeEpoch++;
    for (const use of uses) Deferred.doneUnsafe(use.invalidated, Effect.void);
  };
  const awaitNativeDrain = Effect.suspend(() =>
    uses.size === 0 ? Effect.void : Deferred.await(nativeDrained),
  );
  const nativeUse = Effect.acquireRelease(
    Ref.modify(
      state,
      (
        current,
      ): readonly [
        Option.Option<{ epoch: number; invalidated: Deferred.Deferred<void> }>,
        FenceState,
      ] => {
        if (current.phase !== "open") return [Option.none(), current];
        if (uses.size === 0) nativeDrained = Deferred.makeUnsafe<void>();
        const use = { epoch: nativeEpoch, invalidated: Deferred.makeUnsafe<void>() };
        uses.add(use);
        return [Option.some(use), current];
      },
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new UpdateAdmissionRefused({ phase: "installing" })),
          onSome: Effect.succeed,
        }),
      ),
    ),
    (use) =>
      Effect.sync(() => {
        Deferred.doneUnsafe(use.invalidated, Effect.void);
        uses.delete(use);
        if (uses.size === 0) Deferred.doneUnsafe(nativeDrained, Effect.void);
      }),
  ).pipe(
    Effect.map((use) => ({
      invalidated: Deferred.await(use.invalidated),
      checkCurrent: Ref.get(state).pipe(
        Effect.flatMap((current) =>
          current.phase === "open" && uses.has(use) && use.epoch === nativeEpoch
            ? Effect.void
            : Effect.fail(new UpdateAdmissionRefused({ phase: "installing" })),
        ),
      ),
    })),
  );

  const refused = (current: FenceState): Option.Option<UpdateAdmissionRefused["phase"]> =>
    current.phase === "accepted"
      ? Option.some("accepted" as const)
      : current.phase === "handing-off"
        ? Option.some("handing-off" as const)
        : current.phase === "raised" && current.mode === "manual"
          ? Option.some("installing" as const)
          : Option.none();
  const note = (current: FenceState): FenceState =>
    current.phase === "raised"
      ? current.mode === "automatic"
        ? { ...current, tripped: true }
        : { ...current, refused: true }
      : current.phase === "handing-off"
        ? { ...current, refused: true }
        : current;
  const admitWork = (onAdmitted?: () => void) =>
    Ref.modify(state, (current) => {
      const phase = refused(current);
      if (Option.isNone(phase)) onAdmitted?.();
      return [phase, note(current)] as const;
    }).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (phase) => Effect.fail(new UpdateAdmissionRefused({ phase })),
        }),
      ),
    );
  const admitProviderWork = admitWork();
  const admit = (effects: EffectRequests, events: RecordedEvents = []) =>
    startsProviderWork(effects, events) ? admitProviderWork : Effect.void;
  const terminalUse = Effect.acquireRelease(
    admitWork(() => {
      terminalUses++;
    }),
    () =>
      Effect.sync(() => {
        terminalUses--;
      }),
  );
  const cloneUse = Effect.acquireRelease(
    admitWork(() => {
      clones++;
    }),
    () =>
      Effect.sync(() => {
        clones--;
      }),
  );
  const isOpen = Ref.get(state).pipe(Effect.map((current) => current.phase === "open"));
  const providerUpdateUse = Effect.acquireRelease(
    Ref.modify(state, (current) => {
      if (current.phase === "open") {
        providerUpdates++;
        return [Option.none(), current] as const;
      }
      return [
        Option.some(refused(current).pipe(Option.getOrElse(() => "installing" as const))),
        current,
      ] as const;
    }).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (phase) => Effect.fail(new UpdateAdmissionRefused({ phase })),
        }),
      ),
    ),
    () =>
      Effect.sync(() => {
        providerUpdates--;
      }),
  );
  const signalReopened = Ref.getAndSet(reopenedSignal, Deferred.makeUnsafe<void>()).pipe(
    Effect.flatMap((signal) => Deferred.succeed(signal, undefined)),
  );
  const awaitReopen = Effect.fn("UpdateAdmissionFence.awaitReopen")(function* (
    check: Effect.Effect<boolean>,
  ) {
    for (;;) {
      // The signal is read first, so a release between the two reads has already completed it.
      const signal = yield* Ref.get(reopenedSignal);
      if (yield* check) return;
      yield* Deferred.await(signal);
    }
  });
  const raise = Effect.fn("UpdateAdmissionFence.raise")(function* (mode: AdmissionFenceMode) {
    const ticket = ++tickets;
    const raised = yield* Ref.modify(state, (current): readonly [boolean, FenceState] => {
      if (current.phase !== "open") return [false, current];
      invalidateNative();
      // A launch or write already in flight may still be invisible to the subprocess poll.
      return [
        true,
        {
          phase: "raised",
          ticket,
          mode,
          tripped: mode === "automatic" && (terminalUses > 0 || clones > 0),
          refused: false,
        },
      ];
    });
    if (!raised) return yield* new UpdateAdmissionBusy();
    const holds = (current: FenceState) => current.phase !== "open" && current.ticket === ticket;
    const result: AdmissionTicket = {
      handOff: Effect.gen(function* () {
        const client = yield* Effect.serviceOption(SqlClient.SqlClient);
        if (
          Option.isSome(client) &&
          Option.isSome(yield* Effect.serviceOption(client.value.transactionService))
        )
          return false;
        const ready = yield* Ref.modify(state, (current): readonly [boolean, FenceState] =>
          !holds(current) || current.phase !== "raised"
            ? [holds(current), current]
            : current.tripped || providerUpdates > 0
              ? [false, current]
              : [true, { phase: "handing-off", ticket, refused: current.refused }],
        );
        if (!ready) return false;
        const drained = yield* awaitNativeDrain.pipe(Effect.timeoutOption("10 seconds"));
        if (Option.isNone(drained)) {
          yield* Effect.logWarning("Update handoff deferred while existing native work drains.");
          return false;
        }
        return yield* Ref.get(state).pipe(
          Effect.map((current) => holds(current) && current.phase === "handing-off"),
        );
      }),
      accept: Ref.update(state, (current): FenceState =>
        holds(current) ? { phase: "accepted", ticket } : current,
      ),
      release: Ref.modify(state, (current): readonly [Option.Option<boolean>, FenceState] =>
        holds(current) && (current.phase === "raised" || current.phase === "handing-off")
          ? (invalidateNative(), [Option.some(current.refused), { phase: "open" }])
          : [Option.none(), current],
      ).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(false),
            onSome: (refusedWork) => signalReopened.pipe(Effect.as(refusedWork)),
          }),
        ),
      ),
      settle: (decide) => Effect.forkIn(decide, scope).pipe(Effect.asVoid),
    };
    ownedTickets.add(result);
    return result;
  });
  const withLauncherHandoff: UpdateAdmissionFence["Service"]["withLauncherHandoff"] = (
    handoff,
    isKnownRejection,
  ) =>
    Effect.suspend(() => {
      let held: AdmissionTicket | undefined;
      let ownsTicket = false;
      let attempted = false;
      return Effect.gen(function* () {
        const client = yield* Effect.serviceOption(SqlClient.SqlClient);
        if (
          Option.isSome(client) &&
          Option.isSome(yield* Effect.serviceOption(client.value.transactionService))
        )
          return yield* new UpdateAdmissionBusy();
        const bound = yield* LauncherTicket;
        if (bound?.ticket !== undefined) {
          if (!ownedTickets.has(bound.ticket)) return yield* new UpdateAdmissionBusy();
          held = bound.ticket;
        } else {
          held = yield* raise("manual");
          ownsTicket = true;
        }
        const ticket = held;
        if (!(yield* ticket.handOff)) return yield* new UpdateAdmissionBusy();
        attempted = true;
        return yield* handoff.pipe(
          Effect.tap(() => ticket.accept),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void;
            const knownRejection =
              exit.cause.reasons.length > 0 &&
              exit.cause.reasons.every(
                (reason) => Cause.isFailReason(reason) && isKnownRejection(reason.error),
              );
            return knownRejection && ownsTicket ? ticket.release.pipe(Effect.asVoid) : Effect.void;
          }),
        );
      }).pipe(
        Effect.onExit((exit) =>
          ownsTicket && held !== undefined && !attempted && Exit.isFailure(exit)
            ? held.release.pipe(Effect.asVoid)
            : Effect.void,
        ),
      );
    });
  return UpdateAdmissionFence.of({
    admit,
    awaitAdmission: awaitReopen(
      Ref.get(state).pipe(Effect.map((current) => Option.isNone(refused(current)))),
    ),
    isOpen,
    awaitOpen: awaitReopen(isOpen),
    activeProviderUpdateCount: Effect.sync(() => providerUpdates),
    providerUpdateUse,
    attach: Ref.update(sinks, (count) => count + 1),
    attached: Ref.get(sinks).pipe(Effect.map((count) => count > 0)),
    raise,
    nativeUse,
    terminalUse,
    activeCloneCount: Effect.sync(() => clones),
    cloneUse,
    withLauncherHandoff,
  });
});

export const layer = Layer.effect(UpdateAdmissionFence, make);

/** Whether a dispatch failed only because the fence refused it, so nothing was recorded. */
export function isUpdateAdmissionRefusal(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
    if ((current as { readonly _tag?: unknown })._tag === "UpdateAdmissionRefused") return true;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}

/**
 * What a scheduled dispatch does when the fence refuses it. A webhook delivery has no retry
 * loop of its own, so it waits (`"wait"`, the default). A timed run is found again by the next
 * scan, so it must not park a worker for the length of an installation: it fails with the
 * refusal (`"refuse"`) and its caller restores the task untouched.
 */
export class ScheduledDispatchRefusal extends Context.Reference<"wait" | "refuse">(
  "t3/jones/updates/ScheduledDispatchRefusal",
  { defaultValue: () => "wait" },
) {}

/**
 * Hold scheduled dispatch without recording a failure or dropping an accepted webhook delivery.
 * Retry under the same command id when admission reopens. An accepted handoff interrupts the hold
 * externally, leaving its durable delivery for the next server. A timed run asks to be refused
 * instead through {@link ScheduledDispatchRefusal}.
 */
export const holdScheduledDispatch = <A, E, R>(
  fence: Option.Option<UpdateAdmissionFence["Service"]>,
  dispatch: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  if (Option.isNone(fence)) return dispatch;
  const attempt: Effect.Effect<A, E, R> = dispatch.pipe(
    Effect.catchIf(isUpdateAdmissionRefusal, (refusal) =>
      Effect.flatMap(ScheduledDispatchRefusal, (policy) =>
        policy === "refuse"
          ? Effect.fail(refusal)
          : Effect.logInfo(
              "Scheduled task dispatch held while this host hands off to an update",
            ).pipe(
              Effect.andThen(fence.value.awaitAdmission),
              Effect.andThen(Effect.suspend(() => attempt)),
            ),
      ),
    ),
  );
  return attempt;
};

const withdrawn = (reason: string) =>
  new ServerSelfUpdateError({
    reason: `The automatic update was withdrawn: ${reason}`,
    cause: new AutomaticActivationWithdrawn({ reason }),
  });

/**
 * Fence from installation's final check through launcher acceptance. install calls onPrepared last before
 * handoff with continuity capture, then onAccepted at acceptance. Pre-handoff failure reopens admission.
 * Failed handoff stays fenced while background handoffOutcome seeks proof: accepted stays closed until exit;
 * rejected reopens and reopened resumes held work. Missing proof, timeout or unreadable receipts never reopen.
 */
export const fencedInstall = <A>(options: {
  readonly fence: UpdateAdmissionFence["Service"];
  readonly mode: AdmissionFenceMode;
  /** The final quiet check, made with the fence raised; a reason withdraws the installation. */
  readonly finalCheck?: Effect.Effect<string | undefined>;
  readonly handoffOutcome: (
    cause: Cause.Cause<ServerSelfUpdateError>,
  ) => Effect.Effect<"accepted" | "rejected">;
  readonly reopened?: Effect.Effect<void>;
  readonly install: (hooks: {
    readonly onPrepared: (
      capture: Effect.Effect<void, ServerSelfUpdateError>,
    ) => Effect.Effect<void, ServerSelfUpdateError>;
    readonly onAccepted: Effect.Effect<void>;
  }) => Effect.Effect<A, ServerSelfUpdateError>;
}): Effect.Effect<A, ServerSelfUpdateError> =>
  Effect.suspend(() => {
    let ticket: AdmissionTicket | undefined;
    const launcherBinding: { ticket?: AdmissionTicket } = {};
    let handedOff = false;
    let accepted = false;
    const onPrepared = Effect.fn("UpdateAdmissionFence.onPrepared")(function* (
      capture: Effect.Effect<void, ServerSelfUpdateError>,
    ) {
      if (options.mode === "automatic" && !(yield* options.fence.attached))
        return yield* withdrawn("work admission is not fenced on this host.");
      ticket = yield* options.fence
        .raise(options.mode)
        .pipe(
          Effect.mapError((cause) => new ServerSelfUpdateError({ reason: cause.message, cause })),
        );
      launcherBinding.ticket = ticket;
      const reason = options.finalCheck === undefined ? undefined : yield* options.finalCheck;
      if (reason !== undefined) return yield* withdrawn(reason);
      if ((yield* options.fence.activeProviderUpdateCount) > 0) {
        const reason =
          "Wait for active provider installations to finish before restarting this host.";
        return yield* options.mode === "automatic"
          ? withdrawn(reason)
          : new ServerSelfUpdateError({ reason });
      }
      yield* capture;
      if (!(yield* ticket.handOff))
        return yield* withdrawn("New work started on this host after its final check.");
      handedOff = true;
    });
    const onAccepted = Effect.suspend(() => {
      accepted = true;
      return ticket?.accept ?? Effect.void;
    });
    return options.install({ onPrepared, onAccepted }).pipe(
      Effect.provideService(LauncherTicket, launcherBinding),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          const held = ticket;
          if (held === undefined || accepted) return Effect.void;
          // The launcher returns only after accepting the operation.
          if (Exit.isSuccess(exit)) return held.accept;
          const release = held.release.pipe(
            Effect.flatMap((refused) =>
              refused && options.reopened !== undefined ? options.reopened : Effect.void,
            ),
          );
          if (!handedOff) return release;
          return held.settle(
            options.handoffOutcome(exit.cause).pipe(
              Effect.flatMap((outcome) => (outcome === "accepted" ? held.accept : release)),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.logWarning(
                      "Update handoff outcome is unproven; admission stays closed",
                      {
                        cause,
                      },
                    ),
              ),
            ),
          );
        }),
      ),
    );
  });
