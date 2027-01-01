import * as Schema from "effect/Schema";

export const UI_VARIATIONS_DIR_NAME = "ui-variations";
export const UI_VARIATIONS_MANIFEST_FILE = "variation.json";
export const UI_VARIATIONS_COOKIE_NAME = "jones_ui_variation";
export const UI_VARIATIONS_RESTORE_QUERY_PARAM = "restore-bundled-ui";
export const UI_VARIATIONS_ENV_VAR = "JONES_UI_VARIATIONS_DIR";

export const UI_VARIATIONS_LIST_ROUTE = "/api/jones/ui-variations";
export const UI_VARIATIONS_SELECT_ROUTE = "/api/jones/ui-variations/select";
export const UI_VARIATIONS_REMOVE_ROUTE = "/api/jones/ui-variations/remove";

export const DESKTOP_UI_VARIATIONS_CHANNELS = {
  list: "desktop:ui-variations:list",
  select: "desktop:ui-variations:select",
  remove: "desktop:ui-variations:remove",
  openFolder: "desktop:ui-variations:open-folder",
  changed: "desktop:ui-variations:changed",
} as const;

const UI_VARIATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const UiVariationIdSchema = Schema.String.check(Schema.isPattern(UI_VARIATION_ID_PATTERN));
export type UiVariationId = typeof UiVariationIdSchema.Type;

export function isValidUiVariationId(value: string): value is UiVariationId {
  return UI_VARIATION_ID_PATTERN.test(value);
}

export function humanizeUiVariationId(id: string): string {
  const words = id
    .replace(/[._-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return id;
  return words
    .map((word) =>
      word.length <= 2 && /^[A-Za-z]+$/.test(word)
        ? word.toUpperCase()
        : `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`,
    )
    .join(" ");
}

export const UiVariationMetadataSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  anchorCommit: Schema.optionalKey(Schema.String),
  sourceCommit: Schema.optionalKey(Schema.String),
  bundleSha256: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
});
export type UiVariationMetadata = typeof UiVariationMetadataSchema.Type;

export const UiVariationEntrySchema = Schema.Struct({
  id: UiVariationIdSchema,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  directory: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  branch: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
});
export type UiVariationEntry = typeof UiVariationEntrySchema.Type;

export const UiVariationsSnapshotSchema = Schema.Struct({
  variationsDir: Schema.String,
  activeVariationId: Schema.NullOr(UiVariationIdSchema),
  activeVariationUpdatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  activeCustomFrontend: Schema.NullOr(Schema.String),
  variations: Schema.Array(UiVariationEntrySchema),
});
export type UiVariationsSnapshot = typeof UiVariationsSnapshotSchema.Type;

export const UiVariationSelectInputSchema = Schema.Struct({
  variationId: Schema.NullOr(UiVariationIdSchema),
});
export type UiVariationSelectInput = typeof UiVariationSelectInputSchema.Type;

export const UiVariationRemoveInputSchema = Schema.Struct({
  variationId: UiVariationIdSchema,
});
export type UiVariationRemoveInput = typeof UiVariationRemoveInputSchema.Type;

export interface DesktopUiVariationsBridge {
  list: () => Promise<UiVariationsSnapshot>;
  select: (variationId: UiVariationId | null) => Promise<void>;
  remove?: (variationId: UiVariationId) => Promise<void>;
  openFolder: () => Promise<void>;
  onChange: (listener: () => void) => () => void;
}
