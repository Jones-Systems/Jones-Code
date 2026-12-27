import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  compareSidebarProfileMemberships,
  mergeSidebarProfile,
  sameSidebarProfileIcon,
  SIDEBAR_PROFILES_PUT_LIMIT,
  withoutSidebarProfileIcon,
  type PutSidebarProfilesInput,
  type PutSidebarProfilesResult,
  type SidebarProfile,
  type SidebarProfileIcon,
  type SidebarProfileMembership,
  type SidebarProfilesSnapshot,
} from "@t3tools/contracts/jones/sidebarProfiles";
import { pinOrderKeyBetween, planPinnedReorder } from "@t3tools/shared/jones/pinOrder";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { personalThreadKey } from "../workstreams/personal/controller.ts";
import type { PersonalThreadRef } from "../workstreams/personal/types.ts";
import type { SidebarProfilesState } from "./resolve.ts";

export interface SidebarProfilesConnection {
  readonly environmentId: EnvironmentId;
  readonly generation: string | number;
  readonly connected: boolean;
  readonly capable: boolean;
  readonly supportsIcons?: boolean;
  readonly writable: boolean;
}

export interface SidebarProfilesTransport {
  subscribe(
    connection: SidebarProfilesConnection,
    onSnapshot: (snapshot: SidebarProfilesSnapshot) => void,
  ): () => void;
  put(
    connection: SidebarProfilesConnection,
    input: PutSidebarProfilesInput,
  ): Promise<PutSidebarProfilesResult>;
}

export type SidebarProfilesFailureReason =
  | "offline"
  | "read_only"
  | "update_required"
  | "icon_update_required"
  | "profile_not_found"
  | "thread_not_found"
  | "failed";
export type SidebarProfilesResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: SidebarProfilesFailureReason };

type WorkstreamMembership = Extract<SidebarProfileMembership, { kind: "workstream" }>;
type ThreadMembership = Extract<SidebarProfileMembership, { kind: "thread" }>;

interface Entry {
  readonly connection: SidebarProfilesConnection;
  snapshot?: SidebarProfilesSnapshot;
  /** False while showing a cached or previous-session snapshot, which never repairs others. */
  confirmed: boolean;
  repairing: boolean;
  /** A failed repair waits for news from the environment instead of retrying in a loop. */
  repairPaused: boolean;
  stop?: () => void;
}

interface Change {
  readonly profiles?: readonly SidebarProfile[];
  readonly workstreams?: readonly WorkstreamMembership[];
  readonly threads?: readonly {
    readonly thread: PersonalThreadRef;
    readonly row: ThreadMembership;
  }[];
}

const emptyState: SidebarProfilesState = {
  supported: false,
  canEdit: false,
  canEditIcons: false,
  profiles: [],
  profileIdByWorkstreamId: new Map(),
  profileIdByThreadKey: new Map(),
};

function keepNewest<K, V>(rows: Map<K, V>, key: K, next: V, compare: (a: V, b: V) => number): void {
  const current = rows.get(key);
  if (current === undefined || compare(next, current) > 0) rows.set(key, next);
}

/**
 * Merges the profiles of every connected environment into one list.
 *
 * Profiles and Workstream memberships describe work that spans environments, so each write goes to
 * all of them and a returning environment is brought up to date. A thread's own membership is
 * stored only where the thread lives.
 */
export function createSidebarProfilesController(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly origin: string;
  readonly transport: SidebarProfilesTransport;
  readonly randomUUID: () => string;
  readonly now?: () => string;
}) {
  const state = Atom.make(emptyState).pipe(Atom.keepAlive);
  const entries = new Map<EnvironmentId, Entry>();
  const pending = new Set<Change>();
  const holds = new Map<
    symbol,
    { readonly keys: ReadonlySet<string>; readonly profileId: string }
  >();
  const now = options.now ?? (() => DateTime.formatIso(DateTime.nowUnsafe()));

  const current = (entry: Entry) => entries.get(entry.connection.environmentId) === entry;
  const blocked = (entry: Entry | undefined): SidebarProfilesFailureReason | null => {
    if (!entry?.connection.connected) return "offline";
    if (!entry.connection.capable) return "update_required";
    if (!entry.connection.writable) return "read_only";
    return entry.confirmed ? null : "offline";
  };
  const canWriteIcons = (entry: Entry) => entry.connection.supportsIcons && blocked(entry) === null;

  const merged = (scope: "display" | "confirmed") => {
    const profiles = new Map<string, SidebarProfile>();
    const workstreams = new Map<string, WorkstreamMembership>();
    const threads = new Map<string, ThreadMembership>();
    const addProfile = (row: SidebarProfile) =>
      profiles.set(row.id, mergeSidebarProfile(profiles.get(row.id), row));
    for (const { connection, confirmed, snapshot } of entries.values()) {
      if (!snapshot || (scope === "confirmed" && !confirmed)) continue;
      for (const row of snapshot.profiles) addProfile(row);
      for (const row of snapshot.memberships) {
        if (row.kind === "workstream")
          keepNewest(workstreams, row.id, row, compareSidebarProfileMemberships);
        else
          threads.set(
            personalThreadKey({ environmentId: connection.environmentId, id: row.id }),
            row,
          );
      }
    }
    if (scope === "display")
      for (const change of pending) {
        for (const row of change.profiles ?? []) addProfile(row);
        for (const row of change.workstreams ?? [])
          keepNewest(workstreams, row.id, row, compareSidebarProfileMemberships);
        for (const { thread, row } of change.threads ?? [])
          keepNewest(threads, personalThreadKey(thread), row, compareSidebarProfileMemberships);
      }
    return { profiles, workstreams, threads };
  };

  const liveProfiles = (rows: ReadonlyMap<string, SidebarProfile>) =>
    [...rows.values()]
      .filter((profile) => profile.deletedAt === null)
      .sort((a, b) =>
        a.orderKey === b.orderKey ? (a.id < b.id ? -1 : 1) : a.orderKey < b.orderKey ? -1 : 1,
      );

  const publish = () => {
    const rows = merged("display");
    const profiles = liveProfiles(rows.profiles);
    const live = new Set(profiles.map((profile) => profile.id));
    const liveMemberships = (members: ReadonlyMap<string, SidebarProfileMembership>) =>
      new Map(
        [...members].flatMap(([key, { profileId }]) =>
          profileId !== null && live.has(profileId) ? [[key, profileId] as const] : [],
        ),
      );
    const profileIdByThreadKey = liveMemberships(rows.threads);
    for (const { keys, profileId } of holds.values())
      if (live.has(profileId)) for (const key of keys) profileIdByThreadKey.set(key, profileId);
    const values = [...entries.values()];
    options.registry.set(state, {
      supported: values.some((entry) => entry.connection.capable || entry.snapshot !== undefined),
      canEdit: values.some((entry) => blocked(entry) === null),
      canEditIcons: values.some(canWriteIcons),
      profiles,
      profileIdByWorkstreamId: liveMemberships(rows.workstreams),
      profileIdByThreadKey,
    });
  };

  const accept = (entry: Entry, snapshot: SidebarProfilesSnapshot) => {
    if (
      !current(entry) ||
      snapshot.environmentId !== entry.connection.environmentId ||
      (entry.confirmed && entry.snapshot && snapshot.sequence < entry.snapshot.sequence)
    )
      return;
    entry.snapshot = snapshot;
    entry.confirmed = true;
  };

  /** Sends each environment the records another confirmed environment has a newer copy of. */
  const repair = () => {
    const newest = merged("confirmed");
    for (const entry of entries.values()) {
      if (blocked(entry) !== null || entry.repairing || entry.repairPaused) continue;
      const known = new Map(entry.snapshot?.profiles.map((row) => [row.id, row]));
      const knownMembers = new Map(
        entry.snapshot?.memberships.flatMap((row) =>
          row.kind === "workstream" ? [[row.id, row] as const] : [],
        ),
      );
      const profiles = [...newest.profiles.values()]
        .map((row) => (entry.connection.supportsIcons ? row : withoutSidebarProfileIcon(row)))
        .filter((row) => {
          const stored = known.get(row.id);
          return mergeSidebarProfile(stored, row) !== stored;
        })
        .slice(0, SIDEBAR_PROFILES_PUT_LIMIT);
      const memberships = [...newest.workstreams.values()]
        .filter((row) => {
          const stored = knownMembers.get(row.id);
          return !stored || compareSidebarProfileMemberships(row, stored) > 0;
        })
        .slice(0, SIDEBAR_PROFILES_PUT_LIMIT);
      if (profiles.length + memberships.length === 0) continue;
      entry.repairing = true;
      const before = entry.snapshot?.sequence;
      void send(entry, { profiles, memberships })
        .then(
          (reply) => {
            // An environment that took nothing would otherwise be asked again forever.
            entry.repairPaused = reply.snapshot.sequence === before;
          },
          () => {
            entry.repairPaused = true;
          },
        )
        .finally(() => {
          entry.repairing = false;
          if (!current(entry)) return;
          publish();
          repair();
        });
    }
  };

  const send = async (entry: Entry, input: PutSidebarProfilesInput) => {
    const reply = await options.transport.put(
      entry.connection,
      entry.connection.supportsIcons
        ? input
        : { ...input, profiles: input.profiles.map(withoutSidebarProfileIcon) },
    );
    accept(entry, reply.snapshot);
    return reply;
  };

  /** Shows a change at once, saves it, then drops the local copy whether or not it was saved. */
  const save = async (
    change: Change,
    iconEdit?: SidebarProfile,
  ): Promise<SidebarProfilesResult<void>> => {
    const shared = [...(change.profiles ?? []), ...(change.workstreams ?? [])].length > 0;
    const threads = new Map<EnvironmentId, ThreadMembership[]>();
    for (const { thread, row } of change.threads ?? []) {
      const rows = threads.get(thread.environmentId);
      if (rows) rows.push(row);
      else threads.set(thread.environmentId, [row]);
    }
    for (const environmentId of threads.keys()) {
      const reason = blocked(entries.get(environmentId));
      if (reason) return { ok: false, reason };
    }
    const targets = [...entries.values()].filter(
      (entry) =>
        blocked(entry) === null &&
        (shared || threads.has(entry.connection.environmentId)) &&
        (!iconEdit || canWriteIcons(entry)),
    );
    if (targets.length === 0) {
      if (iconEdit) return { ok: false, reason: "icon_update_required" };
      const reasons = [...entries.values()].map(blocked);
      return {
        ok: false,
        reason:
          (["read_only", "update_required"] as const).find((r) => reasons.includes(r)) ?? "offline",
      };
    }
    pending.add(change);
    publish();
    const results = await Promise.all(
      targets.map(async (entry): Promise<SidebarProfilesFailureReason | null> => {
        const own = threads.get(entry.connection.environmentId) ?? [];
        try {
          const reply = await send(entry, {
            profiles: change.profiles ?? [],
            memberships: [...(change.workstreams ?? []), ...own],
          });
          if (
            iconEdit &&
            !reply.snapshot.profiles.some(
              (row) =>
                row.id === iconEdit.id &&
                row.deletedAt === null &&
                sameSidebarProfileIcon(row.icon, iconEdit.icon),
            )
          )
            return "failed";
          return own.length > 0 && reply.missingThreadIds.length > 0 ? "thread_not_found" : null;
        } catch {
          return "failed";
        }
      }),
    );
    pending.delete(change);
    publish();
    repair();
    // One saved copy is enough for shared records: repair carries it to the others.
    const failure = shared
      ? results.includes(null)
        ? null
        : results[0]
      : results.find((result) => result !== null);
    return failure ? { ok: false, reason: failure } : { ok: true, value: undefined };
  };

  const stamp = (rev: number | undefined) => ({
    updatedAt: now(),
    rev: (rev ?? 0) + 1,
    origin: options.origin,
  });
  const edit = async (
    patches: ReadonlyMap<
      string,
      Partial<Pick<SidebarProfile, "name" | "color" | "icon" | "orderKey" | "deletedAt">>
    >,
  ) => {
    const rows = merged("display").profiles;
    const profiles: SidebarProfile[] = [];
    let iconEdit: SidebarProfile | undefined;
    for (const [id, patch] of patches) {
      const base = rows.get(id);
      if (!base || base.deletedAt !== null)
        return { ok: false, reason: "profile_not_found" } as const;
      const next = mergeSidebarProfile(base, {
        ...withoutSidebarProfileIcon(base),
        ...patch,
        ...stamp(base.rev),
      });
      profiles.push(next);
      if (patch.icon !== undefined) iconEdit = next;
    }
    return save({ profiles }, iconEdit);
  };
  const reorder = async (
    id: string,
    destination: (from: number) => number,
  ): Promise<SidebarProfilesResult<void>> => {
    const profiles = liveProfiles(merged("display").profiles);
    const from = profiles.findIndex((profile) => profile.id === id);
    const to = destination(from);
    if (from < 0) return { ok: false, reason: "profile_not_found" };
    if (!Number.isInteger(to) || to === from || to < 0 || to >= profiles.length)
      return { ok: true, value: undefined };
    const orderedIds = profiles.map((profile) => profile.id);
    orderedIds.splice(to, 0, ...orderedIds.splice(from, 1));
    const plan = planPinnedReorder({
      orderedIds,
      keysById: new Map(profiles.map((profile) => [profile.id, profile.orderKey])),
      movedId: id,
    });
    return edit(new Map(plan.map((row) => [row.id, { orderKey: row.orderKey }])));
  };
  const isLive = (profileId: string | null) =>
    profileId === null || merged("display").profiles.get(profileId)?.deletedAt === null;

  return {
    state: state as Atom.Atom<SidebarProfilesState>,
    canAssignThread: (thread: PersonalThreadRef) =>
      blocked(entries.get(thread.environmentId)) === null,
    create: async (input: {
      readonly name: string;
      readonly color: string | null;
      readonly icon?: SidebarProfileIcon | null;
    }): Promise<SidebarProfilesResult<SidebarProfile>> => {
      const last = liveProfiles(merged("display").profiles).at(-1)?.orderKey ?? null;
      const orderKey = pinOrderKeyBetween(last, null);
      if (orderKey === null) return { ok: false, reason: "failed" };
      const version = stamp(undefined);
      const profile: SidebarProfile = {
        id: options.randomUUID(),
        name: input.name.trim(),
        color: input.color,
        ...(input.icon === undefined ? {} : { icon: input.icon }),
        orderKey,
        createdAt: version.updatedAt,
        deletedAt: null,
        ...version,
      };
      const saved = await save(
        { profiles: [profile] },
        input.icon === undefined ? undefined : profile,
      );
      return saved.ok ? { ok: true, value: profile } : saved;
    },
    update: (
      id: string,
      patch: {
        readonly name?: string;
        readonly color?: string | null;
        readonly icon?: SidebarProfileIcon | null;
      },
    ) =>
      edit(
        new Map([
          [id, { ...patch, ...(patch.name === undefined ? {} : { name: patch.name.trim() }) }],
        ]),
      ),
    remove: (id: string) => edit(new Map([[id, { deletedAt: now() }]])),
    move: (id: string, offset: -1 | 1) => reorder(id, (from) => from + offset),
    /** Zero-based position among saved profiles. All is a client-only choice. */
    moveTo: (id: string, index: number) => reorder(id, () => index),
    assignWorkstreams: async (
      ids: readonly string[],
      profileId: string | null,
    ): Promise<SidebarProfilesResult<void>> => {
      if (!isLive(profileId)) return { ok: false, reason: "profile_not_found" };
      const rows = merged("display").workstreams;
      return save({
        workstreams: ids.map((id) => ({
          kind: "workstream",
          id,
          profileId,
          ...stamp(rows.get(id)?.rev),
        })),
      });
    },
    assignThreads: async (
      threads: readonly PersonalThreadRef[],
      profileId: string | null,
    ): Promise<SidebarProfilesResult<void>> => {
      if (!isLive(profileId)) return { ok: false, reason: "profile_not_found" };
      const rows = merged("display").threads;
      return save({
        threads: threads.map((thread) => ({
          thread,
          row: {
            kind: "thread",
            id: thread.id as ThreadId,
            profileId,
            ...stamp(rows.get(personalThreadKey(thread))?.rev),
          },
        })),
      });
    },
    /**
     * Shows threads in a profile until released. The server moves a thread leaving a Workstream into
     * that Workstream's profile; without this the row would vanish until that news arrives.
     */
    holdThreads: (threads: readonly PersonalThreadRef[], profileId: string) => {
      const hold = Symbol(profileId);
      holds.set(hold, { keys: new Set(threads.map(personalThreadKey)), profileId });
      publish();
      return () => {
        if (holds.delete(hold)) publish();
      };
    },
    loadCache: (snapshot: SidebarProfilesSnapshot) => {
      const entry = entries.get(snapshot.environmentId);
      if (!entry || entry.snapshot) return;
      entry.snapshot = snapshot;
      publish();
    },
    setEnvironments: (connections: readonly SidebarProfilesConnection[]) => {
      const ids = new Set(connections.map((connection) => connection.environmentId));
      for (const [id, entry] of entries)
        if (!ids.has(id)) {
          entry.stop?.();
          entries.delete(id);
        }
      for (const connection of connections) {
        const old = entries.get(connection.environmentId);
        if (
          old &&
          old.connection.generation === connection.generation &&
          old.connection.connected === connection.connected &&
          old.connection.capable === connection.capable &&
          old.connection.supportsIcons === connection.supportsIcons &&
          old.connection.writable === connection.writable
        )
          continue;
        old?.stop?.();
        const entry: Entry = {
          connection,
          confirmed: false,
          repairing: false,
          repairPaused: false,
          ...(old?.snapshot ? { snapshot: old.snapshot } : {}),
        };
        entries.set(connection.environmentId, entry);
        if (!connection.capable || !connection.connected) continue;
        entry.stop = options.transport.subscribe(connection, (snapshot) => {
          if (!current(entry)) return;
          accept(entry, snapshot);
          entry.repairPaused = false;
          publish();
          repair();
        });
      }
      publish();
      repair();
    },
  };
}
export type SidebarProfilesController = ReturnType<typeof createSidebarProfilesController>;
