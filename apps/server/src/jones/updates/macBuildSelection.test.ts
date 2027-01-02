// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { SIGNED_MAC_WORKFLOW } from "../cloud/macBuild.ts";
import {
  INSTALLED_VERSION,
  macBinding,
  makeMacHome,
  NEXT_SOURCE,
  writeMacState,
} from "../cloud/macHome.testkit.ts";
import { approveSignedMacMove, SIGNED_MAC_MOVE_FILE } from "../cloud/signedMacMove.ts";
import { selectMacBuild } from "./macBuildSelection.ts";

const SIGNED = { desktopBundleIdentifier: "com.jonessystems.jonescode" };
const other = "9".repeat(40);
const removals: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const remove of removals.splice(0)) await remove();
});
const home = async (...args: Parameters<typeof makeMacHome>) => {
  const mac = await makeMacHome(...args);
  removals.push(mac.remove);
  return mac.base;
};

it("looks for ad-hoc builds on an ad-hoc Mac, exactly as before", async () => {
  const base = await home();
  expect(await selectMacBuild(base, INSTALLED_VERSION, undefined)).toEqual({});
  expect(await selectMacBuild(base, INSTALLED_VERSION, NEXT_SOURCE)).toEqual({});
  await NodeFSP.writeFile(NodePath.join(base, "runtime", SIGNED_MAC_MOVE_FILE), "{", {
    mode: 0o600,
  });
  expect(await selectMacBuild(base, INSTALLED_VERSION, NEXT_SOURCE)).toEqual({});
});

it("looks for the signed build of only the approved source, until an install uses the approval", async () => {
  const base = await home();
  await approveSignedMacMove(await macBinding(base), NEXT_SOURCE);
  const approved = { ...SIGNED, targetSource: NEXT_SOURCE };
  expect(await selectMacBuild(base, INSTALLED_VERSION, undefined)).toEqual(approved);
  expect(await selectMacBuild(base, INSTALLED_VERSION, NEXT_SOURCE)).toEqual(approved);
  expect(await selectMacBuild(base, INSTALLED_VERSION, other)).toEqual({});
  await writeMacState(base, INSTALLED_VERSION, "11111111-1111-4111-8111-111111111111");
  expect(await selectMacBuild(base, INSTALLED_VERSION, NEXT_SOURCE)).toEqual({});
});

it("always looks for signed builds on a signed Mac", async () => {
  const base = await home(SIGNED_MAC_WORKFLOW);
  expect(await selectMacBuild(base, INSTALLED_VERSION, undefined)).toEqual(SIGNED);
  expect(await selectMacBuild(base, INSTALLED_VERSION, other)).toEqual(SIGNED);
});
