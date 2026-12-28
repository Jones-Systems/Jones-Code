/* oxlint-disable t3code/no-mock-soup-in-tests -- Replaces only environment settings, session scope, and registry query transport; AddProviderInstanceWizard, AcpRegistrySearchStep, Menu, and ProviderSettingsForm are real. */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  mutate: vi.fn(),
  onOpenChange: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ providerInstances: {} })) as never,
  usePersistEnvironmentProviderInstanceMutation: (() => state.mutate) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { agents: [] },
    isPending: false,
    error: null,
    refresh: state.refresh,
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => vi.fn()) as never,
}));

import { AddProviderInstanceDialog } from "./AddProviderInstanceWizard";

describe("AddProviderInstanceWizard local ACP flow", () => {
  it("opens Run a local command from the Set up manually menu and submits Command and arguments", async () => {
    state.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
    state.onOpenChange.mockReset();

    await using _screen = await render(
      <AddProviderInstanceDialog
        open
        environmentId={EnvironmentId.make("local-env")}
        environmentLabel="Local environment"
        onOpenChange={state.onOpenChange}
      />,
    );

    const dialog = page.getByRole("dialog", { name: "Add provider", exact: true });
    await expect.element(dialog).toBeVisible();

    await dialog.getByRole("button", { name: "Show more", exact: true }).click();
    await dialog.getByRole("button", { name: "Set up manually", exact: true }).click();
    await page.getByRole("menuitem", { name: "Run a local command", exact: true }).click();

    const command = dialog.getByLabelText("Command", { exact: true });
    await userEvent.fill(command, "/usr/bin/node");
    await userEvent.tab();

    const args = ["/harness/acp-stub-agent.mjs", "--state-dir", "/scratch/tmp/je06"];
    for (const [index, value] of args.entries()) {
      await dialog.getByRole("button", { name: "Add argument", exact: true }).click();
      const input = dialog.getByLabelText(`Argument ${index + 1}`, { exact: true });
      await userEvent.fill(input, value);
      await userEvent.tab();
    }

    await dialog.getByRole("button", { name: "Next", exact: true }).click();
    await userEvent.fill(dialog.getByLabelText("Label", { exact: true }), "JE06 Local");
    const instanceId = (
      dialog.getByLabelText("Instance ID", { exact: true }).element() as HTMLInputElement
    ).value;
    expect(instanceId).toBe("acpRegistry_je06_local");

    await dialog.getByRole("button", { name: "Add instance", exact: true }).click();
    await vi.waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(1));
    expect(state.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_je06_local",
      instance: {
        driver: "acpRegistry",
        enabled: true,
        displayName: "JE06 Local",
        config: {
          source: "local",
          commandPath: "/usr/bin/node",
          commandArgs: args,
        },
      },
    });
    expect(state.onOpenChange).toHaveBeenCalledWith(false);
  });
});
