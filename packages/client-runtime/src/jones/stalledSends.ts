import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { msg } from "gt-i18n";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";

/** Long enough to keep healthy sends in order, short enough that Stop still feels immediate. */
const LANE_HOLD = "5 seconds";
/** Preparation can carry inline attachments, and a launch reply can wait for a slow host. */
const SEND_STEP_TIMEOUT = "2 minutes";

const interruptibleDetached = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.forkDetach(Effect.interruptible(effect), { startImmediately: true });

/**
 * Starts `effect` in its thread's turn, but gives the turn up once it stalls, so Stop never waits
 * behind a send its server does not answer. The caller still gets the effect's own result.
 */
export const startInLane = <A, E, R>(
  serial: <B, F, S>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<B, F, S>,
  ) => Effect.Effect<B, F, S>,
  thread: ScopedThreadRef,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) => {
    let started: Fiber.Fiber<A, E> | undefined;
    const turn = Effect.uninterruptible(
      Effect.tap(interruptibleDetached(effect), (fiber) =>
        Effect.sync(() => {
          started = fiber;
        }),
      ),
    ).pipe(Effect.tap((fiber) => Fiber.await(fiber).pipe(Effect.timeoutOption(LANE_HOLD))));
    return restore(serial(thread, turn).pipe(Effect.flatMap(Fiber.join))).pipe(
      Effect.onInterrupt(() => (started ? Fiber.interrupt(started) : Effect.void)),
    );
  });

const unanswered = (outcomeUnknown: boolean) =>
  Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, ({ target }) =>
    Effect.fail(
      new EnvironmentRpcUnavailableError({
        environmentId: target.environmentId,
        ...(outcomeUnknown ? { outcomeUnknown: true as const } : {}),
        ...translatableMessage(msg`${{ host: target.label }} did not answer in time`),
      }),
    ),
  );

/** Nothing was sent yet, so giving up leaves the message with its draft. */
export const limitPreparation = <A, E, R>(prepare: Effect.Effect<A, E, R>) =>
  prepare.pipe(
    Effect.timeoutOrElse({ duration: SEND_STEP_TIMEOUT, orElse: () => unanswered(false) }),
  );

/**
 * Reports an unanswered launch as unknown. The request itself keeps running, because cancelling it
 * could stop the host's work after it created the thread.
 */
export const limitLaunchReply = <A, E, R>(launch: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(interruptibleDetached(launch), (fiber) =>
      restore(
        Fiber.join(fiber).pipe(
          Effect.timeoutOrElse({ duration: SEND_STEP_TIMEOUT, orElse: () => unanswered(true) }),
        ),
      ).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber))),
    ),
  );
