import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { subagentAccountDisplayName } from "./accountDisplayName";

const instanceId = ProviderInstanceId.make("work-account");
const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const provider = { instanceId, driver: codex, displayName: "  Work Account  " };

describe("subagent account identity", () => {
  it.each([codex, claude])("resolves a matching %s account", (driver) => {
    expect(subagentAccountDisplayName({ ...provider, driver }, driver)).toBe("Work Account");
  });

  it("uses the same fallback account name as the composer", () => {
    expect(subagentAccountDisplayName({ ...provider, displayName: "Codex" }, codex)).toBe(
      "Work Account",
    );
  });

  it("does not identify a mismatched driver as the catalog account", () => {
    expect(subagentAccountDisplayName(provider, claude)).toBeUndefined();
  });

  it("does not label a remote child with its parent's account", () => {
    const remote = ProviderDriverKind.make("remote");
    expect(subagentAccountDisplayName(provider, remote)).toBeUndefined();
    expect(subagentAccountDisplayName({ ...provider, driver: remote }, remote)).toBeUndefined();
  });

  it("preserves fallback avatars for missing driver or provider", () => {
    expect(subagentAccountDisplayName(provider, undefined)).toBeUndefined();
    expect(subagentAccountDisplayName(undefined, codex)).toBeUndefined();
  });
});
