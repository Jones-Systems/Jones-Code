import * as Schema from "effect/Schema";

export const ServerBrowserStoreClass = Schema.Literals([
  "built-in",
  "isolated-chrome",
  "managed-chrome",
]);
export type ServerBrowserStoreClass = typeof ServerBrowserStoreClass.Type;
export const ServerBrowserProfileProvisioningState = Schema.Literals([
  "uninitialized",
  "setup-open",
  "ready",
]);
export type ServerBrowserProfileProvisioningState =
  typeof ServerBrowserProfileProvisioningState.Type;

const id = Schema.Trimmed.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);
/** Compare active names across storage types, including names imported by older clients. */
export const browserProfileNameKey = (name: string) => name.trim().normalize("NFKC").toLowerCase();

const name = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(48));
export const ServerBrowserProfile = Schema.Struct({
  id,
  name,
  storeClass: ServerBrowserStoreClass,
  archived: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.String,
});
export type ServerBrowserProfile = typeof ServerBrowserProfile.Type;

export const ServerBrowserProfileSummary = Schema.Struct({
  ...ServerBrowserProfile.fields,
  hasLocalProfileDir: Schema.Boolean,
  provisioningState: Schema.optionalKey(ServerBrowserProfileProvisioningState),
  detected1PasswordExtension: Schema.optionalKey(Schema.Boolean),
});
export type ServerBrowserProfileSummary = typeof ServerBrowserProfileSummary.Type;

export const PreviewListProfilesInput = Schema.Struct({});
export const PreviewListProfilesResult = Schema.Struct({
  defaultProfileId: Schema.optional(id),
  managedChromeAvailable: Schema.Boolean,
  profiles: Schema.Array(ServerBrowserProfileSummary),
});
export type PreviewListProfilesResult = typeof PreviewListProfilesResult.Type;
export const PreviewCreateProfileInput = Schema.Struct({
  name,
  storeClass: ServerBrowserStoreClass,
});
export const PreviewRenameProfileInput = Schema.Struct({ profileId: id, name });
export const PreviewProfileInput = Schema.Struct({ profileId: id });
export const PreviewProfileResult = Schema.Struct({ profile: ServerBrowserProfileSummary });
export const PreviewSetDefaultProfileResult = Schema.Struct({ defaultProfileId: id });
export const PreviewOpenProfileSetupWindowResult = Schema.Struct({
  profileId: id,
  status: Schema.Literals(["opened", "already-open"]),
});
export class PreviewProfileError extends Schema.TaggedError<PreviewProfileError>()(
  "PreviewProfileError",
  {
    message: Schema.String,
  },
) {}
