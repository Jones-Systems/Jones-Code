import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DraftId, DraftSessionState } from "../../composerDraftStore";
import {
  DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS,
  SIDEBAR_ENVIRONMENT_FILTERS,
  excludedSidebarEnvironmentIds,
  filterSidebarEnvironmentThreads,
  sidebarEnvironmentExclusionKey,
  toggleSidebarEnvironmentFilter,
} from "./model";
import {
  SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY,
  readSessionSidebarEnvironmentFilters,
  sidebarEnvironmentFiltersAtom,
} from "./state";
import { fakeProfile } from "../sidebarProfiles/fakeProfiles.test-support";
import {
  draftIdsInProfile,
  draftProfileId,
  draftThreadProfiles,
  listedThreadProfileId,
  profileMarks,
  unheldProfileThreadCount,
} from "../sidebarProfiles/filter";
import { profileColors, profileInitial } from "../sidebarProfiles/presentation";

const identities = [
  { environmentId: "vps-one", label: "VPS" },
  { environmentId: "test-one", label: "Test" },
  { environmentId: "mini-one", label: "Mini" },
  { environmentId: "home-one", label: "Laptop" },
];
const threads = identities.map(({ environmentId }) => ({ environmentId, title: environmentId }));

describe("sidebar environment filters", () => {
  it("includes all four environments by default without copying the thread inventory", () => {
    expect(SIDEBAR_ENVIRONMENT_FILTERS).toEqual(["VPS", "Test", "Mini", "Laptop"]);
    const excluded = excludedSidebarEnvironmentIds(identities, DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS);
    expect([...excluded]).toEqual([]);
    expect(filterSidebarEnvironmentThreads(threads, excluded)).toBe(threads);
  });

  it.each(SIDEBAR_ENVIRONMENT_FILTERS)("toggles %s off and back on independently", (label) => {
    const off = toggleSidebarEnvironmentFilter(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, label);
    const excluded = excludedSidebarEnvironmentIds(identities, off);
    expect(
      filterSidebarEnvironmentThreads(threads, excluded).map((thread) => thread.title),
    ).toEqual(
      identities
        .filter((identity) => identity.label !== label)
        .map((identity) => identity.environmentId),
    );
    expect(toggleSidebarEnvironmentFilter(off, label)).toEqual(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS);
    expect(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS[label]).toBe(true);
  });

  it("allows all four off while leaving unknown and missing labels visible", () => {
    const allOff = SIDEBAR_ENVIRONMENT_FILTERS.reduce(
      toggleSidebarEnvironmentFilter,
      DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS,
    );
    const catalog = [
      ...identities,
      { environmentId: "other", label: "My VPS" },
      { environmentId: "custom-test", label: "My Test Server" },
      { environmentId: "backup", label: "Test Server Backup" },
      { environmentId: "contest", label: "Contest Server" },
      { environmentId: "blank", label: "  " },
      { environmentId: "missing" },
      { environmentId: "null", label: null },
    ];
    const inventory = [...catalog, { environmentId: "not-in-catalog" }];
    const excluded = excludedSidebarEnvironmentIds(catalog, allOff);
    expect(
      filterSidebarEnvironmentThreads(inventory, excluded).map((row) => row.environmentId),
    ).toEqual([
      "other",
      "custom-test",
      "backup",
      "contest",
      "blank",
      "missing",
      "null",
      "not-in-catalog",
    ]);
  });

  it.each([
    ["Test", " tEsT SeRvEr "],
    ["Laptop", " Home "],
    ["Laptop", " Laptop "],
    ["Mini", " Mac Mini "],
    ["Mini", "MAC-MINI"],
  ] as const)(
    "hides and restores %s threads labelled %s without machine metadata",
    (filter, label) => {
      const catalog = [{ environmentId: "host", label }];
      const off = toggleSidebarEnvironmentFilter(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, filter);
      expect(
        filterSidebarEnvironmentThreads(catalog, excludedSidebarEnvironmentIds(catalog, off)),
      ).toEqual([]);
      expect(
        filterSidebarEnvironmentThreads(
          catalog,
          excludedSidebarEnvironmentIds(catalog, DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS),
        ),
      ).toEqual(catalog);
    },
  );

  it("uses machine identity for custom host names and keeps generic or unknown hosts visible", () => {
    const catalog = [
      { environmentId: "portable", label: "My workstation" },
      { environmentId: "small", label: "Build machine" },
      { environmentId: "generic", label: "Other host" },
      { environmentId: "unknown", label: "Unclassified" },
      { environmentId: "lookalike", label: "Miniature laptop test" },
    ];
    const machines = new Map([
      ["portable", "laptop"],
      ["small", "mac-mini"],
      ["generic", "server"],
    ] as const);
    const homeOff = { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, Laptop: false };
    const miniOff = { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, Mini: false };
    expect([...excludedSidebarEnvironmentIds(catalog, homeOff, machines)]).toEqual(["portable"]);
    expect([...excludedSidebarEnvironmentIds(catalog, miniOff, machines)]).toEqual(["small"]);
    const bothOff = { ...homeOff, Mini: false };
    expect(
      filterSidebarEnvironmentThreads(
        catalog,
        excludedSidebarEnvironmentIds(catalog, bothOff, machines),
      ),
    ).toEqual(catalog.slice(2));
    expect([
      ...excludedSidebarEnvironmentIds(catalog, DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, machines),
    ]).toEqual([]);
  });

  it.each(["Test", "Test Server"])("keeps %s ahead of machine kinds", (label) => {
    const catalog = [
      { environmentId: "test-mini", label },
      { environmentId: "test-laptop", label },
      { environmentId: "vps", label: "VPS" },
      { environmentId: "home", label: "Laptop" },
    ];
    const machines = new Map([
      ["test-mini", "mac-mini"],
      ["test-laptop", "laptop"],
      ["vps", "laptop"],
      ["home", "mac-mini"],
    ] as const);
    expect([
      ...excludedSidebarEnvironmentIds(
        catalog,
        { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, Mini: false },
        machines,
      ),
    ]).toEqual([]);
    expect([
      ...excludedSidebarEnvironmentIds(
        catalog,
        { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, Test: false },
        machines,
      ),
    ]).toEqual(["test-mini", "test-laptop"]);
    expect([
      ...excludedSidebarEnvironmentIds(
        catalog,
        { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, Laptop: false },
        machines,
      ),
    ]).toEqual(["home"]);
  });

  it("updates exclusions and reset keys when machine metadata arrives or changes", () => {
    const catalog = [{ environmentId: "host", label: "Custom name" }];
    const filters = { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, Laptop: false };
    const key = (machine: "server" | "laptop" | "mac-mini") =>
      sidebarEnvironmentExclusionKey(
        excludedSidebarEnvironmentIds(catalog, filters, new Map([["host", machine]])),
      );
    expect(key("laptop")).not.toBe(key("server"));
    expect(key("mac-mini")).toBe(key("server"));
  });

  it.each([
    ["VPS", " vPs ", "VPS", "VPS test"],
    ["Test", " tEsT SeRvEr ", "Test Server", "Test Server Backup"],
  ] as const)(
    "groups %s labels by stable ID even when disconnected",
    (filter, first, second, other) => {
      const catalog = [
        { environmentId: "first", label: first, connection: { phase: "disconnected" } },
        { environmentId: "second", label: second, connection: { phase: "connected" } },
        { environmentId: "third", label: other, connection: { phase: "disconnected" } },
      ];
      const filters = toggleSidebarEnvironmentFilter(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, filter);
      const excluded = excludedSidebarEnvironmentIds(catalog, filters);
      expect([...excluded]).toEqual(["first", "second"]);
      const inventory = [...catalog, { environmentId: "first" }];
      expect(filterSidebarEnvironmentThreads(inventory, excluded)).toEqual([catalog[2]]);
      const restored = excludedSidebarEnvironmentIds(
        catalog,
        toggleSidebarEnvironmentFilter(filters, filter),
      );
      expect(filterSidebarEnvironmentThreads(inventory, restored)).toBe(inventory);
      expect(sidebarEnvironmentExclusionKey(excluded)).not.toBe(
        sidebarEnvironmentExclusionKey(restored),
      );
      expect(sidebarEnvironmentExclusionKey(restored)).toBe("[]");
    },
  );

  it("changes the reset key on label reassignment but not catalog reordering", () => {
    const filters = toggleSidebarEnvironmentFilter(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, "VPS");
    const key = (catalog: typeof identities) =>
      sidebarEnvironmentExclusionKey(excludedSidebarEnvironmentIds(catalog, filters));
    expect(key(identities.toReversed())).toBe(key(identities));
    expect(key(identities.map((identity) => ({ ...identity, label: "Laptop" })))).not.toBe(
      key(identities),
    );
  });

  it("retains filters across sidebar unmounts and resets in a fresh renderer registry", async () => {
    vi.useFakeTimers();
    const registry = AtomRegistry.make({ defaultIdleTTL: 0 });
    const freshRegistry = AtomRegistry.make();
    try {
      const unmount = registry.mount(sidebarEnvironmentFiltersAtom);
      const filters = toggleSidebarEnvironmentFilter(
        registry.get(sidebarEnvironmentFiltersAtom),
        "Mini",
      );
      registry.set(sidebarEnvironmentFiltersAtom, filters);
      unmount();
      await vi.runAllTimersAsync();
      const remount = registry.mount(sidebarEnvironmentFiltersAtom);
      expect(registry.get(sidebarEnvironmentFiltersAtom).Mini).toBe(false);
      expect(freshRegistry.get(sidebarEnvironmentFiltersAtom)).toEqual(
        DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS,
      );
      remount();
    } finally {
      registry.dispose();
      freshRegistry.dispose();
      vi.useRealTimers();
    }
  });

  it("persists toggles in sessionStorage across reloads and tolerates drift", () => {
    const store = new Map<string, string>();
    const sessionStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    };
    vi.stubGlobal("window", { sessionStorage });
    const registry = AtomRegistry.make();
    const reloadedRegistry = AtomRegistry.make();
    try {
      const toggled = toggleSidebarEnvironmentFilter(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS, "Mini");
      registry.set(sidebarEnvironmentFiltersAtom, toggled);
      expect(store.has(SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY)).toBe(true);
      expect(reloadedRegistry.get(sidebarEnvironmentFiltersAtom)).toEqual(toggled);

      // Restoring defaults removes the session key.
      reloadedRegistry.set(sidebarEnvironmentFiltersAtom, DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS);
      expect(store.has(SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY)).toBe(false);

      // Unknown extra keys and missing keys from another variation merge safely with defaults.
      store.set(
        SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY,
        JSON.stringify({ Mini: false, FutureHost: false, VPS: "invalid" }),
      );
      expect(readSessionSidebarEnvironmentFilters()).toEqual({
        VPS: true,
        Test: true,
        Mini: false,
        Laptop: true,
      });

      // Corrupt JSON falls back cleanly to defaults.
      store.set(SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY, "{not-json");
      expect(readSessionSidebarEnvironmentFilters()).toEqual(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS);
    } finally {
      registry.dispose();
      reloadedRegistry.dispose();
      vi.unstubAllGlobals();
    }
  });
});

const thread = (id: string, environmentId = "mini") =>
  ({ environmentId: environmentId as EnvironmentId, id: id as ThreadId }) as EnvironmentThreadShell;
const key = (id: string, environmentId?: string) => personalThreadKey(thread(id, environmentId));

const profiles: SidebarProfilesState = {
  supported: true,
  canEdit: true,
  confirmedEnvironmentIds: new Set(),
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

const draft = (threadId: string, change: Partial<DraftSessionState>) =>
  ({ environmentId: "mini", threadId, ...change }) as DraftSessionState;

describe("sidebar profile filter", () => {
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
      profileMarks(
        ({ id }) => profileOf(id),
        [thread("moved"), thread("plain")],
        [thread("loose")],
      ),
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
});
