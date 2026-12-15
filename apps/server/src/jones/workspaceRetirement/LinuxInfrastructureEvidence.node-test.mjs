import { installEffectSeam } from "./EffectSeam.node-test-support.mjs";
installEffectSeam();
const { test } = await import("node:test");
const { nativePlatform } = await import("./Filesystem.ts");
const { infrastructureCases, linuxHelperCases } =
  await import("./LinuxInfrastructureEvidence.testkit.ts");
for (const [name, run] of Object.entries(linuxHelperCases))
  test(name, { skip: nativePlatform !== "linux" && "Requires Linux socket credentials" }, run);
for (const [name, run] of Object.entries(infrastructureCases)) test(name, run);
