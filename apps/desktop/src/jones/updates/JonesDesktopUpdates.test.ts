/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Source-qualified synthetic desktop fixture, never launches a native app.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { JonesActiveInstall, JonesInstallIntent } from "./jonesActivation.ts";
import { jonesNativeHelperSource } from "./jonesNativeHelperSource.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { JonesUpdateDownloadInput } from "@t3tools/contracts/jones/jonesUpdates";
import {
  jonesCandidateHandle,
  JONES_ACTIONS_RECEIPT_FILE,
  JonesActionsError,
  publishJonesCompletedStage,
  type JonesActionsCandidate,
  type JonesStagedArtifact,
} from "@t3tools/shared/jones/jonesActions";
import {
  JonesDesktopUpdateController,
  captureJonesNativeProcesses,
  jonesNativeProcessRoles,
  type JonesDesktopUpdateOptions,
} from "./JonesDesktopUpdates.ts";
import { createInitialDesktopUpdateState } from "../../updates/updateMachine.ts";
import { DesktopUpdates } from "../../updates/DesktopUpdatesService.ts";
import { downloadUpdate, installUpdate } from "../../ipc/methods/updates.ts";
import { hashMacApp, hashMacFile, preflightJonesCandidateStartupGate } from "./jonesMacStaging.ts";
import { prepareJonesStage, type JonesPreparedStage } from "./stagingJobs.ts";
import { createJonesStagingWorker, type JonesStagingChild } from "./stagingWorkerClient.ts";
import { JonesStagingExitUnproved } from "./stagingWorkerProtocol.ts";
import { createInstallPlanCoordinator } from "../installPlan/coordinator.ts";
import type { InstallPlanStore, PlanSnapshot } from "../installPlan/store.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFile: vi.fn(original.execFile), spawn: vi.fn(original.spawn) };
});

vi.mock("./jonesMacStagingChecks.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./jonesMacStagingChecks.ts")>();
  return {
    ...original,
    preflightJonesCandidateStartupGate: vi.fn(original.preflightJonesCandidateStartupGate),
  };
});

const candidate: JonesActionsCandidate = {
  schema: 1,
  repository: "Jones-Systems/Jones-Code",
  source: "b".repeat(40),
  tree: "c".repeat(40),
  installedSource: "a".repeat(40),
  workflow: ".github/workflows/artifact-desktop-mac.yml",
  workflowId: 10,
  runId: 11,
  runAttempt: 1,
  ciRunId: 12,
  artifactId: 13,
  artifactName: "qualified-mac",
  artifactDigest: "d".repeat(64),
  artifactBytes: 100,
  expiresAt: "2030-01-01T00:00:00Z",
  version: "0.0.44-preview.20261002.11.1",
  platform: "darwin",
  architecture: "arm64",
};
const handle = "e".repeat(64);
const candidateBuildStartedAt = "2026-10-20T21:13:43Z";

/** The actual helper durably writes the claim before it reports preparation-claimed. */
function claimedPreparation(home: string, transactionId: unknown): string {
  if (typeof transactionId !== "string") throw new Error("Missing attempt ID.");
  NodeFS.writeFileSync(
    NodePath.join(
      home,
      "runtime",
      "jones-updates",
      "transactions",
      transactionId,
      "prepare-intent.json",
    ),
    JSON.stringify({ transactionId, stagedHandle: handle }),
  );
  return JSON.stringify({
    protocol: 1,
    operation: "claim-preparation",
    handle,
    transactionId,
    status: "preparation-claimed",
  });
}

/** Records under their final name before their content is there: a power cut would leave them so. */
async function watchUnfinishedRecords(home: string) {
  const probe = await NodeFSP.open(home, "r");
  const files: NodeFSP.FileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const written: string[] = [];
  const unfinished: string[] = [];
  const writeFile = files.writeFile;
  const spy = vi.spyOn(files, "writeFile").mockImplementation(async function (
    this: NodeFSP.FileHandle,
    ...args
  ) {
    const root = NodePath.join(home, "runtime");
    for (const name of await NodeFSP.readdir(root, { recursive: true })) {
      const info = await NodeFSP.lstat(NodePath.join(root, name));
      if (!info.isFile() || info.size > 0) continue;
      const [record, scratch] = NodePath.basename(name).split(/\.(?=[0-9a-f]{32}$)/);
      written.push(record!);
      if (scratch === undefined) unfinished.push(name);
    }
    return writeFile.apply(this, args);
  });
  return { written, unfinished, stop: () => spy.mockRestore() };
}

const fixtures = new Set<string>();
async function cleanupFixture(root: string): Promise<void> {
  await NodeFSP.rm(root, { recursive: true, force: true });
  await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  fixtures.delete(root);
}
afterEach(async () => {
  for (const root of fixtures) await cleanupFixture(root);
});

const MIN_SHM_HEADROOM_BYTES = 256n * 1024n * 1024n;
let fixtureParentPromise: Promise<string> | undefined;
function resolveFixtureParent(): Promise<string> {
  fixtureParentPromise ??= (async () => {
    const fallback = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
    // Avoid ext4 fsync serialization under Linux tests while keeping "tmp" out of appPath.
    if (HostProcess.Platform.defaultValue() === "linux") {
      const uid = NodeOS.userInfo().uid;
      const shmParent = NodePath.join("/dev/shm", `jones-updater-test-fixtures-${uid}`);
      try {
        const fsStats = await NodeFSP.statfs("/dev/shm", { bigint: true });
        if (fsStats.bavail * fsStats.bsize >= MIN_SHM_HEADROOM_BYTES) {
          await NodeFSP.mkdir(shmParent, { recursive: true, mode: 0o700 });
          const stat = await NodeFSP.lstat(shmParent);
          if (
            !stat.isSymbolicLink() &&
            stat.isDirectory() &&
            stat.uid === uid &&
            (stat.mode & 0o777) === 0o700
          ) {
            const probeDir = await NodeFSP.mkdtemp(NodePath.join(shmParent, "exec-probe-"));
            try {
              const probe = NodePath.join(probeDir, "probe");
              const handle = await NodeFSP.open(probe, "wx", 0o700);
              await handle.close();
              await NodeFSP.access(probe, NodeFSP.constants.W_OK | NodeFSP.constants.X_OK);
              return shmParent;
            } finally {
              await NodeFSP.rm(probeDir, { recursive: true, force: true });
            }
          }
        }
      } catch {
        // Fall back to ~/.cache if /dev/shm is unavailable, small, read-only, noexec, or unowned.
      }
    }
    await NodeFSP.mkdir(fallback, { recursive: true, mode: 0o700 });
    return fallback;
  })();
  return fixtureParentPromise;
}

async function fixture(
  bootstrap = true,
  terminal?: "committed" | "rolled-back",
  attemptLayout = false,
  buildMetadata: Record<string, unknown> = {},
  stagedHandle = handle,
) {
  const parent = await resolveFixtureParent();
  const home = await NodeFSP.mkdtemp(NodePath.join(parent, "desktop-controller-"));
  fixtures.add(home);
  const app = NodePath.join(home, "Previous.app"),
    profile = NodePath.join(home, "profile");
  await NodeFSP.mkdir(app);
  await NodeFSP.mkdir(profile);
  await NodeFSP.mkdir(NodePath.join(home, "userdata"));
  await NodeFSP.mkdir(NodePath.join(home, "runtime"));
  await NodeFSP.writeFile(NodePath.join(profile, "opaque"), "same-host-profile");
  const databasePath = NodePath.join(home, "userdata", "state.sqlite");
  await NodeFSP.writeFile(databasePath, "live-state");
  const executable = NodePath.join(app, "Jones");
  await NodeFSP.writeFile(executable, "native-executable");
  const version = "0.0.44-preview.20261002.10";
  await NodeFSP.writeFile(
    NodePath.join(app, "package.json"),
    JSON.stringify({
      version,
      ...buildMetadata,
      jonesSource: {
        repository: candidate.repository,
        sha: candidate.installedSource,
        tree: "f".repeat(40),
      },
    }),
  );
  const active = {
    protocol: 1,
    owner: "desktop",
    generation: terminal === "committed" ? handle : "previous-generation",
    transactionId: terminal === "committed" ? handle : "bootstrap",
    home,
    databasePath,
    profile,
    environmentId: "native-environment",
    appPath: app,
    executablePath: executable,
    version,
    sourceSha: candidate.installedSource,
    sourceTree: "f".repeat(40),
    appDigest: await hashMacApp(app),
  };
  await NodeFSP.writeFile(
    NodePath.join(home, "runtime", "jones-active-install.json"),
    JSON.stringify(active),
    { mode: 0o600 },
  );
  if (terminal !== undefined) {
    const transaction = NodePath.join(home, "runtime", "jones-updates", "transactions", handle);
    await NodeFSP.mkdir(transaction, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(transaction, "journal.json"),
      JSON.stringify({
        phase: terminal === "committed" ? "resumed" : "rolled-back",
        intent: {
          protocol: 1,
          transactionId: handle,
          expected:
            terminal === "rolled-back"
              ? active
              : {
                  ...active,
                  generation: "prior",
                  transactionId: "prior",
                  sourceSha: "0".repeat(40),
                },
          continuationReceipt: NodePath.join(transaction, "continuation.json"),
          staged: {
            handle,
            receiptPath: NodePath.join(transaction, "app-receipt.json"),
            appPath: active.appPath,
            executablePath: active.executablePath,
            version: active.version,
            sourceSha: active.sourceSha,
            sourceTree: active.sourceTree,
            appDigest: active.appDigest,
            asarDigest: "1".repeat(64),
            executableDigest: "2".repeat(64),
          },
        },
      }),
    );
  }
  const selections = [
    candidate,
    {
      ...candidate,
      source: "f".repeat(40),
      artifactId: 99,
      version: "0.0.44-preview.20261002.99.1",
    },
  ];
  let checks = 0,
    stages = 0;
  let ownedArtifact: JonesStagedArtifact | undefined;
  const options: JonesDesktopUpdateOptions = {
    home,
    appRoot: app,
    appPath: app,
    executablePath: executable,
    profile,
    activeGeneration: bootstrap ? active.generation : undefined,
    architecture: "arm64",
    platform: "darwin",
    disabledByEnv: false,
    initialState: createInitialDesktopUpdateState(
      version,
      { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
      "latest",
    ),
    onState: async () => {},
    processProofs: async () => [],
    listener: async () => "http://127.0.0.1:3777",
    timestamp: async () => "2026-10-02T00:00:00Z",
    readInstalledBundleIdentity: async () => {
      let bundleIdentifier = "com.t3tools.t3code";
      try {
        const xml = await NodeFSP.readFile(NodePath.join(app, "Contents", "Info.plist"), "utf8");
        bundleIdentifier =
          xml.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? "";
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }
      return { bundleIdentifier, version, executablePath: executable };
    },
    client: {
      check: async () => {
        const index = Math.min(checks++, 1);
        return {
          state: "available",
          candidate: selections[index]!,
          ...(index === 0 ? { buildStartedAt: candidateBuildStartedAt } : {}),
        };
      },
      stage: async (selection) => {
        stages++;
        const artifact: JonesStagedArtifact = {
          schema: 1,
          source: "jones-actions",
          channel: "jones-main",
          stagedHandle,
          candidate: selection,
          payloadPath: NodePath.join(
            home,
            "runtime",
            "jones-updates",
            "artifacts",
            ...(attemptLayout ? ["attempts", "stage-artifact"] : []),
            stagedHandle,
            "qualified.dmg",
          ),
          receipt: {
            schema: 1,
            repository: selection.repository,
            source: selection.source,
            tree: selection.tree,
            workflow: selection.workflow,
            event: "push",
            ref: "refs/heads/main",
            runId: String(selection.runId),
            runAttempt: String(selection.runAttempt),
            version: selection.version,
            platform: "darwin",
            architecture: "arm64",
            artifact: "qualified.dmg",
            sha256: "d".repeat(64),
          },
        };
        await NodeFSP.mkdir(NodePath.dirname(artifact.payloadPath), { recursive: true });
        ownedArtifact = artifact;
        return artifact;
      },
    },
    stageApp: async (artifact, stageRoot, _platform, admit) => {
      const appPath = NodePath.join(
        stageRoot,
        ...(attemptLayout ? ["attempts", "stage-native"] : []),
        stagedHandle,
        "Candidate.app",
      );
      const executablePath = NodePath.join(appPath, "Contents", "MacOS", "Jones");
      const asarPath = NodePath.join(appPath, "Contents", "Resources", "app.asar");
      await admit?.();
      await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
      await NodeFSP.mkdir(NodePath.dirname(asarPath));
      await NodeFSP.writeFile(executablePath, "staged-native-executable");
      await NodeFSP.writeFile(asarPath, "staged-asar");
      const staged = {
        handle: stagedHandle,
        receiptPath: NodePath.join(NodePath.dirname(appPath), "mac-app-receipt.json"),
        appPath,
        executablePath,
        version: artifact.candidate.version,
        sourceSha: artifact.candidate.source,
        sourceTree: artifact.candidate.tree,
        appDigest: await hashMacApp(appPath),
        asarDigest: await hashMacFile(asarPath),
        executableDigest: await hashMacFile(executablePath),
      };
      await NodeFSP.writeFile(
        staged.receiptPath,
        JSON.stringify({ app: staged, artifact, candidate: artifact.candidate }),
      );
      return staged;
    },
    validateArtifact: async (directory) => {
      if (ownedArtifact === undefined || NodePath.dirname(ownedArtifact.payloadPath) !== directory)
        throw new Error("Unknown artifact fixture.");
      return ownedArtifact;
    },
  };
  const controller = new JonesDesktopUpdateController(options);
  return {
    home,
    app,
    active,
    options,
    profile,
    databasePath,
    controller,
    restart: () => new JonesDesktopUpdateController(options),
    stages: () => stages,
    cleanup: () => cleanupFixture(home),
  };
}

function planControllerFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Partial<JonesDesktopUpdateOptions>,
  options: {
    readonly persisted?: PlanSnapshot;
    readonly workerAbsent?: () => boolean;
    readonly beforeWorkerRecord?: (snapshot: PlanSnapshot) => Promise<void>;
    readonly track?: Parameters<typeof createInstallPlanCoordinator>[0]["track"];
  } = {},
) {
  let snapshot: PlanSnapshot = structuredClone(
    options.persisted ?? {
      document: { schema: 1, current: null, last: null },
      dispositions: { schema: 1, targets: [] },
    },
  );
  let queue: Promise<unknown> = Promise.resolve();
  const store: InstallPlanStore = {
    transact: (change) => {
      const pending = queue.then(async () => {
        const next = await change(snapshot);
        snapshot = { ...snapshot, document: next.document, dispositions: next.dispositions };
        return next.result;
      });
      queue = pending.catch(() => undefined);
      return pending;
    },
  };
  const admissionRecorded = Promise.withResolvers<void>(),
    workerRecorded = Promise.withResolvers<void>();
  let coordinator: ReturnType<typeof createInstallPlanCoordinator>;
  const controller = new JonesDesktopUpdateController({
    ...f.options,
    client: { ...f.options.client!, check: async () => ({ state: "available", candidate }) },
    ...overrides,
    plan: {
      bindLaptopInstall: (binding) => coordinator.bindLaptopInstall(binding),
      recordLaptopOutcome: (outcome) => coordinator.recordLaptopOutcome(outcome),
      preparationHeld: (operationId) => coordinator.preparationHeld(operationId),
      recordLaptopAdmission: async (operationId, expectedCopy) => {
        await coordinator.recordLaptopAdmission(operationId, expectedCopy);
        admissionRecorded.resolve();
      },
      recordLaptopWorker: async (worker) => {
        await options.beforeWorkerRecord?.(structuredClone(snapshot));
        await coordinator.recordLaptopWorker(worker);
        workerRecorded.resolve();
      },
    },
  });
  coordinator = createInstallPlanCoordinator({
    store,
    controller,
    localEnvironmentId: () => EnvironmentId.make(f.active.environmentId),
    track: options.track ?? ((work) => work()),
    broadcast: () => {},
    now: () => Date.parse("2026-10-02T00:00:00Z"),
    uuid: () => NodeCrypto.randomUUID(),
    workerAbsent: options.workerAbsent ?? (() => false),
  });
  const start = () =>
    coordinator.request({
      type: "start",
      origin: "update-button",
      target: {
        repository: candidate.repository,
        sourceSha: candidate.source,
        sourceTree: candidate.tree,
        version: candidate.version,
      },
      select: [],
      laptop: { action: "download" },
    });
  return {
    controller,
    coordinator,
    start,
    admissionRecorded: admissionRecorded.promise,
    workerRecorded: workerRecorded.promise,
    persisted: () => JSON.parse(JSON.stringify(snapshot)) as PlanSnapshot,
  };
}

describe("Jones desktop updates", () => {
  it("lists qualified artifact provenance without staging and supports an older client", async () => {
    const f = await fixture();
    const controller = new JonesDesktopUpdateController({
      ...f.options,
      client: {
        ...f.options.client!,
        listQualifiedBuilds: async () => ({
          builds: [{ candidate, buildStartedAt: candidateBuildStartedAt }],
          unavailable: false,
        }),
      },
    });
    await controller.configure();
    expect(await controller.listBuilds()).toMatchObject({
      unavailable: false,
      builds: [
        {
          artifactId: candidate.artifactId,
          artifactDigest: candidate.artifactDigest,
          sourceSha: candidate.source,
          sourceTree: candidate.tree,
          version: candidate.version,
          runId: candidate.runId,
          runAttempt: candidate.runAttempt,
          workflow: candidate.workflow,
          platform: candidate.platform,
          architecture: candidate.architecture,
        },
      ],
    });
    await f.controller.configure();
    expect(await f.controller.listBuilds()).toEqual({ builds: [], unavailable: true });
    expect(f.stages()).toBe(0);
  });

  it("refuses every changed reviewed artifact identity before admitting the exact selection", async () => {
    const f = await fixture();
    const check = vi.fn(async () => ({ state: "available" as const, candidate }));
    const controller = new JonesDesktopUpdateController({
      ...f.options,
      client: { ...f.options.client!, check },
    });
    await controller.configure();
    await controller.check();
    const reviewed = controller.state.jones!.provenance!;
    const patches = [
      { artifactId: reviewed.artifactId + 1 },
      { artifactDigest: "0".repeat(64) },
      { sourceSha: "0".repeat(40) },
      { sourceTree: "0".repeat(40) },
      { version: "rebuilt" },
      { runId: reviewed.runId + 1 },
      { runAttempt: reviewed.runAttempt + 1 },
      { workflow: "another-workflow" },
      { platform: "linux" as const },
      { architecture: "x64" as const },
    ];
    for (const patch of patches) {
      expect(await controller.selectBuild({ ...reviewed, ...patch })).toBe(false);
      expect(controller.state.jones!.provenance).toEqual(reviewed);
    }
    expect(await controller.selectBuild(reviewed)).toBe(true);
    expect(check).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetSource: reviewed.sourceSha }),
    );
    expect(f.stages()).toBe(0);
  });

  it.each([
    { metadata: { jonesBuildStartedAt: "2026-10-20T20:13:43Z" }, expected: "2026-10-20T20:13:43Z" },
    { metadata: {}, expected: undefined },
    { metadata: { jonesBuildStartedAt: "invalid" }, expected: undefined },
    {
      metadata: { version: "another-build", jonesBuildStartedAt: "2026-10-20T20:13:43Z" },
      expected: undefined,
    },
  ])(
    "pairs installed build time with the running version: $metadata",
    async ({ metadata, expected }) => {
      const f = await fixture(true, undefined, false, metadata);
      try {
        await f.controller.configure();
        expect(f.controller.state.jones?.currentVersion).toBe(
          f.options.initialState.currentVersion,
        );
        expect(f.controller.state.jones?.currentBuildStartedAt).toBe(expected);
        expect(f.controller.state.jones?.capability.check).toBe(true);
        const manifest = NodePath.join(f.app, "package.json");
        const content = JSON.parse(await NodeFSP.readFile(manifest, "utf8"));
        delete content.jonesBuildStartedAt;
        await NodeFSP.writeFile(manifest, JSON.stringify(content));
        await f.controller.configure();
        expect(f.controller.state.jones?.currentBuildStartedAt).toBeUndefined();
      } finally {
        await f.cleanup();
      }
    },
  );
  it("clears an offered time when a replacement candidate has no recorded time", async () => {
    const f = await fixture();
    try {
      await f.controller.configure();
      await f.controller.check();
      expect(f.controller.state.jones?.provenance?.buildStartedAt).toBe(candidateBuildStartedAt);
      await f.controller.check();
      expect(f.controller.state.jones?.provenance?.artifactId).toBe(99);
      expect(f.controller.state.jones?.provenance?.buildStartedAt).toBeUndefined();
      await f.controller.download();
      expect(f.controller.state.jones?.provenance?.buildStartedAt).toBeUndefined();
      expect(candidate).not.toHaveProperty("buildStartedAt");
    } finally {
      await f.cleanup();
    }
  });
  it("re-adopts a mismatched stable bundle and leaves Check, Download and Install usable", async () => {
    const f = await fixture(false);
    const nativeCommand = vi.mocked(NodeChildProcess.execFile);
    try {
      const contents = NodePath.join(f.app, "Contents");
      const executable = NodePath.join(contents, "MacOS", "Jones");
      const infoPlist = NodePath.join(contents, "Info.plist");
      nativeCommand.mockImplementation((command, args, options, callback) => {
        if (args?.[3] === "--reconcile-running") {
          const requestPath = args[4];
          if (typeof requestPath !== "string" || typeof callback !== "function")
            throw new Error("Missing recovery request.");
          void (async () => {
            const request = JSON.parse(await NodeFSP.readFile(requestPath, "utf8"));
            const file = NodePath.join(f.home, "runtime", "jones-active-install.json");
            const old = await NodeFSP.readFile(file, "utf8");
            await NodeFSP.writeFile(file + ".superseded", old);
            await NodeFSP.writeFile(file, JSON.stringify(request.observed));
            callback(
              null,
              JSON.stringify({ protocol: 1, status: "reconciled", active: request.observed }),
              "",
            );
          })().catch((cause) => callback(cause, "", ""));
          return new NodeChildProcess.ChildProcess();
        }
        expect(command).toBe("/usr/bin/plutil");
        expect(args).toEqual(["-convert", "json", "-o", "-", infoPlist]);
        expect(options).toEqual({ encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 120000 });
        if (typeof callback !== "function")
          throw new Error("The plist command requires a callback.");
        void NodeFSP.readFile(infoPlist, "utf8").then(
          (xml) => {
            const info = Object.fromEntries(
              [...xml.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]+)<\/string>/g)].map((match) => [
                match[1],
                match[2],
              ]),
            );
            callback(null, JSON.stringify(info), "");
          },
          (cause: NodeChildProcess.ExecFileException) => callback(cause, "", ""),
        );
        return new NodeChildProcess.ChildProcess();
      });
      await NodeFSP.mkdir(NodePath.dirname(executable), { recursive: true });
      await NodeFSP.rename(f.active.executablePath, executable);
      await NodeFSP.writeFile(
        infoPlist,
        `<?xml version="1.0"?><plist version="1.0"><dict>
        <key>CFBundleExecutable</key><string>Jones</string>
        <key>CFBundleIdentifier</key><string>com.jones.code</string>
        <key>CFBundleShortVersionString</key><string>${f.active.version}</string>
      </dict></plist>`,
      );
      await NodeFSP.rename(f.databasePath, NodePath.join(f.home, "userdata", "statev2.sqlite"));
      await NodeFSP.writeFile(
        NodePath.join(f.home, "userdata", "environment-id"),
        "native-environment\n",
      );
      const stale = JSON.stringify({ ...f.active, sourceSha: "0".repeat(40) });
      await NodeFSP.writeFile(NodePath.join(f.home, "runtime", "jones-active-install.json"), stale);
      // An escaping payload link would fail a complete app hash. Configure reads only bound metadata.
      await NodeFSP.symlink(f.home, NodePath.join(f.app, "opaque-link"));
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        executablePath: executable,
        stageApp: async (artifact, stageRoot, platform, admit) => {
          const staged = {
            ...(await f.options.stageApp!(artifact, stageRoot, platform, admit)),
            startupGateProtocol: 1 as const,
          };
          await NodeFSP.writeFile(
            staged.receiptPath,
            JSON.stringify({ app: staged, artifact, candidate: artifact.candidate }),
          );
          return staged;
        },
      });
      await controller.configure();
      expect(controller.state.jones?.capability.install).toBe(true);
      const active = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(f.home, "runtime", "jones-active-install.json"),
          "utf8",
        ),
      );
      expect(active.bundleIdentifier).toBe("com.jones.code");
      expect(active.sourceSha).toBe(candidate.installedSource);
      expect(active.databasePath).toBe(NodePath.join(f.home, "userdata", "statev2.sqlite"));
      const restarted = new JonesDesktopUpdateController({
        ...f.options,
        executablePath: executable,
      });
      await restarted.configure();
      expect(restarted.state.jones?.capability.install).toBe(true);
      expect(await NodeFSP.readFile(controller.manifestPath + ".superseded", "utf8")).toBe(stale);
      await controller.check();
      expect(await controller.download()).toEqual({ accepted: true, completed: true });
      expect(controller.state.jones?.capability).toEqual({
        recoveryPolicy: 1,
        check: true,
        download: true,
        downloadProgress: 1,
        install: true,
      });
      expect(await NodeFSP.readFile(active.databasePath, "utf8")).toBe("live-state");
      const preflight = vi.mocked(preflightJonesCandidateStartupGate);
      const spawn = vi.mocked(NodeChildProcess.spawn);
      let transactionId = "";
      const installing = new JonesDesktopUpdateController({
        ...f.options,
        executablePath: executable,
        prepareNative: async (stagedHandle, id) => {
          transactionId = id;
          await NodeFSP.writeFile(
            NodePath.join(controller.updaterRoot, "transactions", id, "continuation.json"),
            JSON.stringify({
              prepared: true,
              preparationClaimProtocol: 3,
              stagedHandle,
              transactionId: id,
            }),
          );
        },
      });
      await installing.configure();
      preflight.mockResolvedValueOnce(undefined);
      nativeCommand.mockImplementation((_command, args, _options, callback) => {
        if (typeof callback !== "function") throw new Error("Missing callback.");
        if (args?.[0] === "--version") callback(null, "Python3", "");
        else if (args?.[3] === "--claim-preparation")
          callback(null, claimedPreparation(f.home, args[6]), "");
        else
          callback(
            null,
            JSON.stringify({
              protocol: 1,
              operation: "claim-activation",
              handle,
              transactionId,
              status: "claimed",
              intentPath: NodePath.join(
                controller.updaterRoot,
                "transactions",
                transactionId,
                "intent.json",
              ),
            }),
            "",
          );
        return new NodeChildProcess.ChildProcess();
      });
      spawn.mockImplementation(() => {
        const child = new NodeChildProcess.ChildProcess();
        void Promise.resolve().then(() => child.emit("spawn"));
        return child;
      });
      try {
        expect(await installing.install(handle)).toMatchObject({ accepted: true, failed: false });
      } finally {
        preflight.mockReset();
        spawn.mockReset();
      }
    } finally {
      nativeCommand.mockReset();
      await f.cleanup();
    }
  });

  it("reports failed preparation after transfer and logs only the bounded cause", async () => {
    const f = await fixture();
    try {
      const onStagingFailure = vi.fn(async () => undefined);
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        onStagingFailure,
        stageApp: async () => {
          throw new Error(
            "An incomplete or unknown Mac stage needs exact cleanup before preparing another app.",
            {
              cause: Object.assign(new Error("private /secret/path"), { code: "ENOENT" }),
            },
          );
        },
      });
      await controller.configure();
      await controller.check();
      const message =
        "Download finished. App preparation failed (an incomplete or unknown Mac stage needs cleanup).";
      expect(await controller.download()).toEqual({
        accepted: true,
        completed: false,
        failureMessage: message,
      });
      expect(controller.state).toMatchObject({
        message,
        canRetry: true,
        jones: { phase: "error", message },
      });
      expect(onStagingFailure).toHaveBeenCalledWith({
        artifactReady: true,
        category: "an incomplete or unknown Mac stage needs cleanup",
        code: "ENOENT",
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    [
      Object.assign(new Error("secret /private/download"), { code: "ENOSPC" }),
      "not enough disk space",
    ],
    [
      new Error("secret https://token@example.test", {
        cause: Object.assign(new Error("private"), { code: "EACCES" }),
      }),
      "file access denied",
    ],
    [new Error("Digest mismatch at /private/token"), "artifact integrity check failed"],
    [new Error("private unclassified credential"), "artifact staging failed"],
    [new JonesActionsError("download-stalled"), "no data for 2 minutes"],
  ])("shows a safe download cause for %s", async (cause, category) => {
    const f = await fixture();
    try {
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        client: {
          ...f.options.client!,
          stage: async () => {
            throw cause;
          },
        },
      });
      await controller.configure();
      await controller.check();
      expect(await controller.download()).toEqual({
        accepted: true,
        completed: false,
        failureMessage: `Download failed (${category}). Try downloading the update again.`,
      });
      expect(controller.state).toMatchObject({
        status: "available",
        canRetry: true,
        errorContext: "download",
        message: `Download failed (${category}). Try downloading the update again.`,
      });
      await controller.check();
      expect(controller.state.errorContext).toBeNull();
    } finally {
      await f.cleanup();
    }
  });

  effectIt.effect("retries a stalled build and restarts through the real update IPC handlers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* Effect.acquireRelease(
          Effect.promise(() => fixture()),
          ({ cleanup }) => Effect.promise(cleanup),
        );
        const stage = vi.fn(f.options.client!.stage);
        stage.mockRejectedValueOnce(new JonesActionsError("download-stalled"));
        let transactionId = "";
        const controller = new JonesDesktopUpdateController({
          ...f.options,
          client: { ...f.options.client!, stage },
          prepareNative: async (stagedHandle, id) => {
            transactionId = id;
            await NodeFSP.writeFile(
              NodePath.join(controller.updaterRoot, "transactions", id, "continuation.json"),
              JSON.stringify({
                prepared: true,
                preparationClaimProtocol: 3,
                stagedHandle,
                transactionId: id,
              }),
            );
          },
        });
        yield* Effect.promise(async () => {
          await controller.configure();
          await controller.check();
        });

        const unused = Effect.die("Unexpected updater service call in the selected-download test");
        const install = (stagedHandle?: string) =>
          Effect.promise(async () => ({
            ...(await controller.install(stagedHandle)),
            state: controller.state,
          }));
        const service = DesktopUpdates.of({
          getState: Effect.sync(() => controller.state),
          isActionActive: unused,
          isInstallActive: unused,
          subscribe: unused,
          emitState: unused,
          disabledReason: unused,
          configure: unused,
          setChannel: () => unused,
          check: () => unused,
          download: unused,
          downloadSelected: (selection) =>
            Effect.promise(async () => ({
              ...(await controller.download(selection)),
              state: controller.state,
            })),
          install: install(),
          installStaged: install,
          installPrepared: () => unused,
        });
        const invoke = (payload: unknown) =>
          downloadUpdate.handler(payload).pipe(Effect.provideService(DesktopUpdates, service));
        const encode = Schema.encodeEffect(JonesUpdateDownloadInput);
        const selection = { artifactId: candidate.artifactId, sourceSha: candidate.source };
        const payload = yield* encode(selection);
        const stalled = yield* invoke(payload);
        expect(stalled).toMatchObject({
          accepted: true,
          completed: false,
          state: {
            status: "available",
            errorContext: "download",
            canRetry: true,
            jones: { phase: "error", provenance: selection },
          },
        });

        for (const payload of [
          undefined,
          yield* encode({ ...selection, artifactId: selection.artifactId + 1 }),
          yield* encode({ ...selection, sourceSha: "f".repeat(40) }),
        ]) {
          expect(yield* invoke(payload)).toMatchObject({ accepted: false, completed: false });
        }
        expect(stage).toHaveBeenCalledOnce();
        expect(yield* invoke(payload)).toMatchObject({
          accepted: true,
          completed: true,
          state: { jones: { phase: "staged", provenance: selection, stagedHandle: handle } },
        });
        expect(f.stages()).toBe(1);

        const restart = (payload: unknown) =>
          installUpdate.handler(payload).pipe(Effect.provideService(DesktopUpdates, service));
        const preflight = vi.mocked(preflightJonesCandidateStartupGate);
        const nativeCommand = vi.mocked(NodeChildProcess.execFile);
        const spawn = vi.mocked(NodeChildProcess.spawn);
        preflight.mockResolvedValueOnce(undefined);
        nativeCommand.mockImplementation((command, args, _options, callback) => {
          if (command !== "/usr/bin/python3" || typeof callback !== "function")
            throw new Error("Unexpected native command in the synthetic recovery test.");
          if (args?.[0] === "--version") callback(null, "Python 3", "");
          else if (args?.[3] === "--claim-preparation")
            callback(null, claimedPreparation(f.home, args[6]), "");
          else if (args?.[3] === "--claim-activation")
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation: "claim-activation",
                handle,
                transactionId,
                status: "claimed",
                intentPath: NodePath.join(
                  controller.updaterRoot,
                  "transactions",
                  transactionId,
                  "intent.json",
                ),
              }),
              "",
            );
          else throw new Error("Unexpected helper operation in the synthetic recovery test.");
          return new NodeChildProcess.ChildProcess();
        });
        spawn.mockImplementation(() => {
          const child = new NodeChildProcess.ChildProcess();
          void Promise.resolve().then(() => child.emit("spawn"));
          return child;
        });
        try {
          // The previous renderer sent no handle. Both that and a replaced stage are refused.
          for (const payload of [undefined, "0".repeat(64)]) {
            expect(yield* restart(payload)).toMatchObject({ accepted: false, completed: false });
          }
          expect(preflight).not.toHaveBeenCalled();
          expect(nativeCommand).not.toHaveBeenCalled();
          expect(spawn).not.toHaveBeenCalled();
          expect(yield* restart(handle)).toMatchObject({
            accepted: true,
            completed: false,
            state: { jones: { phase: "installing", stagedHandle: handle } },
          });
          expect(spawn).toHaveBeenCalledOnce();
        } finally {
          preflight.mockReset();
          nativeCommand.mockReset();
          spawn.mockReset();
        }
      }),
    ),
  );

  it("preserves an occupied manifest that does not bind the current source", async () => {
    const f = await fixture(false);
    try {
      const file = NodePath.join(f.home, "runtime", "jones-active-install.json");
      const occupied = JSON.stringify({ ...f.active, sourceSha: "0".repeat(40) });
      await NodeFSP.writeFile(file, occupied);
      await f.controller.configure();
      expect(f.controller.state.jones?.capability.install).toBe(false);
      expect(f.controller.state.jones?.phase).toBe("blocked");
      expect(f.controller.state.jones?.installedSource).toBeUndefined();
      expect(await NodeFSP.readFile(file, "utf8")).toBe(occupied);
    } finally {
      await f.cleanup();
    }
  });

  it("finishes a helper whose write was cut off and holds any other file of its name", async () => {
    const f = await fixture();
    try {
      const digest = NodeCrypto.createHash("sha256").update(jonesNativeHelperSource).digest("hex");
      const updates = NodePath.join(f.home, "runtime", "jones-updates");
      const helper = NodePath.join(updates, `activate-v1-${digest}.py`);
      await NodeFSP.mkdir(updates);
      for (const [found, phase, kept] of [
        ["foreign helper", "blocked", "foreign helper"],
        [jonesNativeHelperSource.slice(0, 4096), "no-new", jonesNativeHelperSource],
      ]) {
        await NodeFSP.writeFile(helper, found!);
        const controller = f.restart();
        await controller.configure();
        expect(controller.state.jones?.phase).toBe(phase);
        expect(await NodeFSP.readFile(helper, "utf8")).toBe(kept);
      }
    } finally {
      await f.cleanup();
    }
  });

  it("blocks native activation when its explicit fleet binding cannot persist", async () => {
    const f = await fixture();
    const nativeCommand = vi.mocked(NodeChildProcess.execFile);
    const preflight = vi.mocked(preflightJonesCandidateStartupGate);
    const campaignId = "11111111-1111-4111-8111-111111111111";
    const order: string[] = [];
    const fleet = {
      bindInstall: vi.fn(async () => {
        order.push("bind");
        throw new Error("storage unavailable");
      }),
      recordOutcome: vi.fn(),
    };
    try {
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        fleet,
        prepareNative: async (selected, transactionId) => {
          order.push("prepare");
          expect(order).toEqual(["claim", "prepare"]);
          await NodeFSP.writeFile(
            NodePath.join(
              f.home,
              "runtime",
              "jones-updates",
              "transactions",
              transactionId,
              "continuation.json",
            ),
            JSON.stringify({
              prepared: true,
              preparationClaimProtocol: 3,
              stagedHandle: selected,
              transactionId,
            }),
          );
        },
      });
      await controller.configure();
      await controller.check();
      await controller.download();
      preflight.mockResolvedValueOnce(undefined);
      nativeCommand.mockImplementation((command, args, _options, callback) => {
        expect(command).toBe("/usr/bin/python3");
        if (typeof callback !== "function") throw new Error("Missing callback.");
        if (args?.[0] === "--version") callback(null, "Python 3", "");
        else {
          expect(args?.[3]).toBe("--claim-preparation");
          expect(args?.[4]).toBe(handle);
          expect(args).toContain("--withdrawable");
          order.push("claim");
          callback(null, claimedPreparation(f.home, args?.[6]), "");
        }
        return new NodeChildProcess.ChildProcess();
      });
      expect(await controller.install(handle, campaignId)).toMatchObject({
        accepted: false,
        completed: false,
        failed: true,
      });
      expect(fleet.bindInstall).toHaveBeenCalledExactlyOnceWith({
        campaignId,
        stagedHandle: handle,
        targetSource: candidate.source,
        transactionId: expect.stringMatching(/^[a-f0-9]{64}$/),
        fromGeneration: f.active.generation,
      });
      const transactionId = nativeCommand.mock.calls[1]?.[1]?.[6];
      if (typeof transactionId !== "string") throw new Error("Missing attempt ID.");
      expect(transactionId).not.toBe(handle);
      await expect(
        NodeFSP.lstat(
          NodePath.join(
            f.home,
            "runtime",
            "jones-updates",
            "transactions",
            transactionId,
            "intent.json",
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(nativeCommand).toHaveBeenCalledTimes(2);
      expect(order).toEqual(["claim", "prepare", "bind"]);
      expect(controller.state.jones?.capability.reason).toBe("blocked");
      expect(await controller.install(handle, campaignId)).toMatchObject({
        accepted: false,
        failed: false,
      });
      expect(nativeCommand).toHaveBeenCalledTimes(2);
      expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
    } finally {
      preflight.mockReset();
      nativeCommand.mockReset();
      await f.cleanup();
    }
  });

  it.each([
    "selection-mismatch",
    "activation-pending",
    "unknown-state",
    "busy",
    "uncertain",
    "malformed",
    "wrong-handle",
    "wrong-transaction",
    "wrong-operation",
    "transport",
  ] as const)("does not prepare the backend after a %s preparation claim", async (outcome) => {
    const f = await fixture();
    const nativeCommand = vi.mocked(NodeChildProcess.execFile);
    const preflight = vi.mocked(preflightJonesCandidateStartupGate);
    const prepareNative = vi.fn();
    try {
      const controller = new JonesDesktopUpdateController({ ...f.options, prepareNative });
      await controller.configure();
      await controller.check();
      await controller.download();
      preflight.mockResolvedValueOnce(undefined);
      nativeCommand.mockImplementation((command, args, _options, callback) => {
        expect(command).toBe("/usr/bin/python3");
        if (typeof callback !== "function") throw new Error("Missing callback.");
        if (args?.[0] === "--version") callback(null, "Python 3", "");
        else {
          expect(args?.[3]).toBe("--claim-preparation");
          expect(args?.[4]).toBe(handle);
          expect(args?.[5]).toBe("--transaction");
          expect(args?.[7]).toBe("--selection");
          expect(args?.[9]).toBe("--selection-sha256");
          if (outcome === "transport") callback(new Error("helper response lost"), "", "");
          else if (outcome === "malformed") callback(null, "invalid JSON", "");
          else
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation: outcome === "wrong-operation" ? "claim-activation" : "claim-preparation",
                handle: outcome === "wrong-handle" ? "different" : handle,
                transactionId: outcome === "wrong-transaction" ? "0".repeat(64) : args?.[6],
                status:
                  outcome === "uncertain"
                    ? "uncertain"
                    : outcome === "wrong-handle"
                      ? "preparation-claimed"
                      : "refused",
                reason: outcome,
              }),
              "",
            );
        }
        return new NodeChildProcess.ChildProcess();
      });
      expect(await controller.install(handle)).toMatchObject({
        accepted: false,
        completed: false,
        failed: true,
      });
      expect(prepareNative).not.toHaveBeenCalled();
      expect(nativeCommand).toHaveBeenCalledTimes(2);
      const claimArgs = nativeCommand.mock.calls[1]?.[1];
      const selectionPath = claimArgs?.[8];
      if (typeof selectionPath !== "string") throw new Error("Missing fixed selection path.");
      expect(claimArgs?.[10]).toBe(
        NodeCrypto.createHash("sha256")
          .update(await NodeFSP.readFile(selectionPath, "utf8"))
          .digest("hex"),
      );
      expect(controller.state.jones?.stagedHandle).toBe(handle);
      expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      if (outcome === "selection-mismatch") {
        expect(controller.state.jones?.capability.reason).not.toBe("blocked");
        expect(controller.state.jones?.updateId).toBeUndefined();
      } else {
        expect(controller.state.jones?.capability.reason).toBe("blocked");
        expect(controller.state.jones?.updateId).toBe(claimArgs?.[6]);
        expect(await controller.install(handle)).toMatchObject({ accepted: false, failed: false });
        expect(nativeCommand).toHaveBeenCalledTimes(2);
      }
    } finally {
      preflight.mockReset();
      nativeCommand.mockReset();
      await f.cleanup();
    }
  });

  it.each(["claimed", "refused"] as const)(
    "publishes the prepared attempt ID while preserving its stage when activation is %s",
    async (claimStatus) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const nativeSpawn = vi.mocked(NodeChildProcess.spawn);
      const preflight = vi.mocked(preflightJonesCandidateStartupGate);
      const states: DesktopUpdateState[] = [];
      const records = await watchUnfinishedRecords(f.home);
      let transactionId = "";
      try {
        const controller = new JonesDesktopUpdateController({
          ...f.options,
          onState: async (state) => {
            states.push(state);
          },
          prepareNative: async (stagedHandle, selectedTransaction, active) => {
            expect(stagedHandle).toBe(handle);
            expect(selectedTransaction).toBe(transactionId);
            expect(active).toEqual(f.active);
            await NodeFSP.writeFile(
              NodePath.join(
                f.home,
                "runtime",
                "jones-updates",
                "transactions",
                transactionId,
                "continuation.json",
              ),
              JSON.stringify({
                prepared: true,
                preparationClaimProtocol: 3,
                stagedHandle,
                transactionId,
              }),
            );
          },
        });
        await controller.configure();
        await controller.check();
        await controller.download();
        preflight.mockResolvedValueOnce(undefined);
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          if (args?.[0] === "--version") callback(null, "Python 3", "");
          else if (args?.[3] === "--claim-preparation") {
            const selected = args?.[6];
            if (typeof selected !== "string") throw new Error("Missing attempt ID.");
            transactionId = selected;
            callback(null, claimedPreparation(f.home, transactionId), "");
          } else {
            expect(args?.[3]).toBe("--claim-activation");
            expect(args?.[4]).toBe(
              NodePath.join(
                f.home,
                "runtime",
                "jones-updates",
                "transactions",
                transactionId,
                "activation-request.json",
              ),
            );
            expect(args?.[5]).toBe("--staged-handle");
            expect(args?.[6]).toBe(handle);
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation: "claim-activation",
                handle,
                transactionId,
                status: claimStatus,
                ...(claimStatus === "refused"
                  ? { reason: "busy" }
                  : {
                      intentPath: NodePath.join(
                        f.home,
                        "runtime",
                        "jones-updates",
                        "transactions",
                        transactionId,
                        "intent.json",
                      ),
                    }),
              }),
              "",
            );
          }
          return new NodeChildProcess.ChildProcess();
        });
        nativeSpawn.mockImplementation(() => {
          const child = new NodeChildProcess.ChildProcess();
          void Promise.resolve().then(() => child.emit("spawn"));
          return child;
        });
        expect(await controller.install(handle)).toMatchObject({
          failed: claimStatus === "refused",
          accepted: claimStatus === "claimed",
        });
        expect(nativeCommand).toHaveBeenCalledTimes(3);
        expect(transactionId).not.toBe(handle);
        const preparing = states.filter((state) => state.jones?.phase === "preparing");
        expect(preparing).toHaveLength(1);
        expect(preparing[0]?.jones).toMatchObject({
          updateId: transactionId,
          stagedHandle: handle,
        });
        const installing = states.filter((state) => state.jones?.phase === "installing");
        expect(installing).toHaveLength(claimStatus === "claimed" ? 1 : 0);
        if (claimStatus === "claimed")
          expect(installing[0]?.jones).toMatchObject({
            updateId: transactionId,
            stagedHandle: handle,
          });
        expect(controller.state.jones).toMatchObject({
          phase: claimStatus === "claimed" ? "installing" : "blocked",
          updateId: transactionId,
          stagedHandle: handle,
        });
        expect(nativeSpawn).toHaveBeenCalledTimes(claimStatus === "claimed" ? 1 : 0);
        const request = JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(
              f.home,
              "runtime",
              "jones-updates",
              "transactions",
              transactionId,
              "activation-request.json",
            ),
            "utf8",
          ),
        );
        expect(request).toMatchObject({ transactionId, staged: { handle }, expected: f.active });
        expect(request.continuationReceipt).toBe(
          NodePath.join(
            f.home,
            "runtime",
            "jones-updates",
            "transactions",
            transactionId,
            "continuation.json",
          ),
        );
        expect(records.written).toEqual(
          expect.arrayContaining(["prepare-request.json", "activation-request.json"]),
        );
        expect(records.unfinished).toEqual([]);
      } finally {
        records.stop();
        preflight.mockReset();
        nativeCommand.mockReset();
        nativeSpawn.mockReset();
        await f.cleanup();
      }
    },
  );

  it("reuses the persisted attempt after a lost helper response and controller recreation", async () => {
    const f = await fixture();
    const nativeCommand = vi.mocked(NodeChildProcess.execFile);
    const preflight = vi.mocked(preflightJonesCandidateStartupGate);
    const attempts: string[] = [];
    const prepareNative = vi.fn();
    try {
      await f.controller.configure();
      await f.controller.check();
      await f.controller.download();
      preflight.mockResolvedValue(undefined);
      nativeCommand.mockImplementation((_command, args, _options, callback) => {
        if (typeof callback !== "function") throw new Error("Missing callback.");
        if (args?.[0] === "--version") callback(null, "Python 3", "");
        else {
          expect(args?.[3]).toBe("--claim-preparation");
          const transactionId = args?.[6];
          if (typeof transactionId !== "string") throw new Error("Missing attempt ID.");
          attempts.push(transactionId);
          callback(new Error("response lost"), "", "");
        }
        return new NodeChildProcess.ChildProcess();
      });
      expect(await f.controller.install(handle)).toMatchObject({ failed: true });
      const directory = NodePath.join(f.home, "runtime", "jones-updates", "attempt-selections");
      const files = await NodeFSP.readdir(directory);
      expect(files).toHaveLength(1);
      const recordPath = NodePath.join(directory, files[0]!);
      const before = await NodeFSP.readFile(recordPath, "utf8");
      const restarted = new JonesDesktopUpdateController({ ...f.options, prepareNative });
      await restarted.configure();
      expect(await restarted.install(handle)).toMatchObject({ failed: true });
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toBe(attempts[0]);
      expect(attempts[0]).not.toBe(handle);
      expect(await NodeFSP.readFile(recordPath, "utf8")).toBe(before);
      expect(await NodeFSP.readdir(directory)).toEqual(files);
      expect(prepareNative).not.toHaveBeenCalled();
      expect(f.stages()).toBe(1);
    } finally {
      preflight.mockReset();
      nativeCommand.mockReset();
      await f.cleanup();
    }
  });

  it.each(["busy", "selection-mismatch"] as const)(
    "uses a fresh attempt after rollback without leaking the old ID on %s",
    async (refusal) => {
      const f = await fixture(true, "rolled-back");
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const preflight = vi.mocked(preflightJonesCandidateStartupGate);
      const journalPath = NodePath.join(
        f.home,
        "runtime",
        "jones-updates",
        "transactions",
        handle,
        "journal.json",
      );
      try {
        const journal = await NodeFSP.readFile(journalPath, "utf8");
        await f.controller.configure();
        expect(f.controller.state.jones?.updateId).toBe(handle);
        await f.controller.check();
        await f.controller.download();
        expect(f.controller.state.jones?.updateId).toBeUndefined();
        const appPath = NodePath.join(
          f.home,
          "runtime",
          "jones-updates",
          "apps",
          handle,
          "Candidate.app",
        );
        const receiptPath = NodePath.join(NodePath.dirname(appPath), "mac-app-receipt.json");
        const receipt = await NodeFSP.readFile(receiptPath, "utf8");
        const digest = await hashMacApp(appPath);
        preflight.mockResolvedValueOnce(undefined);
        // Startup already inspected install retention.
        nativeCommand.mockClear();
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          if (args?.[0] === "--version") callback(null, "Python 3", "");
          else {
            expect(args?.[3]).toBe("--claim-preparation");
            expect(args?.[4]).toBe(handle);
            expect(args?.[6]).toMatch(/^[a-f0-9]{64}$/);
            expect(args?.[6]).not.toBe(handle);
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation: "claim-preparation",
                handle,
                transactionId: args?.[6],
                status: "refused",
                reason: refusal,
              }),
              "",
            );
          }
          return new NodeChildProcess.ChildProcess();
        });
        expect(await f.controller.install(handle)).toMatchObject({ failed: true });
        expect(nativeCommand).toHaveBeenCalledTimes(2);
        expect(f.controller.state.jones?.updateId).toBe(
          refusal === "selection-mismatch" ? undefined : nativeCommand.mock.calls[1]?.[1]?.[6],
        );
        expect(await NodeFSP.readFile(journalPath, "utf8")).toBe(journal);
        expect(await NodeFSP.readFile(receiptPath, "utf8")).toBe(receipt);
        expect(await hashMacApp(appPath)).toBe(digest);
        expect(f.stages()).toBe(1);
      } finally {
        preflight.mockReset();
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );

  it.each([
    { phase: "cold-receiver-prepared", fields: { kind: "cold-first-transition" } },
    { phase: "resumed", fields: { kind: "cold-first-transition" } },
    { phase: "rolled-back", fields: { kind: "cold-first-transition" } },
    { phase: "resumed", fields: { kind: "warm" } },
    { phase: "rolled-back", fields: { kind: null } },
    { phase: "resumed", fields: { handoffSha256: "a".repeat(64) } },
    { phase: "resumed", fields: { maintenanceGeneration: "a".repeat(64) } },
    { phase: "resumed", fields: { stateTransaction: {} } },
  ])(
    "holds receiver or mixed intent $fields in $phase without reporting success or launching",
    async ({ phase, fields }) => {
      const f = await fixture(true, "committed");
      const fleet = { bindInstall: vi.fn(), recordOutcome: vi.fn().mockResolvedValue(undefined) };
      const journalPath = NodePath.join(
        f.options.home,
        "runtime",
        "jones-updates",
        "transactions",
        handle,
        "journal.json",
      );
      const manifestPath = NodePath.join(f.options.home, "runtime", "jones-active-install.json");
      try {
        const journal = JSON.parse(await NodeFSP.readFile(journalPath, "utf8"));
        journal.phase = phase;
        Object.assign(journal.intent, fields);
        await NodeFSP.writeFile(journalPath, JSON.stringify(journal));
        const before = await NodeFSP.readFile(manifestPath, "utf8");
        const spawnCalls = vi.mocked(NodeChildProcess.spawn).mock.calls.length;
        const commandCalls = vi.mocked(NodeChildProcess.execFile).mock.calls.length;
        const controller = new JonesDesktopUpdateController({ ...f.options, fleet });
        await controller.configure();
        expect(controller.state.jones?.phase).toBe("blocked");
        expect(controller.state.jones?.capability.install).toBe(false);
        expect(fleet.recordOutcome).not.toHaveBeenCalled();
        expect(vi.mocked(NodeChildProcess.spawn).mock.calls).toHaveLength(spawnCalls);
        expect(vi.mocked(NodeChildProcess.execFile).mock.calls).toHaveLength(commandCalls);
        expect(await NodeFSP.readFile(manifestPath, "utf8")).toBe(before);
        expect(await NodeFSP.readFile(journalPath, "utf8")).toBe(JSON.stringify(journal));
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each(["committed", "rolled-back"] as const)(
    "records fleet %s proof only after native journal and active-install reconciliation",
    async (terminal) => {
      const f = await fixture(true, terminal);
      const fleet = { bindInstall: vi.fn(), recordOutcome: vi.fn().mockResolvedValue(undefined) };
      try {
        const controller = new JonesDesktopUpdateController({ ...f.options, fleet });
        await controller.configure();
        expect(fleet.recordOutcome).toHaveBeenCalledExactlyOnceWith({
          transactionId: handle,
          status: terminal,
          activeGeneration: f.active.generation,
          activeSource: f.active.sourceSha,
        });
        fleet.recordOutcome.mockClear();
        await NodeFSP.writeFile(
          controller.manifestPath,
          JSON.stringify({ ...f.active, sourceSha: "0".repeat(40) }),
        );
        const invalid = new JonesDesktopUpdateController({ ...f.options, fleet });
        await invalid.configure();
        expect(fleet.recordOutcome).not.toHaveBeenCalled();
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each(["discarded", "refused", "uncertain"] as const)(
    "handles native discard %s without removing candidate bytes or live state",
    async (status) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      try {
        await f.controller.configure();
        await f.controller.check();
        await f.controller.download();
        let selectionPath = "";
        nativeCommand.mockImplementation((command, args, _options, callback) => {
          expect(command).toBe("/usr/bin/python3");
          if (typeof callback !== "function" || !Array.isArray(args))
            throw new Error("Invalid command fixture.");
          expect(args[3]).toBe("--discard-staged");
          expect(args[4]).toBe(handle);
          selectionPath = String(args[6]);
          void (async () => {
            const raw = await NodeFSP.readFile(selectionPath, "utf8");
            expect(args[8]).toBe(NodeCrypto.createHash("sha256").update(raw).digest("hex"));
            if (status === "discarded") await NodeFSP.unlink(selectionPath);
            callback(
              null,
              JSON.stringify({ protocol: 1, operation: "discard-staged", handle, status }),
              "",
            );
          })().catch((cause: NodeChildProcess.ExecFileException) => callback(cause, "", ""));
          return new NodeChildProcess.ChildProcess();
        });
        expect(await f.controller.discard("wrong-handle")).toEqual({
          accepted: false,
          completed: false,
        });
        expect(await f.controller.discard(handle)).toEqual({
          accepted: status === "discarded",
          completed: status === "discarded",
        });
        if (status === "discarded") {
          expect(f.controller.state.jones?.stagedHandle).toBeUndefined();
          await expect(NodeFSP.lstat(selectionPath)).rejects.toMatchObject({ code: "ENOENT" });
          const restarted = f.restart();
          await restarted.configure();
          expect(restarted.state.jones?.stagedHandle).toBeUndefined();
          await f.controller.check();
          expect(f.controller.state.jones?.provenance?.artifactId).toBe(99);
        } else {
          expect(f.controller.state.jones?.stagedHandle).toBe(handle);
          expect((await NodeFSP.lstat(selectionPath)).isFile()).toBe(true);
          if (status === "uncertain")
            expect(f.controller.state.jones?.capability.reason).toBe("blocked");
          if (status === "uncertain") {
            nativeCommand.mockImplementationOnce((_command, args, _options, callback) => {
              if (typeof callback !== "function" || !Array.isArray(args))
                throw new Error("Invalid command fixture.");
              expect(args[6]).toBe(selectionPath);
              void NodeFSP.unlink(selectionPath).then(
                () =>
                  callback(
                    null,
                    JSON.stringify({
                      protocol: 1,
                      operation: "discard-staged",
                      handle,
                      status: "discarded",
                    }),
                    "",
                  ),
                (cause: NodeChildProcess.ExecFileException) => callback(cause, "", ""),
              );
              return new NodeChildProcess.ChildProcess();
            });
            expect(await f.controller.discard(handle)).toEqual({ accepted: true, completed: true });
            expect((await f.controller.laptopEvidence()).activationBlocked).toBe(false);
          }
        }
        expect(
          (
            await NodeFSP.lstat(
              NodePath.join(f.home, "runtime", "jones-updates", "apps", handle, "Candidate.app"),
            )
          ).isDirectory(),
        ).toBe(true);
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );

  it("keeps an update action waiting for at most the cleanup command already running", async () => {
    const f = await fixture();
    const nativeCommand = vi.mocked(NodeChildProcess.execFile);
    const operations: string[] = [];
    let finishCleanup: () => void = () => {};
    try {
      await NodeFSP.mkdir(NodePath.join(f.home, "runtime", "jones-manual-installs"));
      await f.controller.configure();
      await f.controller.check();
      await f.controller.download();
      const cleanupStarted = new Promise<void>((resolve) => {
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function" || !Array.isArray(args))
            throw new Error("Invalid command fixture.");
          operations.push(String(args[3]));
          if (args[3] === "--inspect-install-retention") {
            finishCleanup = () => callback(null, "{}", "");
            resolve();
          } else
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation: "discard-staged",
                handle,
                status: "refused",
              }),
              "",
            );
          return new NodeChildProcess.ChildProcess();
        });
      });
      const cleanup = f.controller.cleanUpInstalls();
      await cleanupStarted;
      const discard = f.controller.discard(handle);
      await vi.waitFor(() => expect(f.controller.busy).toBe("discard"));
      // The discard reads its selection and helper files before it asks for a command.
      for (let turn = 0; turn < 50; turn += 1)
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- zero-delay macrotask boundaries that let the discard's file reads finish, not a wait for time
        await new Promise((resolve) => setImmediate(resolve));
      expect(operations).toEqual(["--inspect-install-retention"]);
      finishCleanup();
      await Promise.all([cleanup, discard]);
      expect(operations).toEqual(["--inspect-install-retention", "--discard-staged"]);
    } finally {
      nativeCommand.mockReset();
      await f.cleanup();
    }
  });

  it.each(["same process", "new generation"] as const)(
    "recovers a lost discard reply in the %s",
    async (mode) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      try {
        await f.controller.configure();
        await f.controller.check();
        await f.controller.download();
        const selectionName = (await f.controller.laptopStageSelectionName(handle))!;
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function" || !Array.isArray(args))
            throw new Error("Invalid command fixture.");
          expect(args[3]).toBe("--discard-staged");
          void NodeFSP.unlink(String(args[6])).then(
            () => callback(new Error("Fixture lost the reply."), "", ""),
            (cause: NodeChildProcess.ExecFileException) => callback(cause, "", ""),
          );
          return new NodeChildProcess.ChildProcess();
        });
        expect(await f.controller.discard(handle)).toEqual({ accepted: false, completed: false });
        expect((await f.controller.laptopEvidence()).activationBlocked).toBe(true);
        expect(await f.controller.isLaptopStageAbsent(selectionName, "other-stage")).toBe(false);
        let active = f.controller;
        if (mode === "new generation") {
          const generation = "8".repeat(64);
          await NodeFSP.writeFile(
            f.controller.manifestPath,
            JSON.stringify({ ...f.active, generation }),
          );
          nativeCommand.mockReset();
          active = new JonesDesktopUpdateController({ ...f.options, activeGeneration: generation });
          await active.configure();
          expect((await active.laptopEvidence()).activeGeneration).toBe(generation);
        }
        expect(await active.isLaptopStageAbsent(selectionName, handle)).toBe(true);
        expect((await active.laptopEvidence()).activationBlocked).toBe(false);
        expect(active.state.jones?.stagedHandle).toBeUndefined();
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );

  it.each(["discarded", "refused", "uncertain"] as const)(
    "replaces an unaccepted stage only after a %s native discard proves it",
    async (status) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      try {
        await f.controller.configure();
        await f.controller.check();
        await f.controller.download();
        await f.controller.check();
        const next = f.controller.latestAvailable!;
        expect(next.artifactId).toBe(99);
        expect(f.controller.state.jones?.stagedHandle).toBe(handle);
        expect(f.controller.state.jones?.provenance?.buildStartedAt).toBe(candidateBuildStartedAt);
        expect(f.controller.preparationHold).toBeUndefined();
        let discards = 0;
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function" || !Array.isArray(args))
            throw new Error("Invalid command fixture.");
          expect(args[3]).toBe("--discard-staged");
          discards++;
          void (async () => {
            if (status === "discarded") await NodeFSP.unlink(String(args[6]));
            callback(
              null,
              JSON.stringify({ protocol: 1, operation: "discard-staged", handle, status }),
              "",
            );
          })().catch((cause: NodeChildProcess.ExecFileException) => callback(cause, "", ""));
          return new NodeChildProcess.ChildProcess();
        });

        // Only the latest checked build may replace the stage; a copy of it is not that build.
        expect(await f.controller.supersede(handle, { ...next })).toBe("refused");
        expect(await f.controller.supersede("wrong-handle", next)).toBe("refused");
        expect(discards).toBe(0);

        const reclaimed: Array<{ handle: string; busy: string | null }> = [];
        const stages = f.stages();
        const outcome = await f.controller.supersede(handle, next, async (replaced) => {
          reclaimed.push({ handle: replaced, busy: f.controller.busy });
          // The fixture reuses one handle, so its next stage needs the replaced app removed.
          await NodeFSP.rm(NodePath.join(f.home, "runtime", "jones-updates", "apps", replaced), {
            recursive: true,
          });
        });
        expect(discards).toBe(1);
        expect(f.controller.busy).toBeNull();
        if (status === "discarded") {
          expect(outcome).toBe("replaced");
          expect(reclaimed).toEqual([{ handle, busy: "reclaim" }]);
          expect(f.stages()).toBe(stages + 1);
          expect(f.controller.state.jones?.provenance?.artifactId).toBe(99);
          // The replacement carries its own build time, which this check did not report.
          expect(f.controller.state.jones?.provenance?.buildStartedAt).toBeUndefined();
          expect(f.controller.stagedBuild?.version).toBe(next.version);
        } else {
          expect(outcome).toBe(status);
          expect(reclaimed).toEqual([]);
          expect(f.stages()).toBe(stages);
          expect(f.controller.state.jones?.provenance?.buildStartedAt).toBe(
            candidateBuildStartedAt,
          );
          expect(f.controller.stagedBuild?.version).toBe(candidate.version);
          expect(f.controller.preparationHold?.kind).toBe(
            status === "uncertain" ? "blocked" : undefined,
          );
        }
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );

  it("binds an out-of-process preparation to its on-disk receipts before selecting it", async () => {
    const f = await fixture();
    try {
      const prepare =
        (forge: boolean): NonNullable<JonesDesktopUpdateOptions["prepareStage"]> =>
        async (selected, roots, onVerifying) => {
          const prepared = await prepareJonesStage(selected, roots, "darwin", {
            actions: f.options.client!,
            stageApp: f.options.stageApp!,
            onVerifying,
          });
          return forge
            ? { ...prepared, app: { ...prepared.app, appDigest: "0".repeat(64) } }
            : prepared;
        };
      const forged = new JonesDesktopUpdateController({
        ...f.options,
        prepareStage: prepare(true),
      });
      await forged.configure();
      await forged.check();
      expect(await forged.download()).toEqual({
        accepted: true,
        completed: false,
        failureMessage: "Download finished. App preparation failed (app validation failed).",
      });
      expect(forged.state.jones?.stagedHandle).toBeUndefined();
      await NodeFSP.rm(NodePath.join(f.home, "runtime", "jones-updates", "apps", handle), {
        recursive: true,
      });

      const phases: Array<string | undefined> = [];
      const honest = new JonesDesktopUpdateController({
        ...f.options,
        prepareStage: prepare(false),
        onState: async (state) => {
          phases.push(state.jones?.phase);
        },
      });
      await honest.configure();
      await honest.check();
      expect(await honest.download()).toEqual({ accepted: true, completed: true });
      expect(honest.state.jones?.stagedHandle).toBe(handle);
      expect(phases).toContain("verifying");
    } finally {
      await f.cleanup();
    }
  });

  it("retains a markerless candidate without preparing or launching native activation", async () => {
    const f = await fixture();
    try {
      await f.controller.configure();
      await f.controller.check();
      await f.controller.download();
      expect(f.controller.state.jones?.capability.install).toBe(false);
      expect(await f.controller.install(handle)).toEqual({
        accepted: false,
        completed: false,
        failed: false,
        refusal: "startup-gate-unavailable",
      });
      expect(f.controller.state.jones?.stagedHandle).toBe(handle);
      expect(f.controller.state.jones?.provenance?.artifactId).toBe(candidate.artifactId);
      expect(f.controller.state.downloadedVersion).toBe(candidate.version);
      const transactions = NodePath.join(f.home, "runtime", "jones-updates", "transactions");
      await expect(NodeFSP.stat(transactions)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      expect(await NodeFSP.readFile(NodePath.join(f.profile, "opaque"), "utf8")).toBe(
        "same-host-profile",
      );
      const restored = f.restart();
      await restored.configure();
      expect(restored.state.jones?.stagedHandle).toBe(handle);
      expect(restored.state.jones?.capability.install).toBe(false);
    } finally {
      await f.cleanup();
    }
  });
  it("revokes install readiness for a missing staged app while retaining its selection", async () => {
    const f = await fixture();
    const prepareNative = vi.fn();
    let appPath: string | undefined;
    try {
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        prepareNative,
        stageApp: async (artifact, stageRoot, platform, admit) => {
          const staged = {
            ...(await f.options.stageApp!(artifact, stageRoot, platform, admit)),
            startupGateProtocol: 1 as const,
          };
          appPath = staged.appPath;
          await NodeFSP.writeFile(
            staged.receiptPath,
            JSON.stringify({ app: staged, artifact, candidate: artifact.candidate }),
          );
          return staged;
        },
      });
      await controller.configure();
      await controller.check();
      expect(await controller.download()).toEqual({ accepted: true, completed: true });
      expect(controller.state.jones).toMatchObject({
        phase: "staged",
        stagedHandle: handle,
        capability: { install: true },
      });
      await NodeFSP.rename(appPath!, appPath! + ".removed");
      const readAvailability = () => {
        expect(controller.state).toMatchObject({
          status: "downloaded",
          downloadedVersion: candidate.version,
          message: "The staged app is missing.",
          jones: { phase: "blocked", stagedHandle: handle, capability: { install: false } },
        });
      };
      await controller.check();
      readAvailability();
      expect(await controller.install(handle)).toMatchObject({ accepted: false });
      readAvailability();
      const reopened = f.restart();
      await reopened.configure();
      expect(reopened.state.jones).toMatchObject({
        phase: "blocked",
        capability: { install: false },
      });
      expect(reopened.state.message).toBe("The staged app is missing.");
      expect(prepareNative).not.toHaveBeenCalled();
    } finally {
      await f.cleanup();
    }
  });

  it("refuses a snapshot selection changed by a host check before download reservation", async () => {
    const f = await fixture();
    try {
      await f.controller.configure();
      await f.controller.check();
      const selection = {
        artifactId: f.controller.state.jones!.provenance!.artifactId,
        sourceSha: f.controller.state.jones!.provenance!.sourceSha,
      };
      const concurrentCheck = f.controller.check();
      await concurrentCheck;
      expect(f.controller.state.jones?.provenance?.artifactId).toBe(99);
      expect(await f.controller.download(selection)).toEqual({
        accepted: false,
        completed: false,
        refusal: "selection-mismatch",
      });
      expect(f.stages()).toBe(0);
      expect(f.controller.state.jones?.stagedHandle).toBeUndefined();
      expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      expect(
        await f.controller.download({
          artifactId: 99,
          sourceSha: "f".repeat(40),
        }),
      ).toEqual({ accepted: true, completed: true });
      expect(f.stages()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it.each(["intent.json", "prepare-intent.json"])(
    "holds a retained %s without a completed transaction receipt",
    async (marker) => {
      const f = await fixture();
      try {
        const transaction = NodePath.join(
          f.home,
          "runtime",
          "jones-updates",
          "transactions",
          handle,
        );
        await NodeFSP.mkdir(transaction, { recursive: true });
        const file = NodePath.join(transaction, marker);
        await NodeFSP.writeFile(file, "retained-unknown-intent");
        await f.controller.configure();
        expect(f.controller.state.jones?.phase).toBe("blocked");
        expect(f.controller.state.jones?.capability.install).toBe(false);
        expect(f.controller.state.jones?.capability.reason).toBe("blocked");
        expect(await NodeFSP.readFile(file, "utf8")).toBe("retained-unknown-intent");
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        await f.cleanup();
      }
    },
  );
  it.each([
    { store: "jones-manual-installs", inspected: true },
    { store: "jones-updates/transactions", inspected: true },
    { store: undefined, inspected: false },
  ])(
    "inspects install retention after startup when the saved installs are $store",
    async (example) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const operations: string[] = [];
      try {
        if (example.store !== undefined)
          await NodeFSP.mkdir(NodePath.join(f.home, "runtime", example.store), { recursive: true });
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          operations.push(...(args?.slice(3) ?? []).map(String));
          callback(null, "{}", "");
          return new NodeChildProcess.ChildProcess();
        });
        await f.controller.configure();
        // The first window waits for this configuration, so it never waits for a cleanup.
        expect(operations).toEqual([]);
        await Promise.all([f.controller.cleanUpInstalls(), f.controller.cleanUpInstalls()]);
        expect(operations).toEqual(example.inspected ? ["--inspect-install-retention"] : []);
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );
  it("starts without running the helper for the updates this app came from", async () => {
    const f = await fixture(true, "committed");
    const nativeCommand = vi.mocked(NodeChildProcess.execFile);
    try {
      const transactions = NodePath.join(f.home, "runtime", "jones-updates", "transactions");
      const file = (id: string) => NodePath.join(transactions, id, "journal.json");
      const { intent, phase } = JSON.parse(await NodeFSP.readFile(file(handle), "utf8"));
      const line = [handle, "1".repeat(64), "2".repeat(64), "3".repeat(64)];
      await NodeFSP.mkdir(NodePath.join(transactions, "3".repeat(64)));
      for (const [index, transactionId] of line.slice(0, -1).entries()) {
        const prior = { transactionId: line[index + 1], generation: line[index + 1] };
        const expected = { ...intent.expected, ...prior };
        await NodeFSP.mkdir(NodePath.dirname(file(transactionId)), { recursive: true });
        await NodeFSP.writeFile(
          file(transactionId),
          JSON.stringify({ phase, intent: { ...intent, transactionId, expected } }),
        );
      }
      const operations: unknown[] = [];
      nativeCommand.mockImplementation((_command, args, _options, callback) => {
        operations.push(args?.[3]);
        callback?.(new Error("Unexpected helper run."), "", "");
        return new NodeChildProcess.ChildProcess();
      });
      await f.controller.configure();
      expect(operations).toEqual([]);
      expect(f.controller.state.jones?.phase).toBe("committed");
    } finally {
      nativeCommand.mockReset();
      await f.cleanup();
    }
  });
  it.each(["retired", "writer-busy", "uncertain", "wrong-binding"] as const)(
    "retains current and failed generations while guarded old-success retirement reports %s",
    async (outcome) => {
      const f = await fixture(true, "committed");
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const operations: string[] = [];
      try {
        const transactions = NodePath.join(f.home, "runtime", "jones-updates", "transactions");
        const currentRaw = await NodeFSP.readFile(
          NodePath.join(transactions, handle, "journal.json"),
          "utf8",
        );
        const current = JSON.parse(currentRaw);
        const oldId = "1".repeat(64),
          failedId = "2".repeat(64);
        const old = NodePath.join(transactions, oldId),
          failed = NodePath.join(transactions, failedId);
        await NodeFSP.mkdir(old);
        await NodeFSP.mkdir(failed);
        const oldRaw = JSON.stringify({
          ...current,
          intent: { ...current.intent, transactionId: oldId },
        });
        await NodeFSP.writeFile(NodePath.join(old, "journal.json"), oldRaw);
        await NodeFSP.writeFile(NodePath.join(old, "retained-payload"), "old recovery");
        await NodeFSP.writeFile(
          NodePath.join(failed, "journal.json"),
          JSON.stringify({
            ...current,
            phase: "rolled-back",
            intent: { ...current.intent, transactionId: failedId },
          }),
        );
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          const operation = String(args?.[3]).slice(2);
          operations.push(operation);
          if (operation === "inspect-install-retention") {
            // Startup also inspects retention once any update has run here.
            callback(null, "{}", "");
            return new NodeChildProcess.ChildProcess();
          }
          expect(args?.[4]).toBe(oldId);
          if (operation === "retire-transaction" && outcome === "retired")
            NodeFS.unlinkSync(NodePath.join(old, "retained-payload"));
          callback(
            null,
            JSON.stringify({
              protocol: 1,
              operation,
              transactionId: oldId,
              status:
                operation === "inspect-retirement"
                  ? "ready"
                  : outcome === "retired"
                    ? "retired"
                    : outcome === "uncertain"
                      ? "uncertain"
                      : "refused",
              reason: outcome === "writer-busy" ? outcome : undefined,
              planSha256: "a".repeat(64),
              activeBinding:
                outcome === "wrong-binding" ? { ...f.active, generation: "other" } : f.active,
              journalSha256: NodeCrypto.createHash("sha256").update(oldRaw).digest("hex"),
              targets: [{ path: NodePath.join(old, "retained-payload"), bytes: 12 }],
            }),
            "",
          );
          return new NodeChildProcess.ChildProcess();
        });
        await f.controller.configure();
        await f.controller.cleanUpInstalls();
        expect(operations).toEqual(
          outcome === "wrong-binding"
            ? ["inspect-retirement", "inspect-install-retention"]
            : ["inspect-retirement", "retire-transaction", "inspect-install-retention"],
        );
        expect(
          await NodeFSP.readFile(NodePath.join(transactions, handle, "journal.json"), "utf8"),
        ).toBe(currentRaw);
        expect(await NodeFSP.readFile(NodePath.join(old, "journal.json"), "utf8")).toBe(oldRaw);
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
        if (outcome === "retired") {
          await expect(NodeFSP.lstat(NodePath.join(old, "retained-payload"))).rejects.toMatchObject(
            { code: "ENOENT" },
          );
        } else {
          expect(await NodeFSP.readFile(NodePath.join(old, "retained-payload"), "utf8")).toBe(
            "old recovery",
          );
          expect(f.controller.state.message).toContain("Older recovery data remains retained");
        }
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );
  it.each(["withdrawn", "uncertain", "wrong-digest", "wrong-binding"] as const)(
    "recovers a dispatched preparation only with exact withdrawal proof: %s",
    async (outcome) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const operations: string[] = [];
      try {
        await f.controller.configure();
        await f.controller.check();
        await f.controller.download();
        const updater = NodePath.join(f.home, "runtime", "jones-updates");
        const staging = NodePath.join(updater, "staging");
        const selectionPath = NodePath.join(staging, (await NodeFSP.readdir(staging))[0]!);
        const selection = JSON.parse(await NodeFSP.readFile(selectionPath, "utf8"));
        selection.app.startupGateProtocol = 1;
        await NodeFSP.writeFile(selectionPath, JSON.stringify(selection));
        const stageReceipt = JSON.parse(await NodeFSP.readFile(selection.app.receiptPath, "utf8"));
        stageReceipt.app = selection.app;
        await NodeFSP.writeFile(selection.app.receiptPath, JSON.stringify(stageReceipt));
        const selectionSha256 = NodeCrypto.createHash("sha256")
          .update(await NodeFSP.readFile(selectionPath))
          .digest("hex");
        const directory = NodePath.join(updater, "transactions", handle);
        await NodeFSP.mkdir(directory, { recursive: true });
        const claim = {
          protocol: 1,
          preparationClaimProtocol: 3,
          transactionId: handle,
          stagedHandle: handle,
          selectionPath,
          selectionSha256,
          home: f.home,
          databasePath: f.databasePath,
          profile: f.profile,
          environmentId: f.active.environmentId,
        };
        const claimRaw = JSON.stringify(claim) + "\n";
        const claimSha256 = NodeCrypto.createHash("sha256").update(claimRaw).digest("hex");
        await NodeFSP.writeFile(NodePath.join(directory, "prepare-intent.json"), claimRaw);
        await NodeFSP.writeFile(NodePath.join(directory, "prepare-dispatched.json"), claimRaw);
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          const operation = String(args?.[3]).slice(2);
          operations.push(operation);
          expect(args?.[4]).toBe(handle);
          if (operation === "withdraw-preparation") {
            expect(args).toContain("--claim-sha256");
            expect(args).toContain(claimSha256);
            const proofPath = NodePath.join(directory, "preparation-withdrawal.json");
            const proofRaw =
              JSON.stringify({
                protocol: 1,
                withdrawalProtocol: 1,
                transactionId: handle,
                claimSha256,
                claim,
                expected:
                  outcome === "wrong-binding" ? { ...f.active, generation: "other" } : f.active,
                evidence: "withdrawal-protocol",
              }) + "\n";
            NodeFS.writeFileSync(proofPath, proofRaw);
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation,
                transactionId: handle,
                status: outcome === "uncertain" ? "uncertain" : "withdrawn",
                claimSha256,
                proofPath,
                proofSha256:
                  outcome === "wrong-digest"
                    ? "0".repeat(64)
                    : NodeCrypto.createHash("sha256").update(proofRaw).digest("hex"),
                reason: outcome === "uncertain" ? "unknown-effect" : undefined,
              }),
              "",
            );
          } else {
            if (operation === "retire-preparation")
              NodeFS.renameSync(directory, NodePath.join(f.home, "retired"));
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation,
                transactionId: handle,
                status: operation === "inspect-preparation" ? "ready" : "retired",
                evidence: "withdrawn",
                planSha256: "a".repeat(64),
              }),
              "",
            );
          }
          return new NodeChildProcess.ChildProcess();
        });
        const restarted = f.restart();
        await restarted.configure();
        expect(operations[0]).toBe("withdraw-preparation");
        if (outcome === "withdrawn") {
          await restarted.cleanUpInstalls();
          expect(operations).toEqual([
            "withdraw-preparation",
            "inspect-preparation",
            "retire-preparation",
            "inspect-install-retention",
          ]);
          expect(restarted.state.jones?.capability.install).toBe(true);
          await expect(NodeFSP.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(operations).toEqual(["withdraw-preparation"]);
          expect(restarted.state.jones?.phase).toBe("blocked");
          expect(restarted.state.jones?.capability.install).toBe(false);
          expect(
            await NodeFSP.readFile(NodePath.join(directory, "prepare-intent.json"), "utf8"),
          ).toBe(claimRaw);
        }
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );
  it.each(["retired", "writer-unknown"] as const)(
    "resolves a retained preparation-only claim at startup when the helper reports %s",
    async (outcome) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const transactions = NodePath.join(f.home, "runtime", "jones-updates", "transactions");
      const transaction = NodePath.join(transactions, handle);
      const operations: string[] = [];
      try {
        await NodeFSP.mkdir(transaction, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(transaction, "prepare-intent.json"), "claim");
        await NodeFSP.writeFile(
          NodePath.join(transaction, "prepare-failure.json"),
          JSON.stringify({ protocol: 1, reason: "Native preparation authorization was refused" }),
        );
        nativeCommand.mockImplementation((command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          expect(command).toBe("/usr/bin/python3");
          const operation = String(args?.[3]).slice(2);
          operations.push(operation, ...(args?.slice(5) ?? []).map(String));
          if (operation === "inspect-install-retention") {
            // Startup also inspects retention once any update has run here.
            callback(null, "{}", "");
            return new NodeChildProcess.ChildProcess();
          }
          expect(args?.[4]).toBe(handle);
          void (async () => {
            if (operation === "retire-preparation") {
              const retired = NodePath.join(f.home, "runtime", "jones-updates", "retired");
              await NodeFSP.mkdir(retired);
              await NodeFSP.rename(transaction, NodePath.join(retired, handle));
            }
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation,
                transactionId: handle,
                ...(outcome === "writer-unknown"
                  ? { status: "refused", reason: outcome, planSha256: "a".repeat(64) }
                  : operation === "inspect-preparation"
                    ? { status: "ready", evidence: "requester-exited", planSha256: "a".repeat(64) }
                    : { status: "retired", evidence: "requester-exited" }),
              }),
              "",
            );
          })().catch((cause) => callback(cause, "", ""));
          return new NodeChildProcess.ChildProcess();
        });
        await f.controller.configure();
        if (outcome === "retired") {
          await f.controller.cleanUpInstalls();
          expect(operations).toEqual([
            "inspect-preparation",
            "retire-preparation",
            "--plan-sha256",
            "a".repeat(64),
            "inspect-install-retention",
          ]);
          expect(f.controller.state.jones?.capability.install).toBe(true);
          expect(await NodeFSP.readdir(transactions)).toEqual([]);
        } else {
          expect(operations).toEqual(["inspect-preparation"]);
          expect(f.controller.state.jones?.phase).toBe("blocked");
          expect(f.controller.state.jones?.capability.reason).toBe("blocked");
          expect(f.controller.state.message).toContain(handle);
          expect(f.controller.state.message).toContain(
            "Native preparation authorization was refused",
          );
          expect(f.controller.state.message).toContain("writer-unknown");
          expect(f.controller.state.message).toContain("--retire-preparation");
          expect(
            await NodeFSP.readFile(NodePath.join(transaction, "prepare-intent.json"), "utf8"),
          ).toBe("claim");
        }
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );
  it.each(["backend-refused", "transport"] as const)(
    "keeps the original cause visible when preparation fails with %s",
    async (failure) => {
      const f = await fixture();
      const nativeCommand = vi.mocked(NodeChildProcess.execFile);
      const preflight = vi.mocked(preflightJonesCandidateStartupGate);
      const proofs = [{ pid: 4242, identity: "Sun Oct 18 10:00:00 2026 Jones Code" }];
      const records = await watchUnfinishedRecords(f.home);
      let transactionId = "";
      let request: unknown;
      try {
        const controller = new JonesDesktopUpdateController({
          ...f.options,
          processProofs: async () => proofs,
          prepareNative: async () => {
            if (failure === "transport")
              throw new Error("Native preparation authorization was refused (HTTP 401).");
            return {
              phase: "blocked",
              message:
                "Native preparation was refused: the backend has not observed this staged build.",
            };
          },
        });
        await controller.configure();
        await controller.check();
        await controller.download();
        preflight.mockResolvedValueOnce(undefined);
        nativeCommand.mockImplementation((_command, args, _options, callback) => {
          if (typeof callback !== "function") throw new Error("Missing callback.");
          const tx = NodePath.join(f.home, "runtime", "jones-updates", "transactions");
          if (args?.[0] === "--version") callback(null, "Python 3", "");
          else if (args?.[3] === "--claim-preparation") {
            transactionId = String(args[6]);
            callback(null, claimedPreparation(f.home, transactionId), "");
          } else {
            const operation = String(args?.[3]).slice(2);
            expect(args?.[4]).toBe(transactionId);
            request ??= JSON.parse(
              NodeFS.readFileSync(NodePath.join(tx, transactionId, "prepare-request.json"), "utf8"),
            );
            const refused = failure === "transport";
            if (operation === "retire-preparation")
              NodeFS.renameSync(NodePath.join(tx, transactionId), NodePath.join(f.home, "retired"));
            callback(
              null,
              JSON.stringify({
                protocol: 1,
                operation,
                transactionId,
                ...(refused
                  ? { status: "refused", reason: "writer-unknown" }
                  : operation === "inspect-preparation"
                    ? { status: "ready", evidence: "backend-refused", planSha256: "b".repeat(64) }
                    : { status: "retired", evidence: "backend-refused" }),
              }),
              "",
            );
          }
          return new NodeChildProcess.ChildProcess();
        });
        expect(await controller.install(handle)).toEqual({
          accepted: false,
          completed: false,
          failed: true,
        });
        const claim = NodeFS.readFileSync(
          NodePath.join(
            f.home,
            ...(failure === "transport"
              ? ["runtime", "jones-updates", "transactions", transactionId]
              : ["retired"]),
            "prepare-intent.json",
          ),
        );
        expect(request).toEqual({
          protocol: 1,
          transactionId,
          stagedHandle: handle,
          claimSha256: NodeCrypto.createHash("sha256").update(claim).digest("hex"),
          processes: proofs,
        });
        const cause =
          failure === "transport"
            ? "Native preparation authorization was refused (HTTP 401)"
            : "Native preparation was refused: the backend has not observed this staged build";
        expect(controller.state.message).toContain(cause);
        if (failure === "transport") {
          expect(controller.state.jones?.phase).toBe("blocked");
          expect(controller.state.jones?.capability.reason).toBe("blocked");
          expect(controller.state.message).toContain("writer-unknown");
          expect(controller.state.message).toContain("Quit Jones Code");
          expect(controller.state.message).toContain("--retire-preparation");
          const commands = nativeCommand.mock.calls.length;
          expect(await controller.install(handle)).toEqual({
            accepted: false,
            completed: false,
            failed: false,
          });
          expect(nativeCommand.mock.calls).toHaveLength(commands);
          expect(
            JSON.parse(
              NodeFS.readFileSync(
                NodePath.join(
                  f.home,
                  "runtime",
                  "jones-updates",
                  "transactions",
                  transactionId,
                  "prepare-failure.json",
                ),
                "utf8",
              ),
            ),
          ).toEqual({ protocol: 1, reason: cause });
        } else {
          expect(controller.state.jones?.phase).toBe("staged");
          expect(controller.state.jones?.capability.reason).not.toBe("blocked");
          expect(controller.state.jones?.updateId).toBeUndefined();
          expect(controller.state.message).toContain("Install can be retried");
        }
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
        expect(records.written).toContain("prepare-failure.json");
        expect(records.unfinished).toEqual([]);
      } finally {
        records.stop();
        preflight.mockReset();
        nativeCommand.mockReset();
        await f.cleanup();
      }
    },
  );
  it.each([false, true])(
    "restores the fixed stage after restart (attempt layout: %s)",
    async (attemptLayout) => {
      const f = await fixture(true, undefined, attemptLayout);
      try {
        await f.controller.configure();
        await f.controller.check();
        await f.controller.download();
        expect(f.controller.state.jones?.provenance?.buildStartedAt).toBe(candidateBuildStartedAt);
        const restored = f.restart();
        await restored.configure();
        expect(restored.state.jones?.provenance?.buildStartedAt).toBeUndefined();
        expect(restored.state.jones?.phase).toBe("staged");
        expect(restored.state.jones?.stagedHandle).toBe(handle);
        expect(restored.state.jones?.provenance?.artifactId).toBe(candidate.artifactId);
        expect(await restored.download()).toEqual({ accepted: true, completed: true });
        expect(f.stages()).toBe(1);
        expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      } finally {
        await f.cleanup();
      }
    },
  );
  it.each(["committed", "rolled-back"] as const)(
    "reads %s after ordinary stable-path relaunch without a helper generation",
    async (terminal) => {
      const f = await fixture(true, terminal);
      try {
        await f.controller.configure();
        expect(f.controller.state.jones?.phase).toBe(terminal);
        expect(f.controller.state.jones?.capability.install).toBe(true);
      } finally {
        await f.cleanup();
      }
      const unqualified = await fixture(false, terminal);
      try {
        await unqualified.controller.configure();
        expect(unqualified.controller.state.jones?.phase).toBe(terminal);
        expect(unqualified.controller.state.jones?.capability.install).toBe(true);
      } finally {
        await unqualified.cleanup();
      }
    },
  );
  it("keeps Download as staging and fixes Install to the original artifact after a newer check", async () => {
    const f = await fixture();
    try {
      await f.controller.configure();
      expect(f.controller.state.jones?.capability.install).toBe(true);
      await f.controller.check();
      expect(await f.controller.download()).toEqual({ accepted: true, completed: true });
      await f.controller.check();
      expect(f.controller.state.jones?.provenance?.artifactId).toBe(candidate.artifactId);
      expect(f.controller.state.jones?.provenance?.sourceSha).toBe(candidate.source);
      expect(f.controller.state.jones?.provenance?.buildStartedAt).toBe(candidateBuildStartedAt);
      expect(f.controller.state.jones?.installedSource).toEqual({
        repository: candidate.repository,
        sha: f.active.sourceSha,
        tree: f.active.sourceTree,
      });
      expect(f.controller.state.jones?.stagedHandle).toBe(handle);
      expect(f.controller.state.downloadedVersion).toBe(candidate.version);
      expect(f.stages()).toBe(1);
      expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
      expect(await NodeFSP.readFile(NodePath.join(f.profile, "opaque"), "utf8")).toBe(
        "same-host-profile",
      );
      expect((await f.controller.install()).accepted).toBe(false);
      expect((await f.controller.install("different-handle")).accepted).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it("allows stable-path checks and staging after a normal launch", async () => {
    const f = await fixture(false);
    try {
      await f.controller.configure();
      expect(f.controller.state.jones?.capability).toEqual({
        recoveryPolicy: 1,
        check: true,
        download: true,
        downloadProgress: 1,
        install: true,
      });
      await f.controller.check();
      await f.controller.download();
      expect((await f.controller.install(handle)).accepted).toBe(false);
      expect(await NodeFSP.readFile(f.databasePath, "utf8")).toBe("live-state");
    } finally {
      await f.cleanup();
    }
  });
});

it.each(["", "com.jonessystems.jonescode"])(
  "does not discover preview updates for missing or unadmitted production identity %s",
  async (bundleIdentifier) => {
    const f = await fixture();
    try {
      const check = vi.fn(async () => ({ state: "no-new" as const }));
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        client: { check, stage: f.options.client!.stage },
        readInstalledBundleIdentity: async () => ({
          bundleIdentifier,
          version: f.active.version,
          executablePath: f.active.executablePath,
        }),
      });
      await controller.configure();
      expect(await controller.check()).toBe(true);
      expect(controller.state.status).toBe("error");
      expect(check).not.toHaveBeenCalled();
    } finally {
      await f.cleanup();
    }
  },
);

it.each(["started", "skipped"] as const)(
  "reads pre-effect %s journals with current and frozen base decoders",
  async (relaunch) => {
    const f = await fixture(true, "rolled-back");
    try {
      const journalPath = NodePath.join(
        f.home,
        "runtime",
        "jones-updates",
        "transactions",
        handle,
        "journal.json",
      );
      const journal = JSON.parse(await NodeFSP.readFile(journalPath, "utf8"));
      Object.assign(journal, {
        preEffect: {
          phase: "preparing",
          step: "stop-processes",
          reason: "preparation-failed",
          diagnostics: { error: "RuntimeError" },
          relaunch,
        },
        phaseBeforeBlock: "preparing",
        legacySettlement: {
          basis: "interrupted-preparation",
          settledBy: "startup",
          evidence: { phase: "preparing", manifestUnchanged: true },
        },
      });
      // Frozen pre-C1 decoder from dc0f96bc: optional additions must remain ignorable.
      const baseJournal = Schema.Struct({
        intent: JonesInstallIntent,
        phase: Schema.String,
        message: Schema.optionalKey(Schema.String),
        recovery: Schema.optionalKey(
          Schema.Struct({
            method: Schema.Literals(["clone", "copy", "sqlite-backup"]),
            bytes: Schema.Number,
            startedAt: Schema.Number,
            completedAt: Schema.Number,
          }),
        ),
      });
      expect(Schema.decodeUnknownSync(baseJournal)(journal).phase).toBe("rolled-back");
      await NodeFSP.writeFile(journalPath, JSON.stringify(journal));
      await f.controller.configure();
      expect(f.controller.state.jones?.phase).toBe("rolled-back");
      expect(JSON.stringify(f.controller.state)).toContain(
        "Update did not start; nothing changed. Transaction " + handle + ".",
      );
    } finally {
      await f.cleanup();
    }
  },
);

it("captures every original kernel requester sequentially with bounded current-helper queries", async () => {
  const native = vi.mocked(NodeChildProcess.execFile);
  const roles = [
    { pid: 41, role: "main" as const },
    { pid: 42, role: "backend" as const },
  ];
  const calls: number[] = [];
  native.mockImplementation((command, args, options, callback) => {
    expect(command).toBe("/usr/bin/python3");
    expect(args?.slice(0, 2)).toEqual(["/current-helper.py", "--process-identity"]);
    expect(options).toMatchObject({ encoding: "utf8", maxBuffer: 4096 });
    expect(
      options !== null && typeof options === "object" && Number(options.timeout),
    ).toBeLessThanOrEqual(5000);
    if (typeof callback !== "function") throw new Error("Missing callback");
    const pid = Number(args?.[2]);
    calls.push(pid);
    callback(
      null,
      JSON.stringify({ pid, startSec: 123, startUsec: 456, executable: "/Jones" }),
      "",
    );
    return new NodeChildProcess.ChildProcess();
  });
  try {
    const captured = await captureJonesNativeProcesses("/current-helper.py", roles);
    expect(calls).toEqual([41, 42]);
    expect(captured.processes).toEqual(roles);
    expect(captured.proofs).toEqual(
      roles.map(({ pid }) => ({ pid, startSec: 123, startUsec: 456, executable: "/Jones" })),
    );
    const legacy = [{ pid: 9, identity: "exact legacy bytes" }];
    expect(await captureJonesNativeProcesses("/current-helper.py", legacy)).toEqual({
      processes: legacy,
      proofs: legacy,
    });
    expect(calls).toEqual([41, 42]);
  } finally {
    native.mockReset();
  }
});

it.each([
  "extra",
  "pid",
  "boolean",
  "usec",
  "birth",
  "path",
  "mixed",
  "error",
  "stderr",
  "deadline",
])("refuses kernel capture without falling back to legacy inspection: %s", async (fault) => {
  const native = vi.mocked(NodeChildProcess.execFile);
  const clock = vi.spyOn(performance, "now");
  let now = 0;
  clock.mockImplementation(() => now);
  native.mockImplementation((_command, args, options, callback) => {
    expect(args?.[1]).toBe("--process-identity");
    expect(options).toMatchObject({ maxBuffer: 4096, timeout: 5000 });
    if (typeof callback !== "function") throw new Error("Missing callback");
    const proof: Record<string, unknown> = {
      pid: 41,
      startSec: 123,
      startUsec: 456,
      executable: "/Jones",
    };
    if (fault === "extra") proof.extra = 1;
    if (fault === "pid") proof.pid = 42;
    if (fault === "boolean") proof.startSec = true;
    if (fault === "usec") proof.startUsec = 1000000;
    if (fault === "birth") proof.startSec = -1;
    if (fault === "path") proof.executable = "relative";
    if (fault === "mixed") proof.identity = "legacy";
    if (fault === "deadline") now = 30001;
    callback(
      fault === "error" ? new Error("inspection failed") : null,
      JSON.stringify(proof),
      fault === "stderr" ? "inspection warning" : "",
    );
    return new NodeChildProcess.ChildProcess();
  });
  try {
    await expect(
      captureJonesNativeProcesses("/current-helper.py", [{ pid: 41, role: "main" }]),
    ).rejects.toThrow();
    expect(native).toHaveBeenCalledTimes(1);
  } finally {
    native.mockReset();
    clock.mockRestore();
  }
});

it("persists original kernel requesters before preparation and retains the single role capture", async () => {
  const f = await fixture();
  const native = vi.mocked(NodeChildProcess.execFile);
  const spawn = vi.mocked(NodeChildProcess.spawn);
  const preflight = vi.mocked(preflightJonesCandidateStartupGate);
  const roles = [
    { pid: 41, role: "main" as const },
    { pid: 42, role: "backend" as const },
  ];
  const processProofs = vi.fn(async () => roles);
  const originals = roles.map(({ pid }) => ({
    pid,
    startSec: 123,
    startUsec: 456,
    executable: "/Jones",
  }));
  const order: string[] = [];
  let transactionId = "";
  const controller = new JonesDesktopUpdateController({
    ...f.options,
    processProofs,
    prepareNative: async (stagedHandle, id) => {
      order.push("prepare");
      transactionId = id;
      const tx = NodePath.join(controller.updaterRoot, "transactions", id);
      expect(
        JSON.parse(await NodeFSP.readFile(NodePath.join(tx, "prepare-request.json"), "utf8"))
          .processes,
      ).toEqual(originals);
      roles[1]!.pid = 99;
      await NodeFSP.writeFile(
        NodePath.join(tx, "continuation.json"),
        JSON.stringify({
          prepared: true,
          preparationClaimProtocol: 3,
          stagedHandle,
          transactionId: id,
        }),
      );
    },
  });
  native.mockImplementation((_command, args, _options, callback) => {
    if (typeof callback !== "function") throw new Error("Missing callback");
    if (args?.[0] === "--version") callback(null, "Python 3", "");
    else if (args?.[1] === "--process-identity") {
      order.push("identity:" + args[2]);
      callback(null, JSON.stringify(originals.find((p) => p.pid === Number(args[2]))), "");
    } else if (args?.[3] === "--claim-preparation") {
      order.push("claim");
      callback(null, claimedPreparation(f.home, args[6]), "");
    } else {
      expect(args?.[3]).toBe("--claim-activation");
      const tx = NodePath.join(controller.updaterRoot, "transactions", transactionId);
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(tx, "activation-request.json"), "utf8"))
          .processes,
      ).toEqual([
        { pid: 41, role: "main" },
        { pid: 42, role: "backend" },
      ]);
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(tx, "prepare-request.json"), "utf8"))
          .processes,
      ).toEqual(originals);
      callback(
        null,
        JSON.stringify({
          protocol: 1,
          operation: "claim-activation",
          handle,
          transactionId,
          status: "claimed",
          intentPath: NodePath.join(tx, "intent.json"),
        }),
        "",
      );
    }
    return new NodeChildProcess.ChildProcess();
  });
  spawn.mockImplementation(() => {
    const child = new NodeChildProcess.ChildProcess();
    void Promise.resolve().then(() => child.emit("spawn"));
    return child;
  });
  try {
    await controller.configure();
    await controller.check();
    await controller.download();
    preflight.mockResolvedValueOnce(undefined);
    expect(await controller.install(handle)).toMatchObject({ accepted: true, failed: false });
    expect(spawn.mock.calls.at(-1)?.[1]).not.toContain("--extended-migration");
    expect(order).toEqual(["identity:41", "identity:42", "claim", "prepare"]);
    expect(processProofs).toHaveBeenCalledTimes(1);
  } finally {
    native.mockReset();
    spawn.mockReset();
    preflight.mockReset();
    await f.cleanup();
  }
});

it("publishes one main role and unique backend roles without replacing the main", () => {
  expect(jonesNativeProcessRoles(41, [42, 41, 42, 43])).toEqual([
    { pid: 41, role: "main" },
    { pid: 42, role: "backend" },
    { pid: 43, role: "backend" },
  ]);
  expect(() => jonesNativeProcessRoles(0, [])).toThrow();
  expect(() => jonesNativeProcessRoles(41, [1.5])).toThrow();
  expect(() =>
    jonesNativeProcessRoles(
      41,
      Array.from({ length: 256 }, (_, i) => i + 100),
    ),
  ).toThrow();
});

it("binds the plan before native preparation claim and refuses without a helper effect if persistence fails", async () => {
  const f = await fixture();
  const command = vi.mocked(NodeChildProcess.execFile);
  const previousCommand = command.getMockImplementation();
  const commandCount = command.mock.calls.length;
  const spawnCount = vi.mocked(NodeChildProcess.spawn).mock.calls.length;
  const bindLaptopInstall = vi.fn(async () => {
    throw new Error("plan storage unavailable");
  });
  const controller = new JonesDesktopUpdateController({
    ...f.options,
    plan: { bindLaptopInstall, recordLaptopOutcome: vi.fn().mockResolvedValue(undefined) },
  });
  try {
    await controller.configure();
    await controller.check();
    await controller.download();
    vi.mocked(preflightJonesCandidateStartupGate).mockResolvedValueOnce(undefined);
    command.mockImplementation((_command, args, _options, callback) => {
      if (typeof callback !== "function" || args?.[0] !== "--version")
        throw new Error("Unexpected helper effect before plan binding.");
      callback(null, "Python 3", "");
      return new NodeChildProcess.ChildProcess();
    });
    const result = await controller.install(handle, undefined, {
      operationId: "11111111-1111-4111-8111-111111111111",
    });
    expect(result.accepted).toBe(false);
    expect(bindLaptopInstall).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "11111111-1111-4111-8111-111111111111",
        stagedHandle: handle,
        targetSource: candidate.source,
        targetTree: candidate.tree,
        fromGeneration: f.active.generation,
      }),
    );
    expect(
      command.mock.calls
        .slice(commandCount)
        .some((call) =>
          (call[1] as readonly string[] | undefined)?.includes("--claim-preparation"),
        ),
    ).toBe(false);
    expect(vi.mocked(NodeChildProcess.spawn).mock.calls.length).toBe(spawnCount);
  } finally {
    if (previousCommand !== undefined) command.mockImplementation(previousCommand);
    else command.mockReset();
    await f.cleanup();
  }
});

it("exposes Laptop proof only for the validated resumed journal and exact active generation, and rereads it", async () => {
  const f = await fixture(true, "committed");
  try {
    await f.controller.configure();
    const proof = await f.controller.laptopEvidence();
    expect(proof).toMatchObject({
      committedTransactionId: handle,
      activeGeneration: f.active.generation,
      activeSource: f.active.sourceSha,
      activeTree: f.active.sourceTree,
      activationBlocked: false,
    });
    await NodeFSP.writeFile(
      f.controller.manifestPath,
      JSON.stringify({ ...f.active, generation: "changed" }),
    );
    expect(await f.controller.laptopEvidence()).toMatchObject({ activationBlocked: true });
    expect((await f.controller.laptopEvidence()).committedTransactionId).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it("reads ordinary Laptop evidence with a restored stage without launching startup inspection", async () => {
  const f = await fixture();
  try {
    await f.controller.configure();
    await f.controller.check();
    await f.controller.download();
    const manifestRaw = await NodeFSP.readFile(f.controller.manifestPath, "utf8");
    const manifest = compiledIncomingSchema13(JSON.parse(manifestRaw));
    const h = planControllerFixture(f, {
      ordinaryRecoveryReadiness: async () => ({
        owner: {
          assertCurrent: () => {},
          binding: {
            ...manifest,
            manifestSha256: NodeCrypto.createHash("sha256")
              .update(JSON.stringify(JSON.parse(manifestRaw)))
              .digest("hex"),
          },
        },
        backendPid: 4242,
        run: {},
      }),
    });
    await h.controller.configure();
    expect(h.controller.stagedBuild?.handle).toBe(handle);
    const native = vi.mocked(NodeChildProcess.execFile);
    const commandCount = native.mock.calls.length;
    const read = await h.coordinator.request({ type: "read" });
    expect(read.state.current).toBeNull();
    expect(read.state.laptop.startupInspectionComplete).toBeUndefined();
    expect(native).toHaveBeenCalledTimes(commandCount);
  } finally {
    await f.cleanup();
  }
});

it("proves Laptop startup only after stage hydration and a fresh native inspection of the same owner", async () => {
  const f = await fixture();
  const native = vi.mocked(NodeChildProcess.execFile);
  const hydrating = Promise.withResolvers<void>();
  const hydrated = Promise.withResolvers<void>();
  try {
    await f.controller.configure();
    await f.controller.check();
    await f.controller.download();
    const manifestRaw = await NodeFSP.readFile(f.controller.manifestPath, "utf8");
    const sha256 = (raw: string) => NodeCrypto.createHash("sha256").update(raw).digest("hex");
    const { home, databasePath, profile, environmentId, version, sourceSha, sourceTree } = f.active;
    const owner = {
      assertCurrent: vi.fn(),
      binding: {
        home,
        databasePath,
        profile,
        environmentId,
        version,
        sourceSha,
        sourceTree,
        manifestSha256: sha256(JSON.stringify(JSON.parse(manifestRaw))),
      },
    };
    const ready = { owner, backendPid: 4242, run: {} };
    const readiness = vi.fn(async () => ready);
    // The app was stopped just after it had finished each of these, before it dropped the name
    // that it wrote them under.
    const updates = NodePath.join(f.home, "runtime", "jones-updates");
    const staging = NodePath.join(updates, "staging");
    const [staged] = await NodeFSP.readdir(staging);
    const [helper] = (await NodeFSP.readdir(updates)).filter((name) =>
      name.startsWith("activate-v1-"),
    );
    const published = [
      f.controller.manifestPath,
      NodePath.join(staging, staged!),
      NodePath.join(updates, helper!),
    ];
    for (const file of published) await NodeFSP.link(file, `${file}.${"a".repeat(32)}`);
    const controller = new JonesDesktopUpdateController({
      ...f.options,
      ordinaryRecoveryReadiness: readiness,
      validateArtifact: async (path) => {
        hydrating.resolve();
        await hydrated.promise;
        return f.options.validateArtifact!(path);
      },
    });
    const preimage = {
      environmentId: EnvironmentId.make(environmentId),
      fromGeneration: f.active.generation,
      fromSource: sourceSha,
      fromTree: sourceTree,
      currentVersion: version,
      stagedHandle: handle,
      targetSource: candidate.source,
      targetTree: candidate.tree,
    };
    const inspect = () => controller.laptopEvidence(preimage);
    let selection: string | undefined;
    let status = "settled";
    native.mockClear();
    native.mockImplementation((_command, args, _options, callback) => {
      if (typeof callback !== "function") throw new Error("Missing callback.");
      expect(args?.slice(1, 7)).toEqual([
        "--manifest",
        controller.manifestPath,
        "--inspect-laptop-startup",
        handle,
        "--manifest-sha256",
        sha256(manifestRaw),
      ]);
      selection = args?.[8];
      const selectionMatches = args?.[10] === sha256(NodeFS.readFileSync(selection!, "utf8"));
      callback(
        null,
        JSON.stringify({
          protocol: 1,
          operation: "inspect-laptop-startup",
          status: selectionMatches ? status : "refused",
          manifestSha256: args?.[6],
          selectionSha256: args?.[10],
        }),
        "",
      );
      return new NodeChildProcess.ChildProcess();
    });
    const configuring = controller.configure();
    await hydrating.promise;
    try {
      expect((await inspect()).startupInspectionComplete).toBeUndefined();
      expect(native).not.toHaveBeenCalled();
    } finally {
      hydrated.resolve();
      await configuring;
    }
    expect(controller.stagedBuild?.handle).toBe(handle);
    for (const changed of [
      { stagedHandle: "different-stage" },
      { fromGeneration: "different-generation" },
    ]) {
      const evidence = await controller.laptopEvidence({ ...preimage, ...changed });
      expect(evidence.startupInspectionComplete).toBeUndefined();
    }
    expect(native).not.toHaveBeenCalled();
    expect(await inspect()).toMatchObject({
      activationBlocked: false,
      startupInspectionComplete: true,
      activeGeneration: f.active.generation,
      activeSource: f.active.sourceSha,
      activeTree: f.active.sourceTree,
    });
    for (const file of published) expect((await NodeFSP.lstat(file)).nlink).toBe(1);
    status = "refused";
    expect((await inspect()).startupInspectionComplete).toBeUndefined();
    status = "settled";
    readiness.mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...ready, run: {} });
    expect((await inspect()).startupInspectionComplete).toBeUndefined();
    if (selection === undefined) throw new Error("Missing inspected stage selection.");
    const previousSelection = await NodeFSP.readFile(selection, "utf8");
    await NodeFSP.writeFile(
      selection,
      JSON.stringify({ ...JSON.parse(previousSelection), artifactDirectory: "another-artifact" }),
    );
    expect((await inspect()).startupInspectionComplete).toBeUndefined();
    await NodeFSP.writeFile(selection, previousSelection);
    await NodeFSP.writeFile(
      controller.manifestPath,
      JSON.stringify({ ...f.active, generation: "another-generation" }),
    );
    expect((await inspect()).startupInspectionComplete).toBeUndefined();
  } finally {
    native.mockReset();
    await f.cleanup();
  }
});

it.each([
  "pre-effect",
  "running",
  "blocked",
  "different-intent",
  "different-manifest",
  "signal",
] as const)(
  "only suggests reopening after the current helper exits with exact pre-effect evidence (%s)",
  async (outcome) => {
    const f = await fixture();
    const native = vi.mocked(NodeChildProcess.execFile);
    const spawn = vi.mocked(NodeChildProcess.spawn);
    const preflight = vi.mocked(preflightJonesCandidateStartupGate);
    const plan = { bindLaptopInstall: vi.fn(async () => {}), recordLaptopOutcome: vi.fn() };
    try {
      const controller = new JonesDesktopUpdateController({
        ...f.options,
        plan,
        prepareNative: async (stagedHandle, transactionId) => {
          await NodeFSP.writeFile(
            NodePath.join(
              controller.updaterRoot,
              "transactions",
              transactionId,
              "continuation.json",
            ),
            JSON.stringify({
              prepared: true,
              preparationClaimProtocol: 3,
              stagedHandle,
              transactionId,
            }),
          );
        },
      });
      await controller.configure();
      await controller.check();
      await controller.download();
      preflight.mockResolvedValueOnce(undefined);
      let intentPath = "";
      native.mockImplementation((_command, args, _options, callback) => {
        if (typeof callback !== "function") throw new Error("Missing callback.");
        if (args?.[0] === "--version") callback(null, "Python 3", "");
        else if (args?.[3] === "--claim-preparation") {
          expect(plan.bindLaptopInstall).toHaveBeenCalledOnce();
          callback(null, claimedPreparation(f.home, args[6]), "");
        } else {
          expect(args?.[3]).toBe("--claim-activation");
          const requestPath = String(args?.[4]);
          const tx = NodePath.dirname(requestPath);
          intentPath = NodePath.join(tx, "intent.json");
          NodeFS.copyFileSync(requestPath, intentPath);
          callback(
            null,
            JSON.stringify({
              protocol: 1,
              operation: "claim-activation",
              handle,
              transactionId: NodePath.basename(tx),
              status: "claimed",
              intentPath,
            }),
            "",
          );
        }
        return new NodeChildProcess.ChildProcess();
      });
      const child = new NodeChildProcess.ChildProcess();
      spawn.mockImplementation(() => {
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
      const operationId = "11111111-1111-4111-8111-111111111111";
      if (outcome === "running") {
        for (const invalid of [
          { migrationSeconds: 1801 },
          { migrationSeconds: 3, extendedMigration: true },
        ]) {
          expect(
            await controller.install(handle, undefined, { operationId, ...invalid }),
          ).toMatchObject({ accepted: false });
        }
        expect(plan.bindLaptopInstall).not.toHaveBeenCalled();
      }
      const limit = outcome === "running" ? { migrationSeconds: 180 } : { extendedMigration: true };
      expect(await controller.install(handle, undefined, { operationId, ...limit })).toMatchObject({
        accepted: true,
        completed: false,
      });
      expect(spawn).toHaveBeenLastCalledWith(
        "/usr/bin/python3",
        [
          expect.any(String),
          "--manifest",
          controller.manifestPath,
          "--activate",
          intentPath,
          ...(outcome === "running" ? ["--migration-seconds", "180"] : ["--extended-migration"]),
        ],
        { detached: true, stdio: "ignore" },
      );
      expect((await controller.laptopEvidence()).reopenToCheckInstall).toBeUndefined();
      const intent = JSON.parse(await NodeFSP.readFile(intentPath, "utf8"));
      expect(intent).not.toHaveProperty("extendedMigration");
      expect(intent).not.toHaveProperty("migrationSeconds");
      const journal = {
        intent: outcome === "different-intent" ? { ...intent, listener: "other-listener" } : intent,
        phase: outcome === "blocked" ? "blocked" : "rolled-back",
        preEffect: {
          phase: "intent",
          step: "storage",
          reason: "preparation-failed",
          relaunch: "skipped",
        },
      };
      const journalPath = NodePath.join(NodePath.dirname(intentPath), "journal.json");
      const journalRaw = JSON.stringify(journal);
      await NodeFSP.writeFile(journalPath, journalRaw, { mode: 0o600 });
      if (outcome === "different-manifest")
        await NodeFSP.writeFile(
          controller.manifestPath,
          JSON.stringify({ ...f.active, generation: "changed" }),
        );
      if (outcome === "signal") child.emit("exit", null, "SIGKILL");
      else if (outcome !== "running") child.emit("exit", 0, null);
      const evidence = await controller.laptopEvidence();
      expect(evidence.activationBlocked).toBe(true);
      expect(evidence.startupInspectionComplete).toBeUndefined();
      expect(evidence.reopenToCheckInstall).toBe(outcome === "pre-effect" ? true : undefined);
      expect(controller.state.jones?.outcome).toBeUndefined();
      expect(plan.recordLaptopOutcome).not.toHaveBeenCalled();
      if (outcome !== "pre-effect") return;

      const commandCount = native.mock.calls.length;
      await controller.check();
      expect(native).toHaveBeenCalledTimes(commandCount);
      expect((await controller.laptopEvidence()).reopenToCheckInstall).toBe(true);
      expect(plan.recordLaptopOutcome).not.toHaveBeenCalled();
      expect(await NodeFSP.readFile(journalPath, "utf8")).toBe(journalRaw);
      const reopened = new JonesDesktopUpdateController({ ...f.options, plan });
      await reopened.configure();
      expect((await reopened.laptopEvidence()).reopenToCheckInstall).toBeUndefined();
      expect(reopened.state.jones?.outcome?.status).toBe("rolled-back");
      expect(plan.recordLaptopOutcome).toHaveBeenCalledExactlyOnceWith({
        transactionId: intent.transactionId,
        status: "rolled-back",
        activeGeneration: f.active.generation,
        activeSource: f.active.sourceSha,
        activeTree: f.active.sourceTree,
      });
    } finally {
      preflight.mockReset();
      native.mockReset();
      spawn.mockReset();
      await f.cleanup();
    }
  },
);

it("defers trial startup until the same generation has a resumed receipt and active manifest", async () => {
  const f = await fixture(true, "committed");
  try {
    const directory = NodePath.join(f.controller.updaterRoot, "transactions", handle);
    const journalPath = NodePath.join(directory, "journal.json");
    const resumed = JSON.parse(await NodeFSP.readFile(journalPath, "utf8"));
    const manifest = f.controller.manifestPath;
    await NodeFSP.writeFile(manifest, JSON.stringify(resumed.intent.expected));
    await NodeFSP.writeFile(journalPath, JSON.stringify({ ...resumed, phase: "trial" }));
    const recordLaptopOutcome = vi.fn(async () => {});
    const controller = new JonesDesktopUpdateController({
      ...f.options,
      trialDescriptorPath: NodePath.join(directory, "trial-descriptor.json"),
      plan: { bindLaptopInstall: async () => {}, recordLaptopOutcome },
    });
    await controller.configure();
    expect(await controller.laptopEvidence()).toMatchObject({ activationBlocked: true });
    expect(recordLaptopOutcome).not.toHaveBeenCalled();

    await NodeFSP.writeFile(journalPath, JSON.stringify(resumed));
    await controller.refreshTrialActivation();
    expect((await controller.laptopEvidence()).committedTransactionId).toBeUndefined();
    expect(recordLaptopOutcome).not.toHaveBeenCalled();

    await NodeFSP.writeFile(manifest, JSON.stringify(f.active));
    await Promise.all([controller.refreshTrialActivation(), controller.refreshTrialActivation()]);
    expect(await controller.laptopEvidence()).toMatchObject({
      committedTransactionId: handle,
      activeGeneration: handle,
      activationBlocked: false,
    });
    expect(recordLaptopOutcome).toHaveBeenCalledExactlyOnceWith({
      transactionId: handle,
      status: "committed",
      activeGeneration: handle,
      activeSource: f.active.sourceSha,
      activeTree: f.active.sourceTree,
    });
  } finally {
    await f.cleanup();
  }
});

it("does not let a newer rollback journal hide the committed transaction of the active generation", async () => {
  const f = await fixture(true, "committed");
  try {
    const root = NodePath.join(f.home, "runtime", "jones-updates", "transactions");
    const current = JSON.parse(
      await NodeFSP.readFile(NodePath.join(root, handle, "journal.json"), "utf8"),
    );
    const later = "9".repeat(64),
      directory = NodePath.join(root, later);
    await NodeFSP.mkdir(directory);
    await NodeFSP.writeFile(
      NodePath.join(directory, "journal.json"),
      JSON.stringify({
        ...current,
        phase: "rolled-back",
        intent: { ...current.intent, transactionId: later, expected: f.active },
      }),
    );
    const earlierTime = new Date("2026-10-01T00:00:00Z"),
      laterTime = new Date("2026-10-02T00:00:00Z");
    await NodeFSP.utimes(NodePath.join(root, handle, "journal.json"), earlierTime, earlierTime);
    await NodeFSP.utimes(NodePath.join(directory, "journal.json"), laterTime, laterTime);
    await f.controller.configure();
    expect((await f.controller.laptopEvidence()).committedTransactionId).toBe(handle);
  } finally {
    await f.cleanup();
  }
});

it("proves an exact retired A-to-B preparation on receiving C and refuses changed or live evidence", async () => {
  const f = await fixture();
  try {
    await f.controller.configure();
    const root = f.controller.updaterRoot;
    const directory = NodePath.join(root, "retired-preparations", handle);
    const selectionPath = NodePath.join(root, "staging", "original-selection.json");
    const original = { ...f.active, generation: "original-A", sourceSha: "0".repeat(40) };
    const hash = (raw: string) => NodeCrypto.createHash("sha256").update(raw).digest("hex");
    const sorted = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sorted)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
            )
          : value;
    const write = async (path: string, value: unknown) => {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
      const raw = JSON.stringify(value) + "\n";
      await NodeFSP.writeFile(path, raw, { mode: 0o600 });
      return hash(raw);
    };
    const selectionSha256 = await write(selectionPath, {
      schema: 1,
      source: "jones-actions",
      home: f.home,
      profile: original.profile,
      currentVersion: original.version,
      installedSource: original.sourceSha,
      active: original,
      artifactDirectory: "retained-artifact",
      app: {
        handle,
        receiptPath: "retained-receipt",
        appPath: "retained-app",
        executablePath: "retained-executable",
        version: candidate.version,
        sourceSha: candidate.source,
        sourceTree: candidate.tree,
        appDigest: "app-digest",
        asarDigest: "asar-digest",
        executableDigest: "executable-digest",
      },
    });
    const claim = {
      protocol: 1,
      preparationClaimProtocol: 3,
      transactionId: handle,
      stagedHandle: handle,
      selectionPath,
      selectionSha256,
      home: original.home,
      databasePath: original.databasePath,
      profile: original.profile,
      environmentId: original.environmentId,
    };
    const claimSha256 = await write(NodePath.join(directory, "prepare-intent.json"), claim);
    const withdrawalSha256 = await write(NodePath.join(directory, "preparation-withdrawal.json"), {
      protocol: 1,
      withdrawalProtocol: 1,
      transactionId: handle,
      claimSha256,
      claim,
      expected: original,
      evidence: "withdrawal-protocol",
    });
    const attemptSha256 = await write(NodePath.join(directory, "attempt-selection.json"), {
      protocol: 1,
      transactionId: handle,
      stagedHandle: handle,
      selectionPath,
      selectionSha256,
      expected: original,
    });
    const plan = {
      protocol: 1,
      transactionId: handle,
      activeBinding: original,
      records: {
        "prepare-intent.json": claimSha256,
        "preparation-withdrawal.json": withdrawalSha256,
      },
      attemptSelection: NodePath.join(
        root,
        "attempt-selections",
        `${hash(`${selectionPath}\n${selectionSha256}`)}.json`,
      ),
      attemptSha256,
      retiredPath: directory,
    };
    const planSha256 = hash(JSON.stringify(sorted(plan)));
    await write(NodePath.join(directory, "preparation-retirement.json"), {
      protocol: 1,
      planSha256,
      plan,
      evidence: "withdrawn",
    });
    await write(NodePath.join(directory, "preparation-retirement-receipt.json"), {
      protocol: 1,
      transactionId: handle,
      planSha256,
      status: "retired",
      evidence: "withdrawn",
    });
    vi.mocked(NodeChildProcess.execFile).mockImplementation(
      (_command, args, _options, callback) => {
        if (typeof callback !== "function" || !args?.includes("--inspect-preparation"))
          throw new Error("Only read-only preparation inspection is allowed.");
        callback(
          null,
          JSON.stringify({
            protocol: 1,
            operation: "inspect-preparation",
            transactionId: handle,
            status: "retired",
            planSha256,
          }),
          "",
        );
        return new NodeChildProcess.ChildProcess();
      },
    );
    const binding = {
      operationId: "11111111-1111-4111-8111-111111111111",
      stagedHandle: handle,
      targetSource: candidate.source,
      targetTree: candidate.tree,
      transactionId: handle,
      fromGeneration: "original-A",
    };
    expect(await f.controller.retiredLaptopInstall(binding)).toBe(true);
    expect(
      await f.controller.retiredLaptopInstall({ ...binding, fromGeneration: "unrelated" }),
    ).toBe(false);
    expect(
      await f.controller.retiredLaptopInstall({ ...binding, targetSource: "9".repeat(40) }),
    ).toBe(false);
    const claimPath = NodePath.join(directory, "prepare-intent.json");
    const claimRaw = await NodeFSP.readFile(claimPath);
    await NodeFSP.appendFile(claimPath, " ");
    expect(await f.controller.retiredLaptopInstall(binding)).toBe(false);
    await NodeFSP.writeFile(claimPath, claimRaw);
    const live = NodePath.join(root, "transactions", handle);
    await NodeFSP.mkdir(live, { recursive: true, mode: 0o700 });
    expect(await f.controller.retiredLaptopInstall(binding)).toBe(false);
    await NodeFSP.rm(live, { recursive: true });
    await NodeFSP.unlink(NodePath.join(directory, "preparation-retirement-receipt.json"));
    expect(await f.controller.retiredLaptopInstall(binding)).toBe(false);
    expect((await f.controller.laptopEvidence()).committedTransactionId).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

const compiledIncomingSchema13 = Schema.decodeUnknownSync(JonesActiveInstall);

async function manualLaptopFixture(f: Awaited<ReturnType<typeof fixture>>) {
  await f.controller.configure();
  const installed = compiledIncomingSchema13(
    JSON.parse(await NodeFSP.readFile(f.controller.manifestPath, "utf8")),
  );
  const active = { ...installed, generation: handle, transactionId: `manual-${handle}` };
  const manifestRaw = JSON.stringify(active);
  await NodeFSP.writeFile(f.controller.manifestPath, manifestRaw);
  await NodeFSP.chmod(f.controller.manifestPath, 0o600);
  const receiptPath = NodePath.join(
    f.home,
    "runtime",
    "jones-manual-installs",
    handle,
    "receipt.json",
  );
  await NodeFSP.mkdir(NodePath.dirname(receiptPath), { recursive: true, mode: 0o700 });
  const candidate = {
    appPath: "/retained-stage.app",
    executablePath: "/retained-stage.app/Jones",
    sourceSha: active.sourceSha,
    sourceTree: active.sourceTree,
    version: active.version,
    appDigest: active.appDigest,
    bundleIdentifier: active.bundleIdentifier,
  };
  const receipt = {
    protocol: 1,
    operation: "manual-install",
    phase: "launched",
    automaticContinuationRequested: false,
    transactionId: handle,
    nextActive: active,
    candidate,
    process: { pid: 999999 },
  };
  const receiptRaw = JSON.stringify(receipt);
  await NodeFSP.writeFile(receiptPath, receiptRaw, { mode: 0o600 });
  const hash = (raw: string) => NodeCrypto.createHash("sha256").update(raw).digest("hex");
  const owner = {
    assertCurrent: vi.fn(),
    binding: {
      home: active.home,
      databasePath: active.databasePath,
      profile: active.profile,
      environmentId: active.environmentId,
      version: active.version,
      sourceSha: active.sourceSha,
      sourceTree: active.sourceTree,
      manifestSha256: hash(manifestRaw),
    },
  };
  return { active, manifestRaw, receiptPath, receipt, receiptRaw, candidate, hash, owner };
}

it("proves ordinary recovery only with the exact manual receipt, current owner and same ready run", async () => {
  const f = await fixture();
  try {
    const { active, manifestRaw, receiptPath, receipt, receiptRaw, candidate, hash, owner } =
      await manualLaptopFixture(f);
    type Ready = Awaited<
      ReturnType<NonNullable<JonesDesktopUpdateOptions["ordinaryRecoveryReadiness"]>>
    >;
    const ready = { owner, backendPid: 4242, run: {} };
    const readiness = vi.fn(async (): Promise<Ready> => ready);
    const controller = new JonesDesktopUpdateController({
      ...f.options,
      activeGeneration: active.generation,
      ordinaryRecoveryReadiness: readiness,
    });
    await controller.configure();
    expect(await controller.laptopEvidence()).toMatchObject({
      ordinaryRecovery: {
        transactionId: active.transactionId,
        activeGeneration: handle,
        manifestSha256: hash(manifestRaw),
        receiptSha256: hash(receiptRaw),
      },
    });
    expect((await controller.laptopEvidence()).committedTransactionId).toBeUndefined();
    expect((await controller.laptopEvidence()).ordinaryRecoveryUnproved).toBeUndefined();
    const refusal = async () => {
      const evidence = await controller.laptopEvidence();
      expect(evidence.ordinaryRecovery).toBeUndefined();
      return evidence.ordinaryRecoveryUnproved;
    };
    for (const [invalid, code] of [
      [{ ...receipt, phase: "held" }, "proof-unreadable"],
      [{ ...receipt, automaticContinuationRequested: true }, "proof-unreadable"],
      [{ ...receipt, transactionId: "unrelated" }, "binding-mismatch"],
      [{ ...receipt, nextActive: { ...active, profile: "other-profile" } }, "binding-mismatch"],
      [{ ...receipt, candidate: { ...candidate, sourceSha: "9".repeat(40) } }, "binding-mismatch"],
      [{ ...receipt, candidate: { ...candidate, sourceTree: "9".repeat(40) } }, "binding-mismatch"],
      [{ ...receipt, candidate: { ...candidate, appDigest: "wrong" } }, "binding-mismatch"],
      [
        { ...receipt, candidate: { ...candidate, executablePath: "/outside-stage/Jones" } },
        "binding-mismatch",
      ],
    ] as const) {
      await NodeFSP.writeFile(receiptPath, JSON.stringify(invalid));
      expect(await refusal()).toBe(code);
    }
    // A clone-required launched receipt carries recovery and storage evidence; it is still exact.
    await NodeFSP.writeFile(
      receiptPath,
      JSON.stringify({
        ...receipt,
        stateRecovery: "clone-required",
        recovery: { method: "clone", strictClone: true, copyFallback: false },
        storage: { stateRecovery: "clone-required" },
      }),
    );
    expect((await controller.laptopEvidence()).ordinaryRecovery).toBeDefined();
    await NodeFSP.rename(receiptPath, `${receiptPath}.moved`);
    expect(await refusal()).toBe("receipt-unavailable");
    await NodeFSP.rename(`${receiptPath}.moved`, receiptPath);
    await NodeFSP.writeFile(receiptPath, receiptRaw);
    readiness.mockResolvedValueOnce(undefined);
    expect(await refusal()).toBe("readiness-unavailable");
    for (const binding of [
      { ...owner.binding, environmentId: "other-environment" },
      { ...owner.binding, profile: "other-profile" },
      { ...owner.binding, manifestSha256: "9".repeat(64) },
    ]) {
      readiness.mockResolvedValueOnce({ ...ready, owner: { ...owner, binding } });
      expect(await refusal()).toBe("binding-mismatch");
    }
    readiness.mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...ready, backendPid: 4243 });
    expect(await refusal()).toBe("readiness-changed");
    readiness.mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...ready, run: {} });
    expect(await refusal()).toBe("readiness-changed");
    for (const path of [receiptPath, controller.manifestPath]) {
      readiness.mockResolvedValueOnce(ready).mockImplementationOnce(async () => {
        await NodeFSP.appendFile(path, " ");
        return ready;
      });
      expect(await refusal()).toBe("proof-changed");
      await NodeFSP.writeFile(path, path === receiptPath ? receiptRaw : manifestRaw);
    }
    owner.assertCurrent.mockImplementationOnce(() => {
      throw new Error("Owner lost");
    });
    expect(await refusal()).toBe("owner-not-current");
    expect((await controller.laptopEvidence()).ordinaryRecovery).toBeDefined();
  } finally {
    await f.cleanup();
  }
});

it("keeps a paused rollout fenced when the ready owner and backend change during startup inspection", async () => {
  const f = await fixture();
  const native = vi.mocked(NodeChildProcess.execFile);
  const dispatch = Promise.withResolvers<void>();
  const dispatched = Promise.withResolvers<void>();
  try {
    const { active, owner } = await manualLaptopFixture(f);
    const ready = { owner, backendPid: 4242, run: {} };
    let readiness: typeof ready | undefined = ready;
    const stagedCandidate = { ...candidate, source: active.sourceSha, tree: active.sourceTree };
    const options: Partial<JonesDesktopUpdateOptions> = {
      activeGeneration: active.generation,
      client: {
        ...f.options.client!,
        check: async () => ({ state: "available", candidate: stagedCandidate }),
      },
      ordinaryRecoveryReadiness: async () => readiness,
    };
    const original = planControllerFixture(f, options, {
      track: async (work) => {
        try {
          await dispatch.promise;
          return await work();
        } finally {
          dispatched.resolve();
        }
      },
    });
    await original.controller.configure();
    await original.controller.check();
    expect(await original.controller.download()).toMatchObject({ completed: true });
    const device = EnvironmentId.make("remote-device");
    const started = await original.coordinator.request({
      type: "start",
      origin: "update-button",
      target: {
        repository: stagedCandidate.repository,
        sourceSha: stagedCandidate.source,
        sourceTree: stagedCandidate.tree,
        version: stagedCandidate.version,
      },
      select: [{ environmentId: device, label: "Device", route: "operations" }],
      laptop: {
        action: "install",
        review: {
          stagedHandle: handle,
          targetSource: stagedCandidate.source,
          currentVersion: active.version,
          expectedInstalledSource: active.sourceSha,
          reviewedAt: "2026-10-02T00:00:00Z",
        },
      },
    });
    expect(started.refused).toBeUndefined();
    const plan = started.state.current!;
    expect(plan.laptop.gate?.verificationKind).toBe("ordinary-recovery");
    expect(plan.laptop.operations[0]?.prebinding?.stagedHandle).toBe(handle);
    original.coordinator.dispose();
    dispatch.resolve();
    await dispatched.promise;

    readiness = undefined;
    const restarted = planControllerFixture(f, options, { persisted: original.persisted() });
    await restarted.controller.configure();
    const paused = await restarted.coordinator.request({ type: "read" });
    expect(paused.state.current?.laptop.gatePause).toBe(true);
    expect(paused.state.current?.laptop.operations[0]?.result?.status).toBe("held");

    const inspecting = Promise.withResolvers<() => void>();
    let delayInspection = true;
    native.mockImplementation((_command, args, _options, callback) => {
      if (typeof callback !== "function" || !args?.includes("--inspect-laptop-startup"))
        throw new Error("Expected only the scoped startup inspection.");
      const reply = () =>
        callback(
          null,
          JSON.stringify({
            protocol: 1,
            operation: "inspect-laptop-startup",
            status: "settled",
            manifestSha256: args[6],
            selectionSha256: args[10],
          }),
          "",
        );
      if (delayInspection) inspecting.resolve(reply);
      else reply();
      return new NodeChildProcess.ChildProcess();
    });
    const claim = () =>
      restarted.coordinator.request({
        type: "claim",
        planId: plan.planId,
        environmentId: device,
        claimant: "window-a",
        step: "download",
        explicit: false,
        action: { kind: "download-exact", targetSource: stagedCandidate.source },
        expectedInstalledSource: "9".repeat(40),
      });
    readiness = ready;
    const claiming = claim();
    const reply = await Promise.race([
      inspecting.promise,
      claiming.then(() => {
        throw new Error("Claim finished before startup inspection began.");
      }),
    ]);
    readiness = { owner: { ...owner }, backendPid: 4243, run: {} };
    reply();
    const refused = await claiming;
    expect(refused.grant).toBeUndefined();
    expect(refused.refused?.code).toBe("gate-closed");
    expect(refused.state.laptop.ordinaryRecovery).toBeUndefined();
    expect(refused.state.laptop.startupInspectionComplete).toBeUndefined();
    expect(refused.state.current?.laptop.gatePause).toBe(true);
    expect(refused.state.current?.laptop.operations[0]?.result?.status).toBe("held");
    expect(refused.state.current?.devices[0]?.operations).toEqual([]);

    readiness = ready;
    delayInspection = false;
    const resumed = await claim();
    expect(resumed.grant?.step).toBe("download");
    expect(resumed.state.laptop.ordinaryRecovery).toEqual(plan.laptop.gate?.ordinaryRecovery);
    expect(resumed.state.laptop.startupInspectionComplete).toBe(true);
    expect(resumed.state.current?.laptop.gatePause).toBeUndefined();
    expect(resumed.state.current?.laptop.operations[0]?.result).toMatchObject({
      status: "interrupted",
      code: "install-not-dispatched",
    });
  } finally {
    dispatch.resolve();
    native.mockReset();
    await f.cleanup();
  }
});

it("never treats adoption or source equality as a committed Laptop transaction", async () => {
  const f = await fixture();
  try {
    await f.controller.configure();
    expect((await f.controller.laptopEvidence()).activeSource).toBe(f.active.sourceSha);
    expect((await f.controller.laptopEvidence()).committedTransactionId).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it("publishes a stopped transfer without Download failed and retains an unproved worker hold", async () => {
  const { JonesStagingStopped, JonesStagingExitUnproved } =
    await import("./stagingWorkerProtocol.ts");
  const f = await fixture();
  try {
    const stopped = new JonesDesktopUpdateController({
      ...f.options,
      prepareStage: async () => {
        throw new JonesStagingStopped();
      },
    });
    await stopped.configure();
    await stopped.check();
    expect(await stopped.download()).toMatchObject({ completed: false, stopped: true });
    expect(stopped.state.jones?.phase).toBe("available");
    expect(stopped.state.message).toBe("Download stopped. Nothing was installed.");
    const held = new JonesDesktopUpdateController({
      ...f.options,
      prepareStage: async () => {
        throw new JonesStagingExitUnproved({ pid: 4242, processGroup: 4242 });
      },
    });
    await held.configure();
    await held.check();
    expect(await held.download()).toMatchObject({ held: { pid: 4242, processGroup: 4242 } });
    expect(held.busy).toBe("download");
    expect(held.state.jones?.phase).toBe("blocked");
    expect(held.state.message).not.toContain("reopen");
    expect(await held.download()).toEqual({ accepted: false, completed: false });
    const copy = new JonesDesktopUpdateController({
      ...f.options,
      prepareStage: async () => {
        throw new JonesStagingExitUnproved({ pid: 4242, processGroup: 4242 }, true);
      },
      preparationExited: () => true,
    });
    await copy.configure();
    await copy.check();
    expect(await copy.download()).toMatchObject({ heldCode: "copy-unconfirmed" });
    expect((await copy.laptopEvidence()).activationBlocked).toBe(true);
    expect(copy.busy).toBe("download");
    expect(await copy.download()).toEqual({ accepted: false, completed: false });
  } finally {
    await f.cleanup();
  }
});

it("keeps the controller and plan held when a stopped leader exits but its preparation group survives", async () => {
  const f = await fixture();
  let message: ((raw: unknown) => void) | undefined;
  let exit: ((code: number | null, signal: string | null) => void) | undefined;
  let groupAlive = true,
    leaderExited = false;
  const ready = Promise.withResolvers<void>();
  const signal = vi.fn();
  const child: JonesStagingChild = {
    pid: 4242,
    send: () => ready.resolve(),
    onMessage: (listener) => {
      message = listener;
    },
    onExit: (listener) => {
      exit = listener;
    },
    groupAbsent: () => !groupAlive,
    signal,
  };
  const worker = createJonesStagingWorker(() => child, { stopGraceMs: 15, reapMs: 5 });
  const h = planControllerFixture(
    f,
    {
      prepareStage: (selected, roots, onVerifying, hooks) =>
        worker.run(
          { kind: "prepare", token: hooks.token, candidate: selected, roots, platform: "darwin" },
          onVerifying,
          hooks,
        ),
      cancelPreparation: worker.cancel,
      preparationExited: worker.reaped,
      preparationWorker: worker.heldWorker,
    },
    { workerAbsent: () => leaderExited && !groupAlive },
  );
  try {
    await h.controller.configure();
    await h.controller.check();
    vi.useFakeTimers();
    const started = await h.start();
    await ready.promise;
    const planId = started.state.current!.planId;
    const downloadId = started.state.current!.laptop.operations[0]!.operationId;
    await h.coordinator.request({
      type: "laptop",
      planId,
      action: "stop",
      operationId: downloadId,
    });
    await vi.advanceTimersByTimeAsync(10);
    leaderExited = true;
    exit?.(null, "SIGTERM");
    expect(message).toBeDefined();
    expect(worker.reaped(downloadId)).toBe(false);
    expect((await h.coordinator.request({ type: "read" })).state.view.complete).toBe(false);
    expect(h.controller.busy).toBe("download");
    await vi.advanceTimersByTimeAsync(10);
    const held = await h.coordinator.request({ type: "read" });
    expect(signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(
      held.state.current!.laptop.operations.every(
        (operation) => operation.result?.status === "held",
      ),
    ).toBe(true);
    expect(held.state.view.complete).toBe(false);
    expect(await h.coordinator.preparationHeld()).toBe(true);
    expect((await h.controller.laptopEvidence()).activationBlocked).toBe(true);
    expect(
      (await h.coordinator.request({ type: "laptop", planId, action: "download" })).refused?.code,
    ).toBe("outstanding-operation");
    expect(
      (
        await h.coordinator.request({
          type: "dismiss",
          planId,
          expectedRevision: held.state.current!.revision,
        })
      ).refused?.code,
    ).toBe("not-complete");
    expect(await h.controller.download()).toMatchObject({ accepted: false, completed: false });
    expect(worker.reaped(downloadId)).toBe(false);

    groupAlive = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(worker.reaped(downloadId)).toBe(true);
    const released = await h.coordinator.request({ type: "read" });
    expect(h.controller.busy).toBeNull();
    expect(await h.coordinator.preparationHeld()).toBe(false);
    expect(
      released.state.current!.laptop.operations.every(
        (operation) => operation.result?.status === "stopped",
      ),
    ).toBe(true);
    expect(released.state.view.complete).toBe(true);
  } finally {
    groupAlive = false;
    exit?.(null, "SIGKILL");
    worker.reaped(h.persisted().document.current?.laptop.operations[0]?.operationId ?? "");
    await worker.close();
    vi.useRealTimers();
    await f.cleanup();
  }
});

it.each(["before", "during", "after"] as const)(
  "persists background copy admission when the plan adopts %s admission",
  async (timing) => {
    const f = await fixture();
    const stage = Promise.withResolvers<JonesPreparedStage>();
    void stage.promise.catch(() => undefined);
    const ready = Promise.withResolvers<() => Promise<void>>();
    const verifyingEntered = Promise.withResolvers<void>(),
      publishGate = Promise.withResolvers<void>();
    const workerWriteEntered = Promise.withResolvers<void>(),
      workerWriteGate = Promise.withResolvers<void>();
    const worker = { pid: 4242, processGroup: 4242 };
    let adoptionBoundary: PlanSnapshot | undefined;
    const h = planControllerFixture(
      f,
      {
        prepareStage: async (_candidate, _roots, onVerifying, hooks) => {
          await hooks.onStarted?.(worker);
          ready.resolve(onVerifying);
          return stage.promise;
        },
        onState: async (state) => {
          if (timing === "during" && state.jones?.phase === "verifying") {
            verifyingEntered.resolve();
            await publishGate.promise;
          }
        },
      },
      {
        beforeWorkerRecord: async (snapshot) => {
          adoptionBoundary = snapshot;
          if (timing === "before") {
            workerWriteEntered.resolve();
            await workerWriteGate.promise;
          }
        },
      },
    );
    let background: ReturnType<JonesDesktopUpdateController["download"]> | undefined;
    try {
      await h.controller.configure();
      await h.controller.check();
      background = h.controller.download({
        artifactId: candidate.artifactId,
        sourceSha: candidate.source,
      });
      const admit = await ready.promise;
      expect(h.persisted().document.current).toBeNull();
      let admission: Promise<void>;
      let started: Awaited<ReturnType<typeof h.start>>;
      if (timing === "after") {
        await admit();
        started = await h.start();
        await h.workerRecorded;
      } else if (timing === "during") {
        admission = admit();
        await verifyingEntered.promise;
        started = await h.start();
        await h.workerRecorded;
        publishGate.resolve();
        await admission;
      } else {
        started = await h.start();
        await workerWriteEntered.promise;
        let admitted = false;
        admission = admit().then(() => {
          admitted = true;
        });
        await Promise.resolve();
        expect(admitted).toBe(false);
        workerWriteGate.resolve();
        await admission;
      }
      expect(started.refused).toBeUndefined();
      await h.admissionRecorded;
      const persisted = h.persisted();
      const operation = persisted.document.current!.laptop.operations[0]!;
      expect(operation.worker).toEqual(worker);
      expect(operation.result).toMatchObject({ status: "running", code: "copy-admitted" });
      if (timing !== "before") {
        expect(adoptionBoundary?.document.current?.laptop.operations[0]?.result?.code).toBe(
          "copy-admitted",
        );
        expect(adoptionBoundary?.document.current?.laptop.operations[0]?.worker).toBeUndefined();
      }
      await vi.waitFor(async () =>
        expect(
          await h.controller.stopDownload({
            operationId: operation.operationId,
            sourceSha: candidate.source,
          }),
        ).toBe("not-stoppable-phase"),
      );

      // Reconstruct both owners from saved bytes, with no stage and positive process/group absence.
      const prepareStage = vi.fn<NonNullable<JonesDesktopUpdateOptions["prepareStage"]>>();
      const restarted = planControllerFixture(
        f,
        { prepareStage },
        { persisted, workerAbsent: () => true },
      );
      await restarted.controller.configure();
      await restarted.controller.check();
      expect(restarted.controller.state.jones?.provenance?.sourceSha).toBe(candidate.source);
      const read = await restarted.coordinator.request({ type: "read" });
      const planId = read.state.current!.planId;
      expect(read.state.current!.laptop.operations[0]!.result).toMatchObject({
        status: "held",
        code: "copy-unconfirmed",
      });
      expect(read.state.view.complete).toBe(false);
      expect(await restarted.coordinator.preparationHeld()).toBe(true);
      expect(await restarted.coordinator.backgroundSuppressed(candidate.source)).toBe(true);
      expect(
        (
          await restarted.coordinator.request({
            type: "dismiss",
            planId,
            expectedRevision: read.state.current!.revision,
          })
        ).refused?.code,
      ).toBe("not-complete");
      for (const action of ["download", "install"] as const)
        expect(
          (await restarted.coordinator.request({ type: "laptop", planId, action })).refused?.code,
        ).toBe("outstanding-operation");
      expect(await restarted.controller.download()).toMatchObject({
        accepted: false,
        completed: false,
      });
      expect((await restarted.controller.install(handle)).accepted).toBe(false);
      expect(prepareStage).not.toHaveBeenCalled();
    } finally {
      publishGate.resolve();
      workerWriteGate.resolve();
      stage.reject(new JonesStagingExitUnproved(worker, true));
      if (background !== undefined) await background;
      await f.cleanup();
    }
  },
);

it("keeps admitted adoption held if worker binding fails after its admission marker was stored", async () => {
  const f = await fixture();
  const stage = Promise.withResolvers<JonesPreparedStage>(),
    ready = Promise.withResolvers<() => Promise<void>>();
  void stage.promise.catch(() => undefined);
  const worker = { pid: 4242, processGroup: 4242 };
  const h = planControllerFixture(
    f,
    {
      prepareStage: async (_candidate, _roots, onVerifying, hooks) => {
        await hooks.onStarted?.(worker);
        ready.resolve(onVerifying);
        return stage.promise;
      },
    },
    {
      beforeWorkerRecord: async () => {
        throw new Error("binding unavailable");
      },
    },
  );
  let background: ReturnType<JonesDesktopUpdateController["download"]> | undefined;
  try {
    await h.controller.configure();
    await h.controller.check();
    background = h.controller.download({
      artifactId: candidate.artifactId,
      sourceSha: candidate.source,
    });
    await (
      await ready.promise
    )();
    await h.start();
    await h.admissionRecorded;
    await vi.waitFor(() =>
      expect(h.persisted().document.current?.laptop.operations[0]?.result).toMatchObject({
        status: "held",
        code: "copy-unconfirmed",
      }),
    );
    expect(h.controller.busy).toBe("download");
    const restarted = planControllerFixture(
      f,
      {},
      { persisted: h.persisted(), workerAbsent: () => true },
    );
    await restarted.controller.configure();
    const read = await restarted.coordinator.request({ type: "read" });
    expect(read.state.current?.laptop.operations[0]?.result).toMatchObject({
      status: "held",
      code: "copy-unconfirmed",
    });
    expect(read.state.view.complete).toBe(false);
    expect(await restarted.coordinator.preparationHeld()).toBe(true);
  } finally {
    stage.reject(new JonesStagingExitUnproved(worker, true));
    if (background !== undefined) await background;
    await f.cleanup();
  }
});

it("uses the current selected native helper for opaque recovery inspection and refuses a changed generation without activation", async () => {
  const f = await fixture();
  const command = vi.mocked(NodeChildProcess.execFile),
    prior = command.getMockImplementation();
  try {
    await f.controller.configure();
    await f.controller.check();
    await f.controller.download();
    const binding = {
      environmentId: EnvironmentId.make(f.active.environmentId),
      stagedHandle: handle,
      currentVersion: f.controller.state.currentVersion,
      expectedInstalledSource: f.active.sourceSha,
    };
    const inspected: string[][] = [];
    command.mockImplementation((program, args, _options, callback) => {
      if (typeof callback !== "function" || !Array.isArray(args))
        throw new Error("Invalid native fixture.");
      expect(program).toBe("/usr/bin/python3");
      expect(args[3]).toBe("--inspect-recovery");
      expect(args[4]).toBe(handle);
      inspected.push(args.map(String));
      callback(
        null,
        JSON.stringify({
          protocol: 1,
          firstInstall: false,
          stateBytes: 900,
          candidateBytes: 100,
          volumes: [
            {
              role: "state",
              availableBytes: 500,
              copyRequiredBytes: 1400,
              cloneRequiredBytes: 500,
            },
          ],
          clone: { status: "proved" },
        }),
        "",
      );
      return new NodeChildProcess.ChildProcess();
    });
    const preflight = await f.controller.recoveryPreflight(binding);
    expect(preflight.binding).toEqual(binding);
    expect(preflight.policies.cloneRequired.admissible).toBe(true);
    const recovery = { policy: "clone-required", preflightId: preflight.preflightId } as const;
    await expect(f.controller.validateRecoveryReview(binding, recovery)).resolves.toBeUndefined();
    expect(inspected).toHaveLength(1);
    const selectionRaw = await NodeFSP.readFile(inspected[0]![6]!, "utf8");
    expect(inspected[0]![8]).toBe(
      NodeCrypto.createHash("sha256").update(selectionRaw).digest("hex"),
    );
    await NodeFSP.writeFile(
      NodePath.join(f.home, "runtime", "jones-active-install.json"),
      JSON.stringify({ ...f.active, generation: "changed" }),
    );
    const result = await f.controller.install(handle, undefined, {
      operationId: "11111111-1111-4111-8111-111111111111",
      recovery,
    });
    expect(result).toMatchObject({ accepted: false, refusal: "recovery-preflight-stale" });
    expect(inspected).toHaveLength(1);
    expect(f.controller.busy).toBeNull();
  } finally {
    if (prior !== undefined) command.mockImplementation(prior);
    else command.mockReset();
    await f.cleanup();
  }
});

it.each(["clone-required", "clone-or-copy"] as const)(
  "propagates reviewed %s exactly into the native intent",
  async (policy) => {
    const f = await fixture();
    const command = vi.mocked(NodeChildProcess.execFile),
      prior = command.getMockImplementation();
    const bindLaptopInstall = vi.fn(async () => {});
    let transactionId = "";
    let activationRequests = 0;
    const controller = new JonesDesktopUpdateController({
      ...f.options,
      processProofs: async () => [{ pid: 4242, identity: "synthetic-exact-writer" }],
      plan: { bindLaptopInstall, recordLaptopOutcome: vi.fn(async () => {}) },
      prepareNative: async (_handle, tx) => {
        transactionId = tx;
        await NodeFSP.writeFile(
          NodePath.join(f.home, "runtime/jones-updates/transactions", tx, "continuation.json"),
          JSON.stringify({
            prepared: true,
            preparationClaimProtocol: 3,
            transactionId: tx,
            stagedHandle: handle,
          }),
        );
      },
    });
    try {
      await controller.configure();
      await controller.check();
      await controller.download();
      command.mockImplementation((_program, args, _options, callback) => {
        if (typeof callback !== "function" || !Array.isArray(args))
          throw new Error("Invalid native fixture.");
        if (args[3] === "--inspect-recovery") {
          callback(
            null,
            JSON.stringify({
              protocol: 1,
              firstInstall: false,
              stateBytes: 500,
              candidateBytes: 100,
              volumes: [
                {
                  role: "state",
                  availableBytes: 2000,
                  copyRequiredBytes: 1000,
                  cloneRequiredBytes: 500,
                },
              ],
              clone: { status: "proved" },
            }),
            "",
          );
        } else if (args[0] === "--version") callback(null, "Python 3", "");
        else if (args[3] === "--claim-preparation") {
          transactionId = String(args[6]);
          callback(null, claimedPreparation(f.home, transactionId), "");
        } else if (args[3] === "--claim-activation") {
          activationRequests++;
          // Hold before activation; source intent is the observable admission boundary.
          callback(
            null,
            JSON.stringify({
              protocol: 1,
              operation: "claim-activation",
              handle,
              transactionId,
              status: "refused",
              reason: "synthetic-hold",
            }),
            "",
          );
        } else throw new Error("Unexpected native action.");
        return new NodeChildProcess.ChildProcess();
      });
      const input = {
        environmentId: EnvironmentId.make(f.active.environmentId),
        stagedHandle: handle,
        currentVersion: controller.state.currentVersion,
        expectedInstalledSource: f.active.sourceSha,
      };
      const proof = await controller.recoveryPreflight(input);
      vi.mocked(preflightJonesCandidateStartupGate).mockResolvedValueOnce(undefined);
      const operationId = "11111111-1111-4111-8111-111111111111";
      const result = await controller.install(handle, undefined, {
        operationId,
        recovery: { policy, preflightId: proof.preflightId },
      });
      expect(result.accepted).toBe(false);
      expect(activationRequests).toBe(1);
      const intent = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(
            f.home,
            "runtime/jones-updates/transactions",
            transactionId,
            "activation-request.json",
          ),
          "utf8",
        ),
      );
      expect(intent.stateRecovery).toBe(policy === "clone-required" ? "clone-required" : undefined);
      expect(Object.hasOwn(intent, "stateRecovery")).toBe(policy === "clone-required");
      expect(bindLaptopInstall).toHaveBeenCalledWith(
        expect.objectContaining({ operationId, transactionId, stagedHandle: handle }),
      );
    } finally {
      if (prior !== undefined) command.mockImplementation(prior);
      else command.mockReset();
      await f.cleanup();
    }
  },
);

it.each([
  {
    method: "clone",
    strictClone: undefined,
    copyFallback: undefined,
    policy: undefined,
    observed: undefined,
  },
  {
    method: "copy",
    strictClone: false,
    copyFallback: false,
    policy: undefined,
    observed: undefined,
  },
  { method: "copy", strictClone: false, copyFallback: true, policy: undefined, observed: "copy" },
  {
    method: "clone",
    strictClone: true,
    copyFallback: false,
    policy: "clone-required",
    observed: "clone",
  },
] as const)(
  "separates requested recovery from proved method %#",
  async ({ method, strictClone, copyFallback, policy, observed }) => {
    const f = await fixture(true, "committed");
    try {
      const path = NodePath.join(
        f.home,
        "runtime/jones-updates/transactions",
        handle,
        "journal.json",
      );
      const journal = JSON.parse(await NodeFSP.readFile(path, "utf8"));
      journal.recovery = {
        method,
        strictClone,
        copyFallback,
        bytes: 100,
        startedAt: 1_790_000_000,
        completedAt: 1_790_000_001,
      };
      if (policy !== undefined) journal.intent.stateRecovery = policy;
      await NodeFSP.writeFile(path, JSON.stringify(journal));
      await f.controller.configure();
      expect(f.controller.state.jones?.recovery?.method).toBe(observed);
      if (observed !== undefined)
        expect(f.controller.state.jones?.recovery?.requested).toBe(policy ?? "clone-or-copy");
    } finally {
      await f.cleanup();
    }
  },
);

it.each([
  "ready",
  "completion",
  "commit",
  "sha256",
  "signature",
  "worker-running",
  "worker-unrecorded",
  "digest-unrecorded",
  "partial",
] as const)(
  "confirms a copy that finished after quit only with each required proof (%s)",
  async (condition) => {
    const stagedHandle = jonesCandidateHandle(candidate);
    const f = await fixture(true, undefined, true, {}, stagedHandle);
    const worker = { pid: 4242, processGroup: 4242 };
    const pending = Promise.withResolvers<JonesPreparedStage>();
    const first = planControllerFixture(f, {
      prepareStage: async (_candidate, _roots, admitted, hooks) => {
        await hooks.onStarted?.(worker);
        await admitted();
        return pending.promise;
      },
    });
    const command = vi.mocked(NodeChildProcess.execFile);
    const prior = command.getMockImplementation();
    try {
      await first.controller.configure();
      await first.controller.check();
      await first.start();
      await first.admissionRecorded;
      const persisted = first.persisted();
      const operation = persisted.document.current!.laptop.operations[0]!;
      if (condition === "worker-unrecorded") Reflect.deleteProperty(operation, "worker");
      if (condition === "digest-unrecorded") Reflect.deleteProperty(operation, "expectedCopy");
      first.coordinator.dispose();
      const root = first.controller.updaterRoot;
      const changed =
        condition === "commit"
          ? { source: "7".repeat(40) }
          : condition === "sha256"
            ? { artifactDigest: "7".repeat(64) }
            : {};
      const artifact = await f.options.client!.stage(
        { ...candidate, ...changed },
        NodePath.join(root, "artifacts"),
      );
      const artifacts = NodePath.join(root, "artifacts");
      const artifactDirectory = NodePath.dirname(artifact.payloadPath);
      await NodeFSP.writeFile(
        NodePath.join(artifactDirectory, JONES_ACTIONS_RECEIPT_FILE),
        JSON.stringify(artifact),
        { mode: 0o600 },
      );
      await publishJonesCompletedStage(
        artifacts,
        stagedHandle,
        artifactDirectory,
        JONES_ACTIONS_RECEIPT_FILE,
      );
      const apps = NodePath.join(root, "apps");
      const app = await f.options.stageApp!(artifact, apps, "darwin");
      await NodeFSP.chmod(app.receiptPath, 0o600);
      await publishJonesCompletedStage(
        apps,
        stagedHandle,
        NodePath.dirname(app.appPath),
        "mac-app-receipt.json",
      );
      if (condition === "completion")
        await NodeFSP.unlink(
          NodePath.join(NodePath.dirname(NodePath.dirname(app.appPath)), "completion.json"),
        );
      if (condition === "partial") await NodeFSP.appendFile(app.executablePath, "partial");
      if (["ready", "partial", "signature"].includes(condition))
        vi.mocked(preflightJonesCandidateStartupGate).mockResolvedValueOnce(undefined);
      command.mockImplementation((file, args, options, callback) => {
        if (
          file === "/usr/bin/python3" &&
          Array.isArray(args) &&
          args[1] === "-c" &&
          args.at(-1) === app.appPath
        ) {
          if (typeof callback !== "function") throw new Error("Missing signature callback.");
          callback(condition === "signature" ? new Error("Bad signature") : null, "", "");
          return { exitCode: condition === "signature" ? 1 : 0 } as ReturnType<
            typeof NodeChildProcess.execFile
          >;
        }
        return prior!(file, args, options, callback);
      });
      const restarted = planControllerFixture(
        f,
        {},
        {
          persisted,
          workerAbsent: () => condition !== "worker-running",
        },
      );
      await restarted.controller.configure();
      const install = vi.spyOn(restarted.controller, "install");
      await restarted.coordinator.recoverInterruptedCopy();
      const read = await restarted.coordinator.request({ type: "read" });
      expect(read.state.current?.laptop.operations[0]?.result).toMatchObject(
        condition === "ready"
          ? { status: "completed", code: "stage-confirmed" }
          : { status: "held", code: "copy-unconfirmed" },
      );
      expect(restarted.controller.stagedBuild?.handle).toBe(
        condition === "ready" ? stagedHandle : undefined,
      );
      expect(install).not.toHaveBeenCalled();
    } finally {
      pending.reject(new JonesStagingExitUnproved(worker, true));
      if (prior !== undefined) command.mockImplementation(prior);
      await f.cleanup();
    }
  },
);

it("holds an unreadable selected update and identifies the move-aside tool", async () => {
  const f = await fixture();
  await f.controller.configure();
  await f.controller.check();
  expect((await f.controller.download()).completed).toBe(true);
  const staging = NodePath.join(f.controller.updaterRoot, "staging");
  const [name] = await NodeFSP.readdir(staging);
  const selection = NodePath.join(staging, name!);
  const partial = '{"schema":1,"source":"jones-';
  await NodeFSP.writeFile(selection, partial);
  const reopened = f.restart();
  await reopened.configure();
  await reopened.check();
  expect(reopened.state.jones?.phase).toBe("blocked");
  expect(reopened.state.message).toContain(
    `rescue-laptop-update.py --move-aside-selection ${name}`,
  );
  expect(await NodeFSP.readFile(selection, "utf8")).toBe(partial);
  expect((await reopened.download()).completed).toBe(false);
});
