import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { createModelSelection } from "../model.ts";
import { applyServerSettingsPatch } from "../serverSettings.ts";

it("replaces the whole Dispatcher default, so a new model never keeps the old one's options", () => {
  const first = createModelSelection(ProviderInstanceId.make("codex"), "gpt-test", [
    { id: "reasoningEffort", value: "high" },
  ]);
  const second = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" };
  const set = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    dispatcherDefaultModelSelection: first,
  });
  expect(set.dispatcherDefaultModelSelection).toEqual(first);
  expect(applyServerSettingsPatch(set, {}).dispatcherDefaultModelSelection).toEqual(first);
  expect(
    applyServerSettingsPatch(set, { dispatcherDefaultModelSelection: second })
      .dispatcherDefaultModelSelection,
  ).toEqual(second);
  expect(
    applyServerSettingsPatch(set, { dispatcherDefaultModelSelection: null })
      .dispatcherDefaultModelSelection,
  ).toBeNull();
});
