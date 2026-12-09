import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ExecutionEnvironmentCapabilities } from "../environment.ts";
import { ServerSettings, ServerSettingsPatch } from "../settings.ts";

describe("provider update settings across server versions", () => {
  it("defaults existing settings on, preserves opt-outs, and keeps the capability optional", () => {
    const decode = Schema.decodeUnknownSync(ServerSettings);
    const patch = Schema.decodeUnknownSync(ServerSettingsPatch);
    const encode = Schema.encodeSync(ServerSettings);
    expect(decode({}).autoUpdateProviders).toBe(true);
    expect(decode(encode(decode(patch({ autoUpdateProviders: false })))).autoUpdateProviders).toBe(
      false,
    );
    expect(patch({ enableProviderUpdateChecks: false })).not.toHaveProperty("autoUpdateProviders");
    expect(() => patch({ autoUpdateProviders: "false" })).toThrow();
    const optionalCapability = Schema.Struct({
      providerAutoUpdate: ExecutionEnvironmentCapabilities.fields.providerAutoUpdate,
    });
    const readCapability = Schema.decodeUnknownSync(optionalCapability);
    expect(readCapability({})).not.toHaveProperty("providerAutoUpdate");
    expect(readCapability({ providerAutoUpdate: true })).toEqual({ providerAutoUpdate: true });
  });
});
