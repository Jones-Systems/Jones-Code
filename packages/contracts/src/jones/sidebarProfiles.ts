import * as Schema from "effect/Schema";
import { EnvironmentId, NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import {
  PersonalTimestamp,
  PersonalWorkstreamColor,
  PersonalWorkstreamId,
  PersonalWorkstreamOrderKey,
  PersonalWorkstreamOrigin,
  PersonalWorkstreamRev,
} from "./workstreamsPersonal.ts";

/** Bounds one atomic write. Clients repairing a larger environment send several. */
export const SIDEBAR_PROFILES_PUT_LIMIT = 500;

export const SidebarProfileId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
);
export type SidebarProfileId = typeof SidebarProfileId.Type;

export const SIDEBAR_PROFILE_NAME_MAX_LENGTH = 40;
export const SidebarProfileName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SIDEBAR_PROFILE_NAME_MAX_LENGTH),
  Schema.makeFilter((value: string) => value === value.trim()),
);

/** One named sidebar grouping. "All" is built into clients and is never stored. */
export const SidebarProfile = Schema.Struct({
  id: SidebarProfileId,
  name: SidebarProfileName,
  color: PersonalWorkstreamColor,
  orderKey: PersonalWorkstreamOrderKey,
  createdAt: PersonalTimestamp,
  updatedAt: PersonalTimestamp,
  deletedAt: Schema.NullOr(PersonalTimestamp),
  rev: PersonalWorkstreamRev,
  origin: PersonalWorkstreamOrigin,
});
export type SidebarProfile = typeof SidebarProfile.Type;

const membershipFields = {
  /** Null records an explicit removal, so an older copy cannot bring the membership back. */
  profileId: Schema.NullOr(SidebarProfileId),
  updatedAt: PersonalTimestamp,
  rev: PersonalWorkstreamRev,
  origin: PersonalWorkstreamOrigin,
};

export const SidebarProfileWorkstreamMembership = Schema.Struct({
  kind: Schema.Literal("workstream"),
  id: PersonalWorkstreamId,
  ...membershipFields,
});
/** Used only while the thread has no Workstream. Stored where the thread lives. */
export const SidebarProfileThreadMembership = Schema.Struct({
  kind: Schema.Literal("thread"),
  id: ThreadId,
  ...membershipFields,
});
export const SidebarProfileMembership = Schema.Union([
  SidebarProfileWorkstreamMembership,
  SidebarProfileThreadMembership,
]);
export type SidebarProfileMembership = typeof SidebarProfileMembership.Type;

/** Reserved origin for a loose thread's creation-time default. */
export const INHERITED_THREAD_PROFILE_ORIGIN = "thread-inherited";

export const SidebarProfilesSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  sequence: NonNegativeInt,
  /** Includes deleted profiles so clients can carry a deletion to other environments. */
  profiles: Schema.Array(SidebarProfile),
  memberships: Schema.Array(SidebarProfileMembership),
});
export type SidebarProfilesSnapshot = typeof SidebarProfilesSnapshot.Type;

export const PutSidebarProfilesInput = Schema.Struct({
  profiles: Schema.Array(SidebarProfile).check(Schema.isMaxLength(SIDEBAR_PROFILES_PUT_LIMIT)),
  memberships: Schema.Array(SidebarProfileMembership).check(
    Schema.isMaxLength(SIDEBAR_PROFILES_PUT_LIMIT),
  ),
});
export type PutSidebarProfilesInput = typeof PutSidebarProfilesInput.Type;

export const PutSidebarProfilesResult = Schema.Struct({
  snapshot: SidebarProfilesSnapshot,
  /** Threads this environment does not have. The rest of the write was saved. */
  missingThreadIds: Schema.Array(ThreadId),
});
export type PutSidebarProfilesResult = typeof PutSidebarProfilesResult.Type;

export class SidebarProfilesError extends Schema.TaggedError<SidebarProfilesError>()(
  "SidebarProfilesError",
  { code: Schema.Literals(["storage_unavailable"]) },
) {}

const compare = (a: string | number, b: string | number): -1 | 0 | 1 =>
  a < b ? -1 : a > b ? 1 : 0;

type Versioned = Pick<SidebarProfile, "rev" | "updatedAt" | "origin">;
const compareVersions = (a: Versioned, b: Versioned): -1 | 0 | 1 =>
  compare(a.rev, b.rev) || compare(a.updatedAt, b.updatedAt) || compare(a.origin, b.origin);

/** A deletion always wins, so an environment that was offline cannot restore a profile. */
export const compareSidebarProfiles = (a: SidebarProfile, b: SidebarProfile): -1 | 0 | 1 =>
  compare(Number(a.deletedAt !== null), Number(b.deletedAt !== null)) ||
  compareVersions(a, b) ||
  compare(
    JSON.stringify([a.name, a.color, a.orderKey, a.createdAt, a.deletedAt]),
    JSON.stringify([b.name, b.color, b.orderKey, b.createdAt, b.deletedAt]),
  );

export const compareSidebarProfileMemberships = (
  a: SidebarProfileMembership,
  b: SidebarProfileMembership,
): -1 | 0 | 1 =>
  compare(
    Number(b.kind === "thread" && b.origin === INHERITED_THREAD_PROFILE_ORIGIN),
    Number(a.kind === "thread" && a.origin === INHERITED_THREAD_PROFILE_ORIGIN),
  ) ||
  compareVersions(a, b) ||
  compare(a.profileId ?? "", b.profileId ?? "");
