import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { RepoFreshnessProjectHealth } from "@t3tools/contracts/jones/repoFreshness";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import type { EnvironmentPresentation } from "../../state/environments";
import { RepoFreshnessNotice } from "./RepoFreshnessNotice";

const fixture = vi.hoisted(() => ({
  environments: [] as EnvironmentPresentation[],
  health: vi.fn(),
  check: vi.fn(async () => undefined),
  open: vi.fn(async () => null),
}));
vi.mock(import("@t3tools/client-runtime/jones/repo-freshness"), async (original) => ({
  ...(await original()),
  createRepoFreshnessAtoms: (() => ({ health: fixture.health })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({ environments: fixture.environments }) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (environments) =>
    new Set(environments.map((entry) => entry.environmentId)),
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => fixture.check) as never,
}));
vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => fixture.open,
}));

const host = EnvironmentId.make("repo-health-host");
const project = (
  name: string,
  behindCount: number,
  blocker: NonNullable<RepoFreshnessProjectHealth["localDefault"]>["blocker"] = null,
) => ({
  projectId: ProjectId.make(name),
  projectTitle: name,
  checking: false,
  localDefault: {
    branchName: "main",
    aheadCount: 0,
    behindCount,
    blocker,
    autoPull: false,
    lastVerifiedAtMs: 100,
  },
});

it("stacks qualifying projects, shows collapsed activity, and dismisses until worsening or resolution", async () => {
  const storageKey = "t3code:repo-freshness-dismissals:v1";
  localStorage.removeItem(storageKey);
  const registry = AtomRegistry.make();
  const replay = Atom.make<AsyncResult.AsyncResult<ReadonlyArray<RepoFreshnessProjectHealth>>>(
    AsyncResult.initial(),
  );
  fixture.health.mockReturnValue(replay);
  fixture.environments = [
    {
      environmentId: host,
      displayLabel: "Test host",
      serverConfig: { environment: { capabilities: { repoFreshnessHealth: true } } },
    } as EnvironmentPresentation,
  ];
  const short = project("Slight lag", 49);
  const clean = project("Long lag", 50);
  const blocked = project("Missing index", 1, "empty_index_or_no_checkout");
  const publish = (...rows: ReadonlyArray<RepoFreshnessProjectHealth>) =>
    act(() => registry.set(replay, AsyncResult.success(rows)));

  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ToastProvider>
        <RepoFreshnessNotice />
      </ToastProvider>
    </RegistryContext.Provider>,
  );
  const heading = (count: number) =>
    page.getByRole("button", {
      name: `${count} ${count === 1 ? "project" : "projects"} behind or blocked on main`,
    });

  try {
    await publish(short, clean, blocked);
    await expect.element(heading(2)).toBeVisible();
    await expect.element(page.getByText("Slight lag")).not.toBeInTheDocument();
    const blockedRow = page.getByRole("listitem", { name: "Missing index" });
    await expect.element(blockedRow.getByText(/index is missing or empty/)).toBeVisible();
    await expect
      .element(blockedRow.getByRole("button", { name: "Fast-forward" }))
      .not.toBeInTheDocument();
    await blockedRow.getByRole("button", { name: "Check now" }).click();
    expect(fixture.check).toHaveBeenLastCalledWith({
      environmentId: host,
      input: { projectId: blocked.projectId, action: "check" },
    });
    const cleanRow = page.getByRole("listitem", { name: "Long lag" });
    await cleanRow.getByRole("button", { name: "Fast-forward" }).click();
    expect(fixture.check).toHaveBeenLastCalledWith({
      environmentId: host,
      input: { projectId: clean.projectId, action: "fast-forward" },
    });
    await cleanRow.getByRole("button", { name: "Open project" }).click();
    expect(fixture.open).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: host,
        projectId: clean.projectId,
      }),
    );
    await heading(2).click();
    await publish(short, { ...clean, checking: true }, blocked);
    await expect.element(heading(2)).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("Checking 1 project…")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(heading(2)).not.toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toContain("Missing index");

    await publish(short, project("Long lag", 51), blocked);
    await expect.element(heading(1)).not.toBeInTheDocument();
    await publish(short, project("Long lag", 100), blocked);
    await expect.element(heading(1)).toBeVisible();
    await publish(short, project("Long lag", 0), project("Missing index", 0));
    await expect.element(heading(1)).not.toBeInTheDocument();

    await publish(short, clean, blocked);
    await expect.element(heading(2)).toBeVisible();
  } finally {
    localStorage.removeItem(storageKey);
  }
});
