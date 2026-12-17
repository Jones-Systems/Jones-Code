import * as Effect from "effect/Effect";
import type { JonesSourceRelationResult } from "../../../src/jones/updates/sourceRelation.ts";
import {
  BASELINE,
  INSTALLED,
  SOURCE,
  VERSION,
} from "../../../src/jones/updates/preparation/Preparation.testkit.ts";

/** A synthetic build in the rehearsal's linear history: old, then target, then newer. */
export interface RehearsalSource {
  readonly sourceSha: string;
  readonly sourceTree: string;
  readonly version: string;
}

const old: RehearsalSource = {
  sourceSha: INSTALLED,
  sourceTree: "e".repeat(40),
  version: BASELINE,
};
const target: RehearsalSource = { sourceSha: SOURCE, sourceTree: "b".repeat(40), version: VERSION };
const newer: RehearsalSource = {
  sourceSha: "f".repeat(40),
  sourceTree: "9".repeat(40),
  version: "0.0.0-preview.20261002.102",
};

export const FLEET = {
  repository: "Jones-Systems/Jones-Code",
  old,
  target,
  newer,
  sources: [old, target, newer],
} as const;

/**
 * Follower profiles. Mini and Test keep the October 22 launcher, which predates the reviewed
 * recovery policy; VPS reports it.
 */
export interface FollowerProfile {
  readonly label: "Mini" | "Test" | "VPS";
  readonly environmentId: string;
  readonly enrollmentId: string;
  readonly recoveryPolicy: boolean;
}

export const PROFILES: ReadonlyArray<FollowerProfile> = [
  {
    label: "Mini",
    environmentId: "rehearsal-mini",
    enrollmentId: "a1111111-1111-4111-8111-111111111111",
    recoveryPolicy: false,
  },
  {
    label: "Test",
    environmentId: "rehearsal-test",
    enrollmentId: "a2222222-2222-4222-8222-222222222222",
    recoveryPolicy: false,
  },
  {
    label: "VPS",
    environmentId: "rehearsal-vps",
    enrollmentId: "a3333333-3333-4333-8333-333333333333",
    recoveryPolicy: true,
  },
];

const order = (sha: string) => FLEET.sources.findIndex((source) => source.sourceSha === sha);

/** Exact ancestry for the linear rehearsal history; anything else is unproved. */
export const sourceRelation = (pair: { readonly base: string; readonly head: string }) =>
  Effect.sync((): JonesSourceRelationResult => {
    const base = order(pair.base);
    const head = order(pair.head);
    return {
      repository: "Jones-Systems/Jones-Code",
      base: pair.base,
      head: pair.head,
      relation:
        base < 0 || head < 0
          ? "unknown"
          : head > base
            ? "ahead"
            : head < base
              ? "behind"
              : "identical",
      observedAt: "2026-12-01T00:00:00.000Z",
    };
  });
