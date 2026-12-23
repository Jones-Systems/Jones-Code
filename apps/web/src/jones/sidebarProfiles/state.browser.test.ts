import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { fakeProfile, fakeProfileServer } from "./fakeProfiles.test-support";
import {
  chooseDraftProfile,
  chooseDraftWorkstream,
  readDraftProfileId,
  seedDraftProfile,
  startedThreadProfileId,
} from "./draftProfile";
import {
  bindSidebarProfiles,
  readActiveSidebarProfile,
  readSidebarProfiles,
  SELECTED_SIDEBAR_PROFILE_KEY,
  selectSidebarProfile,
  sidebarProfilesController,
  sidebarProfileSwitchAtom,
  stepSidebarProfile,
} from "./state";

const MINI = "mini" as EnvironmentId;
const [WORK, HOME, LAB] = [
  fakeProfile("work", "Work", "a0"),
  fakeProfile("home", "Home", "a1"),
  fakeProfile("lab", "Lab", "a2"),
];
let generation = 0;

/** Connects to `server` as a new session would. */
function connect(server: ReturnType<typeof fakeProfileServer>, capable = true) {
  const client = {
    "sidebarProfiles.subscribe": server.subscribe,
    "sidebarProfiles.put": server.put,
  } as unknown as WsRpcProtocolClient;
  bindSidebarProfiles(
    [{ environmentId: MINI, generation: ++generation, connected: true, capable, writable: true }],
    () => client,
  );
}
async function connected(...args: Parameters<typeof connect>) {
  connect(...args);
  await vi.waitFor(() =>
    expect(readSidebarProfiles().profiles.map(({ name }) => name)).toEqual(args[0].names()),
  );
}
const active = () => readActiveSidebarProfile()?.name ?? "All";

/** No connection, no stored choice, and All selected; the same again when the test ends. */
function freshProfiles(): Disposable {
  const reset = () => {
    bindSidebarProfiles([], () => undefined);
    localStorage.clear();
    selectSidebarProfile(null);
  };
  reset();
  return { [Symbol.dispose]: reset };
}

describe("the selected profile", () => {
  it("is remembered, and reads as All while unknown or after deletion", async () => {
    using _profiles = freshProfiles();
    await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME] }));
    selectSidebarProfile("home");
    expect(active()).toBe("Home");
    expect(localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY)).toBe("home");

    // Before the profiles have loaded the choice waits instead of being dropped.
    localStorage.removeItem("jones.sidebar-profiles.snapshot.v1:mini");
    bindSidebarProfiles([], () => undefined);
    expect(active()).toBe("All");
    await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME] }));
    expect(active()).toBe("Home");

    expect(await sidebarProfilesController.remove("home")).toMatchObject({ ok: true });
    expect(active()).toBe("All");
  });

  it("shows the last known profiles while an environment reconnects", async () => {
    using _profiles = freshProfiles();
    await connected(fakeProfileServer(MINI, { profiles: [WORK] }));
    selectSidebarProfile("work");
    bindSidebarProfiles(
      [{ environmentId: MINI, generation: "off", connected: false, capable: true, writable: true }],
      () => undefined,
    );
    expect(active()).toBe("Work");
  });

  it("steps through All and the profiles and wraps at both ends", async () => {
    using _profiles = freshProfiles();
    await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME, LAB] }));
    const walk = (direction: "back" | "forward") =>
      Array.from({ length: 5 }, () => {
        stepSidebarProfile(direction);
        return active();
      });
    expect(walk("forward")).toEqual(["Work", "Home", "Lab", "All", "Work"]);
    expect(walk("back")).toEqual(["All", "Lab", "Home", "Work", "All"]);
    // Wrapping keeps the direction of the gesture for the slide.
    expect(appAtomRegistry.get(sidebarProfileSwitchAtom).direction).toBe("back");
  });

  it("is All with an environment that does not support profiles", async () => {
    using _profiles = freshProfiles();
    const server = fakeProfileServer(MINI, { profiles: [WORK] });
    connect(server, false);
    expect(readSidebarProfiles()).toMatchObject({ supported: false, canEdit: false, profiles: [] });
    expect(await sidebarProfilesController.create({ name: "New", color: null })).toMatchObject({
      ok: false,
    });
    expect(server.names()).toEqual(["Work"]);
  });
});

describe("a new thread's profile", () => {
  const draftId = DraftId.make("draft-profile");
  const session = () => useComposerDraftStore.getState().getDraftSession(draftId)!;
  async function openDraft() {
    const profiles = freshProfiles();
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(MINI, ProjectId.make("p")), draftId, {
        threadId: "thread-new" as ThreadId,
      });
    chooseDraftWorkstream(draftId, null);
    await connected(
      fakeProfileServer(MINI, {
        profiles: [WORK, HOME],
        workstreams: { release: "work", garden: "home" },
      }),
    );
    return profiles;
  }

  it("starts as the selected profile and drops a Workstream left from another one", async () => {
    using _draft = await openDraft();
    chooseDraftWorkstream(draftId, "garden");
    selectSidebarProfile("work");
    seedDraftProfile(draftId, undefined);
    expect(readDraftProfileId(draftId)).toBe("work");
    expect(session().newThreadWorkstreamId ?? null).toBeNull();
    expect(startedThreadProfileId(session())).toBe("work");

    selectSidebarProfile(null);
    seedDraftProfile(draftId, undefined);
    expect(readDraftProfileId(draftId)).toBeNull();
  });

  it("follows a chosen Workstream, whose profile needs no separate save", async () => {
    using _draft = await openDraft();
    selectSidebarProfile("work");
    seedDraftProfile(draftId, "garden");
    chooseDraftWorkstream(draftId, "garden");
    expect(readDraftProfileId(draftId)).toBe("home");
    expect(startedThreadProfileId(session())).toBeNull();
    // Taking the Workstream away again keeps its profile.
    chooseDraftWorkstream(draftId, null);
    expect(startedThreadProfileId(session())).toBe("home");
  });

  it("follows a switch while the draft is untouched, but not once it has text or its own choice", async () => {
    using _draft = await openDraft();
    seedDraftProfile(draftId, undefined);
    selectSidebarProfile("work");
    expect(readDraftProfileId(draftId)).toBe("work");
    chooseDraftProfile(draftId, "home");
    selectSidebarProfile(null);
    expect(readDraftProfileId(draftId)).toBe("home");
    chooseDraftProfile(draftId, null);
    useComposerDraftStore.getState().setPrompt(draftId, "Fix the total");
    selectSidebarProfile("work");
    expect(readDraftProfileId(draftId)).toBeNull();
    useComposerDraftStore.getState().setPrompt(draftId, "");
  });

  it("keeps a Workstream of the chosen profile and clears any other", async () => {
    using _draft = await openDraft();
    chooseDraftWorkstream(draftId, "release");
    chooseDraftProfile(draftId, "work");
    expect(session().newThreadWorkstreamId).toBe("release");
    chooseDraftProfile(draftId, "home");
    expect(session().newThreadWorkstreamId ?? null).toBeNull();
    expect(readDraftProfileId(draftId)).toBe("home");
  });
});
