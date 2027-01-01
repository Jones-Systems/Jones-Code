import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "../baseSchemas.ts";
import {
  mergeSidebarProfile,
  SidebarProfilesSnapshot,
  type SidebarProfile,
} from "./sidebarProfiles.ts";

const legacy = {
  id: "work",
  name: "Work",
  color: null,
  orderKey: "n",
  createdAt: "2026-12-27T10:00:00.000Z",
  updatedAt: "2026-12-27T10:00:00.000Z",
  deletedAt: null,
  rev: 1,
  origin: "env:mini",
} satisfies SidebarProfile;
const bot = { kind: "lucide", name: "bot" } as const;
const decodeCache = Schema.decodeUnknownSync(Schema.fromJsonString(SidebarProfilesSnapshot));
const read = (profile: SidebarProfile | (Omit<SidebarProfile, "icon"> & { icon: unknown })) =>
  decodeCache(
    JSON.stringify({
      environmentId: EnvironmentId.make("mini"),
      sequence: 4,
      profiles: [profile],
      memberships: [],
    }),
  ).profiles[0]!;

describe("sidebar profile icon replication", () => {
  it("reads a v1 cache, unknown kinds, null and Lucide names this client may not have", () => {
    expect(read(legacy)).toEqual(legacy);
    expect(read({ ...legacy, icon: { kind: "future-icon", value: "tree" } })).not.toHaveProperty(
      "icon",
    );
    expect(read({ ...legacy, icon: null })).toHaveProperty("icon", null);
    expect(read({ ...legacy, icon: { kind: "lucide", name: "future-name" } })).toHaveProperty(
      "icon.name",
      "future-name",
    );
    expect(
      mergeSidebarProfile(
        { ...legacy, icon: bot },
        read({ ...legacy, rev: 2, icon: { kind: "future-icon" } }),
      ),
    ).toHaveProperty("icon", bot);
  });

  it("converges in every arrival order without promoting the carried icon", () => {
    const set = { ...legacy, rev: 2, icon: bot };
    const clear = { ...legacy, rev: 3, icon: null };
    const rename = { ...legacy, rev: 4, name: "Office" };
    const orders = [
      [set, clear, rename],
      [set, rename, clear],
      [clear, set, rename],
      [clear, rename, set],
      [rename, set, clear],
      [rename, clear, set],
    ];
    const expected = {
      ...rename,
      icon: null,
      iconVersion: { rev: clear.rev, updatedAt: clear.updatedAt, origin: clear.origin },
    };
    for (const [a, b, c] of orders) {
      const pair = mergeSidebarProfile(a, b!);
      expect(mergeSidebarProfile(pair, c!)).toEqual(expected);
      expect(mergeSidebarProfile(a, mergeSidebarProfile(b, c!))).toEqual(expected);
    }
    expect(mergeSidebarProfile(rename, set)).toEqual(mergeSidebarProfile(set, rename));
    expect(mergeSidebarProfile(rename, set).icon).toEqual(bot);
    const other = { ...set, icon: { kind: "lucide", name: "tree-deciduous" } as const };
    expect(mergeSidebarProfile(set, other)).toEqual(mergeSidebarProfile(other, set));
    const deleted = { ...legacy, deletedAt: legacy.updatedAt };
    expect(mergeSidebarProfile(set, deleted)).toEqual(deleted);
    expect(mergeSidebarProfile(deleted, clear)).toEqual(deleted);
  });
});
