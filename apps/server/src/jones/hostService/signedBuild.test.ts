// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import {
  renderBootServicePlist,
  UPSTREAM_BOOT_SERVICE_IDENTITY,
  type BootServiceIdentity,
} from "../../cloud/bootService.ts";
import { publishServiceLauncher, serviceLauncherDir } from "../../serviceLauncher.ts";
import { publishLauncherCapabilityReceipt } from "../cloud/launcherCapability.ts";
import {
  AD_HOC_MAC_WORKFLOW,
  SIGNED_MAC_WORKFLOW,
  type DesktopMacWorkflow,
} from "../cloud/macBuild.ts";
import {
  INSTALLED_SOURCE,
  INSTALLED_VERSION,
  macHost,
  makeMacHome,
  NEXT_SOURCE,
  stageMacBuild,
  writeMacBuild,
  writeMacState,
} from "../cloud/macHome.testkit.ts";
import { readSignedMacMove } from "../cloud/signedMacMove.ts";
import { retainStagedSelection } from "../updates/stagedSelection.ts";
import { JONES_BOOT_SERVICE_IDENTITY } from "./identity.ts";
import {
  approveSignedBuild,
  inspectSignedBuild,
  planLauncherRestart,
  type SignedBuildHost,
} from "./signedBuild.ts";

const OLD_LAUNCHER = "0.1.0-preview.20261228.90.1";
const removals: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const remove of removals.splice(0)) await remove();
});

async function fixture(
  options: {
    readonly active?: DesktopMacWorkflow;
    readonly launcherVersion?: string;
    readonly acceptsSigned?: boolean;
    readonly identity?: BootServiceIdentity;
    readonly signature?: "refused";
  } = {},
) {
  const mac = await makeMacHome(options.active);
  removals.push(mac.remove);
  const { base, home } = mac;
  const launcherVersion = options.launcherVersion ?? INSTALLED_VERSION;
  if (launcherVersion !== INSTALLED_VERSION)
    await writeMacBuild(base, {
      workflow: AD_HOC_MAC_WORKFLOW,
      source: "7".repeat(40),
      version: launcherVersion,
    });
  const launcherDir = serviceLauncherDir(base);
  const program = NodePath.join(launcherDir, "t3");
  const openVersion = (version: string) =>
    publishServiceLauncher(
      launcherDir,
      NodePath.join(base, "runtime", "versions", version, "t3"),
      version,
    );
  await openVersion(INSTALLED_VERSION);
  await publishLauncherCapabilityReceipt({
    schema: 1,
    baseDir: base,
    launcherVersion,
    launcherPid: 101,
    launcherProtocol: 4,
    qualifiedUpdatesProtocol: 1,
    startupGateProtocol: 1,
    ...(options.acceptsSigned === false ? {} : { signedMacBuildProtocol: 1 as const }),
    childPid: 102,
    childVersion: INSTALLED_VERSION,
  });
  const agents = NodePath.join(home, "Library", "LaunchAgents");
  await NodeFSP.mkdir(agents, { recursive: true });
  const writeAgent = async (identity: BootServiceIdentity) => {
    const unitPath = NodePath.join(agents, `${identity.launchdLabel}.plist`);
    await NodeFSP.writeFile(
      unitPath,
      renderBootServicePlist(
        {
          baseDir: base,
          program: [program, "__service-launcher"],
          unitPath,
          logPath: NodePath.join(base, "boot.log"),
        },
        { homeDir: home, environmentPath: "/usr/bin:/bin" },
        identity,
      ),
    );
  };
  await writeAgent(options.identity ?? UPSTREAM_BOOT_SERVICE_IDENTITY);
  const host: SignedBuildHost = {
    ...macHost,
    home,
    cliVersion: INSTALLED_VERSION,
    run: async () => {
      if (options.signature === "refused") throw new Error("synthetic refusal");
    },
    processGuard: { uid: NodeOS.userInfo().uid, isOwnedLive: async () => true },
  };
  return { base, host, openVersion, writeAgent };
}

const approval = (baseDir: string, environmentId = "fixture-mac") =>
  readSignedMacMove({
    baseDir,
    environmentId,
    activeVersion: INSTALLED_VERSION,
    activeSourceSha: INSTALLED_SOURCE,
  });

it("walks a Mac with an old launcher through the whole move", async () => {
  const before = await fixture({ launcherVersion: OLD_LAUNCHER, acceptsSigned: false });
  const old = await inspectSignedBuild(before.base, before.host);
  expect(old).toMatchObject({
    activeBuild: "ad-hoc",
    launcher: { version: OLD_LAUNCHER, build: "ad-hoc", acceptsSignedBuild: false },
    service: { label: "com.t3tools.t3code.service", startsActiveBuild: true },
    approval: "none",
  });
  expect(old.next).toContain("Restart the launcher first");
  await expect(
    approveSignedBuild({ baseDir: before.base, sourceCommit: NEXT_SOURCE }, before.host),
  ).rejects.toThrow("too old to accept the signed build");
  expect((await approval(before.base)).state).toBe("none");

  const ready = await fixture();
  expect((await inspectSignedBuild(ready.base, ready.host)).next).toContain("Approve one source");
  await approveSignedBuild({ baseDir: ready.base, sourceCommit: NEXT_SOURCE }, ready.host);
  expect(await inspectSignedBuild(ready.base, ready.host)).toMatchObject({
    approval: "valid",
    approvedSource: NEXT_SOURCE,
  });

  const moved = await fixture({ active: SIGNED_MAC_WORKFLOW, launcherVersion: OLD_LAUNCHER });
  const installed = await inspectSignedBuild(moved.base, moved.host);
  expect(installed).toMatchObject({
    activeBuild: "signed",
    signature: "valid",
    launcher: { build: "ad-hoc" },
  });
  expect(installed.next).toContain("Restart the launcher");

  const done = await fixture({ active: SIGNED_MAC_WORKFLOW });
  expect(await inspectSignedBuild(done.base, done.host)).toMatchObject({
    launcher: { build: "signed" },
    next: expect.stringContaining("Nothing."),
  });
});

it("writes no approval on a dry run", async () => {
  const f = await fixture();
  const result = await approveSignedBuild(
    { baseDir: f.base, sourceCommit: NEXT_SOURCE, dryRun: true },
    f.host,
  );
  expect(result.approval).toBeUndefined();
  expect((await approval(f.base)).state).toBe("none");
});

it("refuses an approval that could not lead to the signed build", async () => {
  const f = await fixture();
  const approve = (sourceCommit: string, host = f.host) =>
    approveSignedBuild({ baseDir: f.base, sourceCommit }, host);
  await expect(approve("abc123")).rejects.toThrow("one full commit SHA");
  await expect(approve(INSTALLED_SOURCE)).rejects.toThrow("already runs that source");
  await expect(
    approve(NEXT_SOURCE, { ...f.host, cliVersion: "0.1.0-preview.20270101.150.1" }),
  ).rejects.toThrow("the installed build's own t3");
  await expect(approve(NEXT_SOURCE, { ...f.host, platform: "linux" })).rejects.toThrow(
    "Apple silicon",
  );
  await retainStagedSelection(
    await stageMacBuild(f.base, {
      workflow: AD_HOC_MAC_WORKFLOW,
      source: NEXT_SOURCE,
      version: "0.1.0-preview.20270101.201.1",
    }),
  );
  await expect(approve(NEXT_SOURCE)).rejects.toThrow("already downloaded the ad-hoc build");
  const signed = await fixture({ active: SIGNED_MAC_WORKFLOW });
  await expect(
    approveSignedBuild({ baseDir: signed.base, sourceCommit: NEXT_SOURCE }, signed.host),
  ).rejects.toThrow("already runs the signed build");
});

it.each([UPSTREAM_BOOT_SERVICE_IDENTITY, JONES_BOOT_SERVICE_IDENTITY])(
  "restarts only the label that serves this home: $launchdLabel",
  async (identity) => {
    const f = await fixture({ launcherVersion: OLD_LAUNCHER, identity });
    expect((await planLauncherRestart(f.base, f.host)).identity).toBe(identity);
  },
);

it("does not restart a launcher that already runs the active build", async () => {
  const f = await fixture();
  expect((await planLauncherRestart(f.base, f.host)).identity).toBeUndefined();
});

it("refuses a restart that would not put the launcher on the active build", async () => {
  const stale = await fixture({ launcherVersion: OLD_LAUNCHER });
  await stale.openVersion(OLD_LAUNCHER);
  await expect(planLauncherRestart(stale.base, stale.host)).rejects.toThrow(
    `would not start ${INSTALLED_VERSION}`,
  );
  const twice = await fixture({ launcherVersion: OLD_LAUNCHER });
  await twice.writeAgent(JONES_BOOT_SERVICE_IDENTITY);
  await expect(planLauncherRestart(twice.base, twice.host)).rejects.toThrow("Two launch agents");
});

it("does not restart onto an app that fails its signature", async () => {
  const f = await fixture({
    active: SIGNED_MAC_WORKFLOW,
    launcherVersion: OLD_LAUNCHER,
    signature: "refused",
  });
  expect(await inspectSignedBuild(f.base, f.host)).toMatchObject({
    signature: "invalid",
    next: expect.stringContaining("Do not restart"),
  });
  await expect(planLauncherRestart(f.base, f.host)).rejects.toThrow("does not satisfy");
});

it("reports a spent approval after an attempt that returned to the ad-hoc build", async () => {
  const f = await fixture();
  await approveSignedBuild({ baseDir: f.base, sourceCommit: NEXT_SOURCE }, f.host);
  await writeMacState(f.base, INSTALLED_VERSION, "11111111-1111-4111-8111-111111111111");
  const report = await inspectSignedBuild(f.base, f.host);
  expect(report).toMatchObject({ activeBuild: "ad-hoc", approval: "used" });
  expect(report.next).toContain("Approve one source");
});
