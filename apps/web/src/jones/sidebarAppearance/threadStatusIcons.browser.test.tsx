import type { ComponentProps } from "react";
import { expect, it } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { SidebarThreadRow } from "../../components/sidebar/SidebarThreadRow";
import { makeThreadFixture } from "../../test-fixtures";
import { restoreBoardAppearanceDefaults } from "./boardAppearanceRestore";
import { ThreadBoardAppearanceSettings } from "./ThreadBoardAppearanceSettings";
import { THREAD_BOARD_APPEARANCE_KEY } from "./threadBoardAppearance";
import "~/index.css";

const VISITED_AT = "2026-01-01T00:00:00.000Z";
const WOKE_AT = "2026-01-02T00:00:00.000Z";

function Row(
  props: Pick<ComponentProps<typeof SidebarThreadRow>, "variant" | "wokeAt" | "thread">,
) {
  const noop = () => undefined;
  return (
    <SidebarThreadRow
      {...props}
      variantAction="settle"
      settlementSupported
      snoozeSupported
      pinningSupported={false}
      multiplePullRequestsSupported={false}
      isPinned={false}
      dropVerb={null}
      dragOverPinned={false}
      sweepAction={null}
      snoozedUntil={null}
      isActive={false}
      isRouteThread={false}
      readOpensPullRequestsInRightPanel={() => false}
      jumpLabel={null}
      environmentLabel={null}
      environmentMachine="server"
      project={null}
      projectDisplayName={null}
      providerEntryByInstanceId={new Map()}
      timestampFormat="locale"
      onThreadClick={noop}
      onThreadActivate={noop}
      onStartRename={noop}
      onRenameTitleChange={noop}
      onCommitRename={noop}
      onCancelRename={noop}
      isRenaming={false}
      renamingTitle=""
      onContextMenu={noop}
      onSettle={noop}
      onActionSweepStart={noop}
      onUnsettle={noop}
      onSnooze={noop}
      onUnsnooze={noop}
      onUnpin={noop}
      onAcknowledgeWoke={noop}
    />
  );
}

function Fixture() {
  const woke = makeThreadFixture({ title: "Woke thread", lastVisitedAt: VISITED_AT });
  const input = makeThreadFixture({
    title: "Input thread",
    lastVisitedAt: VISITED_AT,
    hasPendingUserInput: true,
  });
  return (
    <>
      <span data-testid="amber" className="text-warning-foreground" />
      <span data-testid="blue" className="text-info-foreground" />
      <ul data-testid="woke-card">
        <Row variant="card" thread={woke} wokeAt={WOKE_AT} />
      </ul>
      <ul data-testid="woke-slim">
        <Row variant="slim" thread={woke} wokeAt={WOKE_AT} />
      </ul>
      <ul data-testid="input-card">
        <Row variant="card" thread={input} wokeAt={null} />
      </ul>
      <ThreadBoardAppearanceSettings />
    </>
  );
}

function appearanceStorage(value: string | null): Disposable {
  const previous = localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY);
  const write = (next: string | null) =>
    next === null
      ? localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY)
      : localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, next);
  write(value);
  return { [Symbol.dispose]: () => write(previous) };
}

function look(container: HTMLElement) {
  const find = (testId: string, selector = "") =>
    container.querySelector<HTMLElement>(`[data-testid="${testId}"] ${selector}`)!;
  const color = (element: Element) => getComputedStyle(element).color;
  const tones = {
    [color(container.querySelector('[data-testid="amber"]')!)]: "amber",
    [color(container.querySelector('[data-testid="blue"]')!)]: "blue",
  };
  const status = (testId: string, label: string) => {
    const text = [...find(testId).querySelectorAll("span")].find(
      (span) => span.textContent === label && span.querySelector(":scope > svg") !== null,
    )!;
    return { text, icon: text.querySelector("svg")! };
  };
  // Upstream's filled glyphs cut their mark out of a mask; Lucide's outlines have none.
  const shape = (icon: Element) => (icon.querySelector("mask") === null ? "outlined" : "filled");
  const card = status("woke-card", "Woke");
  const slim = status("woke-slim", "Woke");
  const input = status("input-card", "Input");
  const snooze = find("woke-card", '[aria-label="Woke from snooze"]');
  return {
    icons: [card.icon, slim.icon, input.icon, snooze.querySelector("svg")!].map(shape),
    wokeTones: [card.text, slim.text, snooze].map((element) => tones[color(element)]),
    sizes: [card.icon, slim.icon].map((icon) => icon.getBoundingClientRect().width),
  };
}

const OUTLINED = {
  icons: ["outlined", "outlined", "outlined", "outlined"],
  wokeTones: ["amber", "amber", "amber"],
  sizes: [16, 12],
};
const FILLED = {
  icons: ["filled", "filled", "filled", "filled"],
  wokeTones: ["blue", "blue", "blue"],
  sizes: [14, 14],
};

it("shows outlined status icons until Filled is chosen, and switches mounted rows at once", async () => {
  using _storage = appearanceStorage(null);
  await using screen = await render(<Fixture />);
  const choices = screen.getByRole("group", { name: "Status icons" });
  await expect
    .element(choices.getByRole("button", { name: "Outlined" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(look(screen.container)).toEqual(OUTLINED);

  await choices.getByRole("button", { name: "Filled" }).click();
  await expect.poll(() => look(screen.container)).toEqual(FILLED);
  expect(JSON.parse(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)!)).toEqual({
    statusIconStyle: "filled",
  });

  await act(() => restoreBoardAppearanceDefaults());
  await expect.poll(() => look(screen.container)).toEqual(OUTLINED);
});

it("starts in the saved style", async () => {
  using _storage = appearanceStorage(JSON.stringify({ statusIconStyle: "filled" }));
  await using screen = await render(<Fixture />);
  expect(look(screen.container)).toEqual(FILLED);
});

it("loads an appearance saved before the setting existed", async () => {
  using _storage = appearanceStorage(JSON.stringify({ countSize: 14, filterSpacing: "fixed" }));
  await using screen = await render(<Fixture />);
  expect(look(screen.container)).toEqual(OUTLINED);
  await expect
    .element(screen.getByRole("spinbutton", { name: "Failed and total count size" }))
    .toHaveValue(14);

  await screen
    .getByRole("group", { name: "Status icons" })
    .getByRole("button", { name: "Filled" })
    .click();
  expect(JSON.parse(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)!)).toEqual({
    countSize: 14,
    filterSpacing: "fixed",
    statusIconStyle: "filled",
  });
});
