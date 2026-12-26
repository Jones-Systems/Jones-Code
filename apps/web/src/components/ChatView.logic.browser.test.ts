import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { shouldRefocusComposerOnWindowFocus } from "./ChatView.logic";
import { surfaceShortcutActionForKey } from "./RightPanelTabs";

it("keeps keyboard focus on a sidebar row on window return, but not a clicked row", async () => {
  const list = document.createElement("ul");
  const row = (name: string) => {
    const element = document.createElement("div");
    element.setAttribute("role", "button");
    element.tabIndex = 0;
    element.dataset.sidebarRow = name;
    element.textContent = name;
    list.append(element);
    return element;
  };
  const clicked = row("Clicked thread");
  const tabbed = row("Tabbed thread");
  document.body.append(list);
  using _list = { [Symbol.dispose]: () => list.remove() };

  await userEvent.click(clicked);
  expect(document.activeElement).toBe(clicked);
  expect(shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection())).toBe(
    true,
  );

  await userEvent.tab();
  expect(document.activeElement).toBe(tabbed);
  expect(shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection())).toBe(
    false,
  );
});
it("keeps focus on the trigger while its popup opens on window return", () => {
  const trigger = document.createElement("button");
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-expanded", "true");
  expect(shouldRefocusComposerOnWindowFocus(trigger, null)).toBe(false);

  trigger.setAttribute("aria-expanded", "false");
  expect(shouldRefocusComposerOnWindowFocus(trigger, null)).toBe(true);
});

it("keeps the composer unfocused while a private sign-in is visible", () => {
  const bar = document.createElement("div");
  bar.dataset.privateSignIn = "";
  document.body.append(bar);
  using _bar = { [Symbol.dispose]: () => bar.remove() };

  expect(shouldRefocusComposerOnWindowFocus(document.body, null)).toBe(false);
  const terminal = { shortcut: "T", available: true };
  const key = new KeyboardEvent("keydown", { key: "t" });
  expect(surfaceShortcutActionForKey([terminal], key, document)).toBe(null);
  bar.hidden = true;
  expect(shouldRefocusComposerOnWindowFocus(document.body, null)).toBe(true);
  expect(surfaceShortcutActionForKey([terminal], key, document)).toBe(terminal);
});
