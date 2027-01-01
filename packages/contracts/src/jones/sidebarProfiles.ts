import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  ForwardCompatibleOptional,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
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
export const SIDEBAR_PROFILES_ICON_VERSION = 2;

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

export const SidebarProfileIcon = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("lucide"),
    name: TrimmedNonEmptyString.check(
      Schema.isMaxLength(64),
      Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("emoji"),
    emoji: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  }),
]);
export type SidebarProfileIcon = typeof SidebarProfileIcon.Type;

const SidebarProfileVersion = Schema.Struct({
  updatedAt: PersonalTimestamp,
  rev: PersonalWorkstreamRev,
  origin: PersonalWorkstreamOrigin,
});

/** One named sidebar grouping. "All" is built into clients and is never stored. */
export const SidebarProfile = Schema.Struct({
  id: SidebarProfileId,
  name: SidebarProfileName,
  color: PersonalWorkstreamColor,
  /** Absent leaves the icon alone. Null is an explicit clear. Unknown kinds act as absent. */
  icon: ForwardCompatibleOptional(Schema.NullOr(SidebarProfileIcon)),
  /** Present when the icon and the rest of the profile were last edited at different revisions. */
  iconVersion: Schema.optionalKey(SidebarProfileVersion),
  orderKey: PersonalWorkstreamOrderKey,
  createdAt: PersonalTimestamp,
  deletedAt: Schema.NullOr(PersonalTimestamp),
  ...SidebarProfileVersion.fields,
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

type Versioned = typeof SidebarProfileVersion.Type;
const compareVersions = (a: Versioned, b: Versioned): -1 | 0 | 1 =>
  compare(a.rev, b.rev) || compare(a.updatedAt, b.updatedAt) || compare(a.origin, b.origin);

/** Compares the fields supported by v1 peers. A deletion always wins. */
export const compareSidebarProfiles = (a: SidebarProfile, b: SidebarProfile): -1 | 0 | 1 =>
  compare(Number(a.deletedAt !== null), Number(b.deletedAt !== null)) ||
  compareVersions(a, b) ||
  compare(
    JSON.stringify([a.name, a.color, a.orderKey, a.createdAt, a.deletedAt]),
    JSON.stringify([b.name, b.color, b.orderKey, b.createdAt, b.deletedAt]),
  );

export function withoutSidebarProfileIcon(profile: SidebarProfile): SidebarProfile {
  if (!("icon" in profile) && !("iconVersion" in profile)) return profile;
  const { icon: _icon, iconVersion: _iconVersion, ...base } = profile;
  return base;
}

const iconKey = (icon: SidebarProfile["icon"]) =>
  icon == null
    ? icon === null
      ? "null"
      : ""
    : JSON.stringify(icon.kind === "lucide" ? [icon.kind, icon.name] : [icon.kind, icon.emoji]);

export const sameSidebarProfileIcon = (a: SidebarProfile["icon"], b: SidebarProfile["icon"]) =>
  iconKey(a) === iconKey(b);

/** Merge the two revisions independently so a v1 edit cannot promote or erase an older icon. */
export function mergeSidebarProfile(
  stored: SidebarProfile | undefined,
  incoming: SidebarProfile,
): SidebarProfile {
  const base = stored && compareSidebarProfiles(incoming, stored) <= 0 ? stored : incoming;
  if (base.deletedAt !== null) return withoutSidebarProfileIcon(base);
  const iconSource =
    stored?.icon !== undefined &&
    (incoming.icon === undefined ||
      (compareVersions(stored.iconVersion ?? stored, incoming.iconVersion ?? incoming) ||
        compare(iconKey(stored.icon), iconKey(incoming.icon))) >= 0)
      ? stored
      : incoming;
  const { icon } = iconSource;
  if (icon === undefined) return withoutSidebarProfileIcon(base);
  const { rev, updatedAt, origin } = iconSource.iconVersion ?? iconSource;
  const iconVersion = { rev, updatedAt, origin };
  const carried = compareVersions(iconVersion, base) !== 0;
  if (base === iconSource && carried === (iconSource.iconVersion !== undefined)) return base;
  return { ...withoutSidebarProfileIcon(base), icon, ...(carried ? { iconVersion } : {}) };
}

export const compareSidebarProfileMemberships = (
  a: SidebarProfileMembership,
  b: SidebarProfileMembership,
): -1 | 0 | 1 => compareVersions(a, b) || compare(a.profileId ?? "", b.profileId ?? "");
