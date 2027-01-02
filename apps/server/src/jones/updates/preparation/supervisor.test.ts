/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { aroundEach, describe, expect, it, vi } from "vite-plus/test";
import {
  QualifiedRuntimeBlockedError,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import {
  darwinCleanupTimeoutMs,
  resolveDarwinDetachTimeoutMs,
} from "../../cloud/qualifiedDarwinRuntime.ts";
import { listStageReservations, reserveStageStorage } from "../../cloud/stageStorage.ts";
import { preparationCancellationBudget } from "./cancellationBudget.ts";
import {
  PREPARATION_LOCK,
  preparationJobLock,
  preparationJobsDirectory,
  type PreparationJob,
  type PreparationPhase,
} from "./protocol.ts";
import { adoptVerifiedStage } from "./rebind.ts";
import { preparationLifecycle, readTerminalRelease } from "./lifecycle.ts";
import { sweepPreparationLeftovers } from "./sweep.ts";
import { PREPARATION_PROTOCOL, RESULT_FILE, writeDurableJson } from "./protocol.ts";
import {
  makePreparationSupervisor,
  readPreparedRuntimeReceipt,
  PreparationWorkerError,
  resolvePreparationWorkerCommand,
  type PreparationWorkerExit,
} from "./supervisor.ts";
import {
  actionsFixture,
  alive,
  BASELINE,
  fakeWorkerCommand,
  fixtureHost,
  isLowestWorkerPriority,
  makePreparationHome,
  makePreparationWorkerObservations,
  measurePreparationCancellation,
  sourceWorkerCommand,
  stageFixtureRuntime,
  VERSION,
  type ActionsFixture,
  type PreparationHome,
} from "./Preparation.testkit.ts";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

const testScope = new NodeAsyncHooks.AsyncLocalStorage<{
  readonly homes: PreparationHome[];
  /** PIDs the stand-in tools recorded; a failed test must not leave them running. */
  readonly spawned: number[];
}>();
aroundEach(async (runTest) => {
  const scope = { homes: [] as PreparationHome[], spawned: [] as number[] };
  try {
    await testScope.run(scope, runTest);
  } finally {
    for (const pid of scope.spawned.splice(0))
      if (alive(pid))
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It exited in between.
        }
    await Promise.allSettled(scope.homes.splice(0).map((h) => h.remove()));
  }
});
async function home(): Promise<PreparationHome> {
  const created = await makePreparationHome();
  testScope.getStore()!.homes.push(created);
  return created;
}
function trackSpawned(...pids: number[]): void {
  testScope.getStore()!.spawned.push(...pids);
}
const jobsLeft = (home: PreparationHome) =>
  NodeFSP.readdir(preparationJobsDirectory(home.base)).catch(() => []);
const verifyJob = (stagedHandle: string): PreparationJob => ({
  kind: "verify",
  stagedHandle,
  activeVersion: BASELINE,
  host: fixtureHost,
});
const stageJob = (home: PreparationHome, actions: ActionsFixture): PreparationJob => ({
  kind: "stage",
  candidate: actions.candidate,
  cacheRoot: home.cacheRoot,
  dbPath: home.dbPath,
  activeVersion: BASELINE,
  host: fixtureHost,
});

it.each([
  [undefined, 45_000, 75_000, 90_000],
  ["60000", 135_000, 165_000, 180_000],
] as const)(
  "reserves scratch cleanup and result publication time after Darwin detach (%s)",
  async (detachTimeout, cleanupMs, workerHardExitMs, supervisorGraceMs) => {
    const fixture = await home();
    const job = stageJob(fixture, await actionsFixture(fixture));
    if (job.kind !== "stage") throw new Error("Expected a stage job.");
    const env = { JONES_DMG_DETACH_TIMEOUT_MS: detachTimeout };
    expect(darwinCleanupTimeoutMs(resolveDarwinDetachTimeoutMs(env))).toBe(cleanupMs);
    const budget = preparationCancellationBudget(
      { ...job, host: { platform: "darwin", architecture: "arm64" } },
      env,
    );
    expect(budget).toEqual({ workerHardExitMs, supervisorGraceMs });
    expect(preparationCancellationBudget(job, env)).toEqual({
      workerHardExitMs: 20_000,
      supervisorGraceMs: 30_000,
    });
    expect(
      preparationCancellationBudget({ kind: "sweep", cacheRoot: fixture.cacheRoot }, env),
    ).toEqual({
      workerHardExitMs: 20_000,
      supervisorGraceMs: 30_000,
    });
  },
);

async function hangingGh(actions: ActionsFixture): Promise<{ gh: number; worker: number }> {
  await vi.waitFor(
    async () => expect(await NodeFSP.readFile(actions.pids, "utf8").catch(() => "")).toMatch(/\n/),
    { timeout: 20_000, interval: 25 },
  );
  const [gh, worker] = (await NodeFSP.readFile(actions.pids, "utf8"))
    .trim()
    .split(/\s+/)
    .map(Number);
  if (gh === undefined || worker === undefined)
    throw new Error("The stand-in gh recorded no PIDs.");
  trackSpawned(gh, worker);
  return { gh, worker };
}
const blocked = (reason: QualifiedRuntimeBlockedError["reason"]) => (cause: unknown) =>
  cause instanceof QualifiedRuntimeBlockedError && cause.reason === reason;
const stoppedFor = (reason: PreparationWorkerError["reason"]) => (cause: unknown) =>
  cause instanceof PreparationWorkerError && cause.reason === reason;

describe.concurrent("preparation supervisor", () => {
  it("locks only unresolved history among thousands of released jobs, without caching unknowns", async () => {
    const fixture = await home();
    const directory = NodePath.join(fixture.base, "runtime", "jones-preparation", "lifecycle");
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const released = Array.from(
      { length: 3000 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    const record = (id: string) =>
      JSON.stringify({
        schema: 1,
        jobId: id,
        kind: "stage",
        state: "released",
        worker: { pid: 54321, processGroup: 54321 },
      });
    for (let i = 0; i < released.length; i += 250)
      await Promise.all(
        released
          .slice(i, i + 250)
          .map((id) =>
            NodeFSP.writeFile(NodePath.join(directory, `${id}.json`), record(id), { mode: 0o600 }),
          ),
      );
    const unknown = "11111111-1111-4111-8111-111111111111";
    const unreaped = "22222222-2222-4222-8222-222222222222";
    const live = "33333333-3333-4333-8333-333333333333";
    const jobsDir = preparationJobsDirectory(fixture.base);
    await NodeFSP.mkdir(jobsDir, { recursive: true, mode: 0o700 });
    await NodeFSP.chmod(jobsDir, 0o700);
    await NodeFSP.mkdir(NodePath.join(jobsDir, unknown), { mode: 0o700 });
    await NodeFSP.chmod(NodePath.join(jobsDir, unknown), 0o700);
    const launch = await preparationLifecycle(fixture.base, unreaped).reserve("stage");
    await launch.started({ pid: process.pid, processGroup: process.pid });
    await preparationLifecycle(fixture.base, live).reserve("stage");
    const supervisor = makePreparationSupervisor({
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: { file: "unused", args: [] },
    });
    await withQualifiedRuntimeLock(fixture.base, preparationJobLock(live), async () => {
      expect((await supervisor.unreleasedJobs!()).toSorted()).toEqual([unknown, unreaped, live]);
    });
    const locks = (
      await NodeFSP.readdir(NodePath.join(fixture.base, "runtime", "jones-preparation"))
    )
      .filter((name) => name.startsWith("job-owner-"))
      .toSorted();
    expect(locks).toEqual(
      [unknown, unreaped, live]
        .map((id) => `${NodePath.basename(preparationJobLock(id))}.sqlite`)
        .toSorted(),
    );
    await NodeFSP.writeFile(NodePath.join(directory, `${unknown}.json`), record(unknown), {
      mode: 0o600,
    });
    expect(await supervisor.unreleasedJobs!()).toEqual([unreaped]);
  });

  it("leaves no reservation or scratch when the job lock is already owned", async () => {
    const fixture = await home();
    const jobId = "88888888-8888-4888-8888-888888888888";
    const supervisor = makePreparationSupervisor({
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: sourceWorkerCommand,
    });
    await NodeFSP.mkdir(preparationJobsDirectory(fixture.base), { recursive: true, mode: 0o700 });
    await withQualifiedRuntimeLock(fixture.base, preparationJobLock(jobId), async () => {
      const job = supervisor.start({ kind: "sweep", cacheRoot: fixture.cacheRoot }, { jobId });
      await expect(job.outcome).rejects.toSatisfy(blocked("busy"));
      expect(await job.settled).toEqual({ jobId, kind: "not-started" });
    });
    expect(await jobsLeft(fixture)).toEqual([]);
    await expect(
      NodeFSP.stat(
        NodePath.join(fixture.base, "runtime", "jones-preparation", "lifecycle", `${jobId}.json`),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  describe.concurrent("preparation worker command", () => {
    it("starts a single executable as itself and a script install through its entry", () => {
      expect(
        resolvePreparationWorkerCommand({
          isExecutable: true,
          execPath: "/opt/jones/t3",
          entryPath: undefined,
          niceAvailable: true,
        }),
      ).toEqual({ file: "/usr/bin/nice", args: ["-n", "19", "/opt/jones/t3"] });
      expect(
        resolvePreparationWorkerCommand({
          isExecutable: false,
          execPath: "/usr/bin/node",
          entryPath: "/srv/jones/dist/bin.mjs",
          entryExists: () => true,
          niceAvailable: false,
        }),
      ).toEqual({ file: "/usr/bin/node", args: ["/srv/jones/dist/bin.mjs"] });
      for (const entryPath of [undefined, "dist/bin.mjs"])
        expect(
          resolvePreparationWorkerCommand({
            isExecutable: false,
            execPath: "/usr/bin/node",
            entryPath,
            entryExists: () => true,
          }),
        ).toBeUndefined();
      expect(
        resolvePreparationWorkerCommand({
          isExecutable: false,
          execPath: "/usr/bin/node",
          entryPath: "/srv/jones/dist/bin.mjs",
          entryExists: () => false,
        }),
      ).toBeUndefined();
    });

    it("qualifies only a lowest priority the worker's kernel allows", () => {
      expect(isLowestWorkerPriority(19, "linux")).toBe(true);
      expect(isLowestWorkerPriority(19, "darwin")).toBe(true);
      // An inherited niceness plus `nice -n 19`: Darwin clamps at its PRIO_MAX, Linux at 19.
      expect(isLowestWorkerPriority(20, "darwin")).toBe(true);
      expect(isLowestWorkerPriority(20, "linux")).toBe(false);
      const refused = [undefined, null, Number.NaN, Infinity, -Infinity, 19.5, 21, 18, 0, -20];
      for (const platform of ["linux", "darwin"] as const)
        for (const priority of refused)
          expect(
            isLowestWorkerPriority(priority, platform),
            `${platform} ${String(priority)}`,
          ).toBe(false);
    });
  });

  describe.concurrent("real preparation worker", () => {
    it.each([false, true])(
      "stages without a pre-sweep when only startup maintenance can be due (settled: %s)",
      async (startupSettled) => {
        const fixture = await home();
        const actions = await actionsFixture(fixture);
        const exits: PreparationWorkerExit[] = [];
        const supervisor = makePreparationSupervisor({
          baseDir: fixture.base,
          cacheRoot: fixture.cacheRoot,
          command: sourceWorkerCommand,
          env: actions.env,
          observe: (exit) => exits.push(exit),
        });
        if (startupSettled) {
          await supervisor.sweepIfNeeded?.();
          expect(exits.map((exit) => exit.kind)).toEqual(["sweep"]);
          exits.length = 0;
        }
        await expect(supervisor.run(stageJob(fixture, actions))).resolves.toMatchObject({
          kind: "stage",
        });
        await supervisor.sweepIfNeeded?.();
        expect(exits.map((exit) => exit.kind)).toEqual(["stage", "sweep"]);
        for (let tick = 0; tick < 20; tick++) await supervisor.sweepIfNeeded?.();
        expect(exits.map((exit) => exit.kind)).toEqual(["stage", "sweep"]);
        expect(await jobsLeft(fixture)).toEqual([]);
      },
    );

    it.each([false, true])(
      "reclaims both released stage allocations before an immediate retry (background sweep: %s)",
      async (backgroundSweep) => {
        const fixture = await home();
        const actions = await actionsFixture(fixture);
        const exits: PreparationWorkerExit[] = [];
        const supervisor = makePreparationSupervisor({
          baseDir: fixture.base,
          cacheRoot: fixture.cacheRoot,
          command: sourceWorkerCommand,
          env: actions.env,
          observe: (exit) => exits.push(exit),
        });
        const stage = stageJob(fixture, actions);
        if (stage.kind !== "stage") throw new Error("Expected a stage job.");
        await supervisor.sweepIfNeeded?.(); // Consume the startup pass before simulating recovery.
        exits.length = 0;
        await NodeFSP.writeFile(
          NodePath.join(fixture.base, "runtime", "service-state.json"),
          JSON.stringify({ protocol: 4, activeVersion: BASELINE }),
          { mode: 0o600 },
        );
        for (const version of ["0.0.0-preview.20261002.201", "0.0.0-preview.20261002.202"]) {
          const handle = NodeCrypto.randomUUID();
          const scratch = NodePath.join(preparationJobsDirectory(fixture.base), handle);
          await NodeFSP.mkdir(scratch, { recursive: true, mode: 0o700 });
          const lifecycle = preparationLifecycle(fixture.base, handle);
          const launch = await lifecycle.reserve("stage");
          await launch.started({ pid: 54321, processGroup: 54321 });
          await lifecycle.effects(54321, "clean");
          await withQualifiedRuntimeLock(fixture.base, "qualified-runtime-lock", () =>
            reserveStageStorage(
              fixture.base,
              fixture.cacheRoot,
              1,
              { handle, version, mode: "private" },
              scratch,
            ),
          );
          expect(await lifecycle.release(() => true)).toBe("released");
        }
        expect(await listStageReservations(fixture.base)).toHaveLength(2);

        supervisor.requestSweep?.();
        const background = backgroundSweep ? supervisor.sweepIfNeeded?.() : undefined;
        let allocationsAtAdmission: Awaited<ReturnType<typeof listStageReservations>> | undefined;
        const retry = supervisor.start(
          { ...stage, storage: "private" },
          {
            jobId: NodeCrypto.randomUUID(),
            onReserved: async () => {
              allocationsAtAdmission = await listStageReservations(fixture.base);
            },
          },
        );
        try {
          await expect(retry.outcome).resolves.toMatchObject({ kind: "stage" });
          expect(allocationsAtAdmission).toEqual([]);
          expect(exits.map((exit) => exit.kind)).toEqual(["sweep", "stage"]);
        } finally {
          await retry.settled;
          await background;
          await supervisor.sweepIfNeeded?.();
        }
        expect(exits.map((exit) => exit.kind)).toEqual(["sweep", "stage", "sweep"]);
        expect(await jobsLeft(fixture)).toEqual([]);
      },
    );

    it("cancels a queued stage while its preceding sweep settles", async () => {
      const fixture = await home();
      const actions = await actionsFixture(fixture);
      const controller = new AbortController();
      const cancelled = new Error("cancelled behind cleanup");
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        env: actions.env,
        observe: (exit) => {
          exits.push(exit);
          if (exit.kind === "sweep") controller.abort(cancelled);
        },
      });
      const jobId = NodeCrypto.randomUUID();
      supervisor.requestSweep?.();
      const stage = supervisor.start(stageJob(fixture, actions), {
        jobId,
        signal: controller.signal,
      });
      try {
        await expect(stage.outcome).rejects.toBe(cancelled);
        await expect(stage.settled).resolves.toEqual({ jobId, kind: "not-started" });
        expect(exits[0]).toMatchObject({ kind: "sweep", code: 0, reaped: true });
        expect(exits.some((exit) => exit.kind === "stage")).toBe(false);
      } finally {
        controller.abort();
        await stage.settled;
        await supervisor.sweepIfNeeded?.();
      }
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("verifies a staged runtime in its own low-priority process and leaves no job storage", async () => {
      const fixture = await home();
      const staged = await stageFixtureRuntime(fixture);
      const exits: PreparationWorkerExit[] = [];
      const phases: PreparationPhase[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        observe: (exit) => exits.push(exit),
      });
      const outcome = await supervisor.run(verifyJob(staged.stagedHandle), {
        onPhase: (phase) => phases.push(phase),
      });
      expect(outcome).toEqual({ kind: "verify", staged });
      if (outcome.kind !== "verify") throw new Error("Expected a verify outcome.");
      await expect(
        adoptVerifiedStage({
          baseDir: fixture.base,
          activeVersion: BASELINE,
          stagedHandle: staged.stagedHandle,
          staged: outcome.staged,
        }),
      ).resolves.toEqual(staged);
      expect(phases).toEqual(["verifying"]);
      expect(exits).toHaveLength(1);
      expect(exits[0]).toMatchObject({
        kind: "verify",
        code: 0,
        signal: null,
        stopped: undefined,
        reaped: true,
      });
      expect(isLowestWorkerPriority(exits[0]?.priority), String(exits[0]?.priority)).toBe(true);
      expect(exits[0]?.pid).not.toBe(process.pid);
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("reports a tampered staged runtime as an integrity failure and sweeps after it", async () => {
      const fixture = await home();
      const staged = await stageFixtureRuntime(fixture);
      await NodeFSP.writeFile(
        NodePath.join(fixture.base, "runtime", "versions", VERSION, "client", "index.html"),
        "tampered",
      );
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        observe: (exit) => exits.push(exit),
      });
      await expect(supervisor.run(verifyJob(staged.stagedHandle))).rejects.toSatisfy(
        blocked("integrity-mismatch"),
      );
      await vi.waitFor(() => expect(exits.map((exit) => exit.kind)).toEqual(["verify", "sweep"]), {
        timeout: 20_000,
      });
      await supervisor.sweep();
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("refuses to run while another process owns the home's preparation lock", async () => {
      const fixture = await home();
      const staged = await stageFixtureRuntime(fixture);
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
      });
      await withQualifiedRuntimeLock(fixture.base, PREPARATION_LOCK, () =>
        expect(supervisor.run(verifyJob(staged.stagedHandle))).rejects.toSatisfy(blocked("busy")),
      );
      await expect(supervisor.run(verifyJob(staged.stagedHandle))).resolves.toMatchObject({
        kind: "verify",
      });
      await supervisor.sweep();
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("runs one worker at a time for a host", async () => {
      const fixture = await home();
      const staged = await stageFixtureRuntime(fixture);
      const { spans, observe } = makePreparationWorkerObservations();
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        observe,
      });
      await Promise.all([
        supervisor.run(verifyJob(staged.stagedHandle)),
        supervisor.run(verifyJob(staged.stagedHandle)),
        supervisor.sweep(),
      ]);
      expect(spans).toHaveLength(3);
      for (let index = 1; index < spans.length; index += 1)
        expect(spans[index]![0]).toBeGreaterThanOrEqual(spans[index - 1]![1]);
    });

    it("cancels a download by stopping the worker's whole group, then sweeps its storage", async () => {
      const fixture = await home();
      const actions = await actionsFixture(fixture, { hang: true });
      const exits: PreparationWorkerExit[] = [];
      const phases: PreparationPhase[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        env: actions.env,
        observe: (exit) => exits.push(exit),
      });
      const controller = new AbortController();
      const running = supervisor.run(stageJob(fixture, actions), {
        signal: controller.signal,
        onPhase: (phase) => phases.push(phase),
      });
      const { gh, worker } = await hangingGh(actions);
      expect(phases).toEqual(["downloading"]);
      const cancellation = await measurePreparationCancellation(async () => {
        controller.abort(new Error("superseded by a newer target"));
        await expect(running).rejects.toThrow("superseded by a newer target");
      });
      // The caller is released at once; the queue still reaps the worker behind it.
      expect(cancellation.elapsedMs).toBeLessThan(1_000);
      await vi.waitFor(() => expect(exits.map((exit) => exit.kind)).toEqual(["stage", "sweep"]), {
        timeout: 20_000,
      });
      await supervisor.sweep();
      expect(exits[0]).toMatchObject({ pid: worker, stopped: "cancelled", reaped: true, code: 0 });
      expect(alive(worker)).toBe(false);
      expect(alive(gh)).toBe(false);
      expect(await jobsLeft(fixture)).toEqual([]);
      expect(
        await NodeFSP.readdir(NodePath.join(fixture.cacheRoot, "attempts")).catch(() => []),
      ).toEqual([]);
    });

    it("lets the next download start after one was stopped while its worker was starting", async () => {
      const fixture = await home();
      const actions = await actionsFixture(fixture);
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        env: actions.env,
        observe: (exit) => exits.push(exit),
      });
      const jobId = NodeCrypto.randomUUID();
      const controller = new AbortController();
      const stopped = supervisor.start(stageJob(fixture, actions), {
        jobId,
        signal: controller.signal,
      });
      void stopped.outcome.catch(() => undefined);
      const launch = NodePath.join(
        fixture.base,
        "runtime",
        "jones-preparation",
        "lifecycle",
        `${jobId}.json`,
      );
      await vi.waitFor(
        async () => expect(await NodeFSP.readFile(launch, "utf8")).toContain('"started"'),
        { timeout: 20_000, interval: 5 },
      );
      controller.abort(new Error("stopped"));
      // The worker had not begun: it died before it could handle the signal.
      expect(await stopped.settled).toEqual({ jobId, kind: "stopped", reason: "cancelled" });
      expect(exits[0]).toMatchObject({ signal: "SIGTERM", stopped: "cancelled", reaped: true });
      expect(await supervisor.unreleasedJobs!()).toEqual([]);
      await expect(supervisor.run(stageJob(fixture, actions))).resolves.toMatchObject({
        kind: "stage",
      });
    });

    it("stops by itself when its server dies, and the next server sweeps what it left", async () => {
      const fixture = await home();
      const actions = await actionsFixture(fixture, { hang: true });
      const config = NodePath.join(fixture.tools, "parent.json");
      await NodeFSP.writeFile(
        config,
        JSON.stringify({
          supervisor: new URL("./supervisor.ts", import.meta.url).href,
          baseDir: fixture.base,
          cacheRoot: fixture.cacheRoot,
          command: sourceWorkerCommand,
          job: stageJob(fixture, actions),
        }),
      );
      const script = NodePath.join(fixture.tools, "parent.mjs");
      await NodeFSP.writeFile(
        script,
        `import * as fs from "node:fs";
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const { makePreparationSupervisor } = await import(config.supervisor);
makePreparationSupervisor({ baseDir: config.baseDir, cacheRoot: config.cacheRoot, command: config.command })
  .run(config.job)
  .catch(() => {});
setInterval(() => {}, 1000);
`,
      );
      const parent = NodeChildProcess.spawn(process.execPath, [script, config], {
        env: actions.env,
        stdio: "ignore",
      });
      if (parent.pid !== undefined) trackSpawned(parent.pid);
      const parentExit = new Promise((resolve) => parent.once("exit", resolve));
      const { gh, worker } = await hangingGh(actions);
      parent.kill("SIGKILL");
      await parentExit;
      await vi.waitFor(
        () => {
          expect(alive(worker)).toBe(false);
          expect(alive(gh)).toBe(false);
        },
        { timeout: 20_000, interval: 50 },
      );
      const [jobId, ...others] = await jobsLeft(fixture);
      expect(others).toEqual([]);
      const result = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(preparationJobsDirectory(fixture.base), String(jobId), "result.json"),
          "utf8",
        ),
      ) as unknown;
      expect(result).toMatchObject({
        ok: false,
        error: { message: "Update preparation stopped because its server exited." },
      });
      const next = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
      });
      await expect(next.sweep()).resolves.toMatchObject({ kind: "sweep", removed: 1, failed: 0 });
      expect(await jobsLeft(fixture)).toEqual([]);
    });
  });

  describe.concurrent("misbehaving preparation workers", () => {
    function limitsFor(mode: string) {
      // Workers run at PRIORITY_LOW (nice +19), so give startup a generous budget before `ready`
      // arrives (ensuring the stall fixture arms its SIGTERM trap and grandchild before the
      // heartbeat timer starts) while keeping post-ready stall and deadline checks fast.
      if (mode === "stall") {
        return {
          startupTimeoutMs: 10_000,
          heartbeatTimeoutMs: 400,
          graceMs: 300,
          reapMs: 2_000,
          deadlineMs: { sweep: 20_000 },
        };
      }
      if (mode === "heartbeat") {
        return {
          startupTimeoutMs: 10_000,
          heartbeatTimeoutMs: 5_000,
          graceMs: 300,
          reapMs: 2_000,
          deadlineMs: { sweep: 1_500 },
        };
      }
      return {
        startupTimeoutMs: 10_000,
        heartbeatTimeoutMs: 5_000,
        graceMs: 300,
        reapMs: 2_000,
        deadlineMs: { sweep: 20_000 },
      };
    }
    async function fake(mode: string) {
      const fixture = await home();
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: await fakeWorkerCommand(fixture),
        env: { ...process.env, FAKE_WORKER_MODE: mode, FAKE_WORKER_RECORD: fixture.tools },
        limits: limitsFor(mode),
        observe: (exit) => exits.push(exit),
      });
      const grandchild = async () => {
        const pid = Number(
          await NodeFSP.readFile(NodePath.join(fixture.tools, "grandchild"), "utf8"),
        );
        trackSpawned(pid);
        return pid;
      };
      return { fixture, exits, supervisor, grandchild };
    }

    it.each([
      ["stops heartbeating and ignores SIGTERM", "stall", "stalled"],
      ["floods its event stream", "flood", "output-limit"],
      ["writes an unbounded event line", "long-line", "output-limit"],
      ["claims another process's identity", "bad-ready", "protocol"],
      ["exits without a result", "crash", "crashed"],
      ["outlives its deadline", "heartbeat", "deadline"],
    ] as const)("stops a worker that %s", async (_label, mode, reason) => {
      const { fixture, exits, supervisor, grandchild } = await fake(mode);
      await expect(supervisor.sweep()).rejects.toSatisfy(stoppedFor(reason));
      expect(exits).toHaveLength(1);
      expect(exits[0]).toMatchObject({ reaped: true });
      if (mode === "stall") {
        expect(exits[0]?.signal).toBe("SIGKILL");
        const pid = await grandchild();
        await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
      }
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("kills a group member the worker left behind after a successful result", async () => {
      const { fixture, supervisor, grandchild } = await fake("orphan");
      await expect(supervisor.sweep()).resolves.toEqual({
        kind: "sweep",
        removed: 0,
        retained: 0,
        failed: 0,
      });
      const pid = await grandchild();
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("stops a worker that never becomes ready within its startup timeout", async () => {
      const fixture = await home();
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: { file: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
        limits: {
          startupTimeoutMs: 150,
          heartbeatTimeoutMs: 60_000,
          graceMs: 150,
          reapMs: 2_000,
          deadlineMs: { sweep: 5_000 },
        },
        observe: (exit) => exits.push(exit),
      });
      await expect(supervisor.sweep()).rejects.toSatisfy(stoppedFor("stalled"));
      expect(exits).toHaveLength(1);
      expect(exits[0]).toMatchObject({ stopped: "stalled", reaped: true });
      expect(await jobsLeft(fixture)).toEqual([]);
    });

    it("reports a worker that cannot start", async () => {
      const fixture = await home();
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: { file: NodePath.join(fixture.tools, "missing-worker"), args: [] },
      });
      await expect(supervisor.sweep()).rejects.toSatisfy(stoppedFor("spawn-failed"));
      expect(await jobsLeft(fixture)).toEqual([]);
    });
  });

  describe.concurrent("runtime cache miss and settlement joins", () => {
    it("fully verifies a runtime-only cache miss in the same-build worker and cleans its job", async () => {
      const h = await home();
      const observations: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: h.base,
        cacheRoot: h.cacheRoot,
        command: sourceWorkerCommand,
        observe: (exit) => {
          observations.push(exit);
        },
      });
      // Existing fixture setup may already have verified this runtime. Remove only its synthetic cache.
      await NodeFSP.rm(NodePath.join(h.base, "runtime", "jones-verification", `${BASELINE}.json`), {
        force: true,
      });
      const receipt = await readPreparedRuntimeReceipt(h.base, BASELINE, fixtureHost, supervisor);
      expect(receipt.version).toBe(BASELINE);
      expect(observations.map((exit) => [exit.kind, exit.code, exit.reaped])).toEqual([
        ["verify-runtime", 0, true],
      ]);
      expect(await jobsLeft(h)).toEqual([]);
      await readPreparedRuntimeReceipt(h.base, BASELINE, fixtureHost, supervisor);
      expect(observations).toHaveLength(1);
    });

    it("exposes a real settlement join independently of an aborted caller", async () => {
      const fixture = await home();
      const actions = await actionsFixture(fixture, { hang: true });
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        env: actions.env,
        observe: (exit) => exits.push(exit),
      });
      const jobId = "77777777-7777-4777-8777-777777777777";
      const controller = new AbortController();
      const job = supervisor.start(stageJob(fixture, actions), {
        jobId,
        signal: controller.signal,
      });
      const { gh, worker } = await hangingGh(actions);
      try {
        expect(supervisor.inspect(jobId)).toBe("running");
        controller.abort(new Error("receipt-bound stop"));
        await expect(job.outcome).rejects.toThrow("receipt-bound stop");
        const joined = await job.settled;
        expect(joined).toMatchObject({ jobId, kind: "stopped" });
        expect(exits[0]).toMatchObject({ jobId, reaped: true, stopped: "cancelled" });
        expect(alive(worker)).toBe(false);
        expect(alive(gh)).toBe(false);
        await supervisor.sweepIfNeeded?.();
        expect(exits.map((exit) => exit.kind)).toEqual(["stage", "sweep"]);
      } finally {
        controller.abort();
        await job.settled;
      }
    });

    it("reports a never-spawned cancelled job without starting a worker", async () => {
      const fixture = await home();
      const exits: PreparationWorkerExit[] = [];
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: sourceWorkerCommand,
        observe: (exit) => exits.push(exit),
      });
      const controller = new AbortController();
      controller.abort(new Error("before spawn"));
      const jobId = "88888888-8888-4888-8888-888888888888";
      const job = supervisor.start(
        { kind: "sweep", cacheRoot: fixture.cacheRoot },
        { jobId, signal: controller.signal },
      );
      await expect(job.outcome).rejects.toThrow("before spawn");
      expect(await job.settled).toEqual({ jobId, kind: "not-started" });
      expect(exits).toEqual([]);
    });
  });
});

describe("isolated filesystem and process fault injection", () => {
  it("keeps a visible release held until the lifecycle directory syncs", async () => {
    const fixture = await home();
    const directory = NodePath.join(fixture.base, "runtime", "jones-preparation", "lifecycle");
    const jobId = "44444444-4444-4444-8444-444444444444";
    const file = NodePath.join(directory, `${jobId}.json`);
    const lifecycle = preparationLifecycle(fixture.base, jobId);
    const worker = { pid: 54321, processGroup: 54321 };
    const launch = await lifecycle.reserve("stage");
    await launch.started(worker);
    await lifecycle.effects(worker.pid, "clean");

    let failSync = true;
    const openFile = NodeFSP.open;
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      if (args[0] === directory) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          const record = JSON.parse(await NodeFSP.readFile(file, "utf8")) as { state: string };
          if (failSync && record.state === "released")
            throw new Error("release directory sync failed");
          await sync();
        };
      }
      return handle;
    });
    try {
      await expect(lifecycle.release(() => true)).resolves.toBe("unknown");
      expect(JSON.parse(await NodeFSP.readFile(file, "utf8"))).toMatchObject({ state: "released" });
      const supervisor = makePreparationSupervisor({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: { file: "unused", args: [] },
      });
      expect(await supervisor.unreleasedJobs!()).toEqual([jobId]);
      failSync = false;
      expect(await supervisor.unreleasedJobs!()).toEqual([]);
    } finally {
      open.mockRestore();
    }
  });

  it.each(["scratch", "reserved"])(
    "keeps new %s under the owner lock during a concurrent sweep",
    async (pause) => {
      const fixture = await home();
      const jobId = "44444444-4444-4444-8444-444444444444";
      const jobDir = NodePath.join(preparationJobsDirectory(fixture.base), jobId);
      let release!: () => void;
      let entered!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reserved = new Promise<void>((resolve) => {
        entered = resolve;
      });
      // Native ESM namespace properties are not configurable in the CI runner. Import the
      // supervisor and competing sweep through the same mocked module graph and lock owner.
      vi.resetModules();
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:fs/promises")>();
        return {
          ...actual,
          mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
            const result = await actual.mkdir(...args);
            if (String(args[0]) === (pause === "scratch" ? jobDir : NodePath.join(jobDir, "tmp"))) {
              entered();
              await barrier;
            }
            return result;
          },
        };
      });
      try {
        const { makePreparationSupervisor: makeRacingSupervisor } = await import("./supervisor.ts");
        const { sweepPreparationLeftovers: competingSweep } = await import("./sweep.ts");
        const supervisor = makeRacingSupervisor({
          baseDir: fixture.base,
          cacheRoot: fixture.cacheRoot,
          command: sourceWorkerCommand,
        });
        const controller = new AbortController();
        const job = supervisor.start(
          { kind: "sweep", cacheRoot: fixture.cacheRoot },
          { jobId, signal: controller.signal },
        );
        const outcome = job.outcome.catch(() => undefined);
        try {
          await reserved;
          expect(await readTerminalRelease(fixture.base, jobId)).toBe(false);
          const swept = await competingSweep({
            baseDir: fixture.base,
            cacheRoot: fixture.cacheRoot,
            keepJob: "55555555-5555-4555-8555-555555555555",
          });
          expect(swept.retainedJobIds).toEqual([jobId]);
          expect(await NodeFSP.readdir(jobDir)).toEqual(pause === "scratch" ? [] : ["tmp"]);
          controller.abort(new Error("Reservation race checked."));
          release();
          expect(await job.settled).toEqual({ jobId, kind: "not-started" });
          await outcome;
          expect(await jobsLeft(fixture)).toEqual([]);
        } finally {
          controller.abort();
          release();
          await job.settled;
          await outcome;
        }
      } finally {
        vi.doUnmock("node:fs/promises");
        vi.resetModules();
      }
    },
  );

  it("lets a stage with free storage proceed after its preceding sweep fails", async () => {
    const fixture = await home();
    const actions = await actionsFixture(fixture);
    const realpath = vi.spyOn(NodeFSP, "realpath");
    const failedSweep = new Error("Synthetic sweep launch failure.");
    const supervisor = makePreparationSupervisor({
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      command: sourceWorkerCommand,
      env: actions.env,
    });
    realpath.mockRejectedValueOnce(failedSweep);
    supervisor.requestSweep?.();
    const sweep = supervisor.sweepIfNeeded?.();
    const failure = expect(sweep).rejects.toBe(failedSweep);
    try {
      await expect(supervisor.run(stageJob(fixture, actions))).resolves.toMatchObject({
        kind: "stage",
      });
      await failure;
    } finally {
      realpath.mockRestore();
      await supervisor.sweepIfNeeded?.();
    }
    expect(await jobsLeft(fixture)).toEqual([]);
  });

  it("retains an exited worker's still-live captured descendant through the reap deadline and later reconciles it", async () => {
    const fixture = await home();
    const jobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pid = 54321;
    let descendantAlive = true;
    let sweepPid = pid;
    const exits: PreparationWorkerExit[] = [];
    const supervisors: Array<ReturnType<typeof makePreparationSupervisor>> = [];
    const workers: Promise<unknown>[] = [];
    let completed = false;
    const kill = vi.spyOn(process, "kill").mockImplementation((requested, signal) => {
      if (signal !== 0) {
        expect(requested).toBeLessThan(0);
        return true;
      }
      if (requested === -pid && descendantAlive) return true;
      throw Object.assign(new Error("Synthetic process absence."), { code: "ESRCH" });
    });
    const spawn = vi.fn((_file: string, args: string[]) => {
      const jobDir = args.at(-1)!;
      const id = NodePath.basename(jobDir);
      const childPid = id === jobId ? pid : ++sweepPid;
      const child = Object.assign(new NodeEvents.EventEmitter(), {
        pid: childPid,
        stdin: new NodeStream.PassThrough(),
        stdout: new NodeStream.PassThrough(),
        stderr: new NodeStream.PassThrough(),
      });
      queueMicrotask(() => {
        const worker = (async () => {
          child.stdout.write(
            `${JSON.stringify({ type: "ready", protocol: PREPARATION_PROTOCOL, pid: childPid, priority: 19 })}\n`,
          );
          if (id === jobId)
            await preparationLifecycle(fixture.base, id).effects(childPid, "transfer");
          else
            await writeDurableJson(
              NodePath.join(jobDir, RESULT_FILE),
              {
                protocol: PREPARATION_PROTOCOL,
                jobId: id,
                ok: true,
                outcome: {
                  kind: "sweep",
                  ...(await sweepPreparationLeftovers({
                    baseDir: fixture.base,
                    cacheRoot: fixture.cacheRoot,
                    keepJob: id,
                  })),
                },
              },
              256 * 1024,
            );
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        })().catch(() => child.emit("exit", 1, null));
        workers.push(worker);
      });
      return child;
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn }));
    vi.doMock("node:os", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:os")>()),
      setPriority: vi.fn(),
    }));
    try {
      const {
        makePreparationSupervisor: makeSynthetic,
        PreparationWorkerError: SyntheticPreparationWorkerError,
      } = await import("./supervisor.ts");
      const supervisor = makeSynthetic({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: { file: "synthetic", args: [] },
        limits: { reapMs: 1 },
        observe: (exit) => exits.push(exit),
      });
      supervisors.push(supervisor);
      const job = supervisor.start(
        {
          kind: "stage",
          candidate: {
            schema: 1,
            repository: "Jones-Systems/Jones-Code",
            source: "b".repeat(40),
            tree: "c".repeat(40),
            installedSource: "a".repeat(40),
            workflow: ".github/workflows/artifact-cli-linux.yml",
            workflowId: 1,
            runId: 2,
            runAttempt: 1,
            ciRunId: 3,
            artifactId: 4,
            artifactName: "synthetic",
            artifactDigest: `sha256:${"d".repeat(64)}`,
            artifactBytes: 1,
            expiresAt: "2099-01-01T00:00:00Z",
            version: VERSION,
            platform: "linux",
            architecture: "x64",
          },
          cacheRoot: fixture.cacheRoot,
          dbPath: fixture.dbPath,
          activeVersion: BASELINE,
          host: fixtureHost,
        },
        { jobId },
      );
      await expect(job.outcome).rejects.toSatisfy(
        (cause: unknown) =>
          cause instanceof SyntheticPreparationWorkerError && cause.reason === "unreaped",
      );
      expect(await job.settled).toMatchObject({ jobId, kind: "unreaped" });
      expect(exits[0]).toMatchObject({ jobId, pid, code: 0, reaped: false });
      await supervisor.sweep();
      expect(supervisor.inspect(jobId)).toMatchObject({ jobId, kind: "unreaped" });
      expect(await jobsLeft(fixture)).toContain(jobId);
      const restarted = makeSynthetic({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        command: { file: "synthetic", args: [] },
      });
      supervisors.push(restarted);
      expect(await restarted.reconcile?.(jobId)).toMatchObject({ kind: "unreaped" });
      descendantAlive = false;
      await restarted.sweep();
      expect(await restarted.reconcile?.(jobId)).toMatchObject({ kind: "stopped" });
      expect(await jobsLeft(fixture)).not.toContain(jobId);
      completed = true;
    } finally {
      // Drain queued sweeps before restoring their process mocks or disposing this synthetic home.
      const drains: PromiseSettledResult<unknown>[] = [];
      for (const supervisor of supervisors)
        drains.push(...(await Promise.allSettled([supervisor.sweep()])));
      const workerResults = await Promise.allSettled(workers);
      kill.mockRestore();
      vi.doUnmock("node:child_process");
      vi.doUnmock("node:os");
      vi.resetModules();
      if (completed)
        for (const result of [...drains, ...workerResults])
          expect(result).toMatchObject({ status: "fulfilled" });
    }
  });
});
