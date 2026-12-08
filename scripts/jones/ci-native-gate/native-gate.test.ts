// @effect-diagnostics nodeBuiltinImport:off - Reads the checked-in workflows and lockfile the gate decides from.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  GATE_PREFIX,
  PROFILES,
  decide,
  globToRegExp,
  isTestOnly,
  lockfileClosure,
  lockfileImpact,
  parseLockfile,
  pullRequestPaths,
} from "./native-gate.mjs";
// Type-only import of the companion declarations, so unused-file checks see them referenced.
import type { GateProfile } from "./native-gate.d.mts";

const root = new URL("../../../", import.meta.url);
const text = (path: string) => NodeFS.readFileSync(new URL(path, root), "utf8");
const workflows = {
  "desktop-artifact": text(PROFILES["desktop-artifact"].workflow),
  "thread-monitor": text(PROFILES["thread-monitor"].workflow),
};
type Read = (side: "base" | "head", path: string) => string | null;
const noRead: Read = () => {
  throw new Error("unexpected read");
};
const gate = (profile: keyof typeof workflows, paths: string[], read: Read = noRead) =>
  decide({ profile, workflowText: workflows[profile], paths, read });

const lockfile = (overrides: { desktopDep?: string; mobileDep?: string; settings?: string } = {}) =>
  [
    "---",
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    configDependencies: {}",
    "",
    "---",
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    `  autoInstallPeers: ${overrides.settings ?? "true"}`,
    "",
    "importers:",
    "",
    "  .:",
    "    devDependencies:",
    "      typescript:",
    "        specifier: 'catalog:'",
    "        version: '@tsc-rs/typescript@0.8.0'",
    "",
    "  apps/desktop:",
    "    dependencies:",
    "      '@t3tools/shared':",
    "        specifier: workspace:*",
    "        version: link:../../packages/shared",
    "",
    "  apps/server: {}",
    "",
    "  apps/web: {}",
    "",
    "  scripts: {}",
    "",
    "  apps/mobile:",
    "    dependencies:",
    "      mobile-only:",
    "        specifier: ^1.0.0",
    `        version: ${overrides.mobileDep ?? "1.0.0"}`,
    "",
    "  packages/shared:",
    "    dependencies:",
    "      left-pad:",
    "        specifier: ^1.0.0",
    `        version: ${overrides.desktopDep ?? "1.0.0"}(peer@2.0.0)`,
    "",
    "packages:",
    "",
    "  '@tsc-rs/typescript@0.8.0':",
    "    resolution: {integrity: sha512-a}",
    "",
    `  left-pad@${overrides.desktopDep ?? "1.0.0"}:`,
    "    resolution: {integrity: sha512-b}",
    "",
    `  mobile-only@${overrides.mobileDep ?? "1.0.0"}:`,
    "    resolution: {integrity: sha512-c}",
    "",
    "  deep@3.0.0:",
    "    resolution: {integrity: sha512-d}",
    "",
    "snapshots:",
    "",
    "  '@tsc-rs/typescript@0.8.0': {}",
    "",
    `  left-pad@${overrides.desktopDep ?? "1.0.0"}(peer@2.0.0):`,
    "    dependencies:",
    "      deep: 3.0.0",
    "",
    `  ? mobile-only@${overrides.mobileDep ?? "1.0.0"}`,
    "  : dependencies:",
    "      deep: 3.0.0",
    "",
    "  deep@3.0.0: {}",
    "",
  ].join("\n");

const roots: GateProfile["lockfileImporters"] = PROFILES["desktop-artifact"].lockfileImporters;

describe("path filters", () => {
  it("follows GitHub glob semantics", () => {
    expect(
      globToRegExp("apps/server/src/jones/cloud/qualifiedBackup*.ts").test(
        "apps/server/src/jones/cloud/qualifiedBackupPlan.ts",
      ),
    ).toBe(true);
    expect(
      globToRegExp("scripts/jones/updates/desktop-worker-smoke*").test(
        "scripts/jones/updates/desktop-worker-smoke/x.ts",
      ),
    ).toBe(false);
    expect(globToRegExp("apps/desktop/**").test("apps/desktop/a/b/c.ts")).toBe(true);
    expect(globToRegExp("vite.config.ts").test("apps/web/vite.config.ts")).toBe(false);
  });

  it("reads each profile's workflow, which also triggers on gate changes", () => {
    for (const workflow of Object.values(workflows)) {
      const paths = pullRequestPaths(workflow);
      expect(paths).toContain(`${GATE_PREFIX}**`);
      expect(paths.length).toBeGreaterThan(10);
    }
    expect(() => pullRequestPaths("on:\n  push:\n")).toThrow("No pull_request path filter");
  });

  it("keeps direct thread-monitor inputs in the trigger and names the tests its job runs", () => {
    const profile = PROFILES["thread-monitor"];
    const paths = pullRequestPaths(workflows["thread-monitor"]);
    expect(profile.directPatterns?.length).toBeGreaterThan(5);
    for (const pattern of profile.directPatterns ?? []) expect(paths).toContain(pattern);
    for (const test of profile.executedTests) {
      expect(NodeFS.existsSync(new URL(test, root)), test).toBe(true);
      expect(workflows["thread-monitor"]).toContain(test);
    }
  });

  it("classifies test sources", () => {
    expect(isTestOnly("apps/server/src/jones/updates/x.test.ts")).toBe(true);
    expect(isTestOnly("apps/web/src/a.browser.test.tsx")).toBe(true);
    expect(isTestOnly("scripts/jones/updates/a.node-test.mjs")).toBe(true);
    expect(isTestOnly("apps/desktop/src/__tests__/helper.ts")).toBe(true);
    expect(isTestOnly("apps/server/src/jones/updates/testSupport.ts")).toBe(false);
    expect(isTestOnly("apps/server/src/jones/updates/x.test-support.ts")).toBe(false);
  });
});

describe("desktop-artifact decisions", () => {
  it("skips test-only and unrelated changes", () => {
    expect(
      gate("desktop-artifact", [
        "apps/server/src/jones/updates/installDoctor.test.ts",
        "apps/desktop/src/jones/updates/JonesDesktopUpdates.test.ts",
        "docs/operations/development.md",
        "apps/web/src/components/ChatView.tsx",
      ]).macos,
    ).toBe(false);
  });

  it("skips a picker consumer-only change, as the picker's own applicability check does", () => {
    expect(
      gate("desktop-artifact", [
        ".github/workflows/jones-packaged-picker.yml",
        "scripts/jones/updates/packaged-picker-smoke.ts",
      ]).macos,
    ).toBe(false);
  });

  it("runs for a non-test DMG input, the workflow, the gate or either side of a rename", () => {
    for (const paths of [
      ["apps/server/src/jones/updates/installDoctor.ts"],
      ["apps/desktop/package.json"],
      [".github/workflows/artifact-desktop-mac.yml"],
      [`${GATE_PREFIX}native-gate.mjs`],
      [`${GATE_PREFIX}native-gate.test.ts`],
      ["docs/moved.ts", "apps/desktop/src/old.ts"],
      ["package.json"],
      ["scripts/lib/public-config.ts"],
    ])
      expect(gate("desktop-artifact", paths).macos, paths.join(",")).toBe(true);
  });

  it("runs when the diff is empty or the path filter cannot be read", () => {
    expect(gate("desktop-artifact", []).macos).toBe(true);
    expect(
      decide({ profile: "desktop-artifact", workflowText: "on:\n", paths: ["a"], read: noRead })
        .macos,
    ).toBe(true);
    expect(decide({ profile: "nope", workflowText: "", paths: ["a"], read: noRead }).macos).toBe(
      true,
    );
  });

  it("reads the lockfile and skips only changes outside the desktop install closure", () => {
    const read = (after: string) => (side: "base" | "head") =>
      side === "base" ? lockfile() : after;
    expect(
      gate("desktop-artifact", ["pnpm-lock.yaml"], read(lockfile({ mobileDep: "1.1.0" }))).macos,
    ).toBe(false);
    expect(
      gate("desktop-artifact", ["pnpm-lock.yaml"], read(lockfile({ desktopDep: "1.1.0" }))).macos,
    ).toBe(true);
    expect(
      gate("desktop-artifact", ["pnpm-lock.yaml"], read(lockfile({ settings: "false" }))).macos,
    ).toBe(true);
    expect(gate("desktop-artifact", ["pnpm-lock.yaml"], read("not a lockfile")).macos).toBe(true);
    const withoutDesktop = lockfile({ mobileDep: "1.1.0" }).replace("  apps/server: {}\n", "");
    expect(gate("desktop-artifact", ["pnpm-lock.yaml"], read(withoutDesktop)).macos).toBe(true);
    expect(gate("desktop-artifact", ["pnpm-lock.yaml"], () => null).macos).toBe(true);
    expect(
      gate("desktop-artifact", ["pnpm-lock.yaml"], () => {
        throw new Error("fetch failed");
      }).macos,
    ).toBe(true);
  });
});

describe("thread-monitor decisions", () => {
  it("runs for the monitor's own sources and executed smoke tests", () => {
    for (const path of [
      "apps/desktop/src/jones/threadMonitor/window.ts",
      "apps/desktop/scripts/jones-thread-monitor-mac-smoke.test.mjs",
      "apps/web/thread-monitor.html",
    ])
      expect(gate("thread-monitor", [path]).macos, path).toBe(true);
  });

  it("leaves shared inputs and unexecuted monitor tests to the nightly run", () => {
    expect(
      gate("thread-monitor", [
        "apps/server/src/orchestration-v2/Orchestrator.ts",
        "packages/contracts/src/index.ts",
        "apps/server/src/jones/threadMonitor/projection.test.ts",
      ]).macos,
    ).toBe(false);
  });
});

describe("lockfile closure", () => {
  it("follows workspace links and snapshot dependencies, including explicit long keys", () => {
    const parsed = parseLockfile(lockfile());
    const closure = lockfileClosure(parsed, roots);
    expect([...closure.importers].sort()).toEqual([
      ".",
      "apps/desktop",
      "apps/server",
      "apps/web",
      "packages/shared",
      "scripts",
    ]);
    expect([...closure.identities].sort()).toEqual([
      "@tsc-rs/typescript@0.8.0",
      "deep@3.0.0",
      "left-pad@1.0.0",
    ]);
    expect(parsed.snapshotEdges.get("mobile-only@1.0.0")).toEqual(["deep@3.0.0"]);
  });

  it("counts a shared transitive package reached from the desktop closure", () => {
    const changed = lockfile().replace(
      "  deep@3.0.0: {}",
      "  deep@3.0.0:\n    dependencies:\n      left-pad: 1.0.0(peer@2.0.0)",
    );
    expect(lockfileImpact(lockfile(), changed, roots).impact).toBe(true);
  });

  it("parses the repository lockfile and reaches desktop dependencies", () => {
    const parsed = parseLockfile(text("pnpm-lock.yaml"));
    const closure = lockfileClosure(parsed, roots);
    expect(closure.importers.has("packages/shared")).toBe(true);
    expect([...closure.identities].some((identity) => identity.startsWith("electron@"))).toBe(true);
    expect(lockfileImpact(text("pnpm-lock.yaml"), text("pnpm-lock.yaml"), roots).impact).toBe(
      false,
    );
  });
});

describe("workflow wiring", () => {
  const artifact = workflows["desktop-artifact"];
  it("builds the DMG unless the gate explicitly answers false", () => {
    expect(artifact).toContain("needs.nightly_preflight.outputs.macos != 'false'");
    expect(artifact).toContain(
      "node scripts/jones/ci-native-gate/native-gate.mjs desktop-artifact",
    );
    const picker = text(".github/workflows/jones-packaged-picker.yml");
    expect(picker).toContain("needs.producer_gate.outputs.macos != 'false'");
    expect(picker).toContain("node scripts/jones/ci-native-gate/native-gate.mjs desktop-artifact");
    expect(workflows["thread-monitor"]).toContain("needs.native_gate.outputs.macos != 'false'");
    expect(workflows["thread-monitor"]).toContain("native-gate.mjs thread-monitor");
  });

  it("starts the picker whenever the producer can build", () => {
    const producer = pullRequestPaths(artifact);
    const picker = pullRequestPaths(text(".github/workflows/jones-packaged-picker.yml"));
    for (const pattern of producer)
      expect(
        picker.some((candidate) => candidate === pattern || globToRegExp(candidate).test(pattern)),
        pattern,
      ).toBe(true);
  });
});
