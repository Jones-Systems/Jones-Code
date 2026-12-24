import type { ThreadId } from "@t3tools/contracts/baseSchemas";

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
  // Kept after detach: a runtime's native thread can outlive this thread's attachment.
  const attachedThreads = new WeakMap<object, Set<ThreadId>>();
  return {
    issue: (generation: string) => {
      issuedGenerations.add(generation);
    },
    attach: (runtime: object, threadId: ThreadId) => {
      const threads = attachedThreads.get(runtime) ?? new Set<ThreadId>();
      threads.add(threadId);
      attachedThreads.set(runtime, threads);
    },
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
