import type { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  tripwireEpisodeKey,
  type ProgressTripwire,
  type TripwireEpisode,
  type TripwireImpactFrame,
} from "@t3tools/contracts/jones/progressTripwire";

export interface TripwireEpisodeStep {
  /** Episodes still open after this evaluation, ordered by thread, kind and subject. */
  readonly episodes: ReadonlyArray<TripwireEpisode>;
  /** At most one per tripwire that entered `open` with no episode already open. */
  readonly frames: ReadonlyArray<TripwireImpactFrame>;
}

const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Advances the episode ledger by one evaluation. Entering `open` starts an episode and raises
 * its only Impact Frame; `advised` and repeated `open` raise none. Only an observed `clear` ends
 * an episode: an unknown basis, or a subject missing from this evaluation, leaves it as it was.
 */
export const stepTripwireEpisodes = (
  episodes: ReadonlyArray<TripwireEpisode>,
  tripwires: ReadonlyArray<ProgressTripwire>,
  at: IsoDateTime,
): TripwireEpisodeStep => {
  const open = new Map<string, TripwireEpisode>();
  for (const episode of episodes) {
    const key = tripwireEpisodeKey(episode);
    const previous = open.get(key);
    if (previous === undefined || compareKeys(episode.openedAt, previous.openedAt) < 0) {
      open.set(key, episode);
    }
  }
  const frames: Array<TripwireImpactFrame> = [];
  const seen = new Set<string>();
  for (const tripwire of tripwires) {
    const key = tripwireEpisodeKey(tripwire);
    if (seen.has(key)) continue;
    seen.add(key);
    if (tripwire.basis !== "observed") continue;
    if (tripwire.level === "clear") {
      open.delete(key);
    } else if (tripwire.level === "open" && !open.has(key)) {
      open.set(key, {
        threadId: tripwire.threadId,
        kind: tripwire.kind,
        subjectKey: tripwire.subjectKey,
        openedAt: at,
      });
      frames.push({ tripwire, openedAt: at });
    }
  }
  return {
    episodes: [...open.entries()]
      .toSorted(([left], [right]) => compareKeys(left, right))
      .map(([, episode]) => episode),
    frames,
  };
};
