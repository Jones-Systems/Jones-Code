// Mounts the real application for a PR visual scene: `AppRoot` over the production stylesheet and
// a real TanStack router, against the in-process fake environment. No component under review is
// imported or rendered directly; whatever a revision ships is what the scene photographs.
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines) takes
// seconds; importing it here keeps that out of a scene's timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as Theme from "~/hooks/useTheme";
// Sidebar chrome positions its width probe with these utilities; unstyled, it covers the composer.
import "~/index.css";
import { usePromptStashStore } from "~/promptStashStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter, type AppRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import { render, type Screen } from "../../../../test/render";
import {
  freezeSyntheticClock,
  installSeed,
  threadPath,
  threadRefFor,
  type InstalledEnvironment,
  type VisualSeed,
} from "./envAdapter";
import type { VisualTheme } from "./sdk";

/** Nothing may move or blink while the page is photographed. */
const FREEZE_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
  caret-color: transparent !important;
}
`;

const ONBOARDING_COMPLETED_AT = "2026-01-01T00:00:00.000Z";

export interface MountedApp {
  readonly container: HTMLElement;
  readonly router: AppRouter;
  readonly environment: InstalledEnvironment;
  readonly ignoredSeedFields: ReadonlyArray<string>;
  /**
   * Opens the thread details card whether it is inline or a popover. The card opens inline by
   * default; a canvas too narrow for it falls back to the popover, which the flag below opens.
   */
  openThreadDetails(threadId: string): void;
  dispose(): Promise<void>;
}

function resetAppStores() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState(), true);
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  usePromptStashStore.setState(usePromptStashStore.getInitialState(), true);
}

/** Applies an explicit appearance and verifies the document took it. */
function applyTheme(theme: VisualTheme) {
  // The theme first, then the appearance mode: setTheme keeps whatever mode was stored, and the
  // mode is what decides between the system preference and an explicit light or dark.
  if (!Theme.setTheme(theme)) throw new Error(`Could not store the ${theme} theme.`);
  if (!Theme.setAppearanceMode(theme)) throw new Error(`Could not store the ${theme} appearance.`);
  const rendered = document.documentElement.classList.contains("dark") ? "dark" : "light";
  if (rendered !== theme) {
    throw new Error(`Requested the ${theme} theme but the document rendered ${rendered}.`);
  }
}

export async function mountApp(options: {
  readonly seed: VisualSeed;
  readonly theme: VisualTheme;
}): Promise<MountedApp> {
  const { seed, theme } = options;
  const cleanups: Array<() => void | PromiseLike<void>> = [];
  const dispose = async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "PR visual scene cleanup failed.");
  };

  try {
    resetAppStores();
    cleanups.push(resetAppStores);

    const clock = freezeSyntheticClock();
    cleanups.push(() => clock[Symbol.dispose]());

    const style = document.createElement("style");
    style.dataset.jonesPrVisuals = "freeze";
    style.textContent = FREEZE_CSS;
    document.head.append(style);
    cleanups.push(() => style.remove());

    const environment = await installSeed(seed);
    cleanups.push(() => environment[Symbol.dispose]());
    // The registry outlives a mounted app and holds idle-TTL subscriptions, queries and the
    // connection runtime for minutes (such as session scopes and scheduledTasks.subscribe).
    // Resetting it after unmount tears down every retained node so the next scene opens fresh
    // streams against its own RPC handlers.
    cleanups.push(async () => {
      appAtomRegistry.reset();
      // Let forked Effect scope finalizers from the destroyed runtime and subscriptions settle
      // before the fake environment restores globalThis.fetch.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    if (appAtomRegistry.getNodes().has(environmentSession.sessionStateAtom(ENVIRONMENT_ID))) {
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    }

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: ONBOARDING_COMPLETED_AT,
    });
    applyTheme(theme);

    if (seed.rightPanel !== undefined) {
      useRightPanelStore
        .getState()
        .open(threadRefFor(seed.rightPanel.threadId), seed.rightPanel.kind);
    }

    const router = getRouter(
      createMemoryHistory({
        initialEntries: [seed.route === null ? "/" : threadPath(seed.route.threadId)],
      }),
    );
    await router.load();
    const screen: Screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    cleanups.push(() => screen[Symbol.asyncDispose]());

    return {
      container: screen.container,
      router,
      environment,
      ignoredSeedFields: environment.ignoredSeedFields,
      openThreadDetails: (threadId) => {
        const ref = threadRefFor(threadId);
        useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true);
        useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", true);
      },
      dispose,
    };
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}
