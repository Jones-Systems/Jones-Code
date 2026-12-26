import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { BrowserSessionBar } from "./BrowserSessionBar";

const control = { controller: "agent", canOperate: true, generation: 1, dialog: null } as const;
const defaults = {
  host: "Mac mini",
  machine: "mac-mini",
  profile: "Work",
  engine: "Google Chrome 159",
  profiles: [{ id: "home", name: "Home" }],
  onOpenProfile: () => {},
  privateSignIn: false,
  stream: "fresh",
  control,
  tunnelHost: null,
  onAction: () => {},
} as const;

it.each([360, 540, 900])("keeps the host, profile and action visible at %i", async (width) => {
  const [previousWidth, previousHeight] = [window.innerWidth, window.innerHeight] as const;
  await page.viewport(width, 620);
  await using _restore = {
    [Symbol.asyncDispose]: () => page.viewport(previousWidth, previousHeight),
  };
  const container = document.createElement("div");
  container.style.width = width + "px";
  const action = vi.fn();
  await using screen = await render(<BrowserSessionBar {...defaults} onAction={action} />, {
    container,
  });
  await document.fonts.ready;
  const bar = container.querySelector("[data-browser-session]")!;
  const identity = screen.getByRole("button", { name: "Mac mini · Google Chrome 159 · Work" });
  const take = screen.getByRole("button", { name: "Take control" });
  await expect.element(identity).toBeVisible();
  await expect.element(screen.getByText("Work", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Mac mini", { exact: true })).toBeVisible();
  const frame = bar.getBoundingClientRect();
  const left = identity.element().getBoundingClientRect();
  const right = take.element().getBoundingClientRect();
  expect(bar.scrollWidth).toBeLessThanOrEqual(width);
  expect(left.left).toBeGreaterThan(frame.left);
  expect(left.right).toBeLessThan(right.left);
  expect(right.right).toBeLessThan(frame.right);
  expect(Math.abs(left.top + left.height / 2 - right.top - right.height / 2)).toBeLessThan(1);
  if (width >= 540) expect(frame.height).toBeLessThanOrEqual(32);
  await userEvent.click(take);
  expect(action).toHaveBeenCalledWith("takeControl");
  await screen.rerender(
    <BrowserSessionBar
      {...defaults}
      profile={"International".repeat(4)}
      host={"Headquarters".repeat(4)}
      privateSignIn
    />,
  );
  expect(bar.scrollWidth).toBeLessThanOrEqual(width);
  await expect.element(screen.getByRole("button", { name: "End private sign-in" })).toBeVisible();
});

it("explains sign-in scope and opens the same page in a chosen profile", async () => {
  const open = vi.fn();
  const fit = vi.fn();
  await using screen = await render(
    <BrowserSessionBar
      {...defaults}
      control={{ ...control, controller: "you" }}
      fit={{ checked: false, change: fit }}
      onOpenProfile={open}
    />,
  );
  const identity = screen.getByRole("button", { name: /Mac mini/ });
  await userEvent.click(identity);
  await expect
    .element(
      page.getByText("Sign-ins stay on Mac mini in this profile, separate from your own Chrome."),
    )
    .toBeVisible();
  await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Fit page to panel" }));
  expect(fit.mock.calls[0]?.[0]).toBe(true);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(identity);
  await userEvent.hover(page.getByRole("menuitem", { name: "Open this page in another profile" }));
  await expect.element(page.getByText("New tab on Mac mini")).toBeVisible();
  await userEvent.click(page.getByRole("menuitem", { name: "Home" }));
  expect(open).toHaveBeenCalledWith("home");
});

it("prevents a copy of a private page and keeps the typing guard mounted during reconnect", async () => {
  const open = vi.fn();
  const action = vi.fn();
  await using screen = await render(
    <BrowserSessionBar
      {...defaults}
      privateSignIn
      stream="stale"
      move={{ label: "Open on this computer", open }}
      onAction={action}
    />,
  );
  expect(screen.container.querySelector("[data-private-sign-in]")).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(action).toHaveBeenCalledWith("reconnect");
  await userEvent.click(screen.getByRole("button", { name: /Mac mini/ }));
  await expect
    .element(page.getByRole("menuitem", { name: "Open on this computer" }))
    .toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("menuitem", { name: "Open this page in another profile" }))
    .toHaveAttribute("aria-disabled", "true");
});

it("explains a disabled takeover when another viewer holds the page", async () => {
  const action = vi.fn();
  await using screen = await render(
    <BrowserSessionBar
      {...defaults}
      control={{ ...control, controller: "another-viewer" }}
      onAction={action}
    />,
  );
  const take = screen.getByRole("button", { name: "Take control" });
  await expect.element(take).toHaveAttribute("aria-disabled", "true");
  (take.element() as HTMLButtonElement).click();
  expect(action).not.toHaveBeenCalled();
});
