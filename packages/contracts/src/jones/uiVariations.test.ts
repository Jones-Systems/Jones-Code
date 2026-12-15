import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  humanizeUiVariationId,
  isValidUiVariationId,
  UiVariationRemoveInputSchema,
  UiVariationSelectInputSchema,
  UiVariationsSnapshotSchema,
} from "./uiVariations.ts";

describe("uiVariations contracts", () => {
  it("validates safe variation directory ids and rejects traversal", () => {
    expect(isValidUiVariationId("composer-1709")).toBe(true);
    expect(isValidUiVariationId("ui_variations.v2")).toBe(true);
    expect(isValidUiVariationId(".hidden")).toBe(false);
    expect(isValidUiVariationId("../escape")).toBe(false);
    expect(isValidUiVariationId("a/b")).toBe(false);
    expect(isValidUiVariationId("")).toBe(false);
  });

  it("humanizes variation folder slugs into readable fallback titles", () => {
    expect(humanizeUiVariationId("composer-model-picker")).toBe("Composer Model Picker");
    expect(humanizeUiVariationId("ui-variations-switcher")).toBe("UI Variations Switcher");
    expect(humanizeUiVariationId("pr_1709.preview")).toBe("PR 1709 Preview");
  });

  it("decodes snapshots and selection payloads", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(UiVariationsSnapshotSchema);
    const snapshot = decodeSnapshot({
      variationsDir: "/Users/example/.t3/ui-variations",
      activeVariationId: "composer-1709",
      activeCustomFrontend: "/Users/example/.t3/ui-variations/composer-1709",
      variations: [
        {
          id: "composer-1709",
          name: "Compact Model Picker",
          description: "Fits High effort width.",
          directory: "/Users/example/.t3/ui-variations/composer-1709",
          createdAt: "2026-12-14T00:00:00.000Z",
          updatedAt: "2026-12-14T00:00:00.000Z",
          branch: "t3/fix-model-spacing-and-composer-controls",
          commit: "48feb77170",
          source: "PR #1709",
        },
      ],
    });
    expect(snapshot.variations).toHaveLength(1);
    expect(snapshot.activeVariationId).toBe("composer-1709");

    const decodeSelect = Schema.decodeUnknownSync(UiVariationSelectInputSchema);
    expect(decodeSelect({ variationId: "composer-1709" })).toEqual({
      variationId: "composer-1709",
    });
    expect(decodeSelect({ variationId: null })).toEqual({ variationId: null });
    expect(() => decodeSelect({ variationId: "../bad" })).toThrow();

    const decodeRemove = Schema.decodeUnknownSync(UiVariationRemoveInputSchema);
    expect(decodeRemove({ variationId: "composer-1709" })).toEqual({
      variationId: "composer-1709",
    });
    expect(() => decodeRemove({ variationId: null })).toThrow();
    expect(() => decodeRemove({ variationId: "../bad" })).toThrow();
  });
});
