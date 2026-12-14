import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId, WS_METHODS, type ProjectMutation } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { PERSISTED_STATE_KEY, useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  updateFakeProject,
  updateFakeServerConfig,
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
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );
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
  // The draft composer claims focus as the route settles, so a key sent to a focused button can land
  // in the composer. A click activates the button whichever element holds focus.
  await userEvent.click(startScratchButton);

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }), { timeout: 5_000 })
    .toBeVisible();
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("No project");
    expect(document.activeElement).toBe(trigger);
  });
  await expect.element(page.getByRole("combobox", { name: "No project" })).toHaveFocus();
});

const ALPHA = ProjectId.make("project-alpha");
const BETA = ProjectId.make("project-beta");
const GARDEN = ProjectId.make("project-garden");
const ORGANIZED_AT = "2026-06-01T00:00:00.000Z";

const searchProjects = () => page.getByRole("combobox", { name: "Search projects", exact: true });
const draftPickerTrigger = () =>
  page.elementLocator(document.querySelector("[data-draft-project-trigger]")!);
const projectOption = (name: string) =>
  page.getByRole("option").filter({ has: page.getByText(name, { exact: true }) });
const projectAction = (title: string) => page.getByTitle(title, { exact: false });
const dragHandle = (name: string) => page.getByRole("button", { name: `Drag to reorder ${name}` });
const pinnedNames = () =>
  Array.from(
    document.querySelectorAll("[data-slot=combobox-list] [data-project-drag-handle]"),
    (handle) => handle.getAttribute("aria-label"),
  );

async function openDraftApp(projectId: ProjectId, prompt?: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make(`draft-project-picker-${projectId}`);
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, projectId), draftId);
  if (prompt) drafts.setPrompt(draftId, prompt);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return { app, draftId };
}

it("hides, finds and unhides projects and reflects pin changes in the open draft picker", async () => {
  using _environment = installFakeEnvironment([], {
    extraProjects: [
      { id: ALPHA, title: "Alpha", pinnedAt: ORGANIZED_AT },
      { id: BETA, title: "Beta" },
      { id: GARDEN, title: "Garden", archivedAt: ORGANIZED_AT },
    ],
    keybindings: compileResolvedKeybindingsConfig([{ key: "alt+p", command: "thread.pin" }]),
  });
  await updateFakeServerConfig((config) => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: { ...config.environment.capabilities, projectOrganization: true },
    },
  }));
  const mutations = vi.fn((mutation: ProjectMutation) => {
    if (mutation.type !== "project.update") throw new Error("Expected a project update");
    return Effect.promise(async () => {
      const updated = await updateFakeProject(mutation.projectId, {
        ...(mutation.pinned === undefined
          ? {}
          : { pinnedAt: mutation.pinned ? ORGANIZED_AT : null }),
        ...(mutation.archived === undefined
          ? {}
          : { archivedAt: mutation.archived ? ORGANIZED_AT : null }),
      });
      return {
        ...updated,
        repositoryIdentity: updated.repositoryIdentity ?? null,
        deletedAt: null,
      };
    });
  });
  using _mutations = answerRpc(WS_METHODS.projectsMutate, mutations);
  const prompt = "Keep this draft when changing projects";
  const { app, draftId } = await openDraftApp(PROJECT_ID, prompt);
  await using _app = app;

  await vi.waitFor(() =>
    expect(document.querySelector("[data-draft-project-trigger]")).not.toBeNull(),
  );
  await draftPickerTrigger().click();
  await expect.element(projectOption("Alpha")).toBeVisible();
  await expect.element(projectOption("Add project")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Hidden projects (1)" }))
    .toHaveAttribute("aria-expanded", "false");
  await expect.element(dragHandle("Alpha")).not.toBeInTheDocument();

  await userEvent.hover(projectOption("Beta"));
  await projectAction("Hide Beta (keeps threads)").click();
  await expect.element(projectOption("Beta")).not.toBeInTheDocument();
  const hidden = page.getByRole("button", { name: "Hidden projects (2)" });
  await hidden.click();
  await expect.element(page.getByRole("button", { name: "Unhide Beta" })).toBeVisible();
  await hidden.click();
  await userEvent.fill(searchProjects(), "beta");
  await expect
    .element(page.getByRole("button", { name: "Hidden projects (1)" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByRole("button", { name: "Unhide Garden" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Unhide Beta" }).click();
  await expect.element(projectOption("Beta")).toBeVisible();
  await expect.element(searchProjects()).toHaveValue("beta");

  await userEvent.keyboard("{Alt>}p{/Alt}");
  await expect.element(projectAction("Unpin Beta")).toBeVisible();
  await expect.element(dragHandle("Beta")).not.toBeInTheDocument();
  await userEvent.fill(searchProjects(), "");
  await expect.element(dragHandle("Alpha")).toBeVisible();
  await expect.element(dragHandle("Beta")).toBeVisible();
  await projectAction("Unpin Beta").click();
  await expect.element(dragHandle("Alpha")).not.toBeInTheDocument();
  expect(mutations.mock.calls.map(([mutation]) => mutation)).toEqual([
    expect.objectContaining({ projectId: BETA, archived: true }),
    expect.objectContaining({ projectId: BETA, archived: false }),
    expect.objectContaining({ projectId: BETA, pinned: true }),
    expect.objectContaining({ projectId: BETA, pinned: false }),
  ]);

  await projectOption("Beta").click();
  await expect.element(searchProjects()).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.projectId).toBe(BETA),
  );
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(prompt);
});

it.each(["Sidebar", "draft"] as const)(
  "drags a pinned %s project with a real pointer and keeps the picker open",
  async (surface) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1400, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    using _environment = installFakeEnvironment([], {
      extraProjects: [
        { id: ALPHA, title: "Alpha", pinnedAt: ORGANIZED_AT },
        { id: BETA, title: "Beta", pinnedAt: ORGANIZED_AT },
      ],
    });
    const uiState = useUiStateStore.getState();
    const alphaKey = `${ENVIRONMENT_ID}:/workspace/Alpha`;
    const betaKey = `${ENVIRONMENT_ID}:/workspace/Beta`;
    uiState.setProjectOrder([alphaKey, betaKey]);
    uiState.setSidebarProjectScopeKeys([]);
    using _order = {
      [Symbol.dispose]: () => {
        uiState.setProjectOrder(uiState.projectOrder);
        uiState.setSidebarProjectScopeKeys(uiState.sidebarProjectScopeKeys);
      },
    };
    const { app, draftId } = await openDraftApp(ALPHA);
    await using _app = app;
    await vi.waitFor(() =>
      expect(document.querySelector("[data-draft-project-trigger]")).not.toBeNull(),
    );
    const trigger =
      surface === "Sidebar"
        ? page.getByLabelText("Filter threads by project", { exact: true })
        : draftPickerTrigger();
    await trigger.click();
    await expect.element(searchProjects()).toHaveFocus();
    expect(pinnedNames()).toEqual(["Drag to reorder Alpha", "Drag to reorder Beta"]);

    const grip = dragHandle("Alpha");
    await userEvent.hover(grip);
    await commands.pointerDown();
    try {
      await userEvent.hover(projectOption("Alpha").getByText("Alpha", { exact: true }));
      await expect.element(grip).toHaveAttribute("aria-pressed", "true");
      await userEvent.hover(projectOption("Beta").getByText("Beta", { exact: true }));
      await vi.waitFor(() => {
        const row = grip.element().closest("[data-slot=combobox-item]");
        expect(row?.parentElement?.style.transform).toMatch(/translate3d\(0px, [1-9]/);
      });
    } finally {
      await commands.pointerUp();
    }

    await vi.waitFor(() =>
      expect(pinnedNames()).toEqual(["Drag to reorder Beta", "Drag to reorder Alpha"]),
    );
    await expect.element(searchProjects()).toHaveFocus();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.projectId).toBe(ALPHA);
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
    await vi.waitFor(() =>
      expect(JSON.parse(localStorage.getItem(PERSISTED_STATE_KEY) ?? "{}").projectOrder).toEqual([
        betaKey,
        alphaKey,
      ]),
    );
    await userEvent.keyboard("{Escape}");
    await trigger.click();
    await expect.element(dragHandle("Beta")).toBeVisible();
    expect(pinnedNames()).toEqual(["Drag to reorder Beta", "Drag to reorder Alpha"]);
  },
);

it("lays a right-to-left project name out right to left in the project tooltip", async () => {
  const rtlProjectId = ProjectId.make("project-rtl");
  const projectTitle = "مشروع لوحة التحكم الرئيسية (النسخة 2)";
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: rtlProjectId, title: projectTitle }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const trigger = page.getByRole("combobox", { name: projectTitle });
  await expect.element(trigger).toBeVisible();
  await trigger.hover();

  const tooltip = page.getByText(projectTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(tooltip.element().closest("[data-slot='tooltip-popup']")).not.toBeNull();
  });
  expect(tooltip.element().closest("[dir]")?.getAttribute("dir")).toBe("rtl");
});
