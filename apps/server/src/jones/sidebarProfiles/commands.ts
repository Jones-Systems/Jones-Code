import { EnvironmentId, NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/jones/sidebarProfiles";
import {
  PersonalWorkstreamColor,
  PersonalWorkstreamId,
} from "@t3tools/contracts/jones/workstreamsPersonal";
import { pinOrderKeyBetween, planPinnedReorder } from "@t3tools/shared/jones/pinOrder";
import * as Schema from "effect/Schema";

const iconInput = Schema.optionalKey(Schema.NullOr(P.SidebarProfileIcon));

export const Create = Schema.Struct({
  id: P.SidebarProfileId,
  name: P.SidebarProfileName,
  color: Schema.optionalKey(PersonalWorkstreamColor),
  icon: iconInput,
});
export const Update = Schema.Struct({
  id: P.SidebarProfileId,
  expectedSequence: NonNegativeInt,
  name: Schema.optionalKey(P.SidebarProfileName),
  color: Schema.optionalKey(PersonalWorkstreamColor),
  icon: iconInput,
  position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  delete: Schema.optionalKey(Schema.Boolean),
});
export const SetMembers = Schema.Struct({
  profileId: Schema.NullOr(P.SidebarProfileId),
  expectedSequence: NonNegativeInt,
  workstreamIds: Schema.optionalKey(
    Schema.Array(PersonalWorkstreamId).check(Schema.isMaxLength(P.SIDEBAR_PROFILES_PUT_LIMIT)),
  ),
  threadIds: Schema.optionalKey(
    Schema.Array(ThreadId).check(Schema.isMaxLength(P.SIDEBAR_PROFILES_PUT_LIMIT)),
  ),
});
export type Command =
  | ({ readonly kind: "create" } & typeof Create.Type)
  | ({ readonly kind: "update" } & typeof Update.Type)
  | ({ readonly kind: "set" } & typeof SetMembers.Type);

const Workstream = Schema.Struct({ id: PersonalWorkstreamId, name: Schema.String });
const version = { environmentId: EnvironmentId, sequence: NonNegativeInt };
export const List = Schema.Struct({
  ...version,
  profiles: Schema.Array(
    Schema.Struct({
      ...P.SidebarProfile.fields,
      workstreams: Schema.Array(Workstream),
      threadIds: Schema.Array(ThreadId),
    }),
  ),
});
export const Receipt = Schema.Struct({
  ...version,
  outcome: Schema.Literals(["applied", "already_satisfied"]),
  ...P.PutSidebarProfilesInput.fields,
});

export class ProfileCommandError extends Schema.TaggedError<ProfileCommandError>()(
  "ProfileCommandError",
  {
    code: Schema.Literals([
      "profile_not_found",
      "profile_deleted",
      "id_conflict",
      "precondition_failed",
      "workstream_not_found",
      "thread_not_found",
      "thread_in_workstream",
      "invalid_update",
      "invalid_members",
      "invalid_position",
      "invalid_version",
    ]),
    id: Schema.optionalKey(Schema.String),
    workstreamId: Schema.optionalKey(PersonalWorkstreamId),
  },
) {
  override get message(): string {
    switch (this.code) {
      case "profile_not_found":
        return `Profile ${this.id} was not found on this environment.`;
      case "profile_deleted":
        return `Profile ${this.id} was deleted. Use a new ID.`;
      case "id_conflict":
        return `Profile ${this.id} already exists with different settings.`;
      case "precondition_failed":
        return "Sidebar profiles changed. List them again and check the current sequence before retrying.";
      case "workstream_not_found":
        return `Workstream ${this.id} was not found on this environment.`;
      case "thread_not_found":
        return `Thread ${this.id} was not found on this environment.`;
      case "thread_in_workstream":
        return `Thread ${this.id} belongs to Workstream ${this.workstreamId}. The Workstream's profile decides where it appears. Move the Workstream instead.`;
      case "invalid_update":
        return "Supply a name, color, icon or position, or request deletion alone.";
      case "invalid_members":
        return `Supply 1 to ${P.SIDEBAR_PROFILES_PUT_LIMIT} Workstream and thread IDs in total.`;
      case "invalid_position":
        return "Position must be between 1 and the number of live profiles.";
      case "invalid_version":
        return "Cannot generate a valid profile revision or order key.";
    }
  }
}

interface MemberContext {
  readonly workstreams: ReadonlyMap<string, typeof Workstream.Type>;
  readonly threads: ReadonlyMap<ThreadId, { readonly workstreamId: string } | null>;
}

export function listProfiles(
  snapshot: P.SidebarProfilesSnapshot,
  context: MemberContext,
): typeof List.Type {
  const profiles = new Map(
    snapshot.profiles
      .filter((p) => p.deletedAt === null)
      .map((p) => [
        p.id,
        {
          ...p,
          workstreams: new Array<typeof Workstream.Type>(),
          threadIds: new Array<ThreadId>(),
        },
      ]),
  );
  for (const row of snapshot.memberships) {
    const profile = row.profileId === null ? undefined : profiles.get(row.profileId);
    if (!profile) continue;
    if (row.kind === "thread") {
      if (context.threads.get(row.id) === null) profile.threadIds.push(row.id);
    } else {
      const workstream = context.workstreams.get(row.id);
      if (workstream) profile.workstreams.push(workstream);
    }
  }
  return {
    environmentId: snapshot.environmentId,
    sequence: snapshot.sequence,
    profiles: [...profiles.values()],
  };
}

function changeMembers(
  snapshot: P.SidebarProfilesSnapshot,
  input: typeof SetMembers.Type,
  context: MemberContext,
  stamp: (rev?: number) => Pick<P.SidebarProfile, "updatedAt" | "rev" | "origin">,
): P.PutSidebarProfilesInput | ProfileCommandError {
  const workstreamIds = new Set(input.workstreamIds);
  const threadIds = new Set(input.threadIds);
  const count = workstreamIds.size + threadIds.size;
  if (count === 0 || count > P.SIDEBAR_PROFILES_PUT_LIMIT)
    return new ProfileCommandError({ code: "invalid_members" });
  const current = new Map(snapshot.memberships.map((row) => [`${row.kind}:${row.id}`, row]));
  const memberships: P.SidebarProfileMembership[] = [];
  const { profileId } = input;
  for (const id of workstreamIds) {
    if (!context.workstreams.has(id))
      return new ProfileCommandError({ code: "workstream_not_found", id });
    const old = current.get(`workstream:${id}`);
    if (old?.profileId !== profileId)
      memberships.push({ kind: "workstream", id, profileId, ...stamp(old?.rev) });
  }
  for (const id of threadIds) {
    const group = context.threads.get(id);
    if (group === undefined) return new ProfileCommandError({ code: "thread_not_found", id });
    if (group !== null)
      return new ProfileCommandError({
        code: "thread_in_workstream",
        id,
        workstreamId: group.workstreamId,
      });
    const old = current.get(`thread:${id}`);
    if (old?.profileId !== profileId)
      memberships.push({ kind: "thread", id, profileId, ...stamp(old?.rev) });
  }
  return { profiles: [], memberships };
}

export function planChange(
  snapshot: P.SidebarProfilesSnapshot,
  input: Command,
  context: MemberContext,
  updatedAt: string,
): P.PutSidebarProfilesInput | ProfileCommandError {
  const id = input.kind === "set" ? input.profileId : input.id;
  const old = snapshot.profiles.find((p) => p.id === id);
  if (old?.deletedAt != null)
    return new ProfileCommandError({ code: "profile_deleted", id: old.id });
  if (input.kind !== "create" && id !== null && !old)
    return new ProfileCommandError({ code: "profile_not_found", id });
  if (input.kind !== "create" && input.expectedSequence !== snapshot.sequence)
    return new ProfileCommandError({ code: "precondition_failed" });
  const stamp = (rev = 0) => ({ updatedAt, rev: rev + 1, origin: `env:${snapshot.environmentId}` });
  if (input.kind === "set") return changeMembers(snapshot, input, context, stamp);
  const live = snapshot.profiles.filter((p) => p.deletedAt === null);
  if (input.kind === "create") {
    const color = input.color ?? null;
    if (old) {
      if (
        old.name !== input.name ||
        old.color !== color ||
        (input.icon !== undefined && !P.sameSidebarProfileIcon(old.icon, input.icon))
      )
        return new ProfileCommandError({ code: "id_conflict", id: old.id });
      return { profiles: [old], memberships: [] };
    }
    const orderKey = pinOrderKeyBetween(live.at(-1)?.orderKey ?? null, null);
    if (orderKey === null) return new ProfileCommandError({ code: "invalid_version" });
    return {
      profiles: [
        {
          id: input.id,
          name: input.name,
          color,
          ...(input.icon === undefined ? {} : { icon: input.icon }),
          orderKey,
          createdAt: updatedAt,
          deletedAt: null,
          ...stamp(),
        },
      ],
      memberships: [],
    };
  }
  const { name, color, icon, position } = input;
  const hasPatch =
    name !== undefined || color !== undefined || icon !== undefined || position !== undefined;
  if (hasPatch === (input.delete === true))
    return new ProfileCommandError({ code: "invalid_update" });
  const keys = new Map<string, string>();
  if (position !== undefined) {
    if (position > live.length) return new ProfileCommandError({ code: "invalid_position" });
    const orderedIds = live.map((p) => p.id);
    const from = orderedIds.indexOf(input.id);
    if (from !== position - 1) {
      orderedIds.splice(from, 1);
      orderedIds.splice(position - 1, 0, input.id);
      for (const row of planPinnedReorder({
        orderedIds,
        movedId: input.id,
        keysById: new Map(live.map((p) => [p.id, p.orderKey])),
      }))
        keys.set(row.id, row.orderKey);
    }
  }
  const profiles: P.SidebarProfile[] = [];
  for (const row of live) {
    const target = row.id === input.id;
    if (!target && !keys.has(row.id)) continue;
    const iconPatch = target && icon !== undefined && !P.sameSidebarProfileIcon(icon, row.icon);
    const next = {
      ...P.withoutSidebarProfileIcon(row),
      name: target && name !== undefined ? name : row.name,
      color: target && color !== undefined ? color : row.color,
      orderKey: keys.get(row.id) ?? row.orderKey,
      deletedAt: target && input.delete ? updatedAt : null,
      ...(iconPatch ? { icon } : {}),
    };
    profiles.push(
      !iconPatch && P.compareSidebarProfiles(next, row) === 0
        ? row
        : P.mergeSidebarProfile(row, { ...next, ...stamp(row.rev) }),
    );
  }
  return { profiles, memberships: [] };
}
