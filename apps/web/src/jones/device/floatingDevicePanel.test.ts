import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type DeviceServiceState, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  applyDeviceSnapshot,
  dockFloatingPreviewInPanel,
  resetDeviceSessionBaselinesForTests,
} from "~/components/preview/agentOpenedPreviews";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { type ThreadPopout, useThreadPopoutStore } from "~/threadPopoutStore";
import { openFloatingDeviceInPanel, showFloatingDeviceInOpenedPanel } from "./floatingDevicePanel";

const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const PHONE = "device:local:phone";
const TABLET = "device:local:tablet";
const float = { sheetLayout: false, autoShowFloatingPreview: true };
const noFloat = { ...float, autoShowFloatingPreview: false };

const session = (deviceId: string, openedAt = "2026-01-01T00:00:00.000Z") => ({
  threadId: ref.threadId,
  hostId: "local",
  deviceId,
  platform: "ios" as const,
  openedAt,
});

const snapshot = (sessions: ReadonlyArray<ReturnType<typeof session>>, options = float) =>
  applyDeviceSnapshot(
    ref.environmentId,
    {
      hosts: [],
      hostStatus: "ready",
      hostStatuses: {},
      devices: ["phone", "tablet"].map((id) => ({
        hostId: "local",
        id,
        platform: "ios" as const,
        name: id,
        version: "iOS 19",
        booted: true,
        physical: false,
      })),
      sessions,
      onboardingCompleted: true,
      agentAccessEnabled: true,
      hubBasePath: "/api/device-hub",
      revision: 0,
    } satisfies DeviceServiceState,
    options,
  );

const panels = () => useRightPanelStore.getState();
const panel = () => selectThreadRightPanelState(panels().byThreadKey, ref);
const tabs = () => panel().surfaces.map((surface) => surface.id);
const floatingSource = () =>
  usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(ref)]?.source;
const openPanel = (inPopout = false) => {
  panels().toggleVisibility(ref, inPopout);
  showFloatingDeviceInOpenedPanel(ref, inPopout);
  dockFloatingPreviewInPanel(ref);
};

beforeEach(() => {
  useThreadPopoutStore.setState({ popouts: [] });
  resetDeviceSessionBaselinesForTests();
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
  snapshot([]);
});

describe("a device an agent opens", () => {
  it("gets a tab in the closed panel, which opens on it and ends the float", () => {
    snapshot([session("phone")]);
    expect(panel().isOpen).toBe(false);
    expect(floatingSource()).toMatchObject({ deviceId: "phone" });

    openPanel();
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
    expect(floatingSource()).toBeUndefined();
  });

  it.each([
    { name: "closed", isOpen: false },
    { name: "open", isOpen: true },
  ])("joins the tabs of a panel that is $name without taking over", ({ isOpen }) => {
    panels().open(ref, "files");
    if (!isOpen) panels().close(ref);
    snapshot([session("phone")]);
    expect(panel()).toMatchObject({ isOpen, activeSurfaceId: "files" });
    expect(tabs()).toEqual(["files", PHONE]);
    if (!isOpen) openPanel();
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
    expect(floatingSource()).toMatchObject({ deviceId: "phone" });
  });

  it("shows on the open launcher instead of floating, and leaves another float alone", () => {
    panels().toggleVisibility(ref);
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    snapshot([session("phone")]);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
    expect(floatingSource()).toEqual(browserMiniPlayerSource("tab_a"));
  });

  it("only gets a tab when floating previews are off", () => {
    snapshot([session("phone")], noFloat);
    expect(panel().isOpen).toBe(false);
    expect(tabs()).toEqual([PHONE]);
    expect(floatingSource()).toBeUndefined();
  });

  it("gets no tab back after the user closed it, until the user asks for the device", () => {
    panels().open(ref, "files");
    snapshot([session("phone")]);
    panels().closeSurface(ref, PHONE);
    snapshot([session("phone"), session("tablet")]);
    snapshot([session("phone", "2026-01-02T00:00:00.000Z"), session("tablet")]);
    expect(tabs()).toEqual(["files", TABLET]);
    expect(floatingSource()).toMatchObject({ deviceId: "phone" });

    expect(openFloatingDeviceInPanel(ref)).toBe(true);
    expect(tabs()).toEqual(["files", TABLET, PHONE]);
    expect(panel().activeSurfaceId).toBe(PHONE);
    expect(floatingSource()).toBeUndefined();
    // Nothing floats any more, so the next request opens the picker.
    expect(openFloatingDeviceInPanel(ref)).toBe(false);
  });

  it("shows again when the user opens a panel whose only tab they had closed", () => {
    snapshot([session("phone")]);
    panels().closeSurface(ref, PHONE);
    openPanel();
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
    expect(floatingSource()).toBeUndefined();
  });
});

describe("when the device session ends", () => {
  it("closes the panel its automatic tab leaves empty, even after a reload", () => {
    snapshot([session("phone")]);
    openPanel();
    useRightPanelStore.setState(
      migratePersistedRightPanelState(
        JSON.parse(JSON.stringify({ byThreadKey: panels().byThreadKey })),
      ),
    );
    resetDeviceSessionBaselinesForTests();
    snapshot([session("phone")]);
    expect(tabs()).toEqual([PHONE]);

    snapshot([]);
    expect(tabs()).toEqual([]);
    expect(panel().isOpen).toBe(false);
    // The tab was not dismissed, so the next session gets one again.
    snapshot([session("phone")]);
    expect(tabs()).toEqual([PHONE]);
  });

  it("returns an active automatic tab to its neighbour", () => {
    panels().open(ref, "files");
    snapshot([session("phone")]);
    panels().activateSurface(ref, PHONE);
    snapshot([]);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
    expect(tabs()).toEqual(["files"]);
  });

  it("keeps the tab of a device the user opened", () => {
    snapshot([session("phone")]);
    expect(openFloatingDeviceInPanel(ref)).toBe(true);
    snapshot([]);
    expect(tabs()).toEqual([PHONE]);
  });
});

it("a pop-out that hides its side chat tab stays closed until the user opens it", () => {
  useThreadPopoutStore.setState({
    popouts: [{ key: scopedThreadKey(ref), threadRef: ref } as ThreadPopout],
  });
  const sideChat = ThreadId.make("side-chat");
  panels().openThread(ref, sideChat);
  snapshot([session("phone")]);
  expect(tabs()).toEqual([`thread:${sideChat}`]);

  openPanel(true);
  expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
  expect(floatingSource()).toBeUndefined();
});
