/* oxlint-disable t3code/no-untranslated-copy -- the questions stand in for text a provider writes */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { afterAll, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { anchoredToastManager, toastManager } from "~/components/ui/toast";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { isRightPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { getRouter, type AppRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  refreshFakeShell,
  threadWithQuestion,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";

type UserInputItem = Extract<FakeThread["items"][number], { type: "user_input_request" }>;

export function makeQuestion(
  index: number,
  overrides?: Partial<UserInputQuestion>,
): UserInputQuestion {
  return {
    id: `q-${index}`,
    header: `Topic ${index}`,
    question: `Question prompt ${index}?`,
    options: [
      { label: `Option ${index}A`, description: `First choice for ${index}` },
      { label: `Option ${index}B`, description: `Second choice for ${index}` },
    ],
    multiSelect: false,
    ...overrides,
  };
}

/** A one-turn thread whose live session waits on the answers to `questions`. */
export function threadWithQuestions(name: string, questions: UserInputQuestion[]): FakeThread {
  const thread = threadWithQuestion(name, "");
  const { responseMode: _byMessage, ...item } = thread.items.at(-1) as UserInputItem;
  const providerSessionId = ProviderSessionId.make(`${name}-session`);
  return {
    ...thread,
    runtimeRequests: thread.runtimeRequests!.map((request) => ({
      ...request,
      responseCapability: { type: "live", providerSessionId },
    })),
    items: [...thread.items.slice(0, -1), { ...item, runId: null, questions }],
  };
}

export const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;

interface MountedApp {
  readonly router: AppRouter;
  readonly screen: Screen;
  readonly env: Disposable;
  readonly style: HTMLStyleElement;
}

const SIDEBAR_ENABLED_KEY = Symbol.for("jones.test.questionAppSidebar");

let mountedApp: MountedApp | null = null;
let sidebarEnabled = true;

function setSidebarEnabled(enabled: boolean): void {
  sidebarEnabled = enabled;
  (globalThis as Record<PropertyKey, unknown>)[SIDEBAR_ENABLED_KEY] = enabled;
}

async function disposeMountedApp(): Promise<void> {
  const current = mountedApp;
  if (!current) return;
  mountedApp = null;
  try {
    await current.screen[Symbol.asyncDispose]();
  } finally {
    current.style.remove();
    current.env[Symbol.dispose]();
  }
}

afterAll(async () => {
  await disposeMountedApp();
  setSidebarEnabled(true);
});

export interface OpenThreadsOptions {
  /** Forces a full unmount/remount of the app shell (e.g. for app-restart tests). */
  readonly fresh?: boolean;
  /** Mounts the real thread sidebar (only needed by tests that interact with sidebar traversal). */
  readonly sidebar?: boolean;
  /** Synchronous store updates to batch with opening/navigating to the thread. */
  readonly onOpen?: (() => void) | undefined;
  /** Synchronous store cleanup to batch with teardown. */
  readonly onDispose?: (() => void) | undefined;
}

/** Boots the whole app on the first thread. The test file mocks the connection driver. */
export async function openThreads(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  width = 1400,
  initialPath = path(threads[0].id),
  options: OpenThreadsOptions = {},
) {
  await using stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  if (window.innerWidth !== width || window.innerHeight !== 900) {
    await page.viewport(width, 900);
  }

  const nextSidebar = options.sidebar ?? true;
  const isDefaultThreadPath = initialPath === path(threads[0].id);
  const needsFresh =
    options.fresh === true ||
    !isDefaultThreadPath ||
    (mountedApp !== null &&
      (sidebarEnabled !== nextSidebar ||
        mountedApp.router.state.location.pathname === initialPath));
  if (needsFresh && mountedApp) {
    await disposeMountedApp();
  }
  setSidebarEnabled(nextSidebar);

  if (!mountedApp) {
    const style = document.createElement("style");
    style.textContent =
      "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; }";
    document.head.append(style);
    const env = installFakeEnvironment(threads);
    let screen: Screen | null = null;
    try {
      const router = getRouter(createMemoryHistory({ initialEntries: [initialPath] }));
      await router.load();
      screen = await render(<AppRoot router={router} />, { router: false, locale: false });
      await refreshFakeShell();
      if (options.onOpen) {
        await act(() => {
          options.onOpen?.();
        });
      }
      mountedApp = { router, screen, env, style };
    } catch (error) {
      await Promise.resolve(screen?.[Symbol.asyncDispose]()).catch(() => {});
      style.remove();
      env[Symbol.dispose]();
      throw error;
    }
  } else {
    const { router } = mountedApp;
    await act(() => {
      installFakeEnvironment(threads);
      options.onOpen?.();
      return router.navigate({ to: initialPath, replace: true });
    });
  }

  const { router, screen } = mountedApp;
  const hasVisibleToast = () =>
    document.querySelector(
      '[data-slot="toast-viewport"] [data-slot="toast-close"], [data-slot="toast-viewport-anchored"] [data-slot="toast-popup"]',
    ) !== null;
  stack.defer(async () => {
    const hadToast = hasVisibleToast();
    await act(() => {
      options.onDispose?.();
      toastManager.close();
      anchoredToastManager.close();
      for (const thread of threads) {
        const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
        if (isRightPanelOpen(ref)) {
          useRightPanelStore.getState().close(ref);
        }
      }
    });
    if (hadToast || hasVisibleToast()) {
      await vi.waitFor(
        () => {
          if (hasVisibleToast()) {
            throw new Error("Waiting for toast to close");
          }
        },
        { interval: 2, timeout: 1_000 },
      );
    }
    for (const form of screen.container.querySelectorAll<HTMLFormElement>("form")) {
      if (form.style.visibility) form.style.visibility = "";
    }
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    if (options.fresh || !isDefaultThreadPath) {
      await disposeMountedApp();
    }
  });
  const resources = stack.move();
  return { router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}
