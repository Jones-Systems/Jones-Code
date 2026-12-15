/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/index.css";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "~/components/Sidebar.logic";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";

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

vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next" },
    { key: "mod+shift+[", command: "thread.previous" },
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+3", command: "thread.jump.3" },
    { key: "mod+shift+9", command: "thread.jump.4" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

it("never shows thread jump hints on Command hold and ignores Command+number thread jumps even with saved keybindings", async () => {
  const threads = [
    threadWithHistory("thread-1", 1),
    threadWithHistory("thread-2", 1),
    threadWithHistory("thread-3", 1),
    threadWithHistory("thread-4", 1),
  ];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("jump-policy-draft");
  const draftStore = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => draftStore.clearDraftThread(draftId) };
  draftStore.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("jump-policy-draft-thread"),
  });
  draftStore.setPrompt(draftId, "Draft without jump hint");

  await page.viewport(1400, 900);
  const startPath = `/${ENVIRONMENT_ID}/${threads[0]!.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [startPath] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText("Thread thread-4").first()).toBeVisible();
  await expect.element(page.getByTestId("sidebar-draft-row")).toBeVisible();

  {
    using _timers = fakeTimers();
    await userEvent.keyboard("{Meta>}");
    try {
      await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS * 3));
      expect(document.querySelectorAll("[data-jump-hint]")).toHaveLength(0);
    } finally {
      await userEvent.keyboard("{/Meta}");
    }
  }

  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  await userEvent.keyboard("{Meta>}2{/Meta}");
  await userEvent.keyboard("{Meta>}3{/Meta}");
  await userEvent.keyboard("{Meta>}{Shift>}9{/Shift}{/Meta}");
  expect(router.history.location.pathname).toBe(startPath);

  await userEvent.keyboard("{Meta>}{Shift>}]{/Shift}{/Meta}");
  await vi.waitFor(() =>
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[1]!.id}`),
  );
});
