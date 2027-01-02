// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { signingRequirement } from "../../../../../scripts/jones/signing/policy.ts";
import { claimsSignedMacBuild, SIGNED_MAC_REQUIREMENT, verifySignedMacApp } from "./macBuild.ts";

let app = "";
beforeEach(async () => {
  app = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-mac-build-"));
  await NodeFSP.mkdir(NodePath.join(app, "Contents"));
});
afterEach(() => NodeFSP.rm(app, { recursive: true, force: true }));
const staple = () =>
  NodeFSP.writeFile(NodePath.join(app, "Contents", "CodeResources"), "synthetic ticket");

it("holds the host to the identity the signing workflow signs with", () => {
  expect(SIGNED_MAC_REQUIREMENT).toBe(signingRequirement("com.jonessystems.jonescode"));
});

it("asks Gatekeeper and codesign about the stapled app", async () => {
  await staple();
  const commands: string[][] = [];
  await verifySignedMacApp(app, async (command, args) => {
    commands.push([command, ...args]);
  });
  expect(commands).toEqual([
    ["/usr/sbin/spctl", "--assess", "--type", "execute", app],
    [
      "/usr/bin/codesign",
      "--verify",
      "--deep",
      "--strict",
      "-R",
      `=${SIGNED_MAC_REQUIREMENT} and notarized`,
      app,
    ],
  ]);
});

it("refuses an app without a stapled ticket before running anything", async () => {
  const run = async () => {
    throw new Error("No command expected.");
  };
  await expect(verifySignedMacApp(app, run)).rejects.toThrow("no stapled notarization ticket");
});

it.each(["/usr/sbin/spctl", "/usr/bin/codesign"])(
  "refuses an app that %s refuses",
  async (tool) => {
    await staple();
    await expect(
      verifySignedMacApp(app, async (command) => {
        if (command === tool) throw new Error("synthetic refusal");
      }),
    ).rejects.toThrow("synthetic refusal");
  },
);

it("accepts only a manifest that claims the whole signature", () => {
  const manifest = {
    signed: true,
    notarized: true,
    bundleIdentifier: "com.jonessystems.jonescode",
    teamId: "2CUPSQS986",
  };
  expect(claimsSignedMacBuild(manifest)).toBe(true);
  for (const change of [
    { signed: false },
    { notarized: undefined },
    { bundleIdentifier: "com.t3tools.t3code" },
    { teamId: "0000000000" },
  ])
    expect(claimsSignedMacBuild({ ...manifest, ...change })).toBe(false);
});
