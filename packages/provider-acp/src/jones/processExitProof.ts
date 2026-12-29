import * as Effect from "effect/Effect";

interface StartedProcess {
  /** Completes once the exact process ended; false when its exit status was lost. */
  readonly processExitConfirmed?: Effect.Effect<boolean>;
}

/** Tracks every agent process one session starts, so a switch can prove that they all ended. */
export const makeProcessExitProof = () => {
  const started = new Set<StartedProcess>();
  return {
    track: (process: StartedProcess) => {
      started.add(process);
    },
    /** Waits for every exit. False once one of them can never be proven. */
    allExited: Effect.suspend(() =>
      Effect.forEach(
        [...started],
        (process) =>
          (process.processExitConfirmed ?? Effect.succeed(false)).pipe(
            Effect.filterOrFail(Boolean, () => "unproven" as const),
          ),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  };
};
