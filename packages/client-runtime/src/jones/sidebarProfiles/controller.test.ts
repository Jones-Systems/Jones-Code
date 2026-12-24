import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  compareSidebarProfileMemberships,
  compareSidebarProfiles,
  type SidebarProfile,
  type SidebarProfileMembership,
  type SidebarProfilesSnapshot,
} from "@t3tools/contracts/jones/sidebarProfiles";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import { personalThreadKey } from "../workstreams/personal/controller.ts";
import { createSidebarProfilesController, type SidebarProfilesConnection } from "./controller.ts";
import { threadProfileId } from "./resolve.ts";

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
          for (const row of input.profiles) {
            const old = server.profiles.get(row.id);
            if (old && compareSidebarProfiles(row, old) <= 0) continue;
            server.profiles.set(row.id, row);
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
});
