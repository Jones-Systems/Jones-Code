import { describe, expect, it } from "vite-plus/test";

import {
  MIN_WINDOWED_DOCK_MAIN_WIDTH,
  MIN_WINDOWED_DOCK_WIDTH,
  PREFERRED_WINDOWED_DOCK_WIDTH,
  resolveWindowedDockWidth,
} from "./windowedDockLayout";

describe("resolveWindowedDockWidth", () => {
  it("gives the dock its preferred width when the window has room to spare", () => {
    expect(resolveWindowedDockWidth({ viewportWidth: 1512, sidebarWidth: 256 })).toBe(
      PREFERRED_WINDOWED_DOCK_WIDTH,
    );
  });

  it("opens at the smallest usable width and not a pixel earlier", () => {
    const sidebarWidth = 256;
    const threshold = sidebarWidth + MIN_WINDOWED_DOCK_MAIN_WIDTH + MIN_WINDOWED_DOCK_WIDTH;
    expect(resolveWindowedDockWidth({ viewportWidth: threshold, sidebarWidth })).toBe(
      MIN_WINDOWED_DOCK_WIDTH,
    );
    expect(resolveWindowedDockWidth({ viewportWidth: threshold - 1, sidebarWidth })).toBe(0);
  });

  it("leaves the chat column its minimum beside the dock", () => {
    for (const viewportWidth of [1256, 1300, 1400, 1500, 1920]) {
      const width = resolveWindowedDockWidth({ viewportWidth, sidebarWidth: 256 });
      expect(viewportWidth - 256 - width).toBeGreaterThanOrEqual(MIN_WINDOWED_DOCK_MAIN_WIDTH);
    }
  });

  it("stays closed in a window the dock cannot fit", () => {
    expect(resolveWindowedDockWidth({ viewportWidth: 1100, sidebarWidth: 256 })).toBe(0);
    expect(resolveWindowedDockWidth({ viewportWidth: 700, sidebarWidth: 0 })).toBe(0);
  });

  it("counts a collapsed sidebar as the room it frees", () => {
    expect(resolveWindowedDockWidth({ viewportWidth: 1100, sidebarWidth: 0 })).toBe(
      PREFERRED_WINDOWED_DOCK_WIDTH,
    );
  });

  it("ignores a measurement that is not a number", () => {
    expect(resolveWindowedDockWidth({ viewportWidth: Number.NaN, sidebarWidth: 256 })).toBe(0);
    expect(resolveWindowedDockWidth({ viewportWidth: 1512, sidebarWidth: Number.NaN })).toBe(0);
  });
});
