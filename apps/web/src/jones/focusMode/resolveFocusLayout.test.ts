import { describe, expect, it } from "vite-plus/test";

import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import {
  CENTERED_FOCUS_MIN_VIEWPORT_WIDTH,
  clampFocusWidthPercent,
  FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT,
  FOCUS_MODE_WIDTH_PERCENT_DEFAULT,
  MIN_FOCUS_CHAT_WIDTH,
  MIN_FOCUS_GUTTER_WIDTH,
  MIN_FOCUS_VIEWPORT_WIDTH,
  resolveFocusArrangement,
  resolveFocusLayout,
  type FocusLayoutInput,
} from "./resolveFocusLayout";

const MIN_SIDEBAR = 208;
const SAVED_SIDEBAR = 256;

function layoutFor(viewportWidth: number, overrides: Partial<FocusLayoutInput> = {}) {
  return resolveFocusLayout({
    viewportWidth,
    widthPercent: 40,
    sidebarOpen: true,
    savedSidebarWidth: SAVED_SIDEBAR,
    minSidebarWidth: MIN_SIDEBAR,
    ...overrides,
  });
}

function tracks(layout: ReturnType<typeof layoutFor>) {
  return layout.leftGutterWidth + layout.coreWidth + layout.rightGutterWidth;
}

describe("resolveFocusLayout", () => {
  it.each([
    // viewport, core, left gutter, right gutter, sidebar, chat column
    { viewport: 1512, core: 605, left: 453, right: 454, sidebar: 245, chat: 360 },
    { viewport: 1728, core: 691, left: 518, right: 519, sidebar: 256, chat: 435 },
    { viewport: 1920, core: 768, left: 576, right: 576, sidebar: 256, chat: 512 },
    { viewport: 2560, core: 1024, left: 768, right: 768, sidebar: 256, chat: 768 },
    { viewport: 3440, core: 1376, left: 1032, right: 1032, sidebar: 256, chat: 1120 },
  ])(
    "centers a 40% core at $viewport px with exact tracks",
    ({ viewport, core, left, right, sidebar, chat }) => {
      const layout = layoutFor(viewport);
      expect(layout).toMatchObject({
        active: true,
        viewportWidth: viewport,
        coreWidth: core,
        leftGutterWidth: left,
        rightGutterWidth: right,
        effectiveSidebarWidth: sidebar,
      });
      expect(tracks(layout)).toBe(viewport);
      expect(layout.coreWidth - layout.effectiveSidebarWidth).toBe(chat);
    },
  );

  it("gives the odd pixel to the right gutter", () => {
    for (const viewport of [1512, 1515]) {
      const layout = layoutFor(viewport);
      expect(layout.rightGutterWidth - layout.leftGutterWidth).toBe(1);
      expect(tracks(layout)).toBe(viewport);
    }
    // An even split has no odd pixel to give.
    expect(layoutFor(1920).rightGutterWidth).toBe(layoutFor(1920).leftGutterWidth);
  });

  it.each([1199, 1100, 980, 800, 320])(
    "falls back to the full width below 1200px (%i)",
    (width) => {
      const layout = layoutFor(width);
      expect(layout).toMatchObject({
        active: false,
        leftGutterWidth: 0,
        coreWidth: width,
        rightGutterWidth: 0,
      });
      // The saved sidebar width is reported untouched: nothing is capped without Focus Mode.
      expect(layout.effectiveSidebarWidth).toBe(SAVED_SIDEBAR);
    },
  );

  it("is inactive for a viewport that is not a finite number", () => {
    expect(layoutFor(Number.NaN).active).toBe(false);
    expect(layoutFor(Number.POSITIVE_INFINITY).active).toBe(false);
  });

  it("caps the sidebar inside the core without touching the saved width", () => {
    const input: FocusLayoutInput = {
      viewportWidth: 1512,
      widthPercent: 40,
      sidebarOpen: true,
      savedSidebarWidth: 600,
      minSidebarWidth: MIN_SIDEBAR,
    };
    const layout = resolveFocusLayout(input);
    expect(layout.effectiveSidebarWidth).toBe(layout.coreWidth - MIN_FOCUS_CHAT_WIDTH);
    expect(input.savedSidebarWidth).toBe(600);
    // The windowed fallback shows the same saved width in full.
    expect(resolveFocusLayout({ ...input, viewportWidth: 1100 }).effectiveSidebarWidth).toBe(600);
  });

  it("keeps a stored sidebar wider than the core's room at the chat minimum on a large display", () => {
    const layout = layoutFor(1920, { savedSidebarWidth: 900 });
    expect(layout.effectiveSidebarWidth).toBe(768 - MIN_FOCUS_CHAT_WIDTH);
    expect(layout.coreWidth - layout.effectiveSidebarWidth).toBe(MIN_FOCUS_CHAT_WIDTH);
  });

  it("never shrinks the sidebar below its own minimum", () => {
    const layout = layoutFor(1512, { savedSidebarWidth: 100 });
    expect(layout.effectiveSidebarWidth).toBe(MIN_SIDEBAR);
  });

  it("takes no sidebar width, and leaves the chat the whole core, while the sidebar is closed", () => {
    const layout = layoutFor(1512, { sidebarOpen: false });
    expect(layout.active).toBe(true);
    expect(layout.effectiveSidebarWidth).toBe(0);
    expect(layout.coreWidth).toBe(605);
  });

  it("widens the core minimally for a large sidebar minimum while gutters stay wide enough", () => {
    const layout = layoutFor(1512, { minSidebarWidth: 400 });
    expect(layout.active).toBe(true);
    expect(layout.coreWidth).toBe(400 + MIN_FOCUS_CHAT_WIDTH);
    expect(layout.effectiveSidebarWidth).toBe(400);
    expect(layout.coreWidth - layout.effectiveSidebarWidth).toBe(MIN_FOCUS_CHAT_WIDTH);
    expect(layout.leftGutterWidth).toBeGreaterThanOrEqual(MIN_FOCUS_GUTTER_WIDTH);
    expect(tracks(layout)).toBe(1512);
  });

  it("falls back when a large sidebar minimum cannot fit between the gutters", () => {
    const layout = layoutFor(1512, { minSidebarWidth: 600 });
    expect(layout.active).toBe(false);
    expect(layout.coreWidth).toBe(1512);
  });

  it("does not reserve sidebar room for the core while the sidebar is closed", () => {
    expect(layoutFor(1512, { minSidebarWidth: 600, sidebarOpen: false }).active).toBe(true);
  });

  it("fits the narrowest window only when the sidebar is closed or small", () => {
    expect(layoutFor(MIN_FOCUS_VIEWPORT_WIDTH, { sidebarOpen: false })).toMatchObject({
      active: true,
      leftGutterWidth: 360,
      coreWidth: 480,
      rightGutterWidth: 360,
    });
    // 208 + 360 + two 320px gutters is 1208px, so an open sidebar needs a little more.
    expect(layoutFor(MIN_FOCUS_VIEWPORT_WIDTH).active).toBe(false);
    expect(layoutFor(1208)).toMatchObject({ active: true, coreWidth: 568, leftGutterWidth: 320 });
  });

  it("limits a wide request so each gutter stays usable", () => {
    expect(layoutFor(1920, { widthPercent: 70 })).toMatchObject({
      coreWidth: 1280,
      leftGutterWidth: 320,
      rightGutterWidth: 320,
    });
    expect(layoutFor(2560, { widthPercent: 70 })).toMatchObject({
      coreWidth: 1792,
      leftGutterWidth: 384,
      rightGutterWidth: 384,
    });
  });

  it("clamps the requested percentage to 35-70", () => {
    expect(clampFocusWidthPercent(10)).toBe(35);
    expect(clampFocusWidthPercent(999)).toBe(70);
    expect(clampFocusWidthPercent(52.4)).toBe(52);
    expect(clampFocusWidthPercent(Number.NaN)).toBe(FOCUS_MODE_WIDTH_PERCENT_DEFAULT);
    expect(layoutFor(2560, { widthPercent: 0 }).coreWidth).toBe(896);
  });

  it("keeps every track exact and every floor for any viewport, percentage and sidebar state", () => {
    for (let viewport = 1000; viewport <= 4000; viewport += 13) {
      for (let percent = 35; percent <= 70; percent += 5) {
        for (const sidebarOpen of [true, false]) {
          for (const saved of [SAVED_SIDEBAR, 640]) {
            const layout = layoutFor(viewport, {
              widthPercent: percent,
              sidebarOpen,
              savedSidebarWidth: saved,
            });
            expect(tracks(layout)).toBe(viewport);
            if (!layout.active) continue;
            expect(layout.leftGutterWidth).toBeGreaterThanOrEqual(MIN_FOCUS_GUTTER_WIDTH);
            expect(layout.rightGutterWidth).toBeGreaterThanOrEqual(MIN_FOCUS_GUTTER_WIDTH);
            expect(layout.rightGutterWidth - layout.leftGutterWidth).toBeLessThanOrEqual(1);
            expect(layout.rightGutterWidth).toBeGreaterThanOrEqual(layout.leftGutterWidth);
            expect(layout.coreWidth - layout.effectiveSidebarWidth).toBeGreaterThanOrEqual(
              MIN_FOCUS_CHAT_WIDTH,
            );
          }
        }
      }
    }
  });

  it("leaves the right panel inline: Focus Mode is never narrower than the sheet breakpoint", () => {
    const sheetBreakpoint = Number(
      /max-width:\s*(\d+)px/.exec(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY)?.[1],
    );
    expect(Number.isFinite(sheetBreakpoint)).toBe(true);
    expect(MIN_FOCUS_VIEWPORT_WIDTH).toBeGreaterThan(sheetBreakpoint);
  });

  describe("left-aligned single-gutter arrangement", () => {
    it.each([
      // viewport, core (55%), right gutter (45%), sidebar, chat column
      { viewport: 1200, core: 660, right: 540, sidebar: 256, chat: 404 },
      { viewport: 1440, core: 792, right: 648, sidebar: 256, chat: 536 },
      { viewport: 1512, core: 832, right: 680, sidebar: 256, chat: 576 },
      { viewport: 1728, core: 950, right: 778, sidebar: 256, chat: 694 },
      { viewport: 1800, core: 990, right: 810, sidebar: 256, chat: 734 },
    ])(
      "left-aligns a 55% core with one right gutter at $viewport px",
      ({ viewport, core, right, sidebar, chat }) => {
        const layout = layoutFor(viewport, {
          arrangement: "left-aligned",
          widthPercent: FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT,
        });
        expect(layout).toMatchObject({
          active: true,
          arrangement: "left-aligned",
          viewportWidth: viewport,
          leftGutterWidth: 0,
          coreWidth: core,
          rightGutterWidth: right,
          effectiveSidebarWidth: sidebar,
        });
        expect(tracks(layout)).toBe(viewport);
        expect(layout.coreWidth - layout.effectiveSidebarWidth).toBe(chat);
      },
    );

    it("caps wide requests so the single right gutter stays usable", () => {
      const layout = layoutFor(1200, {
        arrangement: "left-aligned",
        widthPercent: 70,
      });
      expect(layout).toMatchObject({
        active: true,
        leftGutterWidth: 0,
        coreWidth: 840,
        rightGutterWidth: 360,
      });
      expect(layout.rightGutterWidth).toBeGreaterThanOrEqual(MIN_FOCUS_GUTTER_WIDTH);
    });

    it("fits a wider minimum sidebar than centered mode because only one gutter is reserved", () => {
      // At 1200px, centered mode fails with an open 208px sidebar (208+360+640 > 1200),
      // while left-aligned mode comfortably fits (208+360+320 = 888 <= 1200).
      expect(layoutFor(MIN_FOCUS_VIEWPORT_WIDTH).active).toBe(false);
      expect(
        layoutFor(MIN_FOCUS_VIEWPORT_WIDTH, {
          arrangement: "left-aligned",
          widthPercent: FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT,
        }),
      ).toMatchObject({
        active: true,
        leftGutterWidth: 0,
        coreWidth: 660,
        rightGutterWidth: 540,
      });
    });

    it("keeps every track exact and every floor across viewports, percentages, and sidebar states", () => {
      for (let viewport = 1000; viewport <= 3440; viewport += 19) {
        for (let percent = 35; percent <= 70; percent += 5) {
          for (const sidebarOpen of [true, false]) {
            for (const saved of [SAVED_SIDEBAR, 640]) {
              const layout = layoutFor(viewport, {
                arrangement: "left-aligned",
                widthPercent: percent,
                sidebarOpen,
                savedSidebarWidth: saved,
              });
              expect(tracks(layout)).toBe(viewport);
              expect(layout.leftGutterWidth).toBe(0);
              if (!layout.active) continue;
              expect(layout.rightGutterWidth).toBeGreaterThanOrEqual(MIN_FOCUS_GUTTER_WIDTH);
              expect(layout.coreWidth - layout.effectiveSidebarWidth).toBeGreaterThanOrEqual(
                MIN_FOCUS_CHAT_WIDTH,
              );
            }
          }
        }
      }
    });
  });
});

describe("resolveFocusArrangement", () => {
  it("picks left-aligned on built-in laptop displays even at high scaled resolutions", () => {
    expect(
      resolveFocusArrangement({ preference: "auto", viewportWidth: 2056, isLaptopDisplay: true }),
    ).toBe("left-aligned");
    expect(
      resolveFocusArrangement({ preference: "auto", viewportWidth: 1512, isLaptopDisplay: true }),
    ).toBe("left-aligned");
  });

  it("uses viewport width in auto mode when no laptop display is reported", () => {
    expect(
      resolveFocusArrangement({ preference: "auto", viewportWidth: 1512, isLaptopDisplay: false }),
    ).toBe("left-aligned");
    expect(
      resolveFocusArrangement({ preference: "auto", viewportWidth: 1728, isLaptopDisplay: false }),
    ).toBe("left-aligned");
    expect(
      resolveFocusArrangement({
        preference: "auto",
        viewportWidth: CENTERED_FOCUS_MIN_VIEWPORT_WIDTH - 1,
        isLaptopDisplay: false,
      }),
    ).toBe("left-aligned");
    expect(
      resolveFocusArrangement({
        preference: "auto",
        viewportWidth: CENTERED_FOCUS_MIN_VIEWPORT_WIDTH,
        isLaptopDisplay: false,
      }),
    ).toBe("centered");
    expect(
      resolveFocusArrangement({ preference: "auto", viewportWidth: 3440, isLaptopDisplay: false }),
    ).toBe("centered");
  });

  it("honors explicit centered or left-aligned overrides regardless of display", () => {
    expect(
      resolveFocusArrangement({
        preference: "centered",
        viewportWidth: 1512,
        isLaptopDisplay: true,
      }),
    ).toBe("centered");
    expect(
      resolveFocusArrangement({
        preference: "left-aligned",
        viewportWidth: 3440,
        isLaptopDisplay: false,
      }),
    ).toBe("left-aligned");
  });
});
