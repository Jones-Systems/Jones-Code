import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  compareSidebarProfileMemberships,
  mergeSidebarProfile,
  SidebarProfilesError,
  withoutSidebarProfileIcon,
  type SidebarProfile,
  type SidebarProfileMembership,
  type SidebarProfilesSnapshot,
} from "@t3tools/contracts/jones/sidebarProfiles";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import { personalThreadKey } from "../workstreams/personal/controller.ts";
import { createSidebarProfilesController, type SidebarProfilesConnection } from "./controller.ts";
import { resolveWorkstreamProfiles, threadProfileId } from "./resolve.ts";
import { createSidebarProfilesRpcTransport } from "./transport.ts";

afterEach(() => {
  vi.useRealTimers();
});

const env = (id: string) => id as EnvironmentId;
const thread = (environmentId: string, id: string) => ({
  environmentId: env(environmentId),
  id: id as ThreadId,
});
const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

/** In-memory servers that merge records as the real one does. */
function fleet(threadsByEnvironment: Record<string, readonly string[]>) {
  const servers = new Map(
    Object.entries(threadsByEnvironment).map(([id, threads]) => [
      id,
      {
        threads: new Set(threads),
        sequence: 0,
        profiles: new Map<string, SidebarProfile>(),
        members: new Map<string, SidebarProfileMembership>(),
        emit: undefined as ((snapshot: SidebarProfilesSnapshot) => void) | undefined,
        rejects: false,
        legacy: false,
        puts: 0,
      },
    ]),
  );
  const snapshot = (id: string): SidebarProfilesSnapshot => {
    const server = servers.get(id)!;
    return {
      environmentId: env(id),
      sequence: server.sequence,
      profiles: [...server.profiles.values()],
      memberships: [...server.members.values()],
    };
  };
  const registry = AtomRegistry.make();
  let ids = 0;
  const client = (origin: string) =>
    createSidebarProfilesController({
      registry,
      origin,
      randomUUID: () => `profile-${++ids}`,
      now: () => "2026-12-23T12:00:00.000Z",
      transport: {
        subscribe: ({ environmentId }, emit) => {
          servers.get(environmentId)!.emit = emit;
          emit(snapshot(environmentId));
          return () => undefined;
        },
        put: async ({ environmentId }, input) => {
          const server = servers.get(environmentId)!;
          server.puts++;
          if (server.rejects) throw new Error("rejected");
          const missingThreadIds: ThreadId[] = [];
          let changed = false;
          for (const profile of input.profiles) {
            const row = server.legacy ? withoutSidebarProfileIcon(profile) : profile;
            if (server.legacy) expect(profile).toEqual(row);
            const old = server.profiles.get(row.id);
            const merged = mergeSidebarProfile(old, row);
            if (merged === old) continue;
            server.profiles.set(row.id, merged);
            changed = true;
          }
          for (const row of input.memberships) {
            if (row.kind === "thread" && !server.threads.has(row.id)) {
              missingThreadIds.push(row.id);
              continue;
            }
            const key = `${row.kind}:${row.id}`;
            const old = server.members.get(key);
            if (old && compareSidebarProfileMemberships(row, old) <= 0) continue;
            server.members.set(key, row);
            changed = true;
          }
          if (changed) server.sequence++;
          return { snapshot: snapshot(environmentId), missingThreadIds };
        },
      },
    });
  return { servers, snapshot, registry, client };
}
const connect = (id: string, patch: Partial<SidebarProfilesConnection> = {}) => ({
  environmentId: env(id),
  generation: 1,
  connected: true,
  capable: true,
  writable: true,
  ...patch,
});
const noWorkstreams = { assignmentsByThreadKey: new Map() };

async function created(
  controller: ReturnType<ReturnType<typeof fleet>["client"]>,
  name: string,
): Promise<string> {
  const result = await controller.create({ name, color: null });
  if (!result.ok) throw new Error(result.reason);
  return result.value.id;
}

describe("sidebar profiles", () => {
  it("resolves unsaved and deleted Workstream memberships to the live fallback without writing them", async () => {
    const { client, registry, servers, snapshot } = fleet({ mini: ["loose", "grouped"] });
    const controller = client("a");
    controller.setEnvironments([connect("mini")]);
    const workstreams = ["free", "legacy", "explicit"].map((id) => ({ id }));
    const resolved = () => resolveWorkstreamProfiles(registry.get(controller.state), workstreams);
    expect([...resolved().profileIdByWorkstreamId]).toEqual([]);

    const work = await created(controller, "Work");
    const other = await created(controller, "OtHeR");
    const home = await created(controller, "Home");
    const mini = servers.get("mini")!;
    const storedOther = mini.profiles.get(other)!;
    mini.profiles.set(other, { ...storedOther, name: "  OtHeR  ", rev: storedOther.rev + 1 });
    mini.sequence++;
    mini.emit!(snapshot("mini"));
    await controller.assignWorkstreams(["legacy", "explicit"], work);
    expect(resolved().profileIdByWorkstreamId).toEqual(
      new Map([
        ["legacy", work],
        ["explicit", work],
        ["free", other],
      ]),
    );
    await controller.assignWorkstreams(["explicit"], home);
    await controller.remove(work);
    expect(resolved().profileIdByWorkstreamId.get("legacy")).toBe(other);

    const grouped = thread("mini", "grouped");
    const groupedWorkstreams = {
      assignmentsByThreadKey: new Map([
        [
          personalThreadKey(grouped),
          {
            threadId: grouped.id,
            workstreamId: "legacy",
            revision: 1,
            updatedAt: "2026-12-23T12:00:00.000Z",
          },
        ],
      ]),
    };
    expect(threadProfileId(resolved(), groupedWorkstreams, grouped)).toBe(other);
    expect(threadProfileId(resolved(), groupedWorkstreams, thread("mini", "loose"))).toBeNull();

    await controller.update(other, { name: "Archive" });
    const before = snapshot("mini");
    const writes = mini.puts;
    expect([...resolved().profileIdByWorkstreamId.values()]).toEqual([home, home, home]);
    expect(threadProfileId(resolved(), groupedWorkstreams, grouped)).toBe(home);
    expect(before.memberships.find(({ id }) => id === "legacy")?.profileId).toBe(work);
    await flush();
    expect(snapshot("mini")).toEqual(before);
    expect(mini.puts).toBe(writes);
  });

  it("keeps icons after a v1 rename, replicates the name, and leaves the v1 peer alone once current", async () => {
    const { client, registry, servers, snapshot } = fleet({ mini: [], old: [] });
    const controller = client("a");
    const old = servers.get("old")!;
    old.legacy = true;
    controller.setEnvironments([connect("old"), connect("mini", { supportsIcons: true })]);
    const bot = { kind: "lucide", name: "bot" } as const;
    const created = await controller.create({ name: "System", color: null, icon: bot });
    expect(created.ok).toBe(true);
    await flush();
    const base = snapshot("old").profiles[0]!;
    const { id } = base;
    const shown = () => registry.get(controller.state).profiles[0];
    expect(shown()?.icon).toEqual(bot);
    old.profiles.set(id, { ...base, rev: base.rev + 1, name: "Systems" });
    old.sequence++;
    const before = old.puts;
    old.emit!(snapshot("old"));
    expect(shown()).toMatchObject({ name: "Systems", icon: bot });
    await flush();
    expect(snapshot("mini").profiles[0]).toMatchObject({ name: "Systems", icon: bot });
    old.emit!(snapshot("old"));
    await flush();
    expect(old.puts).toBe(before);
    expect(shown()?.icon).toEqual(bot);

    expect(await controller.update(id, { icon: { kind: "emoji", emoji: "🤖" } })).toMatchObject({
      ok: true,
    });
    expect(shown()?.icon).toEqual({ kind: "emoji", emoji: "🤖" });
    expect(await controller.update(id, { icon: null })).toMatchObject({ ok: true });
    await flush();
    expect(shown()?.icon).toBeNull();
    expect(snapshot("mini").profiles[0]?.icon).toBeNull();
    expect(snapshot("old").profiles[0]).not.toHaveProperty("icon");
  });

  it("rejects icon writes without a writable v2 peer and when the v2 write fails", async () => {
    const { client, registry, servers } = fleet({ mini: [], old: [] });
    const controller = client("a");
    const old = servers.get("old")!;
    old.legacy = true;
    const oldConnection = connect("old");
    const mini = connect("mini", { supportsIcons: true });
    controller.setEnvironments([oldConnection, { ...mini, writable: false }]);
    expect(registry.get(controller.state)).toMatchObject({ canEdit: true, canEditIcons: false });
    const id = await created(controller, "System");
    expect(await controller.update(id, { icon: null })).toEqual({
      ok: false,
      reason: "icon_update_required",
    });
    expect(await controller.update(id, { name: "Systems" })).toMatchObject({ ok: true });

    servers.get("mini")!.rejects = true;
    controller.setEnvironments([oldConnection, mini]);
    expect(registry.get(controller.state).canEditIcons).toBe(true);
    const before = old.puts;
    expect(
      await controller.update(id, { name: "Discarded", icon: { kind: "lucide", name: "bot" } }),
    ).toEqual({ ok: false, reason: "failed" });
    expect(old.puts).toBe(before);
    expect(registry.get(controller.state).profiles[0]?.name).toBe("Systems");
    expect(registry.get(controller.state).profiles[0]).not.toHaveProperty("icon");
  });

  it("saves a profile and its Workstreams everywhere and brings a returning server up to date", async () => {
    const { client, registry, servers } = fleet({ laptop: [], mini: [] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop"), connect("mini", { connected: false })]);
    const work = await created(controller, "  Work ");
    await controller.assignWorkstreams(["billing"], work);
    expect(servers.get("mini")!.profiles.size).toBe(0);

    controller.setEnvironments([connect("laptop"), connect("mini", { generation: 2 })]);
    await flush();
    expect(servers.get("mini")!.profiles.get(work)?.name).toBe("Work");
    expect(servers.get("mini")!.members.get("workstream:billing")?.profileId).toBe(work);

    // Deleting while one server is away must not let its old copy restore the profile.
    controller.setEnvironments([connect("laptop"), connect("mini", { connected: false })]);
    await controller.remove(work);
    controller.setEnvironments([connect("laptop"), connect("mini", { generation: 3 })]);
    await flush();
    expect(registry.get(controller.state).profiles).toEqual([]);
    expect(servers.get("mini")!.profiles.get(work)?.deletedAt).not.toBeNull();
  });

  it("lets the Workstream decide, and keeps work when a profile is deleted", async () => {
    const { client, registry } = fleet({ laptop: ["one", "two"] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop")]);
    const work = await created(controller, "Work");
    const home = await created(controller, "Home");
    const one = thread("laptop", "one");
    const two = thread("laptop", "two");
    await controller.assignThreads([one, two], home);
    await controller.assignWorkstreams(["billing"], work);
    const workstreams = {
      assignmentsByThreadKey: new Map([
        [
          personalThreadKey(one),
          { threadId: one.id, workstreamId: "billing", revision: 1, updatedAt: null },
        ],
      ]),
    };
    const profileOf = (ref: typeof one) =>
      threadProfileId(registry.get(controller.state), workstreams, ref);
    expect([profileOf(one), profileOf(two)]).toEqual([work, home]);

    await controller.remove(work);
    // The thread's own membership does not surface while it still belongs to a Workstream.
    expect([profileOf(one), profileOf(two)]).toEqual([null, home]);
  });

  it("stores a thread's profile only where the thread lives", async () => {
    const { client, servers } = fleet({ laptop: ["one"], mini: [] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop"), connect("mini")]);
    const work = await created(controller, "Work");
    const before = servers.get("mini")!.puts;
    await controller.assignThreads([thread("laptop", "one")], work);
    expect(servers.get("laptop")!.members.get("thread:one")?.profileId).toBe(work);
    expect(servers.get("mini")!.puts).toBe(before);
  });

  it("shows a change at once and takes it back when saving fails", async () => {
    const { client, registry, servers } = fleet({ laptop: ["one"] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop")]);
    const work = await created(controller, "Work");
    const one = thread("laptop", "one");
    const shown = () => threadProfileId(registry.get(controller.state), noWorkstreams, one);
    servers.get("laptop")!.rejects = true;
    const saving = controller.assignThreads([one], work);
    expect(shown()).toBe(work);
    expect(await saving).toEqual({ ok: false, reason: "failed" });
    expect(shown()).toBeNull();
    servers.get("laptop")!.rejects = false;
    expect(await controller.assignThreads([thread("laptop", "gone")], work)).toEqual({
      ok: false,
      reason: "thread_not_found",
    });
  });

  it("explains why profiles cannot be changed", async () => {
    const { client, registry, servers } = fleet({ laptop: ["one"], old: ["two"] });
    const controller = client("a");
    controller.setEnvironments([connect("old", { capable: false })]);
    expect(registry.get(controller.state).supported).toBe(false);
    expect(await controller.create({ name: "Work", color: null })).toEqual({
      ok: false,
      reason: "update_required",
    });
    controller.setEnvironments([connect("laptop"), connect("old", { capable: false })]);
    const work = await created(controller, "Work");
    expect(await controller.assignThreads([thread("old", "two")], work)).toEqual({
      ok: false,
      reason: "update_required",
    });
    expect(servers.get("old")!.puts).toBe(0);
    controller.setEnvironments([connect("laptop", { writable: false })]);
    expect(registry.get(controller.state).canEdit).toBe(false);
    expect(await controller.remove(work)).toEqual({ ok: false, reason: "read_only" });
  });

  it("reorders profiles for every client", async () => {
    const { client, registry, servers } = fleet({ laptop: [] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop")]);
    for (const name of ["Home", "Work", "Systems"]) await created(controller, name);
    const names = () => registry.get(controller.state).profiles.map((profile) => profile.name);
    const systems = registry.get(controller.state).profiles[2]!.id;
    await controller.move(systems, -1);
    expect(names()).toEqual(["Home", "Systems", "Work"]);
    await controller.move(systems, 1);
    await controller.move(systems, 1);
    expect(names()).toEqual(["Home", "Work", "Systems"]);

    const other = client("b");
    other.setEnvironments([connect("laptop")]);
    expect(registry.get(other.state).profiles).toEqual(registry.get(controller.state).profiles);
    expect(servers.get("laptop")!.profiles.size).toBe(3);
  });

  it("moves across several positions in one optimistic write per server and rolls back a rejection", async () => {
    const { client, registry, servers } = fleet({ laptop: [], mini: [] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop"), connect("mini")]);
    const home = await created(controller, "Home");
    for (const name of ["Work", "Mobile", "Systems"]) await created(controller, name);
    const names = () => registry.get(controller.state).profiles.map((profile) => profile.name);
    const puts = () => [...servers.values()].map((server) => server.puts);
    const before = puts();
    const saving = controller.moveTo(home, 3);
    expect(names()).toEqual(["Work", "Mobile", "Systems", "Home"]);
    expect(await saving).toEqual({ ok: true, value: undefined });
    for (const index of [3, -1, 4, 1.5]) await controller.moveTo(home, index);
    expect(await controller.moveTo("missing", 1)).toEqual({
      ok: false,
      reason: "profile_not_found",
    });
    expect(puts()).toEqual(before.map((value) => value + 1));
    for (const server of servers.values()) {
      expect(server.profiles.get(home)?.rev).toBe(2);
      server.rejects = true;
    }
    const failing = controller.moveTo(home, 0);
    expect(names()).toEqual(["Home", "Work", "Mobile", "Systems"]);
    expect(await failing).toEqual({ ok: false, reason: "failed" });
    expect(names()).toEqual(["Work", "Mobile", "Systems", "Home"]);
  });

  it("does not ask a server again after it refused a repair", async () => {
    const { client, servers } = fleet({ laptop: [], mini: [] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop")]);
    await created(controller, "Work");
    servers.get("mini")!.rejects = true;
    controller.setEnvironments([connect("laptop"), connect("mini")]);
    await flush();
    expect(servers.get("mini")!.puts).toBe(1);
  });

  it("holds a thread in its profile until released", async () => {
    const { client, registry } = fleet({ laptop: ["one"] });
    const controller = client("a");
    controller.setEnvironments([connect("laptop")]);
    const work = await created(controller, "Work");
    const one = thread("laptop", "one");
    const release = controller.holdThreads([one], work);
    expect(threadProfileId(registry.get(controller.state), noWorkstreams, one)).toBe(work);
    release();
    expect(threadProfileId(registry.get(controller.state), noWorkstreams, one)).toBeNull();
  });

  it.each(["fails", "ends"])("follows the server again after its stream %s", async (first) => {
    vi.useFakeTimers();
    let opened = 0;
    const registry = AtomRegistry.make();
    const controller = createSidebarProfilesController({
      registry,
      origin: "a",
      randomUUID: () => "id",
      transport: createSidebarProfilesRpcTransport(
        () =>
          ({
            "sidebarProfiles.subscribe": () => {
              opened += 1;
              if (opened > 1)
                return Stream.concat(
                  Stream.make({
                    environmentId: env("laptop"),
                    sequence: 1,
                    profiles: [],
                    memberships: [],
                  }),
                  Stream.never,
                );
              return first === "ends"
                ? Stream.empty
                : Stream.fail(new SidebarProfilesError({ code: "storage_unavailable" }));
            },
          }) as unknown as WsRpcProtocolClient,
      ),
    });
    registry.mount(controller.state);
    controller.setEnvironments([connect("laptop")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.get(controller.state).canEdit).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(registry.get(controller.state).canEdit).toBe(true);
    expect(opened).toBe(2);
    controller.setEnvironments([]);
  });
});
