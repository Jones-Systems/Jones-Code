import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";

/** How long a switch may stay held before its original agent is stopped once more. */
export const HELD_SOURCE_STOP_DELAY = "2 minutes";

/** The one session a switch left, when closing it can end only this thread's agent. */
export interface ExclusiveSource {
  /** The same runtime still serves the session key; a replacement there is someone else's. */
  readonly isLive: Effect.Effect<boolean>;
  /** The session is gone and every process it started has provably exited. */
  readonly exited: (binding: ProviderRuntimeBinding) => Effect.Effect<boolean>;
}

/**
 * Captured while the switch still owns the session. Null for a process that serves several
 * threads, such as Codex, and for a provider that cannot prove its processes exited: neither may
 * be stopped for one thread.
 */
export const captureExclusiveSource = Effect.fn("jones.captureExclusiveSource")(
  function* (
    sessions: Pick<ProviderSessionManagerV2Shape, "get" | "proveThreadWriterAbsent">,
    providerSessionId: ProviderRuntimeBinding["providerSessionId"],
  ) {
    const read = sessions.get(providerSessionId, { touchActivity: false });
    const runtime = Option.getOrUndefined(yield* read);
    const processesExited = runtime?.closedProcessesExited;
    const proveAbsent = sessions.proveThreadWriterAbsent;
    if (
      runtime === undefined ||
      processesExited === undefined ||
      proveAbsent === undefined ||
      runtime.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession
    )
      return null;
    // The check waits for a process still running; a start that asks must not wait with it.
    const exitedNow = processesExited.pipe(
      Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }),
    );
    const isLive = read.pipe(
      Effect.map((current) => Option.getOrUndefined(current) === runtime),
      Effect.orElseSucceed(() => false),
    );
    return {
      isLive,
      exited: (binding) =>
        proveAbsent({
          threadId: binding.threadId,
          providerSessionId: binding.providerSessionId,
          runtimeGeneration: binding.runtimeGeneration,
        }).pipe(Effect.flatMap((absent) => (absent ? exitedNow : Effect.succeed(false)))),
    } satisfies ExclusiveSource;
  },
  Effect.orElseSucceed(() => null),
);
