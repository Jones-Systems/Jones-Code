/* oxlint-disable t3code/no-mock-soup-in-tests -- the save and the grants come from the connection runtime, which has no server to talk to here. */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const { save } = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => save) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

import { AddCodexAccountDialog } from "~/components/settings/AddCodexAccountDialog";

const claude = {
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Added on the phone",
};

it("keeps an account that another device added meanwhile", async () => {
  // This page has not heard of the other device's account yet.
  let stored: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [ProviderInstanceId.make("claude_phone")]: claude },
  };
  save.mockImplementation(async ({ input }) => {
    stored = applyServerSettingsPatch(stored, input.patch);
    const mutation = input.providerInstanceMutation;
    if (mutation?.operation === "create") {
      stored = {
        ...stored,
        providerInstances: {
          ...stored.providerInstances,
          [mutation.instanceId]: mutation.instance,
        },
      };
    }
    return AsyncResult.success(stored);
  });
  await using _screen = await render(
    <AddCodexAccountDialog
      environmentId={EnvironmentId.make("add-chatgpt-account")}
      onClose={() => undefined}
      renderSetup={() => null}
    />,
    { router: false },
  );

  const proceed = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Continue",
  );
  await act(async () => proceed!.click());

  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(Object.values(stored.providerInstances).map((account) => account.displayName)).toEqual([
    "Added on the phone",
    "ChatGPT - Personal",
  ]);
});
