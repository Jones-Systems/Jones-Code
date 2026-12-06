import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
// Sidebar chrome positions its width probe with these utilities; unstyled, it covers the composer.
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { readDelegatedUnderParent, readThreadShells } from "~/state/entities";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { fakeTimers, render, act } from "../../test/render";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useRightPanelStore } from "~/rightPanelStore";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
    { key: "ctrl+e", command: "thread.next", when: "!terminalFocus" },
    { key: "ctrl+q", command: "thread.previous", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

it("leaves thread shortcuts and their hints to the preview when their rules exclude it", async () => {
  const [first, second] = [threadWithHistory("thread-a", 1), threadWithHistory("thread-b", 1)];
  using _environment = installFakeEnvironment([first, second]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Thread ${second.id}`).first()).toBeVisible();

  const previewChrome = document.createElement("div");
  previewChrome.dataset.previewPanelMode = "browser";
  // Appended to the body it lands under the sidebar's footer, which would take the click.
  previewChrome.style.cssText = "position: fixed; top: 0; right: 0; z-index: 2147483647;";
  previewChrome.innerHTML = '<button type="button">Reload</button>';
  document.body.append(previewChrome);
  using _chrome = { [Symbol.dispose]: () => previewChrome.remove() };

  const press = () => userEvent.keyboard("{Control>}{Shift>}]{/Shift}{/Control}");
  const jumpHint = () => document.querySelector("[data-jump-hint]");
  const whileHoldingControl = async (assertJumpHints: () => void) => {
    using _timers = fakeTimers();
    await userEvent.keyboard("{Control>}");
    try {
      await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
      await vi.waitFor(assertJumpHints);
    } finally {
      await userEvent.keyboard("{/Control}");
    }
  };
  const firstPath = `/${ENVIRONMENT_ID}/${first.id}`;

  await userEvent.click(page.getByRole("button", { name: "Reload" }));
  await press();
  expect(router.history.location.pathname).toBe(firstPath);
  await whileHoldingControl(() => expect(jumpHint()).toBeNull());

  const firstRef = scopeThreadRef(ENVIRONMENT_ID, first.id);
  await act(() => useRightPanelStore.getState().openBrowser(firstRef, null));
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  await press();
  expect(router.history.location.pathname).toBe(firstPath);

  await act(() => useRightPanelStore.getState().close(firstRef));
  await press();
  await vi.waitFor(() =>
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`),
  );
  await whileHoldingControl(() => expect(jumpHint()).not.toBeNull());
});

it("keeps custom thread shortcuts working after the composer takes focus", async () => {
  const first = threadWithHistory("thread-a", 1);
  const second = threadWithHistory("thread-b", 1);
  const third = threadWithHistory("thread-c", 1);
  const threads = [first, second, third];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path(first.id)] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));
  console.log(
    "SHORTCUT-DIAGNOSTIC-AFTER-FIRST",
    JSON.stringify({
      rows: [...document.querySelectorAll("[data-sidebar-row]")].map(
        (row) =>
          `${row.getAttribute("data-sidebar-row")}${row.getAttribute("aria-current") ? "*" : ""}`,
      ),
      shells: readThreadShells().map(
        (shell) =>
          `${shell.id}:${shell.settledOverride ?? "-"}:${shell.pinnedAt == null ? "-" : "pinned"}:${shell.archivedAt == null ? "-" : "archived"}:${shell.snoozedUntil == null ? "-" : "snoozed"}`,
      ),
      delegated: [...readDelegatedUnderParent()],
      storage: Object.keys(localStorage).filter((key) => key.startsWith("jones:")),
    }),
  );
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi
    .waitFor(() => expect(router.history.location.pathname).toBe(path(third.id)))
    .catch((error: unknown) => {
      // Name the rows the sidebar listed, so a miss says which thread the traversal skipped.
      console.log(
        "SHORTCUT-DIAGNOSTIC",
        JSON.stringify({
          pathname: router.history.location.pathname,
          rows: [...document.querySelectorAll("[data-sidebar-row]")].map(
            (row) =>
              `${row.getAttribute("data-sidebar-row")}${row.getAttribute("aria-current") ? "*" : ""}`,
          ),
        }),
      );
      throw error;
    });
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}q{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await userEvent.keyboard("{Control>}e{/Control}");
    expect(router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  expect(router.history.location.pathname).toBe(path(second.id));
});
