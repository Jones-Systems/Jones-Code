import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  compareSidebarProfileMemberships,
  compareSidebarProfiles,
  SidebarProfilesError,
  type PutSidebarProfilesInput,
  type PutSidebarProfilesResult,
  type SidebarProfile,
  type SidebarProfileMembership,
  type SidebarProfilesSnapshot,
} from "@t3tools/contracts/jones/sidebarProfiles";
import type {
  PersonalWorkstream,
  PersonalWorkstreamsSnapshot,
} from "@t3tools/contracts/jones/workstreamsPersonal";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const AT = "2026-03-17T19:12:28.000Z";

export const fakeProfile = (id: string, name: string, orderKey: string): SidebarProfile => ({
  id,
  name,
  color: null,
  orderKey,
  createdAt: AT,
  updatedAt: AT,
  deletedAt: null,
  rev: 1,
  origin: "test",
});

const member = (
  kind: "workstream" | "thread",
  id: string,
  profileId: string,
): SidebarProfileMembership => ({
  ...(kind === "workstream" ? { kind, id } : { kind, id: id as ThreadId }),
  profileId,
  updatedAt: AT,
  rev: 1,
  origin: "test",
});

/** A server that keeps profiles in memory and merges writes as the real one does. */
export function fakeProfileServer(
  environmentId: EnvironmentId,
  seed: {
    readonly profiles?: readonly SidebarProfile[];
    /** Profile ID by Workstream or thread ID. */
    readonly workstreams?: Readonly<Record<string, string>>;
    readonly threads?: Readonly<Record<string, string>>;
  } = {},
) {
  const profiles = new Map((seed.profiles ?? []).map((profile) => [profile.id, profile]));
  const members = new Map<string, SidebarProfileMembership>();
  for (const [id, profileId] of Object.entries(seed.workstreams ?? {}))
    members.set(`workstream:${id}`, member("workstream", id, profileId));
  for (const [id, profileId] of Object.entries(seed.threads ?? {}))
    members.set(`thread:${id}`, member("thread", id, profileId));
  const queues = new Set<Queue.Queue<SidebarProfilesSnapshot>>();
  let sequence = 1;
  let rejecting = false;
  const snapshot = (): SidebarProfilesSnapshot => ({
    environmentId,
    sequence,
    profiles: [...profiles.values()],
    memberships: [...members.values()],
  });
  const commit = (input: PutSidebarProfilesInput): PutSidebarProfilesResult => {
    for (const row of input.profiles) {
      const current = profiles.get(row.id);
      if (!current || compareSidebarProfiles(row, current) > 0) profiles.set(row.id, row);
    }
    for (const row of input.memberships) {
      const key = `${row.kind}:${row.id}`;
      const current = members.get(key);
      if (!current || compareSidebarProfileMemberships(row, current) > 0) members.set(key, row);
    }
    sequence++;
    const committed = snapshot();
    for (const queue of queues) Effect.runSync(Queue.offer(queue, committed));
    return { snapshot: committed, missingThreadIds: [] };
  };
  const put = (input: PutSidebarProfilesInput) =>
    Effect.suspend(() =>
      rejecting
        ? Effect.fail(new SidebarProfilesError({ code: "storage_unavailable" }))
        : Effect.succeed(commit(input)),
    );
  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<SidebarProfilesSnapshot>();
        yield* Queue.offer(queue, snapshot());
        queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    );
  return {
    put,
    subscribe,
    snapshot,
    /** A server-created thread publishes its inherited membership on the same snapshot stream. */
    commitThreadMembership: (threadId: ThreadId, profileId: string) => {
      commit({ profiles: [], memberships: [member("thread", threadId, profileId)] });
    },
    profileOf: (kind: "workstream" | "thread", id: string) =>
      members.get(`${kind}:${id}`)?.profileId ?? null,
    workstreamsIn: (profileId: string) =>
      [...members.values()]
        .filter((row) => row.kind === "workstream" && row.profileId === profileId)
        .map((row) => row.id),
    names: () =>
      [...profiles.values()].filter((row) => row.deletedAt === null).map((row) => row.name),
    rejectWrites: (value: boolean) => {
      rejecting = value;
    },
  };
}

/** One "workstreamsPersonal.subscribe" answer: Workstreams and the threads in them. */
export function fakeWorkstreams(
  environmentId: EnvironmentId,
  workstreams: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly threads: readonly string[];
    readonly change?: Partial<PersonalWorkstream>;
  }>,
): PersonalWorkstreamsSnapshot {
  return {
    environmentId,
    sequence: 1,
    workstreams: workstreams.map(({ id, name, change }, index) => ({
      id,
      name,
      lifecycle: "active",
      color: null,
      orderKey: `a${index}`,
      createdAt: AT,
      updatedAt: AT,
      deletedAt: null,
      rev: 1,
      origin: "test",
      ...change,
    })),
    assignments: workstreams.flatMap(({ id, threads }) =>
      threads.map((threadId) => ({
        threadId: threadId as ThreadId,
        workstreamId: id,
        revision: 1,
        updatedAt: AT,
      })),
    ),
    importIssue: null,
    supportsSnooze: true,
  };
}
