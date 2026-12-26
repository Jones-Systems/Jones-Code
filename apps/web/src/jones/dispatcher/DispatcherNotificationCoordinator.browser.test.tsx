/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "../../index.css";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { type useThreadShell } from "../../state/entities";
import { ToastProvider } from "../../components/ui/toast";
import { DispatcherModelSettings } from "./DispatcherModelSettings";
import { DispatcherNotificationCoordinator } from "./DispatcherNotificationCoordinator";
import type { DispatcherHost } from "./model";

const mocks = vi.hoisted(() => ({
  play: vi.fn(async () => {}),
  unlock: vi.fn(),
  notify: vi.fn(),
  latest: "ready",
  failedRunId: "first-run",
  observed: vi.fn<(environmentId: EnvironmentId) => unknown>(),
}));
vi.mock("./useDispatcherHosts", () => ({ readObservedDispatcherSlot: mocks.observed }));
vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  unlockNotificationAudio: mocks.unlock,
  playNotificationSound: mocks.play,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettingsHydrated: () => true,
  // A writable primary environment, so the server-scoped model row is interactive.
  usePrimarySettingsAvailable: () => true,
  useClientSettings: <T,>(select?: (settings: ClientSettings) => T): T => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, notificationMode: "off" } as const;
    return select ? select(settings) : (settings as T);
  },
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: () =>
    mocks.latest === "failed"
      ? ({
          latestRun: { runId: RunId.make(mocks.failedRunId), status: "failed" },
          runtime: {
            lastError: "Provider quota exhausted",
            lastErrorSource: mocks.failedRunId + "@1",
          },
        } as unknown as ReturnType<typeof useThreadShell>)
      : null,
}));

const environmentId = EnvironmentId.make("primary");
const threadId = ThreadId.make("dispatcher");
const time = "2026-12-06T00:00:00Z";
const slot = {
  slot: "primary",
  revision: 1,
  binding: { threadId, projectId: ProjectId.make("p"), threadCreatedAt: time, updatedAt: time },
  modelSummary: null,
  previousThreadId: null,
  status: "ready",
} as const;
const host = {
  environmentId,
  label: "Primary",
  available: true,
  canRotate: true,
  slot,
} satisfies DispatcherHost;
const failed = {
  ...host,
  slot: { ...slot, status: "needs_reset", issueReason: "run_failed" },
} satisfies DispatcherHost;

it("alerts once even with thread notifications off and opens or rotates the failed host", async () => {
  const open = vi.fn();
  const rotate = vi.fn();
  const setNotificationBadge = vi.fn(async () => {});
  const revealWindow = vi.fn(async () => {});
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  class TestNotification extends EventTarget {
    static permission = "granted";
    close() {}
    constructor(title: string, opts: NotificationOptions) {
      super();
      mocks.notify(title, opts, this);
    }
  }
  vi.stubGlobal("Notification", TestNotification);
  vi.stubGlobal("desktopBridge", {
    setNotificationBadge,
    revealWindow,
    getLocalEnvironmentEnabled: () => false,
    getLocalEnvironmentBootstraps: () => [],
    onNotificationBadgeClear: () => () => {},
  });
  function ui(value: DispatcherHost) {
    return (
      <ToastProvider>
        <DispatcherNotificationCoordinator
          hosts={[value]}
          ready
          onOpenThread={open}
          onRotate={rotate}
        />
      </ToastProvider>
    );
  }
  try {
    mocks.latest = "failed";
    await using screen = await render(ui(failed));
    expect(mocks.notify).not.toHaveBeenCalled();
    mocks.latest = "ready";
    await screen.rerender(ui(host));
    // Reconnect/replay of the same failed run stays suppressed.
    mocks.latest = "failed";
    await screen.rerender(ui(failed));
    expect(mocks.notify).not.toHaveBeenCalled();

    const checkout = {
      ...failed,
      slot: { ...failed.slot, issueReason: "checkout_unavailable" },
    } as const;
    await screen.rerender(ui(checkout));
    await expect.element(screen.getByText("Dispatcher needs checkout")).toBeVisible();
    await screen.rerender(ui(checkout));
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.play).toHaveBeenCalledTimes(1);
    expect(setNotificationBadge).toHaveBeenCalledWith({
      count: 1,
      image: null,
      source: "dispatcher",
    });
    const notification = mocks.notify.mock.calls[0]![2] as EventTarget;
    notification.dispatchEvent(new Event("click"));
    expect(revealWindow).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ environmentId, threadId });
    await userEvent.click(screen.getByRole("button", { name: "Rotate" }));
    expect(rotate).toHaveBeenCalledWith(checkout, checkout.slot);
    // A toast that outlived its slot rotates from the live revision.
    const live = { ...checkout.slot, revision: 2 };
    mocks.observed.mockReturnValueOnce(live);
    await userEvent.click(screen.getByRole("button", { name: "Rotate" }));
    expect(mocks.observed).toHaveBeenLastCalledWith(environmentId);
    expect(rotate).toHaveBeenLastCalledWith(checkout, live);

    mocks.failedRunId = "next-run";
    await screen.rerender(ui(failed));
    await expect.element(screen.getByText("Dispatcher turn failed")).toBeVisible();
    await expect.element(screen.getByText(/Provider quota exhausted/)).toBeVisible();
    expect(mocks.notify.mock.calls[0]?.[1]).toMatchObject({
      body: "Primary · The Dispatcher workspace or worktree is unavailable.",
      tag: expect.stringMatching(/^[a-f0-9]{16}$/),
    });
    expect(mocks.notify).toHaveBeenCalledTimes(2);

    // A recovery expected within moments stays quiet. A request it leaves behind does not.
    const runId = RunId.make("recovering-run");
    mocks.failedRunId = runId;
    await screen.rerender(
      ui({ ...failed, slot: { ...failed.slot, recovery: { runId, state: "recovering" } } }),
    );
    mocks.latest = "ready";
    const retired = ThreadId.make("retired-dispatcher");
    await screen.rerender(
      ui({
        ...host,
        slot: {
          ...slot,
          revision: 2,
          heldRequests: [{ threadId: retired, runId, failedAt: time, reason: "may_have_acted" }],
        },
      }),
    );
    await expect.element(screen.getByText("A Dispatcher request was not sent again")).toBeVisible();
    expect(mocks.notify).toHaveBeenCalledTimes(3);
  } finally {
    mocks.latest = "ready";
    vi.unstubAllGlobals();
    focus.mockRestore();
  }
});

// The Dispatcher model settings row reads scoped settings and live provider state.
const modelEnvironmentId = EnvironmentId.make("host");
const codex = ProviderInstanceId.make("codex");
const saved: ModelSelection = {
  instanceId: codex,
  model: "gpt-test",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const provider: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gpt-test",
      name: "GPT-Test",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            role: "reasoning",
            currentValue: "medium",
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
      }),
    },
  ],
};
const modelState = vi.hoisted(() => ({
  saved: null as ModelSelection | null,
  update: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
}));
vi.mock(import("~/components/settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    dispatcherDefaultModelSelection: modelState.saved,
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => modelState.update,
}));
vi.mock(import("~/components/settings/SettingsScopeContext"), async (original) => ({
  ...(await original()),
  // Built per call: the module mock loads before this file's constants exist.
  useSettingsScope: (() => {
    const target = {
      environmentId: modelEnvironmentId,
      label: "Host",
      projectId: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    };
    return { target, targets: [target] };
  }) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map([[modelEnvironmentId, [provider]]]),
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

const reset = { name: "Reset Dispatcher model to default" };

it("shows that new Dispatchers copy the previous one, then saves a model with its effort", async () => {
  modelState.saved = null;
  modelState.update.mockClear();
  await using screen = await render(<DispatcherModelSettings />);
  await expect.element(screen.getByRole("button", reset)).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Same as previous", exact: true }).click();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("option", { name: /GPT-Test/ }).click();
  await page.getByRole("radio", { name: "High", exact: true }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  expect(modelState.update).toHaveBeenCalledExactlyOnceWith({
    dispatcherDefaultModelSelection: saved,
  });
});

it("shows the saved model and effort, and resets to copying the previous Dispatcher", async () => {
  modelState.saved = saved;
  modelState.update.mockClear();
  await using screen = await render(<DispatcherModelSettings />);
  const trigger = screen.getByTestId("provider-model-picker");
  await expect.element(trigger.getByText("High", { exact: true })).toBeVisible();
  await screen.getByRole("button", reset).click();
  expect(modelState.update).toHaveBeenCalledExactlyOnceWith({
    dispatcherDefaultModelSelection: null,
  });
});
