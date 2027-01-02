// oxlint-disable effecttsgo/node-builtin-import -- The attempt record lives in one owned fixture directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { DEFAULT_UNATTENDED_UPDATES } from "@t3tools/contracts/jones/unattendedUpdates";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { onTestFinished } from "vite-plus/test";
import type { DesktopUnattended, UnattendedSkip } from "./desktopInstall.ts";
import type { OvernightState } from "./overnight.ts";
import type { OvernightDecision } from "./policy.ts";
import { makeLaptopPass } from "./service.ts";
import { createUnattendedStore } from "./store.ts";

const MINUTE = 60_000;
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
  } = {
    state: available,
    checked: available,
    downloaded: staged,
    overnight: { kind: "open", window },
    decision: ready,
    guard: undefined,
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
    yield* TestClock.adjust("1 hour");
    yield* f.pass();
    expect(f.calls).toEqual(["check"]);
    expect(f.skips).toEqual(["already-attempted"]);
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
