import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ThreadBoardAppearanceSettings } from "./ThreadBoardAppearanceSettings";
import { THREAD_BOARD_APPEARANCE_KEY, ThreadBoardAppearanceSchema } from "./threadBoardAppearance";
import { useSidebarAppearanceHost } from "./useSidebarAppearanceHost";
import "~/index.css";

function Fixture() {
  const sidebar = useSidebarAppearanceHost();
  return (
    <>
      <div {...sidebar.scopeProps} data-testid="live-sidebar" />
      <ThreadBoardAppearanceSettings />
    </>
  );
}

it("previews separately saved board controls, rejects out-of-range values, and resets after reload", async () => {
  const previous = localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY);
  localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
  try {
    await using initial = await render(<Fixture />);
    const size = initial.getByRole("spinbutton", { name: "Failed and total count size" });
    await size.fill("99");
    await userEvent.keyboard("{Tab}");
    await expect.element(size).toHaveValue(10);
    expect(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)).toBeNull();

    await size.fill("14");
    await userEvent.keyboard("{Enter}");
    await initial.getByRole("button", { name: "Keep filter spacing fixed" }).click();
    await initial
      .getByRole("textbox", { name: "Unassigned background", exact: true })
      .fill("#263e61");
    await userEvent.keyboard("{Tab}");
    const tint = initial.getByRole("slider", { name: "Workstream tint opacity" });
    await tint.click();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}");

    const scope = initial.getByTestId("live-sidebar").element() as HTMLElement;
    expect(scope.style.getPropertyValue("--jones-board-count-size")).toBe("14px");
    expect(scope.style.getPropertyValue("--jones-board-unassigned-background")).toBe("#263e61");
    expect(scope.style.getPropertyValue("--jones-board-tint-opacity")).toBe("2%");
    expect(scope.dataset.jonesBoardFilterSpacing).toBe("fixed");
    const preview = initial.getByRole("group", { name: "Thread board preview" }).element();
    expect(getComputedStyle(preview.querySelector("[data-personal-group-count]")!).fontSize).toBe(
      "14px",
    );

    await initial.unmount();
    await using reopened = await render(<Fixture />);
    await expect
      .element(reopened.getByRole("spinbutton", { name: "Failed and total count size" }))
      .toHaveValue(14);
    await expect
      .element(reopened.getByRole("button", { name: "Keep filter spacing fixed" }))
      .toHaveAttribute("aria-pressed", "true");
    await reopened.getByRole("button", { name: "Reset board settings" }).click();
    expect(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)).toBeNull();
    await expect
      .element(reopened.getByRole("spinbutton", { name: "Failed and total count size" }))
      .toHaveValue(10);
  } finally {
    if (previous === null) localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
    else localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, previous);
  }
});

it("configures workstream header icon size, fit, alignment, and 2-line wrapped styling", async () => {
  const previous = localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY);
  localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
  try {
    await using screen = await render(<Fixture />);
    const scope = screen.getByTestId("live-sidebar").element() as HTMLElement;
    expect(scope.dataset.jonesBoardHeaderIconFit).toBe("tight");
    expect(scope.dataset.jonesBoardHeaderIconAlign).toBe("center");
    expect(scope.dataset.jonesBoardHeaderTitleLines).toBe("1");

    const preview = screen.getByRole("group", { name: "Thread board preview" }).element();
    const icons = preview.querySelectorAll<HTMLElement>("[data-personal-group-icon]");
    expect(icons).toHaveLength(2);
    expect(getComputedStyle(icons[0]!).width).toBe("26px");

    await screen
      .getByRole("group", { name: "Workstream icon fit" })
      .getByRole("button", { name: "Flush tile" })
      .click();
    await screen
      .getByRole("group", { name: "Workstream icon alignment" })
      .getByRole("button", { name: "Top" })
      .click();
    await screen
      .getByRole("group", { name: "Workstream title wrapping" })
      .getByRole("button", { name: "2 lines" })
      .click();

    const iconSize = screen.getByRole("slider", { name: "Workstream icon size" });
    await iconSize.click();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}");

    const wrappedSize = screen.getByRole("slider", { name: "Wrapped title size" });
    await wrappedSize.click();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}");

    const wrappedPadding = screen.getByRole("slider", { name: "Wrapped vertical padding" });
    await wrappedPadding.click();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}{ArrowRight}");

    expect(scope.dataset.jonesBoardHeaderIconFit).toBe("flush");
    expect(scope.dataset.jonesBoardHeaderIconAlign).toBe("top");
    expect(scope.dataset.jonesBoardHeaderTitleLines).toBe("2");
    expect(scope.style.getPropertyValue("--jones-board-header-icon-size")).toBe("18px");
    expect(scope.style.getPropertyValue("--jones-board-header-wrapped-title-size")).toBe("12px");
    expect(scope.style.getPropertyValue("--jones-board-header-wrapped-padding")).toBe("3px");
    expect(getComputedStyle(icons[0]!).width).toBe("18px");

    await screen.unmount();
    await using reopened = await render(<Fixture />);
    const reopenedScope = reopened.getByTestId("live-sidebar").element() as HTMLElement;
    expect(reopenedScope.dataset.jonesBoardHeaderIconFit).toBe("flush");
    expect(reopenedScope.dataset.jonesBoardHeaderTitleLines).toBe("2");
    expect(reopenedScope.style.getPropertyValue("--jones-board-header-wrapped-title-size")).toBe(
      "12px",
    );
  } finally {
    if (previous === null) localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
    else localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, previous);
  }
});

it("exposes full-range 0.5-increment status pill sliders, P1/P2 pinned style, and updates both preview pills live", async () => {
  const previous = localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY);
  localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
  try {
    const decode = Schema.decodeUnknownSync(ThreadBoardAppearanceSchema);
    expect(
      decode({
        statusPillHeight: 0,
        statusPillFontSize: 26,
        statusPillDotSize: 0.5,
        statusPillDotGap: 12,
        statusPillItemPadding: 14,
        statusPillItemGap: 0,
        statusPillBgOpacity: 36,
        statusPillPinnedStyle: "counts",
      }),
    ).toMatchObject({
      statusPillHeight: 0,
      statusPillFontSize: 26,
      statusPillDotSize: 0.5,
      statusPillBgOpacity: 36,
      statusPillPinnedStyle: "counts",
    });
    expect(() => decode({ statusPillHeight: 36.5 })).toThrow();
    expect(() => decode({ statusPillFontSize: 26.5 })).toThrow();
    expect(() => decode({ statusPillDotSize: 0.25 })).toThrow();
    expect(() => decode({ statusPillBgOpacity: -0.5 })).toThrow();

    await using screen = await render(<Fixture />);
    const scope = screen.getByTestId("live-sidebar").element() as HTMLElement;
    const preview = screen.getByRole("group", { name: "Thread board preview" }).element();
    const topPill = () =>
      preview.querySelector<HTMLElement>(
        '[data-jones-board-preview-pills] button[data-status-pill="option-c"]',
      )!;
    const wsPill = () =>
      preview.querySelector<HTMLElement>(
        "[data-jones-board-preview-pills] [data-personal-status-pill]",
      )!;

    const sliderSpecs = [
      ["Pill height", "0", "36", "0.5"],
      ["Number font size", "0", "26", "0.5"],
      ["Dot diameter", "0", "14", "0.5"],
      ["Dot ↔ number gap", "0", "12", "0.5"],
      ["Item padding", "0", "14", "0.5"],
      ["Gap between items", "0", "12", "0.5"],
      ["Frosted pill opacity", "0", "36", "0.5"],
    ] as const;

    for (const [name, min, max, step] of sliderSpecs) {
      const slider = screen.getByRole("slider", { name }).element() as HTMLInputElement;
      expect(slider.min).toBe(min);
      expect(slider.max).toBe(max);
      expect(slider.step).toBe(step);
    }

    // Slide height to 0.5px using Home + ArrowRight and verify 0.5 increment + live update on both pills.
    const heightSlider = screen.getByRole("slider", { name: "Pill height" });
    await heightSlider.click();
    await userEvent.keyboard("{Home}{ArrowRight}");
    expect(scope.style.getPropertyValue("--jones-board-status-pill-height")).toBe("0.5px");
    expect(topPill().style.height).toBe("0.5px");
    expect(wsPill().style.height).toBe("0.5px");

    // Slide dot diameter all the way to 0 and verify dot elements are omitted cleanly.
    const dotSlider = screen.getByRole("slider", { name: "Dot diameter" });
    await dotSlider.click();
    await userEvent.keyboard("{Home}");
    expect(scope.style.getPropertyValue("--jones-board-status-pill-dot-size")).toBe("0px");
    expect(topPill().querySelectorAll("[data-status-pill-dot]")).toHaveLength(0);
    expect(wsPill().querySelectorAll("[data-status-pill-dot]")).toHaveLength(0);

    // Apply L preset (24px) then switch preview to Recent, then Pinned, and toggle P1 <-> P2.
    await screen
      .getByRole("group", { name: "Status pill size presets" })
      .getByRole("button", { name: "L · 24px" })
      .click();
    expect(topPill().getBoundingClientRect().height).toBe(24);
    expect(wsPill().getBoundingClientRect().height).toBe(24);
    expect(topPill().querySelectorAll("[data-status-pill-dot]")).toHaveLength(3);

    await screen
      .getByRole("group", { name: "Preview filter state" })
      .getByRole("button", { name: "3× Recent" })
      .click();
    expect(topPill().querySelector("[data-status-pill-recent-badge]")).not.toBeNull();
    await screen
      .getByRole("group", { name: "Preview filter state" })
      .getByRole("button", { name: "Pinned", exact: true })
      .click();
    expect(topPill().querySelector("[data-status-pill-pinned-badge]")).not.toBeNull();
    expect(wsPill().querySelector("[data-status-pill-pinned-badge]")).not.toBeNull();

    await screen
      .getByRole("group", { name: "Pinned filter style" })
      .getByRole("button", { name: "Pin + live counts (P2)" })
      .click();
    expect(scope.dataset.jonesBoardStatusPillPinnedStyle).toBe("counts");
    expect(topPill().querySelector("[data-status-pill-pinned-prefix]")).not.toBeNull();
    expect(wsPill().querySelector("[data-status-pill-pinned-prefix]")).not.toBeNull();
    expect(topPill().textContent).toBe("12815943");
    expect(wsPill().textContent).toBe("9942");

    // Persist across remount.
    await screen.unmount();
    await using reopened = await render(<Fixture />);
    const reopenedScope = reopened.getByTestId("live-sidebar").element() as HTMLElement;
    expect(reopenedScope.dataset.jonesBoardStatusPillPinnedStyle).toBe("counts");
    expect(reopenedScope.style.getPropertyValue("--jones-board-status-pill-height")).toBe("24px");

    await reopened.getByRole("button", { name: "Reset status filter pills" }).click();
    expect(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)).toBeNull();
  } finally {
    if (previous === null) localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
    else localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, previous);
  }
});

it("toggles the Workstream from its color bar and persists the opt-out", async () => {
  const previous = localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY);
  localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
  try {
    await using initial = await render(<Fixture />);
    const card = initial.getByText("Assess CI performance", { exact: true });
    const rail = initial.getByRole("button", {
      name: "Toggle CI & Test Efficiency from the color bar",
    });
    await expect.element(card).toBeVisible();
    await rail.click();
    await expect.element(card).not.toBeInTheDocument();
    await expect.element(rail).toHaveAttribute("aria-expanded", "false");
    await rail.click();
    await expect.element(card).toBeVisible();
    await initial
      .getByRole("button", { name: "Click the Workstream color bar to collapse or expand" })
      .click();
    await expect.element(rail).not.toBeInTheDocument();

    await initial.unmount();
    await using reopened = await render(<Fixture />);
    await expect
      .element(
        reopened.getByRole("button", {
          name: "Click the Workstream color bar to collapse or expand",
        }),
      )
      .toHaveAttribute("aria-pressed", "false");
    await expect
      .element(
        reopened.getByRole("button", { name: "Toggle CI & Test Efficiency from the color bar" }),
      )
      .not.toBeInTheDocument();
  } finally {
    if (previous === null) localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
    else localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, previous);
  }
});
