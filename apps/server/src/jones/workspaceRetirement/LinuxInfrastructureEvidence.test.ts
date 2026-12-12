import { test } from "vite-plus/test";
import { nativePlatform } from "./Filesystem.ts";
import { infrastructureCases, linuxHelperCases } from "./LinuxInfrastructureEvidence.testkit.ts";
test.skipIf(nativePlatform !== "linux").each(Object.entries(linuxHelperCases))("%s", (_name, run) =>
  run(),
);
test.each(Object.entries(infrastructureCases))("%s", (_name, run) => run());
