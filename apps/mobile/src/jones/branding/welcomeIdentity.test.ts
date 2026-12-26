import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import gtConfig from "../../../../web/gt.config.json" with { type: "json" };
import wrappedBundle from "../../features/wrapped/wrappedWebBundle.generated.json" with { type: "json" };

import { opensUpstreamWelcome } from "./welcomeIdentity";

const webTranslationsDir = NodePath.resolve(
  import.meta.dirname,
  "../../../../web/src/i18n/translations",
);

function hasEntryTupleArray(value: unknown): boolean {
  if (Array.isArray(value)) {
    if (
      value.length > 0 &&
      value.every((item) => Array.isArray(item) && item.length === 2 && typeof item[0] === "string")
    ) {
      return true;
    }
    return value.some(hasEntryTupleArray);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(hasEntryTupleArray);
  }
  return false;
}

it("keeps the T3 Welcome out of the Jones TestFlight build only", () => {
  expect(opensUpstreamWelcome("jones-testflight")).toBe(false);
  for (const variant of ["development", "preview", "production", undefined]) {
    expect(opensUpstreamWelcome(variant)).toBe(true);
  }
});

it("keeps the mobile Wrapped bundle translations synced with web catalogs and well-formed", () => {
  const bundleTranslations = wrappedBundle.translations as Record<string, string>;
  expect(Object.keys(bundleTranslations).toSorted()).toEqual([...gtConfig.locales].toSorted());

  for (const locale of gtConfig.locales) {
    const embedded = JSON.parse(bundleTranslations[locale]!) as Record<string, unknown>;
    const webCatalog = JSON.parse(
      NodeFS.readFileSync(NodePath.join(webTranslationsDir, `${locale}.json`), "utf8"),
    ) as Record<string, unknown>;
    const keys = Object.keys(embedded);
    expect(keys.length).toBeGreaterThan(0);

    for (const key of keys) {
      expect(hasEntryTupleArray(embedded[key]), `${locale}:${key} is malformed`).toBe(false);
      expect(embedded[key], `${locale}:${key} drifted from web catalog`).toEqual(webCatalog[key]);
    }
  }
});
