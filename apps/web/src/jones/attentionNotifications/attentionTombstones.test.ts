import type {
  AnswerDraftEntry,
  AnswerSurface,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { draftKeyOf, type AttentionEntry } from "./attentionStack";
import { createTombstoneTracker, type TombstoneObservation } from "./attentionTombstones";

const env = EnvironmentId.make("env-1");

function entry(id: string): AttentionEntry {
  return {
    kind: "input",
    key: `${env}:request-${id}`,
    environmentId: env,
    threadId: ThreadId.make(id),
    requestId: `request-${id}`,
    title: `Thread ${id}`,
    projectId: ProjectId.make("project-1"),
    waitingSince: null,
  };
}

function draft(text: string, lease: AnswerSurface = "dock"): AnswerDraftEntry {
  return {
    answers: { question: { customAnswer: text } },
    questionIndex: 0,
    lease,
    revision: 1,
    writer: "window",
  };
}

function observation(
  overrides: Partial<TombstoneObservation> & { drafts?: ReadonlyMap<string, AnswerDraftEntry> },
): TombstoneObservation {
  return {
    surface: "dock",
    entries: [],
    drafts: new Map(),
    pendingRequestKeys: new Set(),
    threadKeys: new Set(),
    answeredLocally: () => false,
    ...overrides,
  };
}

/** The tracker sees `a` waiting with a draft, then `a` gone. Returns what it kept. */
function vanish(
  overrides: Partial<TombstoneObservation> = {},
  drafted: AnswerDraftEntry | null = draft("Ship it incrementally"),
) {
  const tracker = createTombstoneTracker();
  const a = entry("a");
  const drafts = new Map(drafted === null ? [] : [[draftKeyOf(a), drafted]]);
  const threadKeys = new Set([`${env}:a`]);
  tracker.observe(observation({ entries: [a], drafts, threadKeys, ...overrides }));
  tracker.observe(observation({ entries: [], drafts, threadKeys, ...overrides }));
  return tracker;
}

describe("tombstone tracker", () => {
  it("keeps a draft whose request was answered elsewhere", () => {
    const tracker = vanish();
    expect(tracker.snapshot()).toEqual([
      { key: `${env}:request-a`, title: "Thread a", text: "Ship it incrementally" },
    ]);
  });

  it("keeps nothing when no draft was typed", () => {
    expect(vanish({}, null).snapshot()).toEqual([]);
    expect(vanish({}, draft("   ")).snapshot()).toEqual([]);
  });

  it("keeps nothing for an answer this window sent", () => {
    expect(vanish({ answeredLocally: () => true }).snapshot()).toEqual([]);
  });

  it("keeps nothing while the question is still pending, as when its thread is snoozed", () => {
    expect(vanish({ pendingRequestKeys: new Set([`${env}:request-a`]) }).snapshot()).toEqual([]);
  });

  it("keeps nothing when the thread itself went away", () => {
    const tracker = createTombstoneTracker();
    const a = entry("a");
    const drafts = new Map([[draftKeyOf(a), draft("typed")]]);
    tracker.observe(observation({ entries: [a], drafts, threadKeys: new Set([`${env}:a`]) }));
    tracker.observe(observation({ entries: [], drafts, threadKeys: new Set() }));
    expect(tracker.snapshot()).toEqual([]);
  });

  it("speaks only for drafts its own surface was editing", () => {
    expect(vanish({ surface: "popout" }).snapshot()).toEqual([]);
    expect(vanish({ surface: "dock" }).snapshot()).toHaveLength(1);
  });

  it("does not repeat a tombstone it already holds", () => {
    const tracker = vanish();
    const a = entry("a");
    const drafts = new Map([[draftKeyOf(a), draft("Ship it incrementally")]]);
    const threadKeys = new Set([`${env}:a`]);
    tracker.observe(observation({ entries: [a], drafts, threadKeys }));
    tracker.observe(observation({ entries: [], drafts, threadKeys }));
    expect(tracker.snapshot()).toHaveLength(1);
  });

  it("drops a tombstone when it is dismissed, and says so only once", () => {
    const tracker = vanish();
    const listener = vi.fn();
    tracker.subscribe(listener);
    tracker.dismiss(`${env}:request-a`);
    tracker.dismiss(`${env}:request-a`);
    expect(tracker.snapshot()).toEqual([]);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("notifies subscribers when a tombstone appears, and not after they unsubscribe", () => {
    const tracker = createTombstoneTracker();
    const listener = vi.fn();
    const unsubscribe = tracker.subscribe(listener);
    const a = entry("a");
    const drafts = new Map([[draftKeyOf(a), draft("typed")]]);
    const threadKeys = new Set([`${env}:a`]);
    tracker.observe(observation({ entries: [a], drafts, threadKeys }));
    expect(listener).not.toHaveBeenCalled();
    tracker.observe(observation({ entries: [], drafts, threadKeys }));
    expect(listener).toHaveBeenCalledOnce();

    unsubscribe();
    tracker.dismiss(`${env}:request-a`);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("returns the same snapshot until something changes", () => {
    const tracker = vanish();
    expect(tracker.snapshot()).toBe(tracker.snapshot());
  });
});
