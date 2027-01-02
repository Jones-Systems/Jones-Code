// oxlint-disable effecttsgo/node-builtin-import -- The attempt record lives in one owned fixture directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { DEFAULT_UNATTENDED_UPDATES } from "@t3tools/contracts/jones/unattendedUpdates";
import type { DesktopUpdateStatusReport } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { onTestFinished } from "vite-plus/test";
import * as Fence from "../updates/UpdateAdmissionFence.ts";
import {
  createHandoffWatch,
  HANDOFF_TIMEOUT,
  makeDesktopUnattended,
  type DesktopUnattended,
  type UnattendedSkip,
} from "./desktopInstall.ts";
import type { OvernightState } from "./overnight.ts";
import {
  CALM_SAMPLE_GAP_MS,
  createCalmTracker,
  OVERNIGHT_RULES,
  overnightActivation,
  overnightDecision,
  type OvernightDecision,
  type OvernightWork,
} from "./policy.ts";
import { formatUnattendedUpdates } from "./report.ts";
import { makeLaptopPass } from "./service.ts";
import { createUnattendedStore, readUnattendedRecord, unattendedRecordFile } from "./store.ts";
import { overnightWindow, windowIsOpen } from "./window.ts";

const MINUTE = 60_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("overnight window", () => {
  const detroit = { windowStart: "01:00", windowEnd: "05:00", timeZone: "America/Detroit" };
  const at = (iso: string) => Date.parse(iso);
  const bounds = (settings: Parameters<typeof overnightWindow>[0], now: string) => {
    const window = overnightWindow(settings, at(now));
    return window === undefined ? undefined : [window.startsAt, window.endsAt].map(iso);
  };

  it("includes its start and excludes its end, in the chosen zone", () => {
    const open = (now: string) => windowIsOpen(overnightWindow(detroit, at(now)), at(now));
    expect(open("2027-01-02T05:59:59.999Z")).toBe(false);
    expect(open("2027-01-02T06:00:00.000Z")).toBe(true);
    expect(open("2027-01-02T09:59:59.999Z")).toBe(true);
    expect(open("2027-01-02T10:00:00.000Z")).toBe(false);
  });

  it("names the next window once tonight's has ended", () => {
    expect(bounds(detroit, "2027-01-02T10:00:00.000Z")).toEqual([
      "2027-01-03T06:00:00.000Z",
      "2027-01-03T10:00:00.000Z",
    ]);
  });

  it("crosses midnight when the end is not after the start", () => {
    const late = { ...detroit, windowStart: "23:00", windowEnd: "02:00" };
    const night = ["2027-01-02T04:00:00.000Z", "2027-01-02T07:00:00.000Z"];
    expect(bounds(late, "2027-01-02T04:30:00.000Z")).toEqual(night);
    // 00:30 in Detroit, so the window that is open began yesterday.
    expect(bounds(late, "2027-01-02T05:30:00.000Z")).toEqual(night);
  });

  it("keeps its wall-clock ends when the clocks change inside it", () => {
    expect(bounds(detroit, "2027-03-14T05:00:00.000Z")).toEqual([
      "2027-03-14T06:00:00.000Z",
      "2027-03-14T09:00:00.000Z",
    ]);
    // 01:00 happens twice; the window opens at the first one.
    expect(bounds(detroit, "2027-11-07T04:30:00.000Z")).toEqual([
      "2027-11-07T05:00:00.000Z",
      "2027-11-07T10:00:00.000Z",
    ]);
    // 02:30 does not exist that night, so the window opens an hour later on the wall clock.
    expect(bounds({ ...detroit, windowStart: "02:30" }, "2027-03-14T05:00:00.000Z")).toEqual([
      "2027-03-14T07:30:00.000Z",
      "2027-03-14T09:00:00.000Z",
    ]);
  });

  it.each([
    ["equal times", { windowEnd: "01:00" }],
    ["no zone", { timeZone: null }],
    ["an unknown zone", { timeZone: "Mars/Olympus" }],
    ["an unusable start", { windowStart: "25:00" }],
    ["an unusable end", { windowEnd: "5am" }],
  ])("never opens with %s", (_name, change) => {
    const window = overnightWindow({ ...detroit, ...change }, at("2027-01-02T07:00:00.000Z"));
    expect(window).toBeUndefined();
    expect(windowIsOpen(window, at("2027-01-02T07:00:00.000Z"))).toBe(false);
  });
});

describe("overnight decisions", () => {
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
});

describe("unattended update record", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);

  const fixture = async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-unattended-"));
    onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
    const open = () => createUnattendedStore(home, DEFAULT_UNATTENDED_UPDATES);
    return { home, open, store: open() };
  };

  it("gives a build one attempt, which a later process still sees", async () => {
    const { open, store } = await fixture();
    expect(await store.beginAttempt(sha, 0)).toBe(true);
    expect(await store.beginAttempt(sha, MINUTE)).toBe(false);
    await store.finishAttempt(sha, "not-installed", "The update was rolled back.");
    const later = open();
    expect(await later.beginAttempt(sha, 2 * MINUTE)).toBe(false);
    expect(await later.beginAttempt(other, 2 * MINUTE)).toBe(true);
    expect((await later.read()).attempts).toEqual([
      {
        sourceSha: sha,
        attemptedAt: iso(0),
        outcome: "not-installed",
        reason: "The update was rolled back.",
      },
      { sourceSha: other, attemptedAt: iso(2 * MINUTE), outcome: "started" },
    ]);
  });

  it("gives simultaneous callers one attempt between them", async () => {
    const { store } = await fixture();
    const started = await Promise.all([store.beginAttempt(sha, 0), store.beginAttempt(sha, 0)]);
    expect(started.toSorted()).toEqual([false, true]);
  });

  it("settles an open attempt from the build that came back", async () => {
    for (const [running, outcome] of [
      [sha, "installed"],
      [other, "not-installed"],
      [undefined, "not-installed"],
    ] as const) {
      const { store } = await fixture();
      await store.beginAttempt(sha, 0);
      await store.noteInstalled({ version: "2", sourceSha: running }, MINUTE);
      expect((await store.read()).attempts).toMatchObject([{ sourceSha: sha, outcome }]);
      expect(await store.beginAttempt(sha, 2 * MINUTE)).toBe(false);
    }
  });

  it("remembers the stage a pass selected, beside later attempts", async () => {
    const { open, store } = await fixture();
    await store.noteOwnStage("c".repeat(64));
    await store.beginAttempt(sha, 0);
    expect(await open().read()).toMatchObject({
      ownStage: "c".repeat(64),
      attempts: [{ sourceSha: sha }],
    });
  });

  it("dates an install from the first start of that build", async () => {
    const { store } = await fixture();
    expect(await store.noteInstalled({ version: "1", sourceSha: sha }, 5)).toBe(5);
    expect(await store.noteInstalled({ version: "1", sourceSha: sha }, 9)).toBe(5);
    expect(await store.noteInstalled({ version: "2", sourceSha: other }, 12)).toBe(12);
  });

  it("keeps each reason of one window once, the latest last", async () => {
    const { store } = await fixture();
    const window = { startsAt: 0, endsAt: 240 * MINUTE };
    const note = (code: string, now: number) =>
      store.noteSkip(window, { code, reason: `${code} held` }, now);
    await note("recent-input", MINUTE);
    await note("recent-input", 2 * MINUTE);
    expect((await store.read()).window?.skips[0]?.lastAt).toBe(iso(MINUTE));
    await note("recent-input", 6 * MINUTE);
    await note("no-new-build", 7 * MINUTE);
    await note("recent-input", 8 * MINUTE);
    expect((await store.read()).window).toEqual({
      startsAt: iso(0),
      endsAt: iso(240 * MINUTE),
      skips: [
        {
          code: "no-new-build",
          reason: "no-new-build held",
          firstAt: iso(7 * MINUTE),
          lastAt: iso(7 * MINUTE),
        },
        {
          code: "recent-input",
          reason: "recent-input held",
          firstAt: iso(MINUTE),
          lastAt: iso(8 * MINUTE),
        },
      ],
    });
    const next = { startsAt: 1440 * MINUTE, endsAt: 1680 * MINUTE };
    await store.noteSkip(next, { code: "on-battery", reason: "On battery." }, 1441 * MINUTE);
    expect((await store.read()).window?.skips.map(({ code }) => code)).toEqual(["on-battery"]);
  });

  it("refuses to read a damaged record as an empty one", async () => {
    const { home, store } = await fixture();
    expect(await readUnattendedRecord(home)).toBeNull();
    await store.beginAttempt(sha, 0);
    await NodeFSP.writeFile(unattendedRecordFile(home), '{"schema":2}', { mode: 0o600 });
    await expect(store.beginAttempt(other, 0)).rejects.toThrow();
    await expect(readUnattendedRecord(home)).rejects.toThrow();
  });

  it("prints the setting, each skip and each attempt", async () => {
    const { store } = await fixture();
    await store.noteSettings({
      enabled: true,
      windowStart: "01:00",
      windowEnd: "05:00",
      timeZone: "America/Detroit",
    });
    await store.noteSkip(
      { startsAt: 0, endsAt: MINUTE },
      { code: "on-battery", reason: "The laptop was not on AC power." },
      1,
    );
    await store.beginAttempt(sha, 2);
    expect(formatUnattendedUpdates(await store.read())).toEqual([
      "Overnight installs: on · 01:00 to 05:00 · America/Detroit",
      `- Last window ${iso(0)} to ${iso(MINUTE)}`,
      `  - on-battery · ${iso(1)} to ${iso(1)} · The laptop was not on AC power.`,
      `- Attempt ${sha} · ${iso(2)} · started`,
    ]);
  });
});

describe("laptop pass", () => {
  const sha = "b".repeat(40);
  const window = { startsAt: 0, endsAt: 240 * MINUTE };
  const available: JonesUpdateState = {
    source: "jones-actions",
    channel: "jones-main",
    phase: "available",
    environmentId: EnvironmentId.make("fixture-laptop"),
    currentVersion: "1",
    capability: { check: true, download: true, install: true },
    provenance: {
      repository: "Jones-Systems/Jones-Code",
      sourceSha: sha,
      sourceTree: "c".repeat(40),
      workflow: ".github/workflows/artifact-desktop-mac.yml",
      runId: 1,
      runAttempt: 1,
      artifactId: 3,
      platform: "darwin",
      architecture: "arm64",
      artifactDigest: `sha256:${"d".repeat(64)}`,
    },
  };
  const staged: JonesUpdateState = {
    ...available,
    phase: "staged",
    stagedHandle: "a".repeat(64),
  };
  const ready: OvernightDecision = { ready: true, agents: 0 };
  const busy: OvernightDecision = {
    ready: false,
    agents: 4,
    code: "too-many-agents",
    reason: "4 agents were running or queued. The limit is 3.",
  };

  /** A laptop whose desktop and rules answer from `host`, with a real attempt record. */
  const fixture = Effect.gen(function* () {
    const home = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-laptop-pass-")),
    );
    onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
    const store = createUnattendedStore(home, DEFAULT_UNATTENDED_UPDATES);
    const host: {
      state: JonesUpdateState | null;
      checked: JonesUpdateState;
      downloaded: JonesUpdateState;
      overnight: OvernightState;
      decision: OvernightDecision;
      guard: UnattendedSkip | undefined;
      /** The newer build that replaces a failed stage, or why the desktop kept it. */
      replacement: JonesUpdateState | UnattendedSkip;
    } = {
      state: available,
      checked: available,
      downloaded: staged,
      overnight: { kind: "open", window },
      decision: ready,
      guard: undefined,
      replacement: { code: "already-attempted", reason: "Nothing newer." },
    };
    const calls: string[] = [];
    const skips: string[] = [];
    let end: ((reason: string) => Effect.Effect<void>) | undefined;
    const desktop: DesktopUnattended = {
      readiness: () =>
        Effect.sync(() => {
          calls.push("readiness");
          return host.guard;
        }),
      replace: (stagedHandle, attemptedSources) =>
        Effect.sync(() => {
          calls.push(`replace:${stagedHandle}:${attemptedSources.join()}`);
          const { replacement } = host;
          if ("code" in replacement) return { skip: replacement };
          host.state = host.checked = replacement;
          return { state: replacement };
        }),
      install: (input, hooks) =>
        Effect.gen(function* () {
          calls.push(`install:${input.stagedHandle}:${input.continueRunningThreads}`);
          const refused = yield* hooks.finalCheck;
          if (refused !== undefined) return refused;
          if (!(yield* hooks.beginAttempt)) return { code: "already-attempted", reason: "Spent." };
          calls.push("commit");
          end = hooks.onEnded;
          return undefined;
        }),
    };
    const pass = makeLaptopPass({
      updates: {
        state: () => Effect.sync(() => host.state),
        check: Effect.sync(() => {
          calls.push("check");
          return (host.state = host.checked);
        }),
        download: () =>
          Effect.sync(() => {
            calls.push("download");
            return (host.state = host.downloaded);
          }),
        desktopUnattended: desktop,
      },
      overnight: {
        store,
        state: Effect.sync(() => host.overnight),
        decide: Effect.sync(() => host.decision),
        noteSkip: ({ code }) =>
          Effect.sync(() => {
            skips.push(code);
          }),
      },
    });
    return {
      host,
      calls,
      skips,
      pass,
      store,
      attempts: Effect.promise(async () => (await store.read()).attempts),
      end: (reason: string) => Effect.suspend(() => end!(reason)),
    };
  });

  it.effect("checks, downloads and installs a new build once", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.pass();
      expect(f.calls).toEqual([
        "check",
        "download",
        "readiness",
        `install:${staged.stagedHandle}:true`,
        "commit",
      ]);
      expect(f.skips).toEqual([]);
      expect(yield* f.attempts).toMatchObject([{ sourceSha: sha, outcome: "started" }]);
    }),
  );

  it.effect("never tries a build again after it was rolled back or blocked", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.pass();
      yield* f.end("The update was rolled back.");
      expect(yield* f.attempts).toMatchObject([
        { outcome: "not-installed", reason: "The update was rolled back." },
      ]);
      f.calls.length = 0;
      // A rollback retires its selection, so the same build is merely offered again.
      yield* TestClock.adjust("1 hour");
      yield* f.pass();
      expect(f.calls).toEqual(["check"]);
      expect(f.skips).toEqual(["already-attempted"]);
    }),
  );

  const newer: JonesUpdateState = {
    ...staged,
    stagedHandle: "e".repeat(64),
    provenance: { ...available.provenance!, sourceSha: "f".repeat(40), artifactId: 4 },
  };
  /** The pass downloaded a build and spent its attempt, and that build is still selected. */
  const failedStage = Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.pass();
    yield* f.end("The desktop app stopped the installation.");
    f.host.checked = staged;
    f.calls.length = 0;
    yield* TestClock.adjust("1 hour");
    return f;
  });

  it.effect("replaces its own failed stage with a newer build and installs that once", () =>
    Effect.gen(function* () {
      const f = yield* failedStage;
      f.host.replacement = newer;
      yield* f.pass();
      expect(f.calls).toEqual([
        "check",
        `replace:${staged.stagedHandle}:${sha}`,
        "readiness",
        `install:${newer.stagedHandle}:true`,
        "commit",
      ]);
      expect(yield* f.attempts).toMatchObject([
        { sourceSha: sha, outcome: "not-installed" },
        { sourceSha: newer.provenance!.sourceSha, outcome: "started" },
      ]);
      // The newer build is the pass's own stage too, so one more bad build stops nothing.
      yield* f.end("The desktop app stopped the installation.");
      f.calls.length = 0;
      f.host.replacement = { code: "already-attempted", reason: "Nothing newer." };
      yield* TestClock.adjust("1 hour");
      yield* f.pass();
      expect(f.calls).toEqual([
        "check",
        `replace:${newer.stagedHandle}:${sha},${newer.provenance!.sourceSha}`,
      ]);
      expect(f.skips).toEqual(["already-attempted"]);
    }),
  );

  it.effect("keeps a failed stage that someone else selected, and says so", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.host.state = f.host.checked = staged;
      f.host.replacement = newer;
      yield* f.pass();
      expect(f.calls).toContain("commit");
      yield* f.end("The desktop app stopped the installation.");
      f.calls.length = 0;
      yield* TestClock.adjust("1 hour");
      yield* f.pass();
      expect(f.calls).toEqual(["check"]);
      expect(f.skips).toEqual(["stage-kept"]);
    }),
  );

  it.effect("never replaces a stage whose own attempt has not ended", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.pass();
      f.host.checked = staged;
      f.host.replacement = newer;
      f.calls.length = 0;
      yield* TestClock.adjust("1 hour");
      yield* f.pass();
      expect(f.calls).toEqual(["check"]);
      expect(f.skips).toEqual(["already-attempted"]);
    }),
  );

  it.effect("does not install a replacement that already had its attempt", () =>
    Effect.gen(function* () {
      const f = yield* failedStage;
      f.host.replacement = { ...newer, provenance: staged.provenance! };
      yield* f.pass();
      expect(f.calls).not.toContain("readiness");
      expect(f.skips).toEqual(["stage-unavailable"]);
    }),
  );

  it.effect("replaces nothing while the rules refuse, and asks a refusing desktop rarely", () =>
    Effect.gen(function* () {
      const f = yield* failedStage;
      f.host.decision = busy;
      yield* f.pass();
      expect(f.calls).toEqual(["check"]);
      f.host.decision = ready;
      f.host.replacement = { code: "stage-kept", reason: "Other update work holds it." };
      yield* f.pass();
      yield* TestClock.adjust("14 minutes");
      yield* f.pass();
      expect(f.calls.filter((call) => call.startsWith("replace"))).toHaveLength(1);
      expect(f.skips).toEqual(["too-many-agents", "stage-kept", "stage-kept"]);
      yield* TestClock.adjust("1 minute");
      yield* f.pass();
      expect(f.calls.filter((call) => call.startsWith("replace"))).toHaveLength(2);
    }),
  );

  it.effect("does nothing while the setting is off or the window is closed", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      for (const overnight of [
        { kind: "off" },
        { kind: "unusable", reason: "No zone." },
        { kind: "closed", window },
      ] as const) {
        f.host.overnight = overnight;
        yield* f.pass();
      }
      expect(f.calls).toEqual([]);
      expect(f.skips).toEqual([]);
    }),
  );

  it.effect("needs at least 30 minutes of the window", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.host.decision = busy;
      yield* TestClock.setTime(window.endsAt - 30 * MINUTE);
      yield* f.pass();
      yield* TestClock.adjust(1);
      yield* f.pass();
      expect(f.skips).toEqual(["too-many-agents", "window-ending"]);
    }),
  );

  it.effect("downloads nothing while the rules refuse", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.host.decision = busy;
      yield* f.pass();
      expect(f.calls).toEqual(["check"]);
      expect(f.skips).toEqual(["too-many-agents"]);
    }),
  );

  it.effect("keeps the attempt when work arrives before the handoff", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const decisions = [ready, busy];
      Object.defineProperty(f.host, "decision", { get: () => decisions.shift() ?? ready });
      yield* f.pass();
      expect(f.skips).toEqual(["too-many-agents"]);
      expect(f.calls).not.toContain("commit");
      expect(yield* f.attempts).toEqual([]);
      yield* f.pass();
      expect(f.calls).toContain("commit");
    }),
  );

  it.effect("asks a refused laptop guard again only after five minutes", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.host.guard = { code: "on-battery", reason: "The laptop was not on AC power." };
      yield* f.pass();
      yield* TestClock.adjust("4 minutes");
      yield* f.pass();
      expect(f.calls.filter((call) => call === "readiness")).toHaveLength(1);
      expect(f.skips).toEqual(["on-battery", "on-battery"]);
      f.host.guard = undefined;
      yield* TestClock.adjust("1 minute");
      yield* f.pass();
      expect(f.calls).toContain("commit");
    }),
  );

  it.effect("looks for a build at most every 15 minutes", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.host.checked = { ...available, phase: "no-new" };
      yield* f.pass();
      yield* TestClock.adjust("14 minutes");
      yield* f.pass();
      expect(f.calls).toEqual(["check"]);
      yield* TestClock.adjust("1 minute");
      yield* f.pass();
      expect(f.calls).toEqual(["check", "check"]);
      expect(f.skips).toEqual(["no-new-build", "no-new-build", "no-new-build"]);
    }),
  );

  const refusals: ReadonlyArray<{
    readonly code: string;
    readonly change: {
      readonly state?: JonesUpdateState | null;
      readonly checked?: JonesUpdateState;
      readonly downloaded?: JonesUpdateState;
    };
  }> = [
    { code: "updates-unavailable", change: { state: null } },
    { code: "update-in-progress", change: { state: { ...available, phase: "installing" } } },
    { code: "check-failed", change: { checked: { ...available, phase: "error" } } },
    {
      code: "no-new-build",
      change: {
        checked: {
          ...available,
          installedSource: {
            repository: "Jones-Systems/Jones-Code",
            sha,
            tree: "c".repeat(40),
          },
        },
      },
    },
    { code: "stage-unavailable", change: { downloaded: { ...available, phase: "blocked" } } },
  ];
  it.effect.each(refusals)("records $code and installs nothing", ({ code, change }) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      Object.assign(f.host, change);
      yield* f.pass();
      expect(f.skips).toEqual([code]);
      expect(f.calls).not.toContain("commit");
    }),
  );
});

describe("desktop handoff", () => {
  const handle = "a".repeat(64);
  const requestId = "prepared-request";
  const jones: JonesUpdateState = {
    source: "jones-actions",
    channel: "jones-main",
    phase: "staged",
    environmentId: EnvironmentId.make("fixture-laptop"),
    currentVersion: "1",
    stagedHandle: handle,
    capability: { check: true, download: true, install: true },
  };
  const input = {
    environmentId: jones.environmentId!,
    currentVersion: "1",
    stagedHandle: handle,
    continueRunningThreads: true,
  };
  const report = (
    phase: JonesUpdateState["phase"],
    extra: Partial<Omit<DesktopUpdateStatusReport, "state">> = {},
  ): DesktopUpdateStatusReport => ({
    version: 1,
    type: "desktopUpdateStatus",
    ...extra,
    state: {
      enabled: true,
      status: "downloaded",
      channel: "latest",
      currentVersion: "1",
      hostArch: "arm64",
      appArch: "arm64",
      runningUnderArm64Translation: false,
      availableVersion: null,
      downloadedVersion: null,
      releaseNotes: [],
      omittedReleaseCount: 0,
      downloadPercent: null,
      checkedAt: null,
      message: null,
      errorContext: null,
      canRetry: false,
      jones: { ...jones, phase },
    },
  });
  const turnStart = [{ request: { type: "provider-turn.start" } }];
  const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
    discard: true,
  });

  const fixture = (options: { readonly attach?: boolean; readonly commits?: boolean } = {}) =>
    Effect.gen(function* () {
      const fence = yield* Fence.make;
      if (options.attach !== false) yield* fence.attach;
      const reports = yield* PubSub.unbounded<DesktopUpdateStatusReport>();
      const asked: unknown[] = [];
      let answer: Partial<Omit<DesktopUpdateStatusReport, "state">> | undefined = {
        outcome: "ready-to-install",
      };
      const receiver: Parameters<typeof makeDesktopUnattended>[0]["receiver"] = {
        desktopUpdates: Effect.gen(function* () {
          const queue = yield* PubSub.subscribe(reports);
          return { latest: Option.none(), changes: Stream.fromSubscription(queue) };
        }),
        requestDesktopUpdate: (id, target) =>
          Effect.gen(function* () {
            asked.push(target);
            if (answer !== undefined)
              yield* PubSub.publish(reports, report("staged", { ...answer, requestId: id }));
          }),
      };
      const log: string[] = [];
      const ended: string[] = [];
      let attemptLeft = true;
      const desktop = makeDesktopUnattended({
        receiver,
        fence,
        install: (_input, beforeCommit) =>
          Effect.gen(function* () {
            const withdrawn = yield* beforeCommit(requestId);
            if (withdrawn !== undefined)
              return { ...jones, phase: "blocked" as const, message: withdrawn };
            log.push("commit");
            return options.commits === false
              ? { ...jones, phase: "blocked" as const, message: "The commit was not sent." }
              : { ...jones, phase: "installing" as const };
          }),
        reopened: Effect.sync(() => {
          log.push("reopened");
        }),
      });
      const install = (finalCheck: Effect.Effect<UnattendedSkip | undefined> = Effect.undefined) =>
        desktop.install(input, {
          finalCheck,
          beginAttempt: Effect.sync(() => {
            const begins = attemptLeft;
            attemptLeft = false;
            log.push(`attempt:${begins}`);
            return begins;
          }),
          onEnded: (reason) =>
            Effect.sync(() => {
              ended.push(reason);
            }),
        });
      return {
        fence,
        desktop,
        install,
        log,
        ended,
        asked,
        publish: (next: DesktopUpdateStatusReport) =>
          PubSub.publish(reports, next).pipe(Effect.andThen(settle)),
        setAnswer: (next: typeof answer) => {
          answer = next;
        },
        admits: Effect.isSuccess(fence.admit(turnStart)),
      };
    });

  it.effect("holds new work back from the handoff until the desktop reports a failure", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      expect(yield* f.install()).toBeUndefined();
      expect(f.log).toEqual(["attempt:true", "commit"]);
      expect(yield* f.admits).toBe(false);
      yield* f.publish(report("installing"));
      expect(yield* f.admits).toBe(false);
      yield* f.publish(report("staged", { requestId, outcome: "failed", reason: "Rolled back." }));
      expect(f.ended).toEqual(["Rolled back."]);
      expect(yield* f.admits).toBe(true);
      // The turn refused during the handoff gets another chance to start.
      expect(f.log).toEqual(["attempt:true", "commit", "reopened"]);
    }).pipe(Effect.scoped),
  );

  it.effect("withdraws without spending the attempt when work arrives during the final check", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const arrives = f.admits.pipe(Effect.as(undefined));
      expect(yield* f.install(arrives)).toMatchObject({ code: "work-arrived" });
      expect(f.log).toEqual([]);
      expect(yield* f.fence.isOpen).toBe(true);
      // Nothing was spent, so the next pass can still install.
      expect(yield* f.install()).toBeUndefined();
      expect(f.log).toEqual(["attempt:true", "commit"]);
    }).pipe(Effect.scoped),
  );

  it.effect("withdraws with the rule that no longer holds", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const skip = { code: "recent-message", reason: "Someone sent a message." };
      expect(yield* f.install(Effect.succeed(skip))).toEqual(skip);
      expect(f.log).toEqual([]);
      expect(yield* f.admits).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("does not commit a build whose attempt is already spent", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.install();
      yield* f.publish(report("staged", { requestId, outcome: "failed" }));
      expect(yield* f.install()).toMatchObject({ code: "already-attempted" });
      expect(f.log.filter((entry) => entry === "commit")).toHaveLength(1);
      expect(yield* f.admits).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("does not install where new work cannot be held back", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ attach: false });
      expect(yield* f.install()).toMatchObject({ code: "admission-unavailable" });
      expect(f.log).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not install beside another handoff", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const other = yield* f.fence.raise("manual");
      expect(yield* f.install()).toMatchObject({ code: "update-in-progress" });
      yield* other.release;
      expect(f.log).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reopens and records the failure when the commit is never sent", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ commits: false });
      expect(yield* f.install()).toBeUndefined();
      yield* settle;
      expect(f.ended).toEqual(["The commit was not sent."]);
      expect(yield* f.admits).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("stops holding work back when the desktop never answers", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.install();
      yield* settle;
      yield* TestClock.adjust(HANDOFF_TIMEOUT);
      yield* settle;
      expect(f.ended).toEqual(["The desktop app neither restarted nor reported an outcome."]);
      expect(yield* f.admits).toBe(true);
    }).pipe(Effect.scoped),
  );

  it("reads an install that stopped after it began, and ignores other requests", () => {
    const watch = createHandoffWatch(requestId);
    expect(watch(report("staged"))).toBeUndefined();
    expect(watch(report("staged", { requestId: "other", outcome: "failed" }))).toBeUndefined();
    expect(watch(report("preparing"))).toBeUndefined();
    expect(watch(report("blocked", { reason: "Recovery was refused." }))).toBe(
      "Recovery was refused.",
    );
  });

  it.effect("reports the laptop guard that refused, and one that never answered", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      expect(yield* f.desktop.readiness(handle)).toBeUndefined();
      expect(f.asked).toEqual([{ action: "unattended-readiness", stagedHandle: handle }]);
      f.setAnswer({ outcome: "failed", unattendedGuard: "on-battery", reason: "On battery." });
      expect(yield* f.desktop.readiness(handle)).toEqual({
        code: "on-battery",
        reason: "On battery.",
      });
      f.setAnswer({ outcome: "ready-to-install" });
      expect(yield* f.desktop.replace(handle, ["spent"])).toMatchObject({
        state: { phase: "staged", stagedHandle: handle },
      });
      expect(f.asked.at(-1)).toEqual({
        action: "unattended-replace",
        stagedHandle: handle,
        attemptedSources: ["spent"],
      });
      f.setAnswer({ outcome: "failed", unattendedGuard: "stage-kept", reason: "Held." });
      expect(yield* f.desktop.replace(handle, [])).toEqual({
        skip: { code: "stage-kept", reason: "Held." },
      });
      f.setAnswer(undefined);
      const pending = yield* f.desktop.readiness(handle).pipe(Effect.forkScoped);
      yield* settle;
      yield* TestClock.adjust("5 minutes");
      expect(yield* Fiber.join(pending)).toMatchObject({ code: "guards-unavailable" });
    }).pipe(Effect.scoped),
  );
});
