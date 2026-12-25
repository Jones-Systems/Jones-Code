/* oxlint-disable t3code/no-mock-soup-in-tests -- the row reads scoped settings and live provider state */
import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DispatcherModelSettings } from "./DispatcherModelSettings";

const environmentId = EnvironmentId.make("host");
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
const state = vi.hoisted(() => ({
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
    dispatcherDefaultModelSelection: state.saved,
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("~/components/settings/SettingsScopeContext"), async (original) => ({
  ...(await original()),
  // Built per call: the module mock loads before this file's constants exist.
  useSettingsScope: (() => {
    const target = {
      environmentId,
      label: "Host",
      projectId: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    };
    return { target, targets: [target] };
  }) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map([[environmentId, [provider]]]),
}));
// A writable primary environment, so the server-scoped row is interactive.
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));

const reset = { name: "Reset Dispatcher model to default" };

it("shows that new Dispatchers copy the previous one, then saves a model with its effort", async () => {
  state.saved = null;
  state.update.mockClear();
  await using screen = await render(<DispatcherModelSettings />);
  await expect.element(screen.getByRole("button", reset)).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Same as previous", exact: true }).click();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("option", { name: /GPT-Test/ }).click();
  await page.getByRole("radio", { name: "High", exact: true }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    dispatcherDefaultModelSelection: saved,
  });
});

it("shows the saved model and effort, and resets to copying the previous Dispatcher", async () => {
  state.saved = saved;
  state.update.mockClear();
  await using screen = await render(<DispatcherModelSettings />);
  const trigger = screen.getByTestId("provider-model-picker");
  await expect.element(trigger.getByText("High", { exact: true })).toBeVisible();
  await screen.getByRole("button", reset).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({ dispatcherDefaultModelSelection: null });
});
