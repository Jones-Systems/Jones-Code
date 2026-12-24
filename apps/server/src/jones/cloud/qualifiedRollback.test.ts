import { expect, it } from "vite-plus/test";

import { SERVICE_LAUNCHER_PROTOCOL } from "../../cloud/serviceProtocol.ts";
import { rollsBackQualified } from "./qualifiedRollback.ts";

const launcher = {
  protocol: SERVICE_LAUNCHER_PROTOCOL,
  childVersion: "0.1.16-preview.20261223.1.1",
  qualifiedUpdatesProtocol: 1,
  qualifiedRecoveryProtocol: 1,
} as const;
const { qualifiedRecoveryProtocol: _, ...withoutRecovery } = launcher;
const preview = "0.1.17-preview.20261224.1.1";

it.each([
  ["a Jones preview under a qualified launcher", launcher, 4, preview, true],
  ["a target outside the qualified flow", launcher, 4, "0.1.17-nightly.20261224.1", false],
  ["a legacy launcher protocol", launcher, 3, preview, false],
  ["a launcher without qualified recovery", withoutRecovery, 4, preview, false],
])("%s", (_name, context, launcherProtocol, targetVersion, expected) => {
  expect(rollsBackQualified({ launcher: context, launcherProtocol, targetVersion })).toBe(expected);
});
