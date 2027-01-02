import { describe, expect, it } from "@effect/vitest";
import {
  CALM_SAMPLE_GAP_MS,
  createCalmTracker,
  OVERNIGHT_RULES,
  overnightActivation,
  overnightDecision,
  type OvernightWork,
} from "./policy.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const now = 100 * HOUR;
const idle: OvernightWork = {
  activeRuns: 0,
  unheldQueuedRuns: 0,
  processEffects: 0,
  backgroundTasks: 0,
  pendingRequests: [],
  nativeSubagents: 0,
  startingRuns: 0,
  unresumableRuns: 0,
  lastPersonMessageAt: null,
};
const base: Parameters<typeof overnightDecision>[0] = {
  now,
  lastInputAt: now - 10 * HOUR,
  runningTerminals: 0,
  work: idle,
  calmSince: now - HOUR,
  lastInstallAt: now - 24 * HOUR,
  continueThreads: true,
  queuesCarryOver: false,
};
type Change = Omit<Partial<typeof base>, "work"> & { readonly work?: Partial<OvernightWork> };
/** The skip code, or "install". */
const judge = ({ work, ...change }: Change) => {
  const decision = overnightDecision({ ...base, ...change, work: { ...idle, ...work } });
  return decision.ready ? "install" : decision.code;
};

describe("overnight rules", () => {
  it("holds the values the owner chose", () => {
    expect(OVERNIGHT_RULES).toEqual({
      maxAgents: 3,
      inputIdleMs: 10 * MINUTE,
      messageIdleMs: 30 * MINUTE,
      installSpacingMs: 6 * HOUR,
      calmMs: 10 * MINUTE,
      windowReserveMs: 30 * MINUTE,
    });
  });

  it("installs on an idle computer after exactly 10 minutes without input", () => {
    expect(judge({ lastInputAt: now - 10 * MINUTE })).toBe("install");
    expect(judge({ lastInputAt: now - 10 * MINUTE + 1 })).toBe("recent-input");
  });

  it("ignores the install spacing, messages and the continuation setting when nothing runs", () => {
    expect(judge({ lastInstallAt: now })).toBe("install");
    expect(judge({ lastInstallAt: null })).toBe("install");
    expect(judge({ continueThreads: false })).toBe("install");
    expect(judge({ work: { lastPersonMessageAt: now } })).toBe("install");
  });

  it.each([
    [1, "install"],
    [3, "install"],
    [4, "too-many-agents"],
  ] as const)("with %i running agents answers %s", (activeRuns, expected) => {
    expect(judge({ work: { activeRuns } })).toBe(expected);
  });

  it("counts queued agents and subagents toward the limit", () => {
    expect(judge({ work: { activeRuns: 2, unheldQueuedRuns: 1, nativeSubagents: 1 } })).toBe(
      "too-many-agents",
    );
    expect(judge({ work: { activeRuns: 1, nativeSubagents: 3 } })).toBe("too-many-agents");
    expect(judge({ queuesCarryOver: true, work: { activeRuns: 2, unheldQueuedRuns: 1 } })).toBe(
      "install",
    );
  });

  it("waits for exactly 30 minutes without a person's message while agents run", () => {
    const work = { activeRuns: 1 };
    expect(judge({ work: { ...work, lastPersonMessageAt: now - 30 * MINUTE } })).toBe("install");
    expect(judge({ work: { ...work, lastPersonMessageAt: now - 30 * MINUTE + 1 } })).toBe(
      "recent-message",
    );
    // The rule for running agents is about messages, not about input.
    expect(judge({ lastInputAt: now, work })).toBe("install");
  });

  it("needs the last install to be more than six hours old while agents run", () => {
    const work = { activeRuns: 1 };
    expect(judge({ lastInstallAt: now - 6 * HOUR - 1, work })).toBe("install");
    expect(judge({ lastInstallAt: now - 6 * HOUR, work })).toBe("recent-install");
    expect(judge({ lastInstallAt: null, work })).toBe("recent-install");
  });

  it("needs the count to have stayed within the limit for 10 minutes", () => {
    for (const work of [{}, { activeRuns: 2 }]) {
      expect(judge({ calmSince: now - 10 * MINUTE, work })).toBe("install");
      expect(judge({ calmSince: now - 10 * MINUTE + 1, work })).toBe("count-not-settled");
      expect(judge({ calmSince: null, work })).toBe("count-not-settled");
    }
  });

  it("needs running agents to resume", () => {
    expect(judge({ continueThreads: false, work: { activeRuns: 1 } })).toBe("continuation-off");
    for (const change of [{ unresumableRuns: 1 }, { startingRuns: 1 }, { nativeSubagents: 1 }])
      expect(judge({ work: { activeRuns: 1, ...change } })).toBe("agent-cannot-resume");
  });

  it("lets a tool call inside a running turn restart with that turn", () => {
    const pendingRequests = [{ kind: "dynamic_tool_call" as const, capability: "live" as const }];
    expect(judge({ work: { activeRuns: 1, pendingRequests } })).toBe("install");
    // With no agent there is no turn that would resume it.
    expect(judge({ work: { pendingRequests } })).toBe("work-running");
  });

  it.each<[string, Change]>([
    ["a terminal command", { runningTerminals: 1 }],
    ["a provider request in flight", { work: { processEffects: 1 } }],
    ["a native background task", { work: { backgroundTasks: 1 } }],
    ["a repository being cloned", { work: { activeClones: 1 } }],
    ["a provider installation", { work: { activeProviderUpdates: 1 } }],
    [
      "a live approval",
      { work: { pendingRequests: [{ kind: "command_execution_approval", capability: "live" }] } },
    ],
    [
      "a request of unknown capability",
      { work: { pendingRequests: [{ kind: "file_read_approval", capability: null }] } },
    ],
  ])("still blocks on %s, with and without agents", (_name, change) => {
    expect(judge(change)).toBe("work-running");
    expect(judge({ ...change, work: { ...change.work, activeRuns: 1 } })).toBe("work-running");
  });

  it("blocks on a queued run where a restart leaves the queue held", () => {
    const work = { unheldQueuedRuns: 1 };
    expect(judge({ work })).toBe("work-running");
    expect(judge({ queuesCarryOver: true, work })).toBe("install");
  });

  it("does not guess when the work cannot be read", () => {
    expect(overnightDecision({ ...base, work: "unavailable" })).toMatchObject({
      ready: false,
      agents: null,
      code: "work-unreadable",
    });
  });
});

describe("calm tracker", () => {
  it("remembers the first calm sample and starts again after a burst", () => {
    const calm = createCalmTracker();
    expect(calm.note(0, 3)).toBe(0);
    expect(calm.note(MINUTE, 0)).toBe(0);
    expect(calm.note(2 * MINUTE, 4)).toBeNull();
    expect(calm.note(3 * MINUTE, 3)).toBe(3 * MINUTE);
  });

  it("starts again after a gap, an unreadable sample or a reset", () => {
    const calm = createCalmTracker();
    calm.note(0, 1);
    expect(calm.note(CALM_SAMPLE_GAP_MS, 1)).toBe(0);
    expect(calm.note(2 * CALM_SAMPLE_GAP_MS + 1, 1)).toBe(2 * CALM_SAMPLE_GAP_MS + 1);
    expect(calm.note(2 * CALM_SAMPLE_GAP_MS + 2, "unavailable")).toBeNull();
    expect(calm.note(2 * CALM_SAMPLE_GAP_MS + 3, 1)).toBe(2 * CALM_SAMPLE_GAP_MS + 3);
    calm.reset();
    expect(calm.note(2 * CALM_SAMPLE_GAP_MS + 4, 1)).toBe(2 * CALM_SAMPLE_GAP_MS + 4);
  });
});

describe("overnight decision for a following host", () => {
  it("uses only blocker kinds installed clients already decode", () => {
    const skipped = (
      work: Partial<OvernightWork> | "unavailable",
      lastInputAt = base.lastInputAt,
    ) =>
      overnightActivation(
        5,
        overnightDecision({
          ...base,
          lastInputAt,
          work: work === "unavailable" ? work : { ...idle, ...work },
        }),
      );
    expect(skipped({ activeRuns: 4 })).toEqual({
      ready: false,
      inputIdleMs: 5,
      blockers: [{ kind: "run", count: 4 }],
      reason: "4 agents were running or queued. The limit is 3.",
    });
    expect(skipped("unavailable")).toMatchObject({ blockers: [{ kind: "unknown", count: 1 }] });
    expect(skipped({}, now)).toMatchObject({ ready: false, blockers: [] });
    expect(skipped({ activeRuns: 1 })).toEqual({ ready: true, inputIdleMs: 5, blockers: [] });
  });
});
