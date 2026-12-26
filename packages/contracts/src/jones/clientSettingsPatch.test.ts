import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ClientSettingsPatch, ClientSettingsSchema } from "../settings.ts";

const decodePatch = Schema.decodeUnknownSync(ClientSettingsPatch);

// Upstream derives the patch type from ClientSettings; Jones keeps a runtime decoder,
// so every client setting must stay patchable through it.
describe("client settings patch decoder", () => {
  it("covers every client setting", () => {
    expect(Object.keys(ClientSettingsPatch.fields).toSorted()).toEqual(
      Object.keys(ClientSettingsSchema.fields).toSorted(),
    );
  });

  it("leaves omitted settings absent instead of filling defaults", () => {
    expect(decodePatch({})).toEqual({});
    expect(decodePatch({ keepRunningInTray: true })).toEqual({ keepRunningInTray: true });
    expect(decodePatch({ labsWarningAccepted: true })).toEqual({ labsWarningAccepted: true });
  });
});
