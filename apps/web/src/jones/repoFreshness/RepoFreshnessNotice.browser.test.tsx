/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepoFreshnessProjectHealth } from "@t3tools/contracts/jones/repoFreshness";
import type { LiveSubscriptionState } from "@t3tools/client-runtime/jones/live-subscription";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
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

const HOUR_MS = 60 * 60 * 1_000;
const FIXED_NOW_MS = Date.UTC(2026, 5, 1, 12, 0, 0);
const host = EnvironmentId.make("repo-health-host");
const project = (
  name: string,
  behindCount: number,
  options: {
    blocker?: NonNullable<RepoFreshnessProjectHealth["localDefault"]>["blocker"];
    behindSinceMs?: number | null;
    omitBehindSinceMs?: boolean;
  } = {},
) => ({
  projectId: ProjectId.make(name),
  projectTitle: name,
  checking: false,
  localDefault: {
    branchName: "main",
    aheadCount: 0,
    behindCount,
    ...(options.omitBehindSinceMs
      ? {}
      : {
          behindSinceMs:
            options.behindSinceMs === undefined
              ? FIXED_NOW_MS - 12 * HOUR_MS
              : options.behindSinceMs,
        }),
    blocker: options.blocker ?? null,
    autoPull: false,
    lastVerifiedAtMs: 100,
  },
});

it("stacks qualifying projects by staleness duration, excludes non-default branches, and dismisses for 12 hours", async () => {
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
  const storageKey = "t3code:repo-freshness-dismissals:v1";
  localStorage.removeItem(storageKey);
  const registry = AtomRegistry.make();
  const replay = Atom.make<
    LiveSubscriptionState<ReadonlyArray<RepoFreshnessProjectHealth>, unknown>
  >({ status: "connecting" });
  fixture.health.mockReturnValue(replay);
  fixture.environments = [
    {
      environmentId: host,
      displayLabel: "Test host",
      serverConfig: { environment: { capabilities: { repoFreshnessHealth: true } } },
    } as EnvironmentPresentation,
  ];
  const recent = project("Recent lag", 60, { behindSinceMs: FIXED_NOW_MS - 6 * HOUR_MS });
  const wrongBranch = project("Other branch", 80, {
    behindSinceMs: FIXED_NOW_MS - 48 * HOUR_MS,
    blocker: "non_default_branch",
  });
  const clean = project("Long lag", 50, { behindSinceMs: FIXED_NOW_MS - 12 * HOUR_MS });
  const blocked = project("Missing index", 1, {
    behindSinceMs: FIXED_NOW_MS - 48 * HOUR_MS,
    blocker: "empty_index_or_no_checkout",
  });
  const publish = (...rows: ReadonlyArray<RepoFreshnessProjectHealth>) =>
    act(() => registry.set(replay, { status: "live", value: rows }));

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
    await publish(recent, wrongBranch, clean, blocked);
    await expect.element(heading(2)).toBeVisible();
    await expect.element(page.getByText("Recent lag")).not.toBeInTheDocument();
    await expect.element(page.getByText("Other branch")).not.toBeInTheDocument();
    const blockedRow = page.getByRole("listitem", { name: "Missing index" });
    await expect.element(blockedRow.getByText(/2d behind · 1 commit/)).toBeVisible();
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
    await expect.element(cleanRow.getByText(/12h behind · 50 commits/)).toBeVisible();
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
    await publish(recent, { ...clean, checking: true }, blocked);
    await expect.element(heading(2)).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("Checking 1 project…")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(heading(2)).not.toBeInTheDocument();
    const saved = localStorage.getItem(storageKey);
    expect(saved).toContain("Missing index");
    expect(saved).toContain("dismissedAtMs");

    await publish(
      recent,
      project("Long lag", 120, { behindSinceMs: FIXED_NOW_MS - 12 * HOUR_MS }),
      blocked,
    );
    await expect.element(heading(1)).not.toBeInTheDocument();
    await publish(
      recent,
      project("Long lag", 0, { behindSinceMs: null }),
      project("Missing index", 0, { behindSinceMs: null }),
    );
    await expect.element(heading(1)).not.toBeInTheDocument();

    await publish(recent, clean, blocked);
    await expect.element(heading(2)).toBeVisible();

    const legacy = project("Legacy host", 50, { omitBehindSinceMs: true });
    await publish(legacy);
    await expect.element(heading(1)).toBeVisible();
    await expect
      .element(page.getByRole("listitem", { name: "Legacy host" }).getByText(/50 commits behind/))
      .toBeVisible();
  } finally {
    nowSpy.mockRestore();
    localStorage.removeItem(storageKey);
  }
});

it("only runs the 60s minute clock while at least one freshness notice is visible", async () => {
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
  const storageKey = "t3code:repo-freshness-dismissals:v1";
  localStorage.removeItem(storageKey);
  const registry = AtomRegistry.make();
  const replay = Atom.make<
    LiveSubscriptionState<ReadonlyArray<RepoFreshnessProjectHealth>, unknown>
  >({ status: "live", value: [] });
  fixture.health.mockReturnValue(replay);
  fixture.environments = [
    {
      environmentId: host,
      displayLabel: "Test host",
      serverConfig: { environment: { capabilities: { repoFreshnessHealth: true } } },
    } as EnvironmentPresentation,
  ];
  const intervalSpy = vi.spyOn(window, "setInterval");
  const clearSpy = vi.spyOn(window, "clearInterval");
  try {
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <RepoFreshnessNotice />
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    const minuteIntervals = () =>
      intervalSpy.mock.calls.filter(([, delay]) => delay === 60_000).length;
    expect(minuteIntervals()).toBe(0);

    await act(() =>
      registry.set(replay, {
        status: "live",
        value: [project("Stale repo", 50, { behindSinceMs: FIXED_NOW_MS - 12 * HOUR_MS })],
      }),
    );
    expect(minuteIntervals()).toBe(1);

    const clearsBefore = clearSpy.mock.calls.length;
    await act(() => registry.set(replay, { status: "live", value: [] }));
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBefore);
  } finally {
    intervalSpy.mockRestore();
    clearSpy.mockRestore();
    nowSpy.mockRestore();
    localStorage.removeItem(storageKey);
  }
});

it("surfaces a <12h behind repo at 12h and resurfaces a dismissed notice after 12h without new health pushes", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW_MS);
  const storageKey = "t3code:repo-freshness-dismissals:v1";
  localStorage.removeItem(storageKey);
  const registry = AtomRegistry.make();
  const replay = Atom.make<
    LiveSubscriptionState<ReadonlyArray<RepoFreshnessProjectHealth>, unknown>
  >({ status: "live", value: [] });
  fixture.health.mockReturnValue(replay);
  fixture.environments = [
    {
      environmentId: host,
      displayLabel: "Test host",
      serverConfig: { environment: { capabilities: { repoFreshnessHealth: true } } },
    } as EnvironmentPresentation,
  ];
  const intervalSpy = vi.spyOn(window, "setInterval");
  try {
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <RepoFreshnessNotice />
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    const minuteIntervals = () =>
      intervalSpy.mock.calls.filter(([, delay]) => delay === 60_000).length;
    const heading = () => page.getByRole("button", { name: "1 project behind or blocked on main" });

    // Healthy/empty state runs 0 minute intervals.
    expect(minuteIntervals()).toBe(0);

    // Push a repo that is only 6h behind: still 0 minute intervals and no visible notice.
    await act(() =>
      registry.set(replay, {
        status: "live",
        value: [project("Delayed lag", 5, { behindSinceMs: FIXED_NOW_MS - 6 * HOUR_MS })],
      }),
    );
    expect(minuteIntervals()).toBe(0);
    await expect.element(heading()).not.toBeInTheDocument();

    // Advance 6h with no new health push: notice surfaces at the 12h mark.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * HOUR_MS);
    });
    await expect.element(heading()).toBeVisible();
    expect(minuteIntervals()).toBe(1);

    // Dismiss the notice: toast hides and minute interval stops.
    await act(() => {
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')
        ?.click();
    });
    await expect.element(heading()).not.toBeInTheDocument();

    // Advance 12h with no new health push: dismissed notice resurfaces.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12 * HOUR_MS);
    });
    await expect.element(heading()).toBeVisible();
  } finally {
    intervalSpy.mockRestore();
    localStorage.removeItem(storageKey);
  }
});
