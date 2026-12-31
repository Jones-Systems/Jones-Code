import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { fakeProfile } from "../sidebarProfiles/fakeProfiles.test-support";
import { buildProfileGutterRoster } from "./profileGutterModel";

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
  profileIdByWorkstreamId: new Map(
    ["billing", "empty", "closed", "notes", "snoozed"]
      .map((id) => [`ws-${id}`, "work"] as const)
      .concat([["ws-garden", "home"]]),
  ),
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
