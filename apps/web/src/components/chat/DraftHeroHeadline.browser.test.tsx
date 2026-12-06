import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { readProjects } from "~/state/entities";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  requestedMethods,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("starting without a project moves focus to the newly mounted No project trigger", async () => {
  const scratchProjectId = ProjectId.make("project-scratch");
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: scratchProjectId, title: "scratch" }],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  let ensureScratchCalls = 0;
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () => {
    ensureScratchCalls += 1;
    return Effect.succeed({ projectId: scratchProjectId });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${emptyDraft}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const startScratchButton = page.getByRole("button", { name: "or start without a project" });
  await expect.element(startScratchButton).toBeVisible();
  const seen: string[] = [];
  for (const type of ["keydown", "keyup", "click"] as const) {
    window.addEventListener(type, (event) =>
      seen.push(
        `${type}:${event instanceof KeyboardEvent ? event.key : ""}:${event.defaultPrevented ? "prevented" : "open"}:${(event.target as HTMLElement | null)?.tagName ?? "?"}`,
      ),
    );
  }
  // The draft composer claims focus as the route settles. Press Enter only once the button keeps it,
  // so the key lands on the button instead of in the composer.
  await vi.waitFor(
    async () => {
      startScratchButton.element().focus();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      expect(document.activeElement).toBe(startScratchButton.element());
    },
    { timeout: 5_000 },
  );
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }), { timeout: 5_000 })
    .toBeVisible()
    .catch((error: unknown) => {
      // Name what the draft route shows, so a failure here says where the start went instead of timing out.
      console.log(
        "DRAFT-HERO-DIAGNOSTIC",
        JSON.stringify({
          pathname: router.history.location.pathname,
          ensureScratchCalls,
          seen,
          focused: document.activeElement?.outerHTML.slice(0, 200) ?? null,
          rpcMethods: [...new Set(requestedMethods)],
          projects: readProjects().map((project) => `${project.id}:${project.workspaceRoot}`),
          sessions: Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey).map(
            ([key, session]) => ({
              key,
              projectId: session.projectId,
              envMode: session.envMode,
              promotedTo: session.promotedTo ?? null,
            }),
          ),
          text: document.body.innerText.slice(0, 1500),
        }),
      );
      throw error;
    });
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("No project");
    expect(document.activeElement).toBe(trigger);
  });
});
