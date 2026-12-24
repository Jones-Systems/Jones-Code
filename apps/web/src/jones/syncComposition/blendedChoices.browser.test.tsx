/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the environment connection is replaced; the app is real. */
import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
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
