import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeSparseServerSettings,
  DEFAULT_SERVER_SETTINGS,
  encodeSparseServerSettings,
  ServerSettings,
  ServerSettingsPatch,
} from "../settings.ts";

const selection = {
  instanceId: "codex-work",
  model: "gpt-test",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ],
};

const decode = Schema.decodeSync(ServerSettings);
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("Dispatcher default model setting", () => {
  it("is unset when a server or settings file does not have it", () => {
    expect(decode({}).dispatcherDefaultModelSelection).toBeNull();
    expect(encodeSparseServerSettings(DEFAULT_SERVER_SETTINGS)).not.toHaveProperty(
      "dispatcherDefaultModelSelection",
    );
  });

  it("round-trips the instance, model and options, and accepts null to clear", () => {
    const settings = decode({
      dispatcherDefaultModelSelection: selection,
    });
    const restored = decodeSparseServerSettings(encodeSparseServerSettings(settings));
    expect(restored.dispatcherDefaultModelSelection).toEqual(selection);
    expect(
      decodePatch({ dispatcherDefaultModelSelection: null }).dispatcherDefaultModelSelection,
    ).toBeNull();
    expect(() => decodePatch({ dispatcherDefaultModelSelection: "gpt-test" })).toThrow();
  });
});
