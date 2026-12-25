/* oxlint-disable t3code/no-mock-soup-in-tests -- the settings store reaches the device's storage and the toast stack only through these two modules. */
import type { ClientSettings } from "@t3tools/contracts/settings";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { addToast, setClientSettings } = vi.hoisted(() => ({
  addToast: vi.fn(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));
vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({
    persistence: { getClientSettings: async () => null, setClientSettings },
  }),
}));
vi.mock(import("~/components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: addToast } };
});

import {
  __resetClientSettingsPersistenceForTests,
  getClientSettings,
  updateClientSettings,
} from "~/hooks/useSettings";

beforeEach(() => {
  addToast.mockReset();
  setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

it("says so when this device cannot store a changed setting", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  setClientSettings.mockRejectedValueOnce(new Error("disk full"));

  await updateClientSettings({ wordWrap: false });

  expect(getClientSettings().wordWrap).toBe(false);
  expect(addToast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "error", title: "Setting not saved" }),
  );
});

it("stays quiet when the setting is stored", async () => {
  await updateClientSettings({ wordWrap: false });

  expect(setClientSettings).toHaveBeenCalledOnce();
  expect(addToast).not.toHaveBeenCalled();
});
