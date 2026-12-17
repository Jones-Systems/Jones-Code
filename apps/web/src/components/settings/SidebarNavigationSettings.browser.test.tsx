import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("toggles entries from the menu and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", { name: "Navigation entries: 4 of 4 on" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    // Jones sidebar destinations are offered next to the upstream pull requests and usage entries.
    for (const name of ["Pull requests", "Usage", "Prompts", "Requests"]) {
      await expect
        .element(page.getByRole("menuitemcheckbox", { name, exact: true }))
        .toHaveAttribute("aria-checked", "true");
    }
    // The Jones sidebar has no Issues or Conversation Library links, so the menu does not offer them.
    for (const name of ["Issues", "Conversation Library"]) {
      await expect
        .element(page.getByRole("menuitemcheckbox", { name, exact: true }))
        .not.toBeInTheDocument();
    }

    const promptsItem = page.getByRole("menuitemcheckbox", { name: "Prompts", exact: true });
    await userEvent.click(promptsItem);
    await expect.element(promptsItem).toHaveAttribute("aria-checked", "false");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).toEqual(["workQueue"]);

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 3 of 4 on" }))
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 4 of 4 on" }))
      .toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
  });
});
