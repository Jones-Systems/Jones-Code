import * as Effect from "effect/Effect";

interface StartedProcess {
  /** Completes once the exact process ended; false when its exit status was lost. */
  readonly processExitConfirmed?: Effect.Effect<boolean>;
  /** Set on a shared process: completes once the agent confirmed the end of these sessions. */
  readonly sessionsClosed?: Effect.Effect<ReadonlyArray<string>>;
}

type MayOutliveClose = (input: { readonly sessionId: string }) => Effect.Effect<boolean>;

/**
 * Whether subagents of these sessions may still work after a close. Ending a session ends its
 * turn and the commands the agent tracks, but nothing shows that it ends its subagents.
 */
export const subagentsMayOutlive = (
  sessionIds: ReadonlyArray<string>,
  mayOutliveClose: MayOutliveClose | undefined,
): Effect.Effect<boolean> =>
  mayOutliveClose === undefined
    ? Effect.succeed(true)
    : Effect.forEach(sessionIds, (sessionId) => mayOutliveClose({ sessionId })).pipe(
        Effect.map((answers) => answers.includes(true)),
      );

/** Tracks every agent process one session starts, so a switch can prove that they all ended. */
export const makeProcessExitProof = (mayOutliveClose?: MayOutliveClose) => {
  const started = new Set<StartedProcess>();
  const ended = (process: StartedProcess) => {
    const exited = process.processExitConfirmed ?? Effect.succeed(false);
    if (process.sessionsClosed === undefined) return exited;
    // Other threads can keep a shared process up for hours. A confirmed close ends this thread's
    // part of it; anything less still waits for the process itself.
    return process.sessionsClosed.pipe(
      Effect.flatMap((sessionIds) => subagentsMayOutlive(sessionIds, mayOutliveClose)),
      Effect.flatMap((mayWork) => (mayWork ? Effect.never : Effect.succeed(true))),
      Effect.raceFirst(exited),
    );
  };
  return {
    track: (process: StartedProcess) => {
      started.add(process);
    },
    /** Waits for every end. False once one of them can never be proven. */
    allExited: Effect.suspend(() =>
      Effect.forEach(
        [...started],
        (process) => ended(process).pipe(Effect.filterOrFail(Boolean, () => "unproven" as const)),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  };
};
