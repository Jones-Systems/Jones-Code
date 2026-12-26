import type {
  CodexThreadSettingsObservation,
  ObservedRuntimeIdentity,
} from "@t3tools/contracts/jones/providerRuntimeIdentity";

export function codexThreadSettings(
  sourceEvent: CodexThreadSettingsObservation["sourceEvent"],
  model: string | null | undefined,
  effort: string | null | undefined,
): CodexThreadSettingsObservation {
  return { sourceEvent, model: model?.trim() || null, effort: effort?.trim() || null };
}

/** Owned by one producer. Native thread and turn IDs are only meaningful within it. */
export function makeCodexObservability() {
  interface ThreadEvidence {
    settings?: CodexThreadSettingsObservation;
    model: string | null;
    readonly reroutes: Map<string, string>;
  }
  const threads = new Map<string, ThreadEvidence>();
  const evidenceFor = (threadId: string) => {
    let thread = threads.get(threadId);
    if (thread === undefined) {
      thread = { model: null, reroutes: new Map() };
      threads.set(threadId, thread);
    }
    return thread;
  };

  const refresh = (threadId: string, observation: CodexThreadSettingsObservation) => {
    const thread = evidenceFor(threadId);
    const previous = thread.settings;
    thread.settings = observation;
    thread.model = observation.model;
    return (
      previous?.sourceEvent !== observation.sourceEvent ||
      previous.model !== observation.model ||
      previous.effort !== observation.effort
    );
  };

  const withSettings = (
    threadId: string,
    observed: ObservedRuntimeIdentity,
  ): ObservedRuntimeIdentity => {
    const threadSettings = threads.get(threadId)?.settings;
    return threadSettings === undefined ? observed : { ...observed, threadSettings };
  };

  return {
    refresh,
    withSettings,
    open(
      threadId: string,
      observed: ObservedRuntimeIdentity,
      alreadyBound: boolean,
      requestedModelChanged: boolean,
    ) {
      // First publication can trail notifications from the native open. A later
      // resume response is itself a fresh report for the loaded thread.
      const thread = evidenceFor(threadId);
      if (
        observed.threadSettings !== undefined &&
        (alreadyBound || thread.settings === undefined)
      ) {
        refresh(threadId, observed.threadSettings);
        if (!alreadyBound && thread.reroutes.size > 0) thread.model = null;
      } else if (requestedModelChanged && observed.threadSettings === undefined) {
        thread.model = null;
      }
      return withSettings(threadId, observed);
    },
    reroute(threadId: string, turnId: string, reported: string) {
      const thread = evidenceFor(threadId);
      thread.model = null;
      const model = reported.trim();
      if (!model) return;
      const turns = thread.reroutes;
      turns.set(turnId, model);
      if (turns.size > 32) {
        const oldest = turns.keys().next().value;
        if (oldest !== undefined) turns.delete(oldest);
      }
    },
    captureTurn(threadId: string, turnId: string) {
      const thread = evidenceFor(threadId);
      const modelAtStart = thread.model ?? undefined;
      return () => {
        const reported = thread.reroutes.get(turnId) ?? modelAtStart;
        thread.reroutes.delete(turnId);
        return reported;
      };
    },
    close(threadId: string) {
      threads.delete(threadId);
    },
  };
}
