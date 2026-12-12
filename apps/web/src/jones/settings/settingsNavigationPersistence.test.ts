import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  normalizePersistedSettingsPath,
  readPersistedSettingsTarget,
  readSettingsPageScrollTop,
  readSettingsSidebarScrollTop,
  resolveReopenSettingsRedirect,
  sanitizePersistedSettingsSearch,
  SETTINGS_NAVIGATION_STORAGE_KEY,
  settingsPageScrollKey,
  writePersistedSettingsTarget,
  writeSettingsPageScrollTop,
  writeSettingsSidebarScrollTop,
} from "./settingsNavigationPersistence";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key) {
      return store.get(key) ?? null;
    },
    key(index) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key) {
      store.delete(key);
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
  };
}

describe("settingsNavigationPersistence", () => {
  beforeEach(() => {
    const storage = createLocalStorageStub();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage }));
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults bare /settings redirect to /settings/general when nothing is saved", () => {
    expect(readPersistedSettingsTarget()).toBeNull();
    expect(resolveReopenSettingsRedirect()).toEqual({
      to: "/settings/general",
      replace: true,
    });
  });

  it("persists and restores the last visited settings page and its relevant search params", () => {
    writePersistedSettingsTarget("/settings/providers", {
      machine: "env-mini",
      instanceId: "claude-primary",
      ignored: "drop-me",
    });

    expect(readPersistedSettingsTarget()).toEqual({
      pathname: "/settings/providers",
      search: {
        machine: "env-mini",
        instanceId: "claude-primary",
      },
    });
    expect(resolveReopenSettingsRedirect()).toEqual({
      to: "/settings/providers",
      search: {
        machine: "env-mini",
        instanceId: "claude-primary",
      },
      replace: true,
    });
  });

  it("preserves explicit caller search params when redirecting bare /settings", () => {
    writePersistedSettingsTarget("/settings/appearance", { machine: "env-old" });

    expect(resolveReopenSettingsRedirect({ project: "proj-1" })).toEqual({
      to: "/settings/appearance",
      search: true,
      replace: true,
    });
  });

  it("clears previous search params when navigating to a page with no search params", () => {
    writePersistedSettingsTarget("/settings/projects", { project: "proj-1" });
    writePersistedSettingsTarget("/settings/jones-code/appearance", {});

    expect(resolveReopenSettingsRedirect()).toEqual({
      to: "/settings/jones-code/appearance",
      replace: true,
    });
  });

  it("normalizes moved and trailing-slash settings paths and rejects unknown paths", () => {
    expect(normalizePersistedSettingsPath("/settings/appearance/")).toBe("/settings/appearance");
    expect(normalizePersistedSettingsPath("/settings/beta")).toBe("/settings/labs");
    expect(normalizePersistedSettingsPath("/settings/integrations")).toBe("/settings/browser");
    expect(normalizePersistedSettingsPath("/settings/storage")).toBe("/settings/maintenance");
    expect(normalizePersistedSettingsPath("/settings/open-source-licenses")).toBe(
      "/settings/open-source-licenses",
    );
    expect(normalizePersistedSettingsPath("/settings")).toBeNull();
    expect(normalizePersistedSettingsPath("/settings/does-not-exist")).toBeNull();
    expect(normalizePersistedSettingsPath("/usage")).toBeNull();
  });

  it("sanitizes path-scoped search keys and canonicalizes scroll keys", () => {
    expect(
      sanitizePersistedSettingsSearch("/settings/appearance", {
        machine: "env-1",
        instanceId: "only-for-providers",
        taskId: "only-for-scheduled-tasks",
      }),
    ).toEqual({ machine: "env-1" });

    expect(
      settingsPageScrollKey("/settings/projects", {
        machine: "env-1",
        project: "proj-2",
      }),
    ).toBe("/settings/projects?machine=env-1&project=proj-2");
    expect(
      settingsPageScrollKey("/settings/projects", {
        project: "proj-2",
        machine: "env-1",
      }),
    ).toBe("/settings/projects?machine=env-1&project=proj-2");
  });

  it("persists per-page scrollTop and sidebarScrollTop and bounds stored page entries", () => {
    writeSettingsPageScrollTop("/settings/appearance", 420.6);
    writeSettingsPageScrollTop("/settings/general", -12);
    writeSettingsSidebarScrollTop(180.2);

    expect(readSettingsPageScrollTop("/settings/appearance")).toBe(421);
    expect(readSettingsPageScrollTop("/settings/general")).toBe(0);
    expect(readSettingsSidebarScrollTop()).toBe(180);

    for (let index = 0; index < 55; index += 1) {
      writeSettingsPageScrollTop(`/settings/page-${index}`, index * 10);
    }
    expect(readSettingsPageScrollTop("/settings/page-0")).toBeNull();
    expect(readSettingsPageScrollTop("/settings/page-54")).toBe(540);
  });

  it("recovers safely from corrupted storage records", () => {
    localStorage.setItem(SETTINGS_NAVIGATION_STORAGE_KEY, "{not-valid-json");
    expect(resolveReopenSettingsRedirect()).toEqual({
      to: "/settings/general",
      replace: true,
    });

    localStorage.setItem(
      SETTINGS_NAVIGATION_STORAGE_KEY,
      JSON.stringify({ pathname: "/settings/invalid-page" }),
    );
    expect(resolveReopenSettingsRedirect()).toEqual({
      to: "/settings/general",
      replace: true,
    });
  });
});
