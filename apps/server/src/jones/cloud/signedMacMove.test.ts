// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { adoptVerifiedStage } from "../updates/preparation/rebind.ts";
import { AD_HOC_MAC_WORKFLOW, SIGNED_MAC_WORKFLOW } from "./macBuild.ts";
import {
  INSTALLED_SOURCE,
  INSTALLED_VERSION,
  macBinding,
  macHost,
  makeMacHome,
  NEXT_SOURCE,
  stageMacBuild,
  writeMacState,
} from "./macHome.testkit.ts";
import { verifyStagedQualifiedRuntime, type StagedQualifiedRuntime } from "./qualifiedRuntime.ts";
import {
  approveSignedMacMove,
  readSignedMacMove,
  SIGNED_MAC_MOVE_FILE,
  SIGNED_MAC_MOVE_LIFETIME_MS,
  signedMacMoveRefusal,
} from "./signedMacMove.ts";

const LONG_AGO = Date.parse("2026-01-01T00:00:00Z");
const signed = {
  workflow: SIGNED_MAC_WORKFLOW,
  source: NEXT_SOURCE,
  version: "0.1.0-preview.20270101.202.1",
};
const adHoc = {
  workflow: AD_HOC_MAC_WORKFLOW,
  source: NEXT_SOURCE,
  version: "0.1.0-preview.20270101.201.1",
};

describe("moving a Mac from ad-hoc to signed builds", () => {
  let mac: Awaited<ReturnType<typeof makeMacHome>>;
  beforeEach(async () => {
    mac = await makeMacHome();
  });
  afterEach(() => mac.remove());
  const install = (staged: StagedQualifiedRuntime) =>
    adoptVerifiedStage({
      baseDir: mac.base,
      activeVersion: staged.binding.activeVersion,
      stagedHandle: staged.stagedHandle,
      staged,
    });

  it("keeps taking ad-hoc builds without an approval", async () => {
    const staged = await stageMacBuild(mac.base, adHoc);
    await expect(install(staged)).resolves.toEqual(staged);
    await expect(
      verifyStagedQualifiedRuntime(mac.base, INSTALLED_VERSION, staged.stagedHandle, macHost),
    ).resolves.toEqual(staged);
  });

  it("refuses a signed build until its exact source is approved", async () => {
    await expect(stageMacBuild(mac.base, signed)).rejects.toThrow("it was not approved");
    await approveSignedMacMove(await macBinding(mac.base), "9".repeat(40));
    await expect(
      signedMacMoveRefusal(await macBinding(mac.base), signed.source),
    ).resolves.toContain("names another source");
  });

  it("takes the approved build once, and a failed attempt leaves the Mac on ad-hoc builds", async () => {
    await approveSignedMacMove(await macBinding(mac.base), signed.source);
    const staged = await stageMacBuild(mac.base, signed);
    await expect(install(staged)).resolves.toEqual(staged);
    // The launcher records every install it accepts. This one returned to the previous build.
    await writeMacState(mac.base, INSTALLED_VERSION, "11111111-1111-4111-8111-111111111111");
    await expect(install(staged)).rejects.toThrow("already used the approval");
    // The launcher can still verify what it accepted while the trial runs.
    await expect(
      verifyStagedQualifiedRuntime(mac.base, INSTALLED_VERSION, staged.stagedHandle, macHost),
    ).resolves.toEqual(staged);
    await expect(stageMacBuild(mac.base, adHoc)).resolves.toMatchObject({
      receipt: { workflow: AD_HOC_MAC_WORKFLOW },
    });
  });

  it("holds an install whose approval ran out after the download", async () => {
    const binding = await macBinding(mac.base);
    await approveSignedMacMove(binding, signed.source);
    const staged = await stageMacBuild(mac.base, signed);
    await approveSignedMacMove(binding, signed.source, LONG_AGO);
    await expect(install(staged)).rejects.toThrow("the approval ran out");
    const at = (elapsed: number) =>
      readSignedMacMove(binding, LONG_AGO + elapsed).then((approval) => approval.state);
    expect(await at(SIGNED_MAC_MOVE_LIFETIME_MS - 1)).toBe("valid");
    expect(await at(SIGNED_MAC_MOVE_LIFETIME_MS)).toBe("expired");
    expect(await at(-1)).toBe("expired");
  });

  it("does not carry an approval over to another installed build or environment", async () => {
    const binding = await macBinding(mac.base);
    await approveSignedMacMove(binding, signed.source);
    for (const change of [
      { environmentId: "another-mac" },
      { activeVersion: "0.1.0-preview.20270101.150.1" },
      { activeSourceSha: "8".repeat(40) },
    ])
      expect((await readSignedMacMove({ ...binding, ...change })).state).toBe("other-host");
  });

  it("treats a damaged or shared approval as an error, never as permission", async () => {
    const binding = await macBinding(mac.base);
    const file = NodePath.join(mac.base, "runtime", SIGNED_MAC_MOVE_FILE);
    await NodeFSP.writeFile(file, '{"schema":1}', { mode: 0o600 });
    await expect(signedMacMoveRefusal(binding, signed.source)).rejects.toThrow("unreadable");
    await approveSignedMacMove(binding, signed.source);
    await NodeFSP.chmod(file, 0o644);
    await expect(stageMacBuild(mac.base, signed)).rejects.toThrow("ownership");
  });
});

describe("after the move", () => {
  let mac: Awaited<ReturnType<typeof makeMacHome>>;
  beforeEach(async () => {
    mac = await makeMacHome(SIGNED_MAC_WORKFLOW);
  });
  afterEach(() => mac.remove());

  it("takes signed builds without an approval", async () => {
    await expect(stageMacBuild(mac.base, signed)).resolves.toMatchObject({
      receipt: { workflow: SIGNED_MAC_WORKFLOW, installedSourceSha: INSTALLED_SOURCE },
    });
  });

  it("never goes back to an ad-hoc build, even with an approval for that source", async () => {
    await approveSignedMacMove(await macBinding(mac.base), adHoc.source);
    await expect(stageMacBuild(mac.base, adHoc)).rejects.toThrow("does not go back to an ad-hoc");
  });

  it("refuses in the launcher too, if an ad-hoc stage appears beside a signed build", async () => {
    const staged = await stageMacBuild(mac.base, signed);
    // The same stage, with its receipt rewritten to claim the ad-hoc workflow.
    const file = NodePath.join(
      mac.base,
      "runtime",
      "staged-updates",
      `${staged.stagedHandle}.json`,
    );
    await NodeFSP.writeFile(
      file,
      JSON.stringify({ ...staged, receipt: { ...staged.receipt, workflow: AD_HOC_MAC_WORKFLOW } }),
      { mode: 0o600 },
    );
    await expect(
      verifyStagedQualifiedRuntime(mac.base, INSTALLED_VERSION, staged.stagedHandle, macHost),
    ).rejects.toThrow("does not go back to an ad-hoc");
  });
});
