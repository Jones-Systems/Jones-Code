/**
 * Runs one composer's grace window on the Effect clock and wakes itself when a countdown ends.
 * Requests are serialized, so a Cancel racing the countdown's end either cancels (nothing sent) or
 * is refused as already committed (sent once), never both. Dark: nothing constructs it yet.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  initialGraceWindow,
  stepGraceWindow,
  type GraceConfig,
  type GraceEffect,
  type GraceEvent,
  type GraceOutcome,
  type GraceWindowState,
} from "./sendGraceWindow.ts";
import type { SendDraft } from "./sendSafetyGuard.ts";

export type GraceDispatch = Extract<GraceEffect, { type: "dispatch" }>;
export type GraceRestoreDraft = Extract<GraceEffect, { type: "restore_draft" }>;

export interface GraceWindowRunnerOptions {
  readonly config?: Partial<GraceConfig>;
  /**
   * Sends a committed message. Called once per committed send id, after the commit is recorded;
   * a failure does not undo the commit.
   */
  readonly dispatch: (send: GraceDispatch) => Effect.Effect<void>;
  /** Returns an edited draft to the composer. */
  readonly restoreDraft?: (draft: GraceRestoreDraft) => Effect.Effect<void>;
}

export interface GraceArmRequest {
  readonly sendId: string;
  readonly draft: SendDraft;
  readonly bypassGrace?: boolean;
}

export interface GraceWindowRunner {
  readonly arm: (request: GraceArmRequest) => Effect.Effect<GraceOutcome>;
  readonly cancel: (sendId: string) => Effect.Effect<GraceOutcome>;
  readonly edit: (sendId: string) => Effect.Effect<GraceOutcome>;
  readonly hold: (sendId: string) => Effect.Effect<GraceOutcome>;
  readonly resume: (sendId: string) => Effect.Effect<GraceOutcome>;
  readonly state: Effect.Effect<GraceWindowState>;
}

/** Wake timers live in the caller's scope and stop when it closes. */
export const makeGraceWindowRunner = Effect.fnUntraced(function* (
  options: GraceWindowRunnerOptions,
) {
  const scope = yield* Scope.Scope;
  const state = yield* Ref.make(initialGraceWindow(options.config));
  const permit = Semaphore.withPermit(yield* Semaphore.make(1));

  const perform = (effect: GraceEffect, now: number): Effect.Effect<void> => {
    switch (effect.type) {
      case "dispatch":
        return options.dispatch(effect);
      case "restore_draft":
        return options.restoreDraft?.(effect) ?? Effect.void;
      case "wake_at":
        // A stale wake (the send was held, cancelled or re-timed) ticks to no effect.
        return Effect.sleep(effect.at - now).pipe(
          Effect.andThen(Effect.suspend(() => apply((at) => ({ type: "tick", now: at })))),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.asVoid,
        );
    }
  };

  // The clock is read inside the permit, so each event carries the time it is actually applied.
  const apply = (event: (now: number) => GraceEvent): Effect.Effect<GraceOutcome> =>
    permit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const step = stepGraceWindow(yield* Ref.get(state), event(now));
        yield* Ref.set(state, step.state);
        for (const effect of step.effects) yield* perform(effect, now);
        return step.outcome;
      }),
    );

  const control =
    (type: "cancel" | "edit" | "hold" | "resume") =>
    (sendId: string): Effect.Effect<GraceOutcome> =>
      apply((now) => ({ type, now, sendId }));

  return {
    arm: ({ sendId, draft, bypassGrace }) =>
      apply((now) =>
        bypassGrace === undefined
          ? { type: "arm", now, sendId, draft }
          : { type: "arm", now, sendId, draft, bypassGrace },
      ),
    cancel: control("cancel"),
    edit: control("edit"),
    hold: control("hold"),
    resume: control("resume"),
    state: Ref.get(state),
  } satisfies GraceWindowRunner;
});
