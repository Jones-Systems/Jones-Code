import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import {
  openPersonalWorkstreams,
  personalThreadKey,
  type PersonalWorkstreamsState,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { fakeProfile } from "../sidebarProfiles/fakeProfiles.test-support";
import { personalWorkstreamAutomaticColors } from "../workstreams/personalRail";
import { buildProfileGutterRoster } from "./profileGutterModel";
import {
  buildWorkstreamGutterRoster,
  filterGutterThreadsByStatus,
  GUTTER_BASELINE_FILTER,
  isWorkstreamListKnown,
  resolveGutterThread,
} from "./workstreamGutterModel";

const env = EnvironmentId.make("environment-gutter");
const at = "2026-12-01T12:00:00.000Z";
const nowMs = Date.parse("2026-12-01T13:00:00.000Z");

function thread(id: string, overrides: Parameters<typeof makeThreadFixture>[0] = {}) {
  return makeThreadFixture({ environmentId: env, id: ThreadId.make(id), ...overrides });
}

function workstream(
  id: string,
  overrides: Partial<PersonalWorkstreamView> = {},
): PersonalWorkstreamView {
  return {
    id,
    name: id,
    lifecycle: "active",
    color: null,
    orderKey: id,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function stateOf(
  workstreams: readonly PersonalWorkstreamView[],
  members: ReadonlyArray<readonly [EnvironmentThreadShell, string]>,
): PersonalWorkstreamsState {
  return {
    workstreams,
    environments: [],
    pendingThreadKeys: new Set(),
    canCreate: true,
    assignmentsByThreadKey: new Map(
      members.map(([member, workstreamId]) => [
        personalThreadKey(member),
        { threadId: member.id, workstreamId, revision: 1, updatedAt: at },
      ]),
    ),
  };
}

const idsOf = (threads: readonly EnvironmentThreadShell[]) => threads.map((entry) => entry.id);

describe("buildWorkstreamGutterRoster", () => {
  const plain = thread("plain");
  const pinned = thread("pinned", { pinnedAt: at });
  const asking = thread("asking", { hasPendingUserInput: true, pendingUserInputAt: at });
  const snoozed = thread("snoozed", {
    snoozedAt: at,
    snoozedUntil: "2026-12-02T12:00:00.000Z",
  });
  const settled = thread("settled", { settledOverride: "settled" });
  const elsewhere = thread("elsewhere");
  const unassigned = thread("unassigned");
  const all = [plain, pinned, asking, snoozed, settled, elsewhere, unassigned];
  const state = stateOf(
    [workstream("ws-a"), workstream("ws-b")],
    [
      [plain, "ws-a"],
      [pinned, "ws-a"],
      [asking, "ws-a"],
      [snoozed, "ws-a"],
      [settled, "ws-a"],
      [elsewhere, "ws-b"],
    ],
  );
  const build = (filter = GUTTER_BASELINE_FILTER, workstreamId = "ws-a") =>
    buildWorkstreamGutterRoster({ state, workstreamId, threads: all, filter, nowMs });

  it("lists only the Workstream's awake, unsettled threads, pinned first", () => {
    const roster = build();
    expect(roster.workstream?.id).toBe("ws-a");
    expect(idsOf(roster.members)[0]).toBe("pinned");
    expect([...idsOf(roster.members)].toSorted()).toEqual(["asking", "pinned", "plain"]);
    expect(idsOf(roster.eligible)).toEqual(idsOf(roster.members));
  });

  it("counts the snoozed member in the roster total but not in the pill's summary", () => {
    const roster = build();
    expect(roster.rosterTotal).toBe(4);
    expect(roster.summary.total).toBe(3);
    expect(roster.summary.attention).toBe(1);
    expect(roster.memberKeys.has(personalThreadKey(snoozed))).toBe(true);
    expect(roster.memberKeys.has(personalThreadKey(settled))).toBe(false);
    expect(roster.memberKeys.has(personalThreadKey(elsewhere))).toBe(false);
  });

  it("narrows the rows with the filter and leaves the pill's counts and the top thread alone", () => {
    const base = build();
    const roster = build("input");
    expect(idsOf(roster.members)).toEqual(["asking"]);
    expect(roster.summary).toEqual(base.summary);
    expect(roster.rosterTotal).toBe(base.rosterTotal);
    expect(idsOf(roster.eligible)).toEqual(idsOf(base.eligible));
    expect(roster.memberKeys).toEqual(base.memberKeys);
  });

  it("starts from the Workstream's own baseline, not any sidebar filter", () => {
    expect(GUTTER_BASELINE_FILTER).toBe("all");
  });

  it("colors the Workstream among every open Workstream, snoozed ones included", () => {
    const withSnoozed = stateOf(
      [
        workstream("ws-a", { snoozedAt: at, snoozedUntil: "2026-12-02T12:00:00.000Z" }),
        workstream("ws-b"),
      ],
      [[elsewhere, "ws-b"]],
    );
    const roster = buildWorkstreamGutterRoster({
      state: withSnoozed,
      workstreamId: "ws-b",
      threads: all,
      filter: GUTTER_BASELINE_FILTER,
      nowMs,
    });
    expect(roster.automaticColor).toBe(
      personalWorkstreamAutomaticColors(openPersonalWorkstreams(withSnoozed)).get("ws-b"),
    );
    expect(roster.workstream?.id).toBe("ws-b");
  });

  it("has no Workstream for an unknown or closed one, and no members", () => {
    for (const roster of [
      build(GUTTER_BASELINE_FILTER, "gone"),
      buildWorkstreamGutterRoster({
        state: stateOf([workstream("ws-a", { lifecycle: "completed" })], [[plain, "ws-a"]]),
        workstreamId: "ws-a",
        threads: all,
        filter: GUTTER_BASELINE_FILTER,
        nowMs,
      }),
    ]) {
      expect(roster.workstream).toBeNull();
      expect(roster.automaticColor).toBeUndefined();
      expect(roster.members).toEqual([]);
    }
  });

  it("is empty for a Workstream whose threads are all settled or asleep", () => {
    const quiet = buildWorkstreamGutterRoster({
      state: stateOf(
        [workstream("ws-a")],
        [
          [snoozed, "ws-a"],
          [settled, "ws-a"],
        ],
      ),
      workstreamId: "ws-a",
      threads: [snoozed, settled],
      filter: GUTTER_BASELINE_FILTER,
      nowMs,
    });
    expect(quiet.workstream?.id).toBe("ws-a");
    expect(quiet.members).toEqual([]);
    expect(quiet.eligible).toEqual([]);
    expect(quiet.rosterTotal).toBe(1);
  });
});

describe("buildProfileGutterRoster", () => {
  const billing = thread("billing", { activeOrderKey: "a" });
  const notes = thread("notes", { activeOrderKey: "b" });
  const loose = thread("loose", { activeOrderKey: "c" });
  const settled = thread("settled", { settledOverride: "settled" });
  const asleep = thread("asleep");
  const closed = thread("closed", { activeOrderKey: "d" });
  const garden = thread("garden");
  const stray = thread("stray");
  const threads = [billing, notes, loose, settled, asleep, closed, garden, stray];
  const state = stateOf(
    [
      workstream("ws-billing"),
      workstream("ws-empty"),
      workstream("ws-closed", { lifecycle: "completed" }),
      workstream("ws-notes"),
      workstream("ws-snoozed", { snoozedUntil: "2026-12-02T00:00:00.000Z" }),
      workstream("ws-garden"),
    ],
    [
      [billing, "ws-billing"],
      [notes, "ws-notes"],
      [closed, "ws-closed"],
      [asleep, "ws-snoozed"],
      [garden, "ws-garden"],
    ],
  );
  const profiles: SidebarProfilesState = {
    supported: true,
    canEdit: true,
    canEditIcons: true,
    profiles: [fakeProfile("work", "Work", "a"), fakeProfile("home", "Home", "b")],
    profileIdByWorkstreamId: new Map([
      ...["billing", "empty", "closed", "notes", "snoozed"].map(
        (id) => [`ws-${id}`, "work"] as const,
      ),
      ["ws-garden", "home"],
    ]),
    profileIdByThreadKey: new Map(
      // A thread's Workstream decides its profile, whatever its own membership says.
      [loose, settled, garden].map((entry) => [personalThreadKey(entry), "work"]),
    ),
  };
  const rosterOf = (profileId: string, filter: "all" | "pinned" = "all") =>
    buildProfileGutterRoster({ state, profiles, profileId, threads, filter, nowMs });

  it("lists a profile's loose threads and then its open, awake Workstreams, and nothing else", () => {
    const roster = rosterOf("work");
    expect(roster.profile?.name).toBe("Work");
    // A closed Workstream has no card, so its thread is listed as loose.
    expect(idsOf(roster.unassigned)).toEqual(["loose", "closed"]);
    expect(roster.workstreams.map((entry) => entry.workstream?.id)).toEqual([
      "ws-billing",
      "ws-empty",
      "ws-notes",
    ]);
    expect(idsOf(roster.members)).toEqual(["loose", "closed", "billing", "notes"]);
    expect(roster.summary.total).toBe(4);
    // A snoozed Workstream's thread still belongs to the profile, so a pick of it stays.
    expect(roster.memberKeys.has(personalThreadKey(asleep))).toBe(true);
    expect(roster.memberKeys.has(personalThreadKey(garden))).toBe(false);
    expect(roster.memberKeys.has(personalThreadKey(stray))).toBe(false);
    expect(idsOf(rosterOf("home").members)).toEqual(["garden"]);
  });

  it("leaves out Workstreams a filter empties, without changing the counts or the top thread", () => {
    const roster = rosterOf("work", "pinned");
    expect(roster.workstreams).toEqual([]);
    expect(roster.members).toEqual([]);
    expect(roster.summary.total).toBe(4);
    expect(roster.eligible[0]?.id).toBe("loose");
  });

  it("has no profile once it is deleted", () => {
    expect(rosterOf("gone")).toMatchObject({ profile: null, members: [], workstreams: [] });
  });
});

describe("filterGutterThreadsByStatus", () => {
  const plain = thread("plain");
  const pinned = thread("pinned", { pinnedAt: at });
  const asking = thread("asking", { hasPendingUserInput: true, pendingUserInputAt: at });
  const threads = [plain, pinned, asking];

  it("keeps everything for the baseline and returns the same list", () => {
    expect(filterGutterThreadsByStatus(threads, "all", nowMs)).toBe(threads);
  });

  it("keeps pins for Pinned", () => {
    expect(idsOf(filterGutterThreadsByStatus(threads, "pinned", nowMs))).toEqual(["pinned"]);
  });

  it("keeps a status, or the rest for a hide filter", () => {
    expect(idsOf(filterGutterThreadsByStatus(threads, "input", nowMs))).toEqual(["asking"]);
    expect(idsOf(filterGutterThreadsByStatus(threads, "hide-input", nowMs))).toEqual([
      "plain",
      "pinned",
    ]);
    expect(filterGutterThreadsByStatus(threads, "working", nowMs)).toEqual([]);
    expect(idsOf(filterGutterThreadsByStatus(threads, "hide-working", nowMs))).toEqual(
      idsOf(threads),
    );
  });
});

describe("resolveGutterThread", () => {
  const first = thread("first");
  const second = thread("second");
  const refOf = (entry: EnvironmentThreadShell) => scopeThreadRef(entry.environmentId, entry.id);
  const roster = {
    eligible: [first, second],
    memberKeys: new Set([personalThreadKey(first), personalThreadKey(second)]),
  };
  const loadedKeys = new Set([
    personalThreadKey(first),
    personalThreadKey(second),
    personalThreadKey(thread("departed")),
  ]);

  it("defaults to the top thread while nothing is picked", () => {
    expect(resolveGutterThread({ selected: undefined, roster, loadedKeys })).toEqual(refOf(first));
    expect(resolveGutterThread({ selected: null, roster, loadedKeys })).toEqual(refOf(first));
  });

  it("keeps a pick that is a member, whatever the filter hides and wherever it ranks", () => {
    expect(resolveGutterThread({ selected: refOf(second), roster, loadedKeys })).toEqual(
      refOf(second),
    );
    const filtered = { ...roster, eligible: [first] };
    expect(resolveGutterThread({ selected: refOf(second), roster: filtered, loadedKeys })).toEqual(
      refOf(second),
    );
  });

  it("falls back to the top thread once the pick left the Workstream", () => {
    expect(
      resolveGutterThread({ selected: refOf(thread("departed")), roster, loadedKeys }),
    ).toEqual(refOf(first));
  });

  it("keeps a pick whose shell has not arrived, so a reconnect does not move the view", () => {
    const stranger = refOf(thread("not-loaded-yet"));
    expect(resolveGutterThread({ selected: stranger, roster, loadedKeys })).toEqual(stranger);
    // Before any shell has loaded, the top thread is none and the pick still stands.
    expect(
      resolveGutterThread({
        selected: stranger,
        roster: { eligible: [], memberKeys: new Set() },
        loadedKeys: new Set(),
      }),
    ).toEqual(stranger);
  });

  it("has no thread when the Workstream has no active thread and nothing is picked", () => {
    expect(
      resolveGutterThread({
        selected: undefined,
        roster: { eligible: [], memberKeys: new Set() },
        loadedKeys,
      }),
    ).toBeNull();
    expect(
      resolveGutterThread({
        selected: refOf(thread("departed")),
        roster: { eligible: [], memberKeys: new Set() },
        loadedKeys,
      }),
    ).toBeNull();
  });
});

describe("isWorkstreamListKnown", () => {
  const base = stateOf([], []);

  it("is false until an environment has reported", () => {
    expect(isWorkstreamListKnown(base)).toBe(false);
    expect(
      isWorkstreamListKnown({
        ...base,
        environments: [
          { environmentId: env, status: "offline", confirmed: false, workstreamCount: 0 },
        ],
      }),
    ).toBe(false);
  });

  it("is true once an environment confirmed, or holds a cached list", () => {
    expect(
      isWorkstreamListKnown({
        ...base,
        environments: [
          { environmentId: env, status: "ready", confirmed: true, workstreamCount: 0 },
        ],
      }),
    ).toBe(true);
    expect(
      isWorkstreamListKnown({
        ...base,
        environments: [
          {
            environmentId: env,
            status: "offline",
            confirmed: false,
            workstreamCount: 0,
            workstreams: [],
          },
        ],
      }),
    ).toBe(true);
  });
});
