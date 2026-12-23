import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { DraftId, DraftSessionState } from "../../composerDraftStore";
import { fakeProfile } from "./fakeProfiles.test-support";
import {
  draftIdsInProfile,
  draftProfileId,
  draftThreadProfiles,
  listedThreadProfileId,
  profileMarks,
  unheldProfileThreadCount,
} from "./filter";
import { profileColors, profileInitial } from "./presentation";

const thread = (id: string, environmentId = "mini") =>
  ({ environmentId: environmentId as EnvironmentId, id: id as ThreadId }) as EnvironmentThreadShell;
const key = (id: string, environmentId?: string) => personalThreadKey(thread(id, environmentId));

const profiles: SidebarProfilesState = {
  supported: true,
  canEdit: true,
  profiles: [fakeProfile("work", "Work", "a0"), fakeProfile("home", "Home", "a1")],
  profileIdByWorkstreamId: new Map([["release", "work"]]),
  profileIdByThreadKey: new Map([
    [key("loose"), "home"],
    [key("moved"), "home"],
    [key("away", "vps"), "home"],
  ]),
};
const assignment = (workstreamId: string | null) => ({ workstreamId }) as never;
const workstreams = {
  assignmentsByThreadKey: new Map([
    [key("moved"), assignment("release")],
    [key("plain"), assignment("unfiled")],
    [key("left"), assignment(null)],
  ]),
};
const profileOf = (id: string, drafts = {}) =>
  listedThreadProfileId(profiles, workstreams, drafts, thread(id));

describe("thread membership", () => {
  it("follows the Workstream, then the thread's own profile, then none", () => {
    expect(profileOf("loose")).toBe("home");
    // Its own membership says Home, but its Workstream is in Work.
    expect(profileOf("moved")).toBe("work");
    expect(profileOf("plain")).toBeNull();
    expect(profileOf("left")).toBeNull();
    expect(profileOf("never-seen")).toBeNull();
  });

  it("lists a just-sent thread by its draft until its own record arrives", () => {
    const drafts = { d1: draft("fresh", { newThreadProfileId: "home" }) };
    const sent = draftThreadProfiles(profiles, drafts);
    expect(profileOf("fresh", sent)).toBe("home");
    // A Workstream with no profile is an answer, not a missing record.
    expect(
      profileOf(
        "plain",
        draftThreadProfiles(profiles, { d1: draft("plain", { newThreadProfileId: "home" }) }),
      ),
    ).toBeNull();
  });
});

const draft = (threadId: string, change: Partial<DraftSessionState>) =>
  ({ environmentId: "mini", threadId, ...change }) as DraftSessionState;

describe("drafts", () => {
  it("take the chosen Workstream's profile before their own", () => {
    expect(draftProfileId(profiles, { newThreadProfileId: "home" })).toBe("home");
    expect(
      draftProfileId(profiles, { newThreadProfileId: "home", newThreadWorkstreamId: "release" }),
    ).toBe("work");
    expect(
      draftProfileId(profiles, { newThreadProfileId: "home", newThreadWorkstreamId: "unfiled" }),
    ).toBeNull();
    expect(draftProfileId(profiles, { newThreadProfileId: "deleted" })).toBeNull();
  });

  it("are all listed in All and only their own in a profile", () => {
    const drafts = { a: draft("1", { newThreadProfileId: "home" }), b: draft("2", {}) };
    const ids = ["a", "b"] as DraftId[];
    expect(draftIdsInProfile(profiles, null, drafts, ids)).toEqual(["a", "b"]);
    expect(draftIdsInProfile(profiles, "home", drafts, ids)).toEqual(["a"]);
    expect(draftIdsInProfile(profiles, "work", drafts, ids)).toEqual([]);
  });
});

it("counts only a profile's own threads that are not loaded yet", () => {
  const count = (profileId: string, held: readonly string[], excluded: readonly string[] = []) =>
    unheldProfileThreadCount({
      profiles,
      workstreams,
      profileId,
      heldThreads: held.map((id) => thread(id)),
      excludedEnvironmentIds: new Set(excluded),
    });
  expect(count("home", [])).toBe(2);
  expect(count("home", ["loose"])).toBe(1);
  expect(count("home", ["loose"], ["vps"])).toBe(0);
  expect(count("work", [])).toBe(1);
});

it("marks each profile with its own waiting and finished threads", () => {
  expect(
    profileMarks(({ id }) => profileOf(id), [thread("moved"), thread("plain")], [thread("loose")]),
  ).toEqual({
    work: { input: 1, done: 0 },
    "": { input: 1, done: 0 },
    home: { input: 0, done: 1 },
  });
});

it("tells profiles with the same first letter apart by color", () => {
  const colors = profileColors([
    fakeProfile("1", "Work", "a0"),
    fakeProfile("2", "Writing", "a1"),
    { ...fakeProfile("3", "Web", "a2"), color: "#123456" },
  ]);
  expect(new Set(colors.values()).size).toBe(3);
  expect(colors.get("3")).toBe("#123456");
  expect(["Work", " über", "👩‍🚀 lab", "2026"].map(profileInitial)).toEqual(["W", "Ü", "👩‍🚀", "2"]);
});
