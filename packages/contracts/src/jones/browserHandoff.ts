import * as Schema from "effect/Schema";

export const PreviewStreamControlPhase = Schema.Literals([
  "idle",
  "releasing-input",
  "releasing-navigation",
  "disconnect-hold",
]);
export type PreviewStreamControlPhase = typeof PreviewStreamControlPhase.Type;

export const PreviewHandoffOutcome = Schema.Literals(["settled", "still-loading", "unknown"]);
export type PreviewHandoffOutcome = typeof PreviewHandoffOutcome.Type;

export const PreviewTabEngineInfo = Schema.Struct({
  kind: Schema.Literals(["built-in", "isolated-chrome", "managed-chrome"]),
  label: Schema.String,
  fallbackReason: Schema.optional(Schema.String),
});
export type PreviewTabEngineInfo = typeof PreviewTabEngineInfo.Type;

export const PreviewTabStoreClass = Schema.Literals([
  "built-in",
  "isolated-chrome",
  "managed-chrome",
  "desktop",
]);
export type PreviewTabStoreClass = typeof PreviewTabStoreClass.Type;

export const PreviewCliOpenReceipt = Schema.Struct({
  target: Schema.Literals(["app", "system"]),
  tabId: Schema.optional(Schema.String),
  environmentId: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  runtime: Schema.optional(Schema.Literals(["server", "desktop"])),
  engineLabel: Schema.optional(Schema.String),
  profileId: Schema.optional(Schema.String),
  profileName: Schema.optional(Schema.String),
});
export type PreviewCliOpenReceipt = typeof PreviewCliOpenReceipt.Type;

// A CLI read never needs page contents, automation owner credentials or a navigation URL.
export const PreviewCliStatusResult = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.optional(Schema.String),
  defaultProfileId: Schema.String,
  profiles: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      incognito: Schema.optional(Schema.Boolean),
    }),
  ),
  tabs: Schema.Array(
    Schema.Struct({
      tabId: Schema.String,
      runtime: Schema.Literals(["server", "desktop"]),
      engine: Schema.optional(PreviewTabEngineInfo),
      profileId: Schema.optional(Schema.String),
      profileName: Schema.optional(Schema.String),
      storeClass: Schema.optional(PreviewTabStoreClass),
      openerTabId: Schema.optional(Schema.String),
      privateSignIn: Schema.Boolean,
      loading: Schema.Boolean,
      owner: Schema.Literals(["agent", "human", "unclaimed"]),
      phase: PreviewStreamControlPhase,
      handoffOutcome: Schema.optional(PreviewHandoffOutcome),
      holdRemainingMs: Schema.optional(Schema.Number),
    }),
  ),
});
export type PreviewCliStatusResult = typeof PreviewCliStatusResult.Type;
