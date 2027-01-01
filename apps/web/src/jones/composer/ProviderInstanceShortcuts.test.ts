import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { resolveProviderInstanceShortcut } from "./ProviderInstanceShortcuts";
import { resolveComposerShortcutRailsVisibility } from "./composerShortcutRails";
import { providerShortcutLabelColor } from "./providerShortcutLabelColor";

const instanceId = ProviderInstanceId.make("codex_personal");
const entry = deriveProviderInstanceEntries([
  {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "My Codex",
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-09-29T00:00:00.000Z",
    models: [
      { slug: "default", name: "Default", isDefault: true, isCustom: false, capabilities: {} },
      {
        slug: "current",
        name: "Current",
        aliases: ["current-alias"],
        isCustom: false,
        capabilities: {},
      },
      { slug: "remembered", name: "Remembered", isCustom: false, capabilities: {} },
    ],
    slashCommands: [],
    skills: [],
  } satisfies ServerProvider,
])[0]!;
const options = getAppModelOptionsForInstance(DEFAULT_UNIFIED_SETTINGS, entry);
const base = {
  entry,
  options,
  rememberedSelection: undefined,
  currentDriver: ProviderDriverKind.make("codex"),
  currentModel: "current",
  lockedProvider: null,
  lockedContinuationGroupKey: null,
  getModelDisabledReason: () => null,
};

describe("provider account model resolution", () => {
  it("keeps the current model ahead of the target account's remembered model", () => {
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        currentModel: "current-alias",
        rememberedSelection: { instanceId, model: "remembered" },
      }).model?.slug,
    ).toBe("current");
  });

  it.each([
    { currentModel: "unsupported" },
    { currentDriver: ProviderDriverKind.make("claudeAgent") },
    {
      getModelDisabledReason: (_instanceId: ProviderInstanceId, model: string) =>
        model === "current" ? "Blocked for this session." : null,
    },
  ])("falls back to the target account's remembered model: %j", (change) => {
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        ...change,
        rememberedSelection: { instanceId, model: "remembered" },
      }).model?.slug,
    ).toBe("remembered");
  });

  it("ignores a sibling account's memory when falling back to the target default", () => {
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        currentModel: "unsupported",
        rememberedSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "remembered",
        },
      }).model?.slug,
    ).toBe("default");
  });

  it.each([
    { currentModel: "unsupported" },
    { currentDriver: ProviderDriverKind.make("claudeAgent") },
    { rememberedSelection: { instanceId, model: "removed" }, currentModel: "removed" },
    {
      options: options.map((option) =>
        option.slug === "current" ? { ...option, isUnavailable: true } : option,
      ),
    },
  ])(
    "uses the target picker default instead of interpreting a fallback as support: %j",
    (change) => {
      expect(resolveProviderInstanceShortcut({ ...base, ...change }).model?.slug).toBe("default");
    },
  );

  it("skips session-blocked remembered and current models without choosing another arbitrary model", () => {
    const resolve = (slug: string) =>
      slug === "default" ? null : "This session cannot change models.";
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        rememberedSelection: { instanceId, model: "remembered" },
        getModelDisabledReason: (_instanceId, slug) => resolve(slug),
      }).model?.slug,
    ).toBe("default");
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        getModelDisabledReason: () => "This session cannot change accounts.",
      }).disabledReason,
    ).toBe("This session cannot change accounts.");
  });

  it.each([
    { entry: { ...entry, enabled: false } },
    { entry: { ...entry, status: "error" as const } },
    { entry: { ...entry, isAvailable: false } },
    { lockedProvider: ProviderDriverKind.make("claudeAgent") },
    { lockedProvider: entry.driverKind, lockedContinuationGroupKey: "other-account" },
    { options: [] },
    { options: options.map((option) => ({ ...option, isUnavailable: true })) },
  ])("disables unavailable, incompatible, or empty target catalogs: %j", (change) => {
    expect(resolveProviderInstanceShortcut({ ...base, ...change }).disabledReason).not.toBeNull();
  });

  it("allows same-driver account continuation only in the actual shared continuation group", () => {
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        entry: { ...entry, continuationGroupKey: "shared" },
        lockedProvider: entry.driverKind,
        lockedContinuationGroupKey: "shared",
      }).disabledReason,
    ).toBeNull();
  });

  it("disables an unavailable picker default instead of inventing a different fallback", () => {
    const result = resolveProviderInstanceShortcut({
      ...base,
      currentModel: "missing",
      options: options.map((option) =>
        option.isDefault ? { ...option, isUnavailable: true } : option,
      ),
    });
    expect(result.model?.slug).toBe("default");
    expect(result.disabledReason).toBe("This model is unavailable.");
  });

  it("uses instance-specific custom catalogs and settings-hidden model preferences", () => {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerModelPreferences: {
        [instanceId]: { hiddenModels: ["current", "remembered"], modelOrder: [] },
      },
    };
    const targetOptions = getAppModelOptionsForInstance(settings, entry);
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        options: targetOptions,
        rememberedSelection: { instanceId, model: "remembered" },
      }).model?.slug,
    ).toBe("default");
    const dynamic = { ...entry, driverKind: ProviderDriverKind.make("opencode"), models: [] };
    const missing = getAppModelOptionsForInstance(
      DEFAULT_UNIFIED_SETTINGS,
      dynamic,
      "removed-dynamic-model",
    );
    expect(missing[0]?.isUnavailable).toBe(true);
    expect(
      resolveProviderInstanceShortcut({ ...base, entry: dynamic, options: missing }).disabledReason,
    ).not.toBeNull();
  });

  it("never borrows a custom model from another account of the same driver", () => {
    const siblingId = ProviderInstanceId.make("codex_work");
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: entry.driverKind, config: { customModels: ["personal-model"] } },
        [siblingId]: { driver: entry.driverKind, config: { customModels: ["work-model"] } },
      },
    };
    const personal = getAppModelOptionsForInstance(settings, entry);
    const sibling = getAppModelOptionsForInstance(settings, { ...entry, instanceId: siblingId });
    expect(
      resolveProviderInstanceShortcut({
        ...base,
        options: personal,
        currentModel: "personal-model",
      }).model?.slug,
    ).toBe("personal-model");
    expect(
      resolveProviderInstanceShortcut({ ...base, options: sibling, currentModel: "personal-model" })
        .model?.slug,
    ).toBe("default");
  });

  it("keeps an Antigravity lock without continuation metadata on the exact session account", () => {
    const driver = ProviderDriverKind.make("antigravity");
    const activeId = ProviderInstanceId.make("antigravity_work");
    const googleEntry = { ...entry, driverKind: driver, instanceId: activeId };
    const locked = {
      ...base,
      entry: googleEntry,
      currentDriver: driver,
      lockedProvider: driver,
      lockedInstanceId: activeId,
      lockedContinuationGroupKey: null,
    };
    expect(resolveProviderInstanceShortcut(locked).disabledReason).toBeNull();
    expect(
      resolveProviderInstanceShortcut({
        ...locked,
        entry: { ...googleEntry, instanceId: ProviderInstanceId.make("antigravity_personal") },
      }).disabledReason,
    ).toBe("Start a new thread to use this provider.");
  });

  it("permits Antigravity sibling accounts only with the same supplied continuation group", () => {
    const driver = ProviderDriverKind.make("antigravity");
    const input = {
      ...base,
      entry: {
        ...entry,
        driverKind: driver,
        instanceId: ProviderInstanceId.make("antigravity_personal"),
        continuationGroupKey: "shared-google-profile",
      },
      currentDriver: driver,
      lockedProvider: driver,
      lockedInstanceId: ProviderInstanceId.make("antigravity_work"),
      lockedContinuationGroupKey: "shared-google-profile",
    };
    expect(resolveProviderInstanceShortcut(input).disabledReason).toBeNull();
    expect(
      resolveProviderInstanceShortcut({
        ...input,
        entry: { ...input.entry, continuationGroupKey: "different-google-profile" },
      }).disabledReason,
    ).toBe("Start a new thread to use this provider.");
  });
});

const roomy = {
  eligible: true,
  formWidth: 900,
  hostWidth: 1000,
  conversationHeight: 700,
  accountWidth: 116,
  accountHeight: 80,
};

describe("composer shortcut rails availability", () => {
  it.each([900, 620, 380, 320])(
    "keeps the external controls at compact form width %i",
    (formWidth) => {
      expect(resolveComposerShortcutRailsVisibility({ ...roomy, formWidth })).toBe(true);
    },
  );

  it.each([332, 331, 200, 116])(
    "keeps account shortcuts available at host width %i",
    (hostWidth) => {
      expect(resolveComposerShortcutRailsVisibility({ ...roomy, hostWidth })).toBe(true);
    },
  );

  it.each([480, 320, 160])(
    "keeps the controls in short conversations of height %i",
    (conversationHeight) => {
      expect(resolveComposerShortcutRailsVisibility({ ...roomy, conversationHeight })).toBe(true);
    },
  );

  it.each([
    { formWidth: 0 },
    { hostWidth: 0 },
    { conversationHeight: 0 },
    { eligible: false },
    { accountWidth: 0 },
    { accountHeight: 0 },
  ])("retains unavailable or unmounted controls outside the tab order: %j", (change) => {
    expect(resolveComposerShortcutRailsVisibility({ ...roomy, ...change })).toBe(false);
  });
});

function limits(...usedPercent: number[]): ServerProviderUsageLimits {
  return {
    checkedAt: "2026-10-20T15:00:00.000Z",
    windows: usedPercent.map((used, index) => ({
      id: `quota-${index}`,
      kind: "other",
      label: `Quota ${index}`,
      usedPercent: used,
    })),
  };
}

describe("provider shortcut capacity colors", () => {
  const codex = ProviderDriverKind.make("codex");
  const antigravity = ProviderDriverKind.make("antigravity");
  const antigravityLimits = (gemini: number, thirdParty: number): ServerProviderUsageLimits => ({
    checkedAt: "2026-12-23T21:00:00.000Z",
    windows: [
      { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 1 },
      { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: gemini },
      { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 0 },
      { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: thirdParty },
    ],
  });

  it.each([
    [100, "#72df9c"],
    [50, "#72df9c"],
    [49.6, "#f2d46c"],
    [25, "#f2d46c"],
    [24.6, "#ffa05e"],
    [10, "#ffa05e"],
    [9.6, "#ff747d"],
    [5, "#ff747d"],
    [0, "#ff747d"],
  ])("shows %s percent remaining as %s without rounding", (remaining, color) => {
    expect(providerShortcutLabelColor(codex, limits(100 - remaining))).toBe(color);
  });

  it("uses the tightest quota rather than averaging or taking the first window", () => {
    expect(providerShortcutLabelColor(codex, limits(5, 96, 40))).toBe("#ff747d");
    expect(providerShortcutLabelColor(codex, limits(96, 40, 5))).toBe("#ff747d");
  });

  it("colors Antigravity by its Gemini quota, not its Claude and GPT quota", () => {
    expect(providerShortcutLabelColor(antigravity, antigravityLimits(5, 66))).toBe("#72df9c");
    expect(providerShortcutLabelColor(antigravity, antigravityLimits(96, 0))).toBe("#ff747d");
    const { windows, ...rest } = antigravityLimits(5, 66);
    const thirdPartyOnly = { ...rest, windows: windows.slice(2) };
    expect(providerShortcutLabelColor(antigravity, thirdPartyOnly)).toBe("white");
  });

  it("keeps unknown and unavailable usage neutral", () => {
    expect(providerShortcutLabelColor(codex, undefined)).toBe("white");
    expect(providerShortcutLabelColor(codex, limits())).toBe("white");
    for (const reason of ["unsupported", "probeFailed"] as const) {
      expect(providerShortcutLabelColor(codex, { ...limits(0), unavailable: { reason } })).toBe(
        "white",
      );
    }
  });
});
