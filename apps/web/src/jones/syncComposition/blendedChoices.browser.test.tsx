/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the environment connection is replaced; the app is real. */
import { RegistryContext } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  refreshFakeShell,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

async function openApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  const screen = await render(<AppRoot router={router} />, { router: false });
  await refreshFakeShell();
  return screen;
}

it("offers to show every environment when the Jones environment buttons hide all threads", async () => {
  const thread = threadWithHistory("filtered-thread", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { environmentIcon: "laptop" },
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const row = page.getByTestId("sidebar-row-card").filter({ hasText: thread.id });
  const laptop = page.getByRole("button", { name: "Show Laptop threads" });
  await expect.element(row).toBeVisible();

  await userEvent.click(laptop);
  await expect.element(laptop).toHaveAttribute("aria-pressed", "false");
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByText("No threads in the selected environments")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Show all environments" }));
  await expect.element(laptop).toHaveAttribute("aria-pressed", "true");
  await expect.element(row).toBeVisible();
});

it("changes the automatic project order in General beside the Manage order link", async () => {
  using _environment = installFakeEnvironment([threadWithHistory("ordered-thread", 1)]);
  await using _app = await openApp("/settings/general");
  const order = page.getByRole("combobox", { name: "Project order" });
  await expect.element(order).toHaveTextContent("Last user message");
  await expect.element(page.getByText("Manage order")).toBeVisible();

  await userEvent.click(order);
  await userEvent.click(page.getByRole("option", { name: "Created at" }));
  await expect.element(order).toHaveTextContent("Created at");
});

const threadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread"),
};

function Timeline() {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  return (
    <div ref={setViewport} className="absolute top-40 left-24 h-80 w-[640px] px-10 pt-20">
      <p data-assistant-citation-source="message">A reply long enough to drag across.</p>
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={threadRef}
        onCite={() => true}
        onAskInSideChat={() => true}
      />
    </div>
  );
}

it("starts the Cite actions at the line's left edge after a drag that ends far to the right", async () => {
  await page.viewport(1000, 800);
  await using screen = await render(<Timeline />);
  const source = screen.container.querySelector<HTMLElement>("[data-assistant-citation-source]")!;
  using _selection = {
    [Symbol.dispose]: () => window.getSelection()?.removeAllRanges(),
  };
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });

  const selected = new Promise((resolve) =>
    document.addEventListener("selectionchange", resolve, { once: true }),
  );
  window.getSelection()?.selectAllChildren(source);
  // The native selectionchange passes first, so only the drag places the actions.
  await selected;
  const { left, top } = source.getBoundingClientRect();
  const release = { bubbles: true, button: 0, clientX: left + 220, clientY: top + 8 };
  // A late resize from the viewport change dismisses the actions, so the drag is repeatable.
  await vi.waitFor(
    async () => {
      source.dispatchEvent(new PointerEvent("pointerdown", { ...release, isPrimary: true }));
      await expect.element(toolbar).not.toBeInTheDocument();
      source.dispatchEvent(new PointerEvent("pointerup", { ...release, isPrimary: true }));
      source.dispatchEvent(new MouseEvent("mouseup", { ...release, detail: 1 }));
      await expect.element(toolbar, { timeout: 1000 }).toBeVisible();
    },
    { timeout: 8000 },
  );

  const placed = toolbar.element().getBoundingClientRect();
  expect(placed.left).toBeCloseTo(left, 0);
  expect(placed.bottom).toBeLessThanOrEqual(top);
  await expect.element(page.getByRole("button", { name: "Ask in side chat" })).toBeVisible();
});

it("focuses the toolbar before the iframe receives the updated shortcut configuration", async () => {
  const html = injectHtmlRenderBootstrap(
    "<!doctype html><html><head></head><body><span>Loading</span></body></html>",
  ).replace(
    "<head>",
    // Register first so the bootstrap never sees the held configuration.
    `<head><script>
      window.addEventListener("message", (event) => {
        if (event.source !== parent || event.data?.method !== "t3/notifications/shortcuts") return;
        if (event.data.params.shortcuts.some((shortcut) => shortcut.key === "u")) {
          event.stopImmediatePropagation();
          return;
        }
        const text = document.querySelector("span");
        if (text?.textContent === "Loading") text.textContent = "Revenue";
      }, true);
    </script>`,
  );
  const src = URL.createObjectURL(
    new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
  );
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const onCite = vi.fn(() => true);
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+u", command: "chat.citeSelection" },
  ]);
  const registry = AtomRegistry.make({
    initialValues: [[primaryServerKeybindingsAtom, keybindings, { skipInitialRun: true }]],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <HtmlRenderDocument src={src} title="Chart" onCite={onCite} />
    </RegistryContext>,
  );
  const frame = screen.getByTitle("Chart");
  // The fixture makes the text selectable after the initial configuration and holds the update.
  await page.frameLocator(frame).getByText("Revenue").dblClick();
  const menu = screen.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(menu).toBeVisible();

  await userEvent.keyboard("{Control>}{Shift>}{u>}");
  try {
    await expect.element(menu).toHaveFocus();
  } finally {
    await userEvent.keyboard("{/u}{/Shift}{/Control}");
  }
  // This standalone frame has no thread citation anchor.
  await vi.waitFor(() => expect(onCite).toHaveBeenCalledExactlyOnceWith("Revenue", undefined));
});
