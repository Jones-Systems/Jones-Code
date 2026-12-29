/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PauseDecision,
  PauseReport,
  PauseRule,
  PauseSettings,
} from "@t3tools/contracts/jones/usagePause";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { TokenAccountingReadResult } from "@t3tools/contracts/tokenAccounting";
import { USAGE_CONTRACT_VERSION, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import { page } from "vite-plus/test/browser";
import { UsagePause } from "../usagePause/UsagePause";
import { environmentSession } from "../../state/session";
import { PausePanel } from "../usagePause/PausePanel";
import "~/index.css";
import { act, render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { saveUsagePagePreferences } from "../../components/usage/usagePagePreferences";

const testState = vi.hoisted(() => ({
  presentations: new Map(),
  connections: new Map(),
  useUsage: vi.fn(),
  read: vi.fn(),
  change: vi.fn(),
  refresh: vi.fn(),
  refreshProviders: vi.fn(async () => undefined),
  navigate: vi.fn(),
}));

vi.mock("../../env", () => ({ isElectron: false }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => testState.navigate,
  useCanGoBack: () => true,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomRefresh: () => testState.refresh,
    useAtomValue: (atom: Atom.Atom<unknown>, select?: (value: unknown) => unknown) => {
      if (
        atom === environmentPresentations.presentationsAtom ||
        atom === environmentPresentations.presentationsWithProvidersAtom
      ) {
        return testState.presentations;
      }
      if (testState.connections.has(atom)) {
        const value = testState.connections.get(atom);
        return select ? select(value) : value;
      }
      return actual.useAtomValue(atom);
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === serverEnvironment.readTokenAccounting
      ? testState.read
      : command === serverEnvironment.updateSettings ||
          command === serverEnvironment.pauseSendAnyway
        ? testState.change
        : testState.refreshProviders,
}));
vi.mock("../../state/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/usage")>()),
  useUsage: testState.useUsage,
}));
vi.mock("../../components/usage/UsageProviderChart", () => ({ UsageProviderChart: () => null }));
vi.mock("../../components/usage/UsagePriceOverrides", () => ({ UsagePriceOverrides: () => null }));
vi.mock("../../components/usage/UsageLimits", () => ({ UsageLimitsSection: () => null }));

import { UsagePage } from "../../components/usage/UsagePage";

const environmentId = EnvironmentId.make("usage-composition-primary");

function setup(): Disposable {
  const key = "t3code:usage-page-preferences:v1";
  const previous = localStorage.getItem(key);
  saveUsagePagePreferences({ metric: "tokens", windowDays: 30 });
  testState.presentations = new Map([
    [
      environmentId,
      {
        entry: {
          target: { _tag: "PrimaryConnectionTarget", label: "Synthetic primary" },
          enabled: true,
        },
        connection: { phase: "connected" },
        serverConfig: {
          providers: [],
          environment: { capabilities: { savedTokenAccounting: true } },
        },
      },
    ],
  ]);
  testState.connections = new Map([
    [
      environmentCatalog.stateAtom(environmentId),
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
        generation: 1,
      }),
    ],
  ]);
  const environment = {
    environmentId,
    label: "Synthetic primary",
    isPending: false,
    canReadDiagnostics: false,
    isConnected: true,
    accessRequests: [],
    error: "Diagnostics are unavailable for this synthetic session.",
    summary: null,
  };
  const merged = mergeUsage([], USAGE_CONTRACT_VERSION);
  testState.useUsage.mockImplementation((window: UsageSummaryInput) => ({
    merged,
    environments: [environment],
    selectedEnvironments: [environment],
    shown: { window, merged },
    isPartial: false,
    isPending: false,
    refresh: vi.fn(async () => undefined),
  }));
  const unavailable: TokenAccountingReadResult = {
    state: "unavailable",
    status: "unconfigured",
    reason: "report_unconfigured",
    readAt: "2026-11-16T12:00:00.000Z",
    configuredReportId: null,
  };
  testState.read.mockReset().mockResolvedValue(AsyncResult.success(unavailable));
  testState.refreshProviders.mockClear();
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
      testState.presentations = new Map();
      testState.connections = new Map();
      testState.useUsage.mockReset();
      testState.read.mockReset();
      testState.change.mockReset();
      testState.refresh.mockReset();
      testState.refreshProviders.mockClear();
      testState.navigate.mockReset();
    },
  };
}

describe("UsagePage saved accounting composition", () => {
  it("mounts the real opt-in reader independently of the activity range and hides it for limits", async () => {
    using _state = setup();
    await using _screen = await render(<UsagePage />, { router: "/usage" });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Usage"]')!;
    const panel = [...dialog.querySelectorAll("details")].find(
      (element) =>
        element.querySelector("summary")?.textContent?.trim() === "Saved token accounting",
    );
    expect(panel).toBeDefined();
    expect(panel!.open).toBe(false);
    expect(dialog.textContent).toContain("Diagnostics are unavailable for this synthetic session.");
    expect(testState.read).not.toHaveBeenCalled();

    await act(() => panel!.querySelector("summary")!.click());
    expect(panel!.textContent).toContain("Its window is independent of Usage date");
    expect(testState.read).not.toHaveBeenCalled();
    const load = [...panel!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Load saved report",
    )!;
    await act(() => load.click());
    expect(testState.read).toHaveBeenCalledExactlyOnceWith({ environmentId, input: {} });
    expect(panel!.textContent).toContain(
      "A saved accounting report has not been selected for this environment.",
    );

    const limits = [
      ...dialog.querySelectorAll<HTMLButtonElement>('[aria-label="Usage metric"] button'),
    ].find((button) => button.textContent?.trim() === "Limits")!;
    expect(limits).toBeDefined();
    await act(() => limits.click());
    expect(
      [...dialog.querySelectorAll("summary")].some(
        (element) => element.textContent?.trim() === "Saved token accounting",
      ),
    ).toBe(false);
    expect(dialog.querySelector('[aria-label="Additional usage ranges"]')).toBeNull();
    expect(testState.read).toHaveBeenCalledTimes(1);
  });
});

describe("Usage pause rules", () => {
  const now = Date.parse("2026-12-29T07:30:00Z");
  const here = EnvironmentId.make("studio");
  const driver = ProviderDriverKind.make("codex");
  const rule: PauseRule = {
    driver,
    id: "studio-floor",
    floor: 150,
    fallback: 50,
    allow: [],
    expected: [],
    mode: "on",
  };
  const readings = [70, 80].map((left, i) => ({
    key: "account-" + i,
    label: "Profile " + i,
    driver,
    checked: now,
    reset: null,
    left,
  }));
  const combined = { readings, at: now, total: 150, reason: "combined" as const };
  const entry = {
    threadId: ThreadId.make("plants"),
    runId: RunId.make("one"),
    owner: true,
    title: "Choose plants",
    attempted: false,
    notified: false,
    requested: false,
    state: "held" as const,
    releasedAt: null,
  };
  function report(
    selected?: PauseRule,
    decision: PauseDecision = combined,
    remote: PauseDecision = decision,
  ): PauseReport {
    const records = selected
      ? [
          {
            origin: here,
            rule: selected,
            decision,
            instances: [],
            trigger: selected.mode === "preview" ? null : decision,
            ...(selected.mode === "preview" ? { preview: decision } : {}),
            entries:
              selected.mode === "preview"
                ? []
                : selected.mode === "off"
                  ? [{ ...entry, state: "released" as const, releasedAt: now }]
                  : [entry],
          },
        ]
      : [];
    return {
      here,
      machines: [
        ...["studio", "build", "office"].map((label, i) => {
          const environmentId = EnvironmentId.make(label);
          return {
            environmentId,
            label,
            receipt: {
              environmentId,
              revision: 1,
              checked: now,
              records: i
                ? records.map((r) => ({
                    ...r,
                    decision: remote,
                    trigger: r.trigger ? remote : null,
                    entries: [],
                  }))
                : records,
              readings,
            },
          };
        }),
        { label: "Test server", environmentId: EnvironmentId.make("test"), receipt: null },
      ],
    };
  }
  it("keeps the draft editable after a rejected save and lets the owner retry a failed send", async () => {
    using _state = setup();
    const query = serverEnvironment.pauseReport({ environmentId: here, input: {} });
    testState.connections.set(serverEnvironment.configValueAtom(here), {
      environment: { capabilities: { usagePauseRules: true } },
      settings: { usagePauseRules: { rules: [], proposal: null } },
    });
    testState.connections.set(
      environmentSession.sessionStateAtom(here),
      AsyncResult.success({
        authenticated: true,
        permissions: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
      }),
    );
    testState.connections.set(query, AsyncResult.success(report()));
    testState.change
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce({ _tag: "Success" });
    await using screen = await render(<UsagePause environmentId={here} />);
    const button = (name: string) => screen.getByRole("button", { name, exact: true });
    await button("Add rule").click();
    await button("Preview only").click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    await expect.element(screen.getByLabelText("Combined floor")).toHaveValue(150);
    expect(testState.refresh).not.toHaveBeenCalled();
    await button("Preview only").click();
    await expect.element(button("Add rule")).toBeVisible();
    expect(testState.refresh).toHaveBeenCalledTimes(1);
    testState.connections.set(query, AsyncResult.success(report(rule)));
    testState.change
      .mockResolvedValueOnce({ _tag: "Failure" })
      .mockResolvedValueOnce({ _tag: "Success" });
    await screen.rerender(<UsagePause environmentId={here} threadId={entry.threadId} />);
    await button("Send anyway").click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(testState.refresh).toHaveBeenCalledTimes(1);
    await button("Send anyway").click();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    expect(testState.change).toHaveBeenLastCalledWith({
      environmentId: here,
      input: { runId: entry.runId },
    });
    expect(testState.refresh).toHaveBeenCalledTimes(2);
  });

  it("previews without enabling, shows unknown machines, and scopes the send and resume actions", async () => {
    const save = vi.fn(async (_settings: PauseSettings) => true);
    const panel = (selected?: PauseRule) => (
      <PausePanel
        report={report(selected)}
        settings={{ rules: selected ? [selected] : [], proposal: null }}
        save={save}
      />
    );
    await using screen = await render(panel());
    const button = (name: string) => screen.getByRole("button", { name, exact: true });
    await button("Add rule").click();
    await expect.element(screen.getByLabelText("Combined floor")).toHaveValue(150);
    await expect.element(screen.getByLabelText("Fallback")).toHaveValue(50);
    await button("Preview only").click();
    const preview = save.mock.calls[0]?.[0].rules[0];
    expect(preview).toMatchObject({
      mode: "preview",
      floor: 150,
      fallback: 50,
      expected: ["account-0", "account-1"],
    });
    await screen.rerender(panel(preview));
    await expect.element(screen.getByText(/Would have paused/)).toBeVisible();
    await expect.element(screen.getByText(/150% left · limit reached/).first()).toBeVisible();
    await button("Turn on").click();
    expect(save.mock.lastCall?.[0].rules[0]).toMatchObject({ mode: "on" });
    await screen.rerender(panel(rule));
    await screen.getByText(/3 of 4 machines confirmed · Test server unknown/).click();
    await expect.element(screen.getByText("Profile 0", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("build, office")).toBeVisible();
    await expect.element(screen.getByText(/Nothing to pause/)).toBeVisible();
    await expect.element(screen.getByText("1 held", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /\b0 (stopped|interrupted|still running|held)/,
    );
    await expect
      .element(screen.getByRole("link", { name: "Choose plants" }))
      .toHaveAttribute("href", "/studio/plants");
    await button("Send anyway").click();
    expect(save.mock.lastCall?.[0].rules[0]).toEqual({
      ...rule,
      allow: [{ environmentId: here, runId: entry.runId }],
    });
    await button("Resume and turn off rule").click();
    expect(save.mock.lastCall?.[0].rules).toEqual([{ ...rule, mode: "off" }]);
  });

  it("turns a rule back on with the same limits and a fresh activation", async () => {
    const off: PauseRule = {
      ...rule,
      mode: "off",
      allow: [{ environmentId: here, runId: entry.runId }],
      expected: ["account-0", "account-1"],
    };
    const save = vi.fn(async (_settings: PauseSettings) => true);
    await using screen = await render(
      <PausePanel report={report(off)} settings={{ rules: [off], proposal: null }} save={save} />,
    );
    await expect.element(screen.getByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
    await screen.getByText(/Test server unknown · Details/).click();
    await expect.element(screen.getByText("Allowed to start", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Turn on" }).click();
    const next = save.mock.calls[0]?.[0].rules;
    expect(next).toHaveLength(1);
    expect(next?.[0]).toEqual({ ...off, id: expect.any(String), mode: "on", allow: [] });
    expect(next?.[0]?.id).not.toBe(off.id);
  });

  it("distinguishes held starts from stopped work and retains different machine readings", async () => {
    const limited = { ...rule, fallback: null };
    const partial: PauseDecision = {
      ...combined,
      reason: "incomplete",
      total: 70,
      readings: [readings[0]!, { ...readings[1]!, label: "Library", left: null }],
    };
    await using screen = await render(
      <PausePanel
        report={report(limited, partial, combined)}
        settings={{ rules: [limited], proposal: null }}
      />,
    );
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(
        "Codex · Holding new work · couldn’t read Library. Running work continues.",
      );
    await screen.getByText(/Test server unknown · Details/).click();
    expect(screen.getByText("Library", { exact: true }).elements()).toHaveLength(1);
    expect(screen.getByText("Profile 1", { exact: true }).elements()).toHaveLength(2);
  });

  it("keeps readings and receipts available at phone width without write access", async () => {
    await page.viewport(390, 844);
    await using screen = await render(
      <PausePanel report={report(rule)} settings={{ rules: [rule], proposal: null }} />,
    );
    await screen.getByText(/Test server unknown · Details/).click();
    await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Codex · Paused at 150% left until you resume");
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(390);
  });
});
