import { ObligationKind } from "@t3tools/contracts/jones/threadWait";

import type { OpenObligation, ProjectThreadWaitInput } from "./projectThreadWait.ts";

export type ObligationReading =
  | { readonly status: "observed"; readonly obligations: ReadonlyArray<OpenObligation> }
  | { readonly status: "unavailable" };

/**
 * One owner of obligation evidence for a thread. `read` is pure over a snapshot its caller
 * loaded, so projecting does no I/O. A source that cannot answer says so: an empty reading
 * would claim that nothing of its kinds is open.
 */
export interface ObligationSource<Snapshot> {
  /** The kinds it vouches for: when it answers, every open one is in its reading. */
  readonly kinds: ReadonlyArray<ObligationKind>;
  readonly read: (snapshot: Snapshot) => ObligationReading;
}

/** Every source consulted for a thread. A kind that none of them vouches for stays unobserved. */
export type ObligationSourceRegistry<Snapshot> = ReadonlyArray<ObligationSource<Snapshot>>;

/**
 * Reads a registry into one projection input. A kind is observed only when some source vouches
 * for it and every source vouching for it answered. Reported obligations are kept whatever their
 * kind, because dropping evidence could hide a wait.
 */
export const readObligationSources = <Snapshot>(
  registry: ObligationSourceRegistry<Snapshot>,
  snapshot: Snapshot,
): ProjectThreadWaitInput => {
  const obligations: Array<OpenObligation> = [];
  const answered = new Set<ObligationKind>();
  const unanswered = new Set<ObligationKind>();
  for (const source of registry) {
    const reading = source.read(snapshot);
    const vouched = reading.status === "observed" ? answered : unanswered;
    for (const kind of source.kinds) vouched.add(kind);
    if (reading.status === "observed") obligations.push(...reading.obligations);
  }
  return {
    obligations,
    unobservedKinds: ObligationKind.literals.filter(
      (kind) => !answered.has(kind) || unanswered.has(kind),
    ),
  };
};
