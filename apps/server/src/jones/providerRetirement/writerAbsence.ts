import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

type WriterRuntime = Pick<ProviderAdapterSessionRuntime, "closeProvesNativeExit">;

/**
 * Whether this server process can still hold the provider writer a thread recorded. A writer
 * whose runtime already ended has no retirement receipt to give; anything unproved stays refused.
 */
export function writerProvablyAbsent(facts: {
  /** A retirement for the writer's session or for this thread has not completed. */
  readonly retirementPending: boolean;
  /** The runtime currently registered under the writer's session key, if any. */
  readonly liveSession: { readonly everHeldThread: boolean } | undefined;
  /** Undefined when the writer has no recorded generation. */
  readonly generationIssuedHere: boolean | undefined;
}): boolean {
  if (facts.retirementPending) return false;
  // Every runtime leaves the live map together with a pending session retirement that completes
  // only after its process scope closes, so no entry and nothing pending means it has ended.
  if (facts.liveSession === undefined) return true;
  if (facts.liveSession.everHeldThread) return false;
  // Another runtime now uses the session key and never attached this thread. It binds only
  // generations this process issued, so it is not the writer of an earlier process's generation.
  return facts.generationIssuedHere === false;
}

/** Process-lifetime facts the proof needs after a detach or a failed load erased live state. */
export function makeWriterPresence() {
  const issuedGenerations = new Set<string>();
  // Keyed by the session lifetime that issued them: a session key can be reopened by another.
  const generationsByOwner = new WeakMap<object, Set<string>>();
  const endedGenerations = new Set<string>();
  // Kept after detach: a runtime's native thread can outlive this thread's attachment.
  const attachedThreads = new WeakMap<object, Set<ThreadId>>();
  return {
    issue: (generation: string, owner: object) => {
      issuedGenerations.add(generation);
      const generations = generationsByOwner.get(owner) ?? new Set<string>();
      generations.add(generation);
      generationsByOwner.set(owner, generations);
    },
    /** Call once the owner's scope closed. Only an adapter that vouches for its close is proof. */
    closed: (owner: { readonly runtime: WriterRuntime | undefined }) => {
      if (owner.runtime?.closeProvesNativeExit !== true) return;
      for (const generation of generationsByOwner.get(owner) ?? [])
        endedGenerations.add(generation);
    },
    attach: (runtime: object, threadId: ThreadId) => {
      const threads = attachedThreads.get(runtime) ?? new Set<ThreadId>();
      threads.add(threadId);
      attachedThreads.set(runtime, threads);
    },
    /**
     * Positive evidence that the exact generation ended, unlike `provablyAbsent`, which reads
     * missing state. An unknown generation or a thread attached again stays unproved.
     */
    provablyEnded: (input: {
      readonly threadId: ThreadId;
      readonly runtimeGeneration: string | undefined;
      readonly retirementPending: boolean;
      readonly runtime: object | undefined;
    }) =>
      input.runtimeGeneration !== undefined &&
      endedGenerations.has(input.runtimeGeneration) &&
      !input.retirementPending &&
      (input.runtime === undefined ||
        attachedThreads.get(input.runtime)?.has(input.threadId) !== true),
    provablyAbsent: (input: {
      readonly threadId: ThreadId;
      readonly runtimeGeneration: string | undefined;
      readonly retirementPending: boolean;
      readonly runtime: object | undefined;
    }) =>
      writerProvablyAbsent({
        retirementPending: input.retirementPending,
        liveSession:
          input.runtime === undefined
            ? undefined
            : {
                everHeldThread: attachedThreads.get(input.runtime)?.has(input.threadId) === true,
              },
        generationIssuedHere:
          input.runtimeGeneration === undefined
            ? undefined
            : issuedGenerations.has(input.runtimeGeneration),
      }),
  };
}
