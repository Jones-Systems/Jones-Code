import * as Schema from "effect/Schema";

export const ManagedProfileId = Schema.String.check(
  Schema.isPattern(/^managed-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
);
const validId = Schema.is(ManagedProfileId);
export const isManagedProfileId = (value: unknown): value is `managed-${string}` => validId(value);
export const ServerBrowserStoreClass = Schema.Literal("managed-chrome");
export type ServerBrowserStoreClass = typeof ServerBrowserStoreClass.Type;
export const ServerBrowserProfileProvisioningState = Schema.Literals([
  "uninitialized",
  "setup-open",
  "ready",
]);
export type ServerBrowserProfileProvisioningState =
  typeof ServerBrowserProfileProvisioningState.Type;

const id = ManagedProfileId;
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
export const isPreviewProfileError = Schema.is(PreviewProfileError);
