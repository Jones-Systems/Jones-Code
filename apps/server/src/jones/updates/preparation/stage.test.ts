/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { jonesCandidateHandle } from "@t3tools/shared/jones/jonesActions";
import { describe, expect, it, vi, type TestContext } from "vite-plus/test";
import {
  QualifiedRuntimeBlockedError,
  verifyStagedQualifiedRuntime,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import {
  preparationJobsDirectory,
  type PreparationJob,
  type PreparationPhase,
} from "./protocol.ts";
import { privateStagePath, stageOwnerLock } from "../../cloud/stageStorage.ts";
import { retainStagedSelection } from "../stagedSelection.ts";
import { adoptPreparedStage, adoptVerifiedStage } from "./rebind.ts";
import {
  makePreparationSupervisor,
  type PreparationSupervisor,
  type PreparationWorkerExit,
} from "./supervisor.ts";
import type { extractQualifiedDarwinRuntime } from "../../cloud/qualifiedDarwinRuntime.ts";
import {
  actionsFixture,
  BASELINE,
  candidateEntry,
  fixtureHost,
  INSTALLED,
  makePreparationHome,
  SOURCE,
  sourceWorkerCommand,
  VERSION,
  type ActionsFixture,
  type PreparationHome,
} from "./Preparation.testkit.ts";

type TrackedHome = PreparationHome & { supervisors: PreparationSupervisor[] };

async function home({ onTestFinished }: Pick<TestContext, "onTestFinished">): Promise<TrackedHome> {
  const created: TrackedHome = { ...(await makePreparationHome()), supervisors: [] };
  onTestFinished(async () => {
    try {
      // A caller's stage outcome does not join its automatic cleanup worker. Join the real
      // pending sweep before disposal, including when a preceding test assertion failed.
      for (const supervisor of created.supervisors) await joinPreparationCleanup(supervisor);
      await created.remove();
    } catch (cause) {
      // Do not delete a synthetic home whose process/native release or cleanup is uncertain.
      // Report its retained location while the runner also keeps the original test failure.
      throw new Error(`Preparation fixture evidence retained at ${created.root}`, { cause });
    }
  });
  return created;
}

function trackSupervisor(
  home: TrackedHome,
  options: Parameters<typeof makePreparationSupervisor>[0],
): PreparationSupervisor {
  const supervisor = makePreparationSupervisor(options);
  home.supervisors.push(supervisor);
  return supervisor;
}

async function joinPreparationCleanup(supervisor: PreparationSupervisor): Promise<void> {
  if (supervisor.sweepIfNeeded === undefined || supervisor.unreleasedJobs === undefined)
    throw new Error("The preparation fixture must expose cleanup settlement and release evidence.");
  await supervisor.sweepIfNeeded();
  if ((await supervisor.unreleasedJobs()).length > 0)
    throw new Error("Preparation worker or native release remains unproved.");
}

it.for([false, true])(
  "preserves bounded Darwin cancellation cleanup evidence (proved: %s)",
  async (cleanupProved, context) => {
    const fixture = await home(context);
    const actions = await actionsFixture(fixture);
    const controller = new AbortController();
    const cleanup = new AbortController();
    const primary = new Error("Synthetic preparation cancellation.");
    const mount = NodePath.join(fixture.base, "runtime", "owned-mount", "volume");
    const written: string[] = [];
    const effects: string[] = [];
    let sequence = 0;
    const spawn = vi.fn(() => {
      const index = ++sequence;
      const child = Object.assign(new NodeEvents.EventEmitter(), {
        stdin: new NodeStream.PassThrough(),
        stdout: new NodeStream.PassThrough(),
        stderr: new NodeStream.PassThrough(),
        pid: 12345,
        kill: vi.fn(),
      });
      child.stdin.on("data", (data: Buffer) => written.push(data.toString("utf8")));
      queueMicrotask(() => {
        child.stdout.end('{"images":[]}');
        child.stderr.end(
          index === 3
            ? Buffer.alloc(64 * 1024 + 1, 120)
            : index === 4
              ? Buffer.from([0xff])
              : Buffer.from("native command diagnostic"),
        );
        if (index === 5) child.stdin.emit("error", new Error("Synthetic EPIPE"));
        child.emit("close", 0);
      });
      return child;
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn }));
    vi.doMock("@t3tools/shared/jones/jonesActions", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@t3tools/shared/jones/jonesActions")>()),
      validateJonesStagedArtifact: async () => ({
        payloadPath: NodePath.join(fixture.cacheRoot, "candidate.dmg"),
        candidate: { ...actions.candidate, platform: "darwin", architecture: "arm64" },
      }),
    }));
    vi.doMock("../../cloud/qualifiedRuntime.ts", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../cloud/qualifiedRuntime.ts")>()),
      currentQualifiedRuntimeBinding: async () => ({
        baseDir: fixture.base,
        dbPath: fixture.dbPath,
      }),
    }));
    vi.doMock("../../cloud/qualifiedDarwinRuntime.ts", () => ({
      extractQualifiedDarwinRuntime: async (
        input: Parameters<typeof extractQualifiedDarwinRuntime>[0],
      ) => {
        await input.beforeAttach?.();
        controller.abort(primary);
        const detached = await input.run({
          command: "/usr/bin/hdiutil",
          args: ["detach", mount],
          signal: cleanup.signal,
        });
        expect(detached.stderr).toBe("native command diagnostic");
        const converted = await input.run({
          command: "/usr/bin/plutil",
          args: ["-convert", "json", "-o", "-", "-"],
          stdin: "synthetic plist",
          signal: cleanup.signal,
        });
        expect(converted.stdout).toBe('{"images":[]}');
        const limited = await input.run({
          command: "/usr/bin/hdiutil",
          args: ["info", "-plist"],
          signal: cleanup.signal,
        });
        expect(limited.truncated).toBe(true);
        expect(Buffer.byteLength(limited.stderr ?? "")).toBe(64 * 1024);
        const invalid = await input.run({
          command: "/usr/bin/hdiutil",
          args: ["info", "-plist"],
          signal: cleanup.signal,
        });
        expect(invalid.invalidUtf8).toBe(true);
        const pipe = await input.run({
          command: "/usr/bin/plutil",
          args: ["-convert", "json", "-o", "-", "-"],
          stdin: "synthetic plist",
          signal: cleanup.signal,
        });
        expect(pipe.inputFailed).toBe(true);
        if (cleanupProved) await input.onCleanupProved?.();
        throw primary;
      },
    }));
    try {
      const { stageQualifiedArtifact } = await import("./stageArtifact.ts");
      await expect(
        stageQualifiedArtifact({
          artifact: {
            payloadPath: NodePath.join(fixture.cacheRoot, "candidate.dmg"),
          } as Parameters<typeof stageQualifiedArtifact>[0]["artifact"],
          baseDir: fixture.base,
          dbPath: fixture.dbPath,
          activeVersion: BASELINE,
          host: { platform: "darwin", architecture: "arm64" },
          scratchParent: fixture.root,
          signal: controller.signal,
          onNativeEffects: async (phase) => {
            effects.push(phase);
          },
        }),
      ).rejects.toBe(primary);
      expect(effects).toEqual(["native-effects", ...(cleanupProved ? ["clean"] : [])]);
      expect(spawn).toHaveBeenCalledTimes(5);
      expect(spawn.mock.calls[0]).toEqual([
        "/usr/bin/hdiutil",
        ["detach", mount],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      ]);
      expect(written).toEqual(["synthetic plist", "synthetic plist"]);
      expect(spawn.mock.results[0]!.value.kill).not.toHaveBeenCalled();
      expect(
        (await NodeFSP.readdir(fixture.root)).filter((name) => name.startsWith(".jones-extract-")),
      ).toEqual([]);
    } finally {
      vi.doUnmock("node:child_process");
      vi.doUnmock("@t3tools/shared/jones/jonesActions");
      vi.doUnmock("../../cloud/qualifiedRuntime.ts");
      vi.doUnmock("../../cloud/qualifiedDarwinRuntime.ts");
      vi.resetModules();
    }
  },
);
const stageJob = (
  home: PreparationHome,
  actions: ActionsFixture,
  storage?: "private" | "legacy",
): Extract<PreparationJob, { readonly kind: "stage" }> => ({
  kind: "stage",
  candidate: actions.candidate,
  ...(storage === undefined ? {} : { storage }),
  cacheRoot: home.cacheRoot,
  dbPath: home.dbPath,
  activeVersion: BASELINE,
  host: fixtureHost,
});
const blocked =
  (reason: QualifiedRuntimeBlockedError["reason"], message?: RegExp) => (cause: unknown) =>
    cause instanceof QualifiedRuntimeBlockedError &&
    cause.reason === reason &&
    (message === undefined || message.test(cause.message));
const listing = (path: string) => NodeFSP.readdir(path).catch(() => []);

// The Darwin cases above mutate Vitest's module registry. The off-process
// scenarios below each own their worker, cache and durable receipts.
describe.concurrent("off-process stage job", () => {
  it.each(["failure", "cancel"] as const)(
    "does not download after a stage import %s and joins the actual worker",
    async (mode) => {
      const fixture = await makePreparationHome();
      const actions = await actionsFixture(fixture, { hang: true });
      const entered = NodePath.join(fixture.tools, "import-entered");
      const interrupted = NodePath.join(fixture.tools, "import-interrupted");
      const release = NodePath.join(fixture.tools, "import-release");
      const loader = NodePath.join(fixture.tools, "stage-import-loader.mjs");
      // A child-only loader gates the real module evaluation; the production worker has no seam.
      const prelude = `import * as stageImportFS from "node:fs";
process.on("SIGTERM", () => stageImportFS.writeFileSync(${JSON.stringify(interrupted)}, "observed"));
await new Promise((resolve, reject) => {
  const watcher = stageImportFS.watch(${JSON.stringify(fixture.tools)}, (_event, name) => {
    if (name === "import-release") { watcher.close(); resolve(); }
  });
  watcher.once("error", reject);
  stageImportFS.writeFileSync(${JSON.stringify(entered)}, "entered");
  if (stageImportFS.existsSync(${JSON.stringify(release)})) { watcher.close(); resolve(); }
});\n`;
      await NodeFSP.writeFile(
        loader,
        `import { registerHooks } from "node:module";
import * as fs from "node:fs";
registerHooks({ load(url, context, nextLoad) {
  if (url !== ${JSON.stringify(new URL("./stageArtifact.ts", import.meta.url).href)}) return nextLoad(url, context);
  if (${JSON.stringify(mode)} === "failure") {
    fs.writeFileSync(${JSON.stringify(entered)}, "entered");
    throw new Error("Synthetic stage module load failure.");
  }
  const result = nextLoad(url, context);
  return { ...result, source: ${JSON.stringify(prelude)} + result.source };
}});\n`,
      );
      const exits: PreparationWorkerExit[] = [];
      const phases: PreparationPhase[] = [];
      const controller = new AbortController();
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: {
          file: sourceWorkerCommand.file,
          args: ["--import", loader, ...sourceWorkerCommand.args],
        },
        env: { ...actions.env, XDG_CACHE_HOME: NodePath.join(fixture.root, "compile-cache") },
        observe: (exit) => exits.push(exit),
      });
      const running = supervisor.start(stageJob(fixture, actions), {
        jobId: NodeCrypto.randomUUID(),
        signal: controller.signal,
        onPhase: (phase) => phases.push(phase),
      });
      const outcome = running.outcome.catch((cause: unknown) => cause);
      const closeFixture = async (primaryFailure: unknown) => {
        try {
          await NodeFSP.writeFile(release, "release");
          controller.abort(new Error("Stage import fixture teardown."));
          const joined = await running.settled;
          if (joined.kind !== "failed" && joined.kind !== "stopped")
            throw new Error(`Stage import cleanup is unconfirmed; retained ${fixture.root}.`);
          await supervisor.sweep();
          if ((await supervisor.unreleasedJobs?.())?.length !== 0)
            throw new Error(`Stage import jobs remain unresolved; retained ${fixture.root}.`);
          await fixture.remove();
        } catch (cleanupFailure) {
          if (primaryFailure !== undefined)
            throw new AggregateError(
              [primaryFailure, cleanupFailure],
              "Stage import and cleanup failed.",
              { cause: cleanupFailure },
            );
          throw cleanupFailure;
        }
      };
      let primaryFailure: unknown;
      try {
        await vi.waitFor(() => expect(NodeFSP.readFile(entered, "utf8")).resolves.toBe("entered"), {
          timeout: 20_000,
        });
        expect(phases).toEqual(["downloading"]);
        if (mode === "cancel") {
          controller.abort(new Error("Cancelled during stage import."));
          await vi.waitFor(
            () => expect(NodeFSP.readFile(interrupted, "utf8")).resolves.toBe("observed"),
            { timeout: 20_000 },
          );
          await NodeFSP.writeFile(release, "release");
        }
        expect(await outcome).toBeInstanceOf(Error);
        expect(await outcome).toMatchObject({
          message:
            mode === "failure"
              ? "Synthetic stage module load failure."
              : "Cancelled during stage import.",
        });
        expect(await running.settled).toMatchObject({
          kind: mode === "failure" ? "failed" : "stopped",
        });
        // The failed stage already requested a cleanup sweep; this one joins it.
        await supervisor.sweep();
        expect(exits.map((exit) => exit.kind)).toEqual(["stage", "sweep"]);
        expect(exits.every((exit) => exit.reaped)).toBe(true);
        expect(exits[0]).toMatchObject({ code: 0, signal: null });
        expect(await NodeFSP.readFile(actions.pids, "utf8").catch(() => undefined)).toBeUndefined();
        expect(await listing(NodePath.join(fixture.cacheRoot, "attempts"))).toEqual([]);
        expect(await listing(NodePath.join(fixture.base, "runtime", "staged-updates"))).toEqual([]);
        expect(await listing(preparationJobsDirectory(fixture.base))).toEqual([]);
      } catch (cause) {
        primaryFailure = cause;
        throw cause;
      } finally {
        await closeFixture(primaryFailure);
      }
    },
  );

  it("downloads, extracts, preflights and stages a candidate, and the parent adopts only its durable receipt", async (context) => {
    const fixture = await home(context);
    const actions = await actionsFixture(fixture);
    const phases: PreparationPhase[] = [];
    const supervisor = trackSupervisor(fixture, {
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: sourceWorkerCommand,
      env: actions.env,
    });
    const outcome = await supervisor.run(stageJob(fixture, actions), {
      onPhase: (phase) => phases.push(phase),
    });
    if (outcome.kind !== "stage") throw new Error("Expected a stage outcome.");
    expect(phases).toEqual(["downloading", "verifying"]);
    expect(outcome.leftover).toBeUndefined();
    expect(outcome.migrationPlan).toBeUndefined();
    const adoption = {
      baseDir: fixture.base,
      dbPath: fixture.dbPath,
      activeVersion: BASELINE,
      candidate: actions.candidate,
      host: fixtureHost,
      staged: outcome.staged,
    };
    const adopted = await adoptPreparedStage(adoption);
    expect(adopted).toEqual(outcome.staged);
    expect(adopted.receipt).toMatchObject({
      version: VERSION,
      sourceSha: SOURCE,
      installedSourceSha: INSTALLED,
      workflow: ".github/workflows/artifact-cli-linux.yml",
      runId: 101,
      runAttempt: 2,
      artifactId: 301,
      artifactDigest: `sha256:${actions.candidate.artifactDigest}`,
      platform: fixtureHost.platform,
      architecture: fixtureHost.architecture,
    });
    // The staged runtime is the candidate's own payload, and activation's anchor still holds.
    expect(
      await NodeFSP.readFile(
        NodePath.join(fixture.base, "runtime", "versions", VERSION, "t3"),
        "utf8",
      ),
    ).toBe(candidateEntry());
    await expect(
      verifyStagedQualifiedRuntime(fixture.base, BASELINE, adopted.stagedHandle, fixtureHost),
    ).resolves.toEqual(adopted);
    expect(await NodeFSP.readFile(fixture.dbPath, "utf8")).toBe("untouched state");

    await joinPreparationCleanup(supervisor);
    expect(await listing(preparationJobsDirectory(fixture.base))).toEqual([]);
    // The finished download stays selected for a re-stage; the sweep keeps it.
    await expect(supervisor.sweep()).resolves.toMatchObject({
      kind: "sweep",
      removed: 0,
      failed: 0,
    });
    expect(await listing(NodePath.join(fixture.cacheRoot, "completed"))).toEqual([
      `${jonesCandidateHandle(actions.candidate)}.json`,
    ]);
    expect(await listing(NodePath.join(fixture.cacheRoot, "attempts"))).toHaveLength(1);

    await expect(
      adoptPreparedStage({ ...adoption, candidate: { ...actions.candidate, runAttempt: 3 } }),
    ).rejects.toSatisfy(blocked("invalid-artifact", /selected candidate's provenance/));
    await expect(
      adoptPreparedStage({
        ...adoption,
        host: {
          ...fixtureHost,
          architecture: fixtureHost.architecture === "x64" ? "arm64" : "x64",
        },
      }),
    ).rejects.toSatisfy(blocked("invalid-artifact", /selected candidate's provenance/));
    await expect(
      adoptPreparedStage({ ...adoption, activeVersion: "0.0.0-preview.20261002.99" }),
    ).rejects.toSatisfy(blocked("binding-mismatch"));
    await expect(
      adoptPreparedStage({
        ...adoption,
        staged: {
          ...outcome.staged,
          receipt: { ...outcome.staged.receipt, payloadSha256: "f".repeat(64) },
        },
      }),
    ).rejects.toSatisfy(blocked("integrity-mismatch"));
    await expect(
      adoptPreparedStage({
        ...adoption,
        staged: { ...outcome.staged, stagedHandle: NodeCrypto.randomUUID() },
      }),
    ).rejects.toSatisfy(blocked("invalid-artifact", /no valid durable receipt/));
    await expect(
      adoptPreparedStage({ ...adoption, staged: { ...outcome.staged, stagedHandle: "../escape" } }),
    ).rejects.toSatisfy(blocked("invalid-artifact", /Invalid staged update handle/));
    await expect(
      adoptVerifiedStage({
        baseDir: fixture.base,
        activeVersion: BASELINE,
        stagedHandle: NodeCrypto.randomUUID(),
        staged: outcome.staged,
      }),
    ).rejects.toSatisfy(blocked("invalid-artifact", /verified a different handle/));
  });

  it("the detached worker reserves a private slot before producing an installable handle", async (context) => {
    const fixture = await home(context);
    const actions = await actionsFixture(fixture);
    const supervisor = trackSupervisor(fixture, {
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: sourceWorkerCommand,
      env: actions.env,
    });
    await NodeFSP.writeFile(
      NodePath.join(fixture.base, "runtime", "service-state.json"),
      JSON.stringify({ protocol: 4, activeVersion: BASELINE }),
    );
    const jobId = NodeCrypto.randomUUID();
    await withQualifiedRuntimeLock(fixture.base, stageOwnerLock(jobId), async () => {
      const job = supervisor.start(stageJob(fixture, actions, "private"), {
        jobId,
        signal: new AbortController().signal,
      });
      const result = await job.outcome;
      await job.settled;
      expect(result.staged).toMatchObject({ stagedHandle: jobId, privateStage: true });
      expect(
        await NodeFSP.readFile(NodePath.join(privateStagePath(fixture.base, jobId), "t3"), "utf8"),
      ).toBe(candidateEntry());
      await expect(
        NodeFSP.access(NodePath.join(fixture.base, "runtime", "versions", VERSION)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await retainStagedSelection(result.staged);
    });
    await supervisor.sweep();
    await expect(
      verifyStagedQualifiedRuntime(fixture.base, BASELINE, jobId, fixtureHost),
    ).resolves.toMatchObject({ stagedHandle: jobId, privateStage: true });
  });

  it("round-trips historical enrollment through the worker and rebinds to the current source", async (context) => {
    const fixture = await home(context);
    const actions = await actionsFixture(fixture);
    const supervisor = trackSupervisor(fixture, {
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: sourceWorkerCommand,
      env: actions.env,
    });
    const first = await supervisor.run(stageJob(fixture, actions));
    if (first.kind !== "stage") throw new Error("Expected initial stage.");
    await joinPreparationCleanup(supervisor);
    const receiptPath = NodePath.join(
      fixture.base,
      "runtime",
      "versions",
      VERSION,
      ".jones-runtime-receipt.json",
    );
    const historical = JSON.stringify({
      ...first.staged.receipt,
      installedSourceSha: "9".repeat(40),
    });
    await NodeFSP.writeFile(receiptPath, historical);
    const recovered = await supervisor.run(stageJob(fixture, actions));
    if (recovered.kind !== "stage") throw new Error("Expected recovered stage.");
    await joinPreparationCleanup(supervisor);
    expect(recovered.staged.protocol).toBe(2);
    const adoption = {
      baseDir: fixture.base,
      dbPath: fixture.dbPath,
      activeVersion: BASELINE,
      candidate: actions.candidate,
      host: fixtureHost,
      staged: recovered.staged,
    };
    await expect(adoptPreparedStage(adoption)).resolves.toEqual(recovered.staged);
    await expect(
      adoptPreparedStage({
        ...adoption,
        candidate: { ...actions.candidate, installedSource: "9".repeat(40) },
      }),
    ).rejects.toSatisfy(blocked("invalid-artifact", /selected candidate's provenance/));
    expect(await NodeFSP.readFile(receiptPath, "utf8")).toBe(historical);
    expect(await listing(preparationJobsDirectory(fixture.base))).toEqual([]);
  });

  it("stages a healthy candidate whose cold start takes a minute", async (context) => {
    const fixture = await home(context);
    const actions = await actionsFixture(fixture);
    const loader = NodePath.join(fixture.tools, "cold-start-loader.mjs");
    // A child-only loader: in this worker a limit of a minute or less has already run out.
    const clock =
      "const setTimeout = (run, ms) => ms <= 60_000 ? void run() : globalThis.setTimeout(run, ms);\n";
    await NodeFSP.writeFile(
      loader,
      `import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  return url === ${JSON.stringify(new URL("./stageArtifact.ts", import.meta.url).href)}
    ? { ...result, source: ${JSON.stringify(clock)} + result.source }
    : result;
}});\n`,
    );
    const supervisor = trackSupervisor(fixture, {
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: {
        file: sourceWorkerCommand.file,
        args: ["--import", loader, ...sourceWorkerCommand.args],
      },
      env: { ...actions.env, XDG_CACHE_HOME: NodePath.join(fixture.root, "compile-cache") },
    });
    await expect(supervisor.run(stageJob(fixture, actions))).resolves.toMatchObject({
      kind: "stage",
      staged: { receipt: { version: VERSION } },
    });
  });

  it("refuses a candidate whose packaged preparation worker cannot start and stages nothing", async (context) => {
    const fixture = await home(context);
    const actions = await actionsFixture(fixture, { worker: false });
    const exits: PreparationWorkerExit[] = [];
    const supervisor = trackSupervisor(fixture, {
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: sourceWorkerCommand,
      env: actions.env,
      observe: (exit) => exits.push(exit),
    });
    await expect(supervisor.run(stageJob(fixture, actions))).rejects.toSatisfy(
      blocked("invalid-artifact", /cannot run its off-process update preparation worker/),
    );
    await joinPreparationCleanup(supervisor);
    expect(exits.map((exit) => exit.kind)).toEqual(["stage", "sweep"]);
    await supervisor.sweep();
    expect(await listing(NodePath.join(fixture.base, "runtime", "versions"))).toEqual([BASELINE]);
    expect(await listing(NodePath.join(fixture.base, "runtime", "staged-updates"))).toEqual([]);
    expect(await listing(preparationJobsDirectory(fixture.base))).toEqual([]);
  });
});
