import {
  TripwireImpactFrame,
  type ProgressTripwire,
  type TripwireBasis,
  type TripwireEpisode,
  type TripwireLevel,
} from "@t3tools/contracts/jones/progressTripwire";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { THREAD_A, THREAD_B, at } from "./progressTripwire.testkit.ts";
import { stepTripwireEpisodes } from "./tripwireEpisodes.ts";

const decodeFrame = Schema.decodeUnknownSync(TripwireImpactFrame);

const tripwire = (
  level: TripwireLevel,
  basis: TripwireBasis = "observed",
  threadId = THREAD_A,
): ProgressTripwire => ({
  kind: "ci_review_streak",
  level,
  threadId,
  subjectKey: "pr:pr-1",
  count: { clear: 0, advised: 2, open: 3 }[level],
  threshold: 3,
  since: at(0),
  lastAdvanceAt: null,
  basis,
});

/** Frames raised at each tick, by the thread they belong to. */
const framesOver = (ticks: ReadonlyArray<ReadonlyArray<ProgressTripwire>>) => {
  let episodes: ReadonlyArray<TripwireEpisode> = [];
  return ticks.map((tripwires, index) => {
    const step = stepTripwireEpisodes(episodes, tripwires, at(index));
    episodes = step.episodes;
    return step.frames.map((frame) => decodeFrame(frame).tripwire.threadId);
  });
};

describe("stepTripwireEpisodes", () => {
  it("raises one frame on entering open and none on advised or repeated open", () => {
    expect(
      framesOver([
        [tripwire("advised")],
        [tripwire("open")],
        [tripwire("open")],
        [tripwire("advised")],
        [tripwire("open")],
      ]),
    ).toEqual([[], [THREAD_A], [], [], []]);
  });

  it("ends an episode only on an observed clear", () => {
    expect(
      framesOver([
        [tripwire("open")],
        [tripwire("clear", "unknown")],
        [],
        [tripwire("open")],
        [tripwire("clear")],
        [tripwire("open")],
      ]),
    ).toEqual([[THREAD_A], [], [], [], [], [THREAD_A]]);
  });

  it("keeps episodes apart by thread, kind and subject and orders the ledger", () => {
    const first = stepTripwireEpisodes(
      [],
      [
        tripwire("open", "observed", THREAD_B),
        tripwire("open"),
        { ...tripwire("open"), subjectKey: "pr:pr-2" },
        { ...tripwire("open"), kind: "message_cycle", subjectKey: "peer:thread-b" },
        tripwire("open"),
      ],
      at(5),
    );
    expect(first.frames).toHaveLength(4);
    expect(first.episodes).toEqual([
      { threadId: THREAD_A, kind: "ci_review_streak", subjectKey: "pr:pr-1", openedAt: at(5) },
      { threadId: THREAD_A, kind: "ci_review_streak", subjectKey: "pr:pr-2", openedAt: at(5) },
      { threadId: THREAD_A, kind: "message_cycle", subjectKey: "peer:thread-b", openedAt: at(5) },
      { threadId: THREAD_B, kind: "ci_review_streak", subjectKey: "pr:pr-1", openedAt: at(5) },
    ]);
    // A ledger that repeats an episode keeps its earliest opening.
    const repeated = stepTripwireEpisodes(
      [
        { threadId: THREAD_A, kind: "ci_review_streak", subjectKey: "pr:pr-1", openedAt: at(9) },
        { threadId: THREAD_A, kind: "ci_review_streak", subjectKey: "pr:pr-1", openedAt: at(2) },
      ],
      [tripwire("open")],
      at(10),
    );
    expect(repeated).toEqual({
      episodes: [
        { threadId: THREAD_A, kind: "ci_review_streak", subjectKey: "pr:pr-1", openedAt: at(2) },
      ],
      frames: [],
    });
  });
});
