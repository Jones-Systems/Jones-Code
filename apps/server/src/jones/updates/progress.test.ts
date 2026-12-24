import { describe, expect, it, vi } from "vite-plus/test";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercises the native record's replacement, mode bits and bounds on an isolated real filesystem.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Paths belong to the native filesystem fixture consumed by the Promise adapter.
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import { ServiceLauncherClientError } from "../../cloud/serviceLauncherClient.ts";
import type { JonesActionsCandidate } from "@t3tools/shared/jones/jonesActions";
import { JonesUpdater, type JonesUpdaterHost } from "./JonesUpdater.ts";
import {
  archiveProgress,
  completeProgress,
  createProgressHistory,
  createProgressRecorder,
  publishJonesUpdateProgress,
  publishJonesUpdateProgressHistory,
  readJonesUpdateProgress,
  readJonesUpdateProgressHistory,
  reconcileProgressAtStartup,
  startProgress,
  advanceProgress,
  stampProgressReportedAt,
} from "./progress.ts";
import { sanitizeCheckFailure } from "./checkRecord.ts";

const candidate: JonesActionsCandidate = {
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
  artifactName: "fixture",
  artifactDigest: `sha256:${"d".repeat(64)}`,
  artifactBytes: 10,
  expiresAt: "2099-01-01T00:00:00Z",
  version: "0.0.0-preview.20261002.2.1",
  platform: "linux",
  architecture: "x64",
};
const environmentId = EnvironmentId.make("fixture");
const currentVersion = "0.0.0-preview.20261002.1";
const install = { stagedHandle: "fixed-handle", environmentId, currentVersion };

function fixture(
  overrides: Partial<JonesUpdaterHost> = {},
  check: () => Promise<unknown> = async () => ({ state: "available", candidate }),
) {
  const states: JonesUpdateState[] = [];
  const host: JonesUpdaterHost = {
    initialState: {
      source: "jones-actions",
      channel: "jones-main",
      phase: "no-new",
      environmentId,
      currentVersion,
      installedSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: "a".repeat(40),
        tree: "9".repeat(40),
      },
      capability: { check: true, download: true, install: true },
    },
    installedSource: async () => "a".repeat(40),
    platform: "linux",
    architecture: "x64",
    prepare: async (_candidate, { onVerifying }) => {
      onVerifying();
      return {
        stagedHandle: "fixed-handle",
        version: candidate.version,
        payloadSha256: "e".repeat(64),
      };
    },
    install: async () => undefined,
    stateChanged: (state) => states.push(state),
    ...overrides,
  };
  // The Actions client is an injected seam; results are synthetic fixtures.
  const updater = new JonesUpdater(host, { check: check as never });
  return { updater, states };
}

const stepKeys = (states: ReadonlyArray<JonesUpdateState>) =>
  states
    .map((state) => state.progress && `${state.progress.phase}:${state.progress.stepKey}`)
    .filter((entry, index, all) => entry !== undefined && entry !== all[index - 1]);

describe("updater progress record", () => {
  it("records the download steps in order and finishes when staged", async () => {
    const f = fixture();
    await f.updater.check();
    const staged = await f.updater.download({ artifactId: 4, sourceSha: candidate.source });
    expect(stepKeys(f.states)).toEqual([
      "download:download",
      "verify:verify-stage",
      "done:verify-stage",
    ]);
    expect(staged.progress).toMatchObject({
      schema: 1,
      kind: "download",
      phase: "done",
      stepIndex: 2,
      stepCount: 2,
      stepLabel: "Verifying and staging the download",
    });
    expect(staged.progress?.steps?.every((step) => step.endedAt !== undefined)).toBe(true);
  });

  it("records install steps through the launcher handoff, with marking only when continuing", async () => {
    for (const continueRunningThreads of [true, false]) {
      const f = fixture({
        install: async (input, reportStep) => {
          for (const step of ["marking", "verifying", "preflight", "capturing", "handoff"] as const)
            if (step !== "marking" || input.continueRunningThreads) reportStep?.(step);
          return { updateId: "11111111-1111-4111-8111-111111111111" };
        },
      });
      await f.updater.stageExact(candidate.source);
      f.states.length = 0;
      const state = await f.updater.install({ ...install, continueRunningThreads });
      expect(stepKeys(f.states)).toEqual([
        ...(continueRunningThreads ? ["prep:mark-threads"] : []),
        "prep:verify-runtime",
        "prep:startup-readiness",
        "prep:capture-continuity",
        "install:launcher-handoff",
        "install:restart",
      ]);
      expect(state.progress).toMatchObject({
        kind: "install",
        operationId: "11111111-1111-4111-8111-111111111111",
        stepCount: continueRunningThreads ? 7 : 6,
        stepIndex: continueRunningThreads ? 6 : 5,
        stepKey: "restart",
      });
    }
  });

  it("marks the step that failed and keeps its error bounded", async () => {
    const f = fixture({
      install: async (_input, reportStep) => {
        reportStep?.("verifying");
        reportStep?.("preflight");
        throw new Error(`bootstrap-required: ${"x".repeat(400)}`);
      },
    });
    await f.updater.stageExact(candidate.source);
    const state = await f.updater.install(install);
    expect(state.phase).toBe("blocked");
    expect(state.progress).toMatchObject({
      phase: "failed",
      stepKey: "startup-readiness",
      error: { code: "bootstrap-required" },
    });
    expect(state.progress?.error?.message.length).toBe(240);
  });

  it("records a planless install ID before native preparation begins", async () => {
    const operationId = "11111111-1111-4111-8111-111111111111";
    const f = fixture({
      newInstallOperationId: () => operationId,
      install: async (input) => {
        expect(input.operationId).toBe(operationId);
        expect(f.states.at(-1)?.progress?.operationId).toBe(operationId);
        return { updateId: operationId };
      },
    });
    await f.updater.stageExact(candidate.source);
    expect((await f.updater.install(install)).progress?.operationId).toBe(operationId);
  });

  it("a check never touches the progress record, including a failed check", async () => {
    let fail = false;
    const f = fixture({}, async () => {
      if (fail) throw new Error("network down");
      return { state: "available", candidate };
    });
    await f.updater.stageExact(candidate.source);
    const before = f.updater.snapshot().progress;
    expect(before?.phase).toBe("done");
    await f.updater.check();
    fail = true;
    await f.updater.check();
    expect(f.updater.snapshot().progress).toEqual(before);
    // A check failure on an unstaged host must not open or fail a record either.
    const idle = fixture({}, async () => {
      throw new Error("network down");
    });
    expect((await idle.updater.check()).progress).toBeUndefined();
  });
});

describe("check record", () => {
  it("dates each check, logs a sanitized failure, and clears it on the next success", async () => {
    let fail = true;
    const logged: unknown[] = [];
    const f = fixture({ checkFailed: (context) => logged.push(context) }, async () => {
      if (fail)
        throw new Error(
          "GET https://api.github.com/repos/x?access_token=abc failed: Bearer ghs_abcdefghijklmnop",
        );
      return { state: "available", candidate };
    });
    await f.updater.stageExact(candidate.source).catch(() => undefined);
    fail = false;
    await f.updater.stageExact(candidate.source);
    fail = true;
    const failed = await f.updater.check();
    expect(failed.phase).toBe("staged");
    expect(failed.lastCheck).toMatchObject({ outcome: "failed" });
    expect(failed.checkClassification?.kind).toBe("failure");
    expect(failed.lastCheck?.reason).not.toContain("ghs_");
    expect(failed.lastCheck?.reason).not.toContain("access_token");
    expect(logged.at(-1)).toMatchObject({ staged: true, reason: failed.lastCheck?.reason });
    fail = false;
    const recovered = await f.updater.check();
    expect(recovered.lastCheck).toEqual({ at: recovered.checkedAt, outcome: "succeeded" });
    expect(recovered.checkClassification).toBeUndefined();
  });

  it("redacts credentials and query strings", () => {
    expect(
      sanitizeCheckFailure(
        new Error("https://user:pw@host/p?token=1 token abcdefghijk github_pat_ABCDEFGHIJKLMNOP"),
      ),
    ).toBe("https://host/p token [redacted] [redacted]");
  });

  it("flags a staged build whose source or tree is already running", async () => {
    const f = fixture({}, async () => ({
      state: "available",
      candidate: { ...candidate, tree: "9".repeat(40) },
    }));
    await f.updater.stageExact(candidate.source);
    expect(f.updater.snapshot()).toMatchObject({ phase: "staged", stagedAlreadyRunning: true });
    const pending = fixture();
    await pending.updater.stageExact(candidate.source);
    expect(pending.updater.snapshot().stagedAlreadyRunning).toBeUndefined();
  });
});

describe("restart reconciliation", () => {
  const at = "2026-11-10T00:00:00.000Z";
  const restarting = () => {
    const started = startProgress("install", at, { operationId: "op-1" });
    return advanceProgress(advanceProgress(started, "launcher-handoff", at), "restart", at)!;
  };
  const later = Date.parse("2026-11-10T00:01:00.000Z");

  it.each(["committed", "rolled-back"] as const)(
    "requires correlation at handoff before applying a %s startup result",
    (status) => {
      const outcome = { status, id: "op-1" };
      const legacy = advanceProgress(startProgress("install", at), "launcher-handoff", at)!;
      expect(reconcileProgressAtStartup(legacy, outcome, later)?.error?.code).toBe("interrupted");
      const interrupted = reconcileProgressAtStartup(
        { ...legacy, operationId: "op-1" },
        undefined,
        later,
      );
      expect(reconcileProgressAtStartup(interrupted, { ...outcome, id: "op-2" }, later)).toBe(
        interrupted,
      );
      const corrected = reconcileProgressAtStartup(interrupted, outcome, later + 1);
      expect(corrected?.phase).toBe(status === "committed" ? "done" : "failed");
      expect(corrected?.stepKey).toBe("confirm-restart");
      expect(corrected?.error?.code).toBe(status === "committed" ? undefined : "rolled-back");
    },
  );

  it.each(["interrupted", "timeout", "legacy-timeout"] as const)(
    "serves and persists a late exact planless outcome after %s without a target ledger receipt",
    async (failure) => {
      const base = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "jones-planless-progress-"),
      );
      try {
        const recorder = createProgressRecorder(base);
        const operationId = "11111111-1111-4111-8111-111111111111";
        const handoff = advanceProgress(
          startProgress("install", at, { operationId }),
          "launcher-handoff",
          at,
        );
        let initial = reconcileProgressAtStartup(handoff, undefined, later)!;
        if (failure !== "interrupted") {
          const timeout = new ServiceLauncherClientError({ operation: "timeout" });
          const timedOut = fixture({
            newInstallOperationId: () => operationId,
            install: async (_input, reportStep) => {
              reportStep?.("handoff");
              throw new ServerSelfUpdateError({ reason: timeout.message, cause: timeout });
            },
          }).updater;
          await timedOut.stageExact(candidate.source);
          initial = (await timedOut.install(install)).progress!;
          expect(initial).toMatchObject({
            stepKey: "launcher-handoff",
            operationId,
            error: { code: "outcome-unavailable" },
          });
          if (failure === "legacy-timeout")
            initial = {
              ...initial,
              error: { message: initial.error!.message, code: "install-failed" },
            };
        }
        let outcome: ReturnType<NonNullable<JonesUpdaterHost["startupOutcome"]>>;
        const { updater } = fixture({
          initialState: { ...fixture().updater.snapshot(), progress: initial },
          startupOutcome: () => outcome,
          stateChanged: recorder.persist,
        });
        expect(updater.snapshot().progress).toEqual(initial);
        outcome = {
          status: "committed",
          id: "other",
          fromVersion: currentVersion,
          targetVersion: candidate.version,
        };
        expect(updater.refreshStartupOutcome().progress).toEqual(initial);
        outcome = { ...outcome, id: operationId };
        expect(updater.refreshStartupOutcome().progress).toMatchObject({
          phase: "done",
          stepKey: "confirm-restart",
          operationId,
        });
        await recorder.flushed();
        expect(await readJonesUpdateProgress(base)).toMatchObject({
          phase: "done",
          stepKey: "confirm-restart",
          operationId,
        });
        expect(updater.snapshot().operation).toBeUndefined();
      } finally {
        await NodeFSP.rm(base, { recursive: true, force: true });
      }
    },
  );

  it("finishes a matching install from the launcher's committed outcome", () => {
    const settled = reconcileProgressAtStartup(
      restarting(),
      { status: "committed", id: "op-1" },
      later,
    );
    expect(settled).toMatchObject({
      phase: "done",
      stepKey: "confirm-restart",
      stepIndex: 6,
      updatedAt: "2026-11-10T00:01:00.000Z",
    });
    expect(
      settled?.steps?.every((step) => step.startedAt === undefined || step.endedAt !== undefined),
    ).toBe(true);
  });

  it("fails a rolled-back install at the confirmation step", () => {
    expect(
      reconcileProgressAtStartup(restarting(), { status: "rolled-back", id: "op-1" }, later),
    ).toMatchObject({
      phase: "failed",
      stepKey: "confirm-restart",
      error: { code: "rolled-back" },
    });
  });

  it("replaces a provisional restart warning only with the same operation's late outcome", () => {
    const warning = reconcileProgressAtStartup(restarting(), undefined, later);
    const committed = { status: "committed", id: "op-1" } as const;
    expect(warning?.error?.code).toBe("outcome-unavailable");
    expect(reconcileProgressAtStartup(warning, { ...committed, id: "other" }, later + 1)).toBe(
      warning,
    );
    const failure = { ...warning!, error: { code: "launcher-failed", message: "failed" } };
    expect(reconcileProgressAtStartup(failure, committed, later + 1)).toBe(failure);
    const corrected = reconcileProgressAtStartup(warning, committed, later + 1);
    expect(corrected).toMatchObject({ phase: "done", stepKey: "confirm-restart" });
    expect(corrected?.error).toBeUndefined();
  });

  it("does not adopt another operation's outcome, and fails interrupted records", () => {
    expect(
      reconcileProgressAtStartup(restarting(), { status: "committed", id: "op-2" }, later),
    ).toMatchObject({
      phase: "failed",
      stepKey: "restart",
      error: { code: "outcome-unavailable" },
    });
    expect(
      reconcileProgressAtStartup(startProgress("download", at), undefined, later),
    ).toMatchObject({ phase: "failed", stepKey: "download", error: { code: "interrupted" } });
    const done = reconcileProgressAtStartup(
      restarting(),
      { status: "committed", id: "op-1" },
      later,
    );
    expect(reconcileProgressAtStartup(done, undefined, later + 1)).toEqual(done);
  });

  it("stamps the served record with the response clock only", () => {
    const state = { progress: startProgress("download", at) } as JonesUpdateState;
    expect(stampProgressReportedAt(state, later).progress?.reportedAt).toBe(
      "2026-11-10T00:01:00.000Z",
    );
    expect(state.progress?.reportedAt).toBe(at);
  });
});

describe("durable progress record", () => {
  const withBase = async (body: (baseDir: string) => Promise<void>) => {
    const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-progress-"));
    try {
      await body(baseDir);
    } finally {
      await NodeFSP.rm(baseDir, { recursive: true, force: true });
    }
  };

  it("atomically replaces an owner-only record and reads it back", () =>
    withBase(async (baseDir) => {
      const first = startProgress("install", "2026-11-10T00:00:00.000Z", { operationId: "op-1" });
      await publishJonesUpdateProgress(baseDir, first);
      const next = advanceProgress(first, "startup-readiness", "2026-11-10T00:00:05.000Z")!;
      await publishJonesUpdateProgress(baseDir, next);
      const target = NodePath.join(baseDir, "runtime", "jones-update-progress.json");
      expect((await NodeFSP.stat(target)).mode & 0o777).toBe(0o600);
      expect(await NodeFSP.readdir(NodePath.dirname(target))).toEqual([
        "jones-update-progress.json",
      ]);
      expect(await readJonesUpdateProgress(baseDir)).toEqual(next);
      await NodeFSP.chmod(target, 0o644);
      expect(await readJonesUpdateProgress(baseDir)).toBeUndefined();
    }));

  it("keeps the record within 4 KiB, dropping step detail before skipping a write", () =>
    withBase(async (baseDir) => {
      const record = startProgress("install", "2026-11-10T00:00:00.000Z", {
        continueRunningThreads: true,
      });
      const wide = {
        ...record,
        operationId: "o".repeat(128),
        steps: (record.steps ?? []).map((step) => ({
          ...step,
          label: "l".repeat(80),
          startedAt: "s".repeat(500),
        })),
      };
      await publishJonesUpdateProgress(baseDir, wide);
      const target = NodePath.join(baseDir, "runtime", "jones-update-progress.json");
      expect((await NodeFSP.stat(target)).size).toBeLessThanOrEqual(4096);
      expect((await readJonesUpdateProgress(baseDir))?.steps).toBeUndefined();
      await NodeFSP.writeFile(target, "x".repeat(5000), { mode: 0o600 });
      expect(await readJonesUpdateProgress(baseDir)).toBeUndefined();
    }));

  it("persists only changed records and swallows write failures", async () => {
    const write = vi.fn(async () => {
      throw new Error("disk full");
    });
    const recorder = createProgressRecorder("/unused", write);
    const record = startProgress("download", "2026-11-10T00:00:00.000Z");
    recorder.persist({ progress: record });
    recorder.persist({ progress: { ...record, reportedAt: "2026-11-10T00:00:09.000Z" } });
    recorder.persist({});
    await recorder.flushed();
    expect(write).toHaveBeenCalledTimes(1);
    const f = fixture({ stateChanged: (state) => recorder.persist(state) });
    await f.updater.stageExact(candidate.source);
    await recorder.flushed();
    expect(f.updater.snapshot()).toMatchObject({ phase: "staged", progress: { phase: "done" } });
  });
});

describe("bounded progress history", () => {
  const at = "2026-11-10T00:00:00.000Z";
  const done = "2026-11-10T00:01:00.000Z";
  const finished = (kind: "download" | "install", operationId: string) =>
    completeProgress(startProgress(kind, at, { operationId }), done)!;
  /** A finished record near the 4 KiB per-record bound. */
  const wide = (operationId: string) => {
    const record = finished("install", operationId);
    return {
      ...record,
      steps: (record.steps ?? []).map((step) => ({
        ...step,
        label: "l".repeat(80),
        startedAt: "s".repeat(240),
        endedAt: "e".repeat(240),
      })),
    };
  };
  const withBase = async (body: (baseDir: string) => Promise<void>) => {
    const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-progress-hist-"));
    try {
      await body(baseDir);
    } finally {
      await NodeFSP.rm(baseDir, { recursive: true, force: true });
    }
  };
  const historyFile = (baseDir: string) =>
    NodePath.join(baseDir, "runtime", "jones-update-progress-history.json");
  const ids = (entries: ReadonlyArray<{ readonly operationId?: string }>) =>
    entries.map((entry) => entry.operationId);

  it("archives a finished record, then keeps it after a different operation starts", () =>
    withBase(async (baseDir) => {
      const history = createProgressHistory(baseDir);
      const recorder = createProgressRecorder(baseDir, publishJonesUpdateProgress, history);
      const download = startProgress("download", at, { operationId: "d-1" });
      recorder.persist({ progress: download });
      expect(history.entries()).toEqual([]);
      recorder.persist({ progress: completeProgress(download, done)! });
      expect(ids(history.entries())).toEqual(["d-1"]);
      recorder.persist({ progress: startProgress("install", done, { operationId: "i-1" }) });
      await recorder.flushed();
      expect(ids(history.entries())).toEqual(["d-1"]);
      expect(history.entries()[0]).toMatchObject({ kind: "download", phase: "done" });
      expect(ids(await readJonesUpdateProgressHistory(baseDir))).toEqual(["d-1"]);
      // The record file keeps its original single-record shape for older readers.
      expect(await readJonesUpdateProgress(baseDir)).toMatchObject({ operationId: "i-1" });
    }));

  it("archives a record that a different operation replaces before it finished", () =>
    withBase(async (baseDir) => {
      const history = createProgressHistory(baseDir);
      const recorder = createProgressRecorder(baseDir, publishJonesUpdateProgress, history);
      recorder.persist({ progress: startProgress("download", at, { operationId: "d-1" }) });
      recorder.persist({ progress: startProgress("download", done, { operationId: "d-2" }) });
      await recorder.flushed();
      expect(history.entries()).toHaveLength(1);
      expect(history.entries()[0]).toMatchObject({
        operationId: "d-1",
        phase: "failed",
        error: { code: "interrupted" },
      });
    }));

  it("never keeps a record without an operation id", () => {
    expect(archiveProgress([], completeProgress(startProgress("download", at), done))).toEqual([]);
  });

  it("keeps the newest four, deduplicated by operation with the newer snapshot winning", () => {
    let history: ReturnType<typeof archiveProgress> = [];
    for (const id of ["a", "b", "c", "d", "e"])
      history = archiveProgress(history, finished("download", id));
    expect(ids(history)).toEqual(["e", "d", "c", "b"]);
    const failed = failedCopy("c");
    history = archiveProgress(history, failed);
    expect(ids(history)).toEqual(["c", "e", "d", "b"]);
    expect(history[0]).toMatchObject({ phase: "failed" });
  });

  function failedCopy(operationId: string) {
    const record = startProgress("install", at, { operationId });
    return { ...record, phase: "failed" as const, error: { code: "install-failed", message: "x" } };
  }

  it("holds the file to 12 KiB by dropping the oldest entries first", () =>
    withBase(async (baseDir) => {
      let history: ReturnType<typeof archiveProgress> = [];
      for (const id of ["o1", "o2", "o3", "o4"]) history = archiveProgress(history, wide(id));
      // Each wide record is near 4 KiB, so only the newest two fit beside the wrapper.
      expect(ids(history)).toEqual(["o4", "o3"]);
      expect(
        new TextEncoder().encode(JSON.stringify({ schema: 1, entries: history })).length,
      ).toBeLessThanOrEqual(12 * 1024);
      await publishJonesUpdateProgressHistory(baseDir, history);
      expect((await NodeFSP.stat(historyFile(baseDir))).size).toBeLessThanOrEqual(12 * 1024);
      expect(ids(await readJonesUpdateProgressHistory(baseDir))).toEqual(["o4", "o3"]);
      // Step detail of a record over its own 4 KiB bound is dropped rather than the record.
      const oversized = {
        ...wide("big"),
        steps: [{ key: "x", label: "l", startedAt: "s".repeat(5000) }],
      };
      expect(archiveProgress([], oversized)[0]?.steps).toBeUndefined();
    }));

  it("reads an owner-only file entry by entry and skips what does not decode", () =>
    withBase(async (baseDir) => {
      const good = finished("download", "good");
      await publishJonesUpdateProgressHistory(baseDir, [good]);
      const target = historyFile(baseDir);
      const body = {
        schema: 1,
        entries: [{ schema: 1, kind: "nonsense" }, finished("install", "ok"), 7, null, good],
      };
      await NodeFSP.writeFile(target, JSON.stringify(body), { mode: 0o600 });
      expect(ids(await readJonesUpdateProgressHistory(baseDir))).toEqual(["ok", "good"]);
      await NodeFSP.writeFile(target, "{not json", { mode: 0o600 });
      expect(await readJonesUpdateProgressHistory(baseDir)).toEqual([]);
      await NodeFSP.writeFile(target, JSON.stringify({ schema: 1, entries: "nope" }), {
        mode: 0o600,
      });
      expect(await readJonesUpdateProgressHistory(baseDir)).toEqual([]);
    }));

  it("ignores a group-readable, symlinked or oversized file and writes owner-only", () =>
    withBase(async (baseDir) => {
      await publishJonesUpdateProgressHistory(baseDir, [finished("download", "d-1")]);
      const target = historyFile(baseDir);
      expect((await NodeFSP.stat(target)).mode & 0o777).toBe(0o600);
      expect(await NodeFSP.readdir(NodePath.dirname(target))).toEqual([
        "jones-update-progress-history.json",
      ]);
      await NodeFSP.chmod(target, 0o644);
      expect(await readJonesUpdateProgressHistory(baseDir)).toEqual([]);
      await NodeFSP.chmod(target, 0o600);
      expect(ids(await readJonesUpdateProgressHistory(baseDir))).toEqual(["d-1"]);
      const real = NodePath.join(baseDir, "elsewhere.json");
      await NodeFSP.rename(target, real);
      await NodeFSP.symlink(real, target);
      expect(await readJonesUpdateProgressHistory(baseDir)).toEqual([]);
      await NodeFSP.rm(target);
      await NodeFSP.writeFile(target, "x".repeat(13 * 1024), { mode: 0o600 });
      expect(await readJonesUpdateProgressHistory(baseDir)).toEqual([]);
    }));

  it("survives a restart and archives the settled startup record", () =>
    withBase(async (baseDir) => {
      const first = createProgressHistory(baseDir);
      const firstRecorder = createProgressRecorder(baseDir, publishJonesUpdateProgress, first);
      firstRecorder.persist({
        progress: completeProgress(startProgress("download", at, { operationId: "d-1" }), done)!,
      });
      // The install was running when the server went away.
      const running = advanceProgress(
        startProgress("install", done, { operationId: "i-1" }),
        "restart",
        done,
      )!;
      firstRecorder.persist({ progress: running });
      await firstRecorder.flushed();
      const restored = await readJonesUpdateProgressHistory(baseDir);
      expect(ids(restored)).toEqual(["d-1"]);
      const settled = reconcileProgressAtStartup(
        await readJonesUpdateProgress(baseDir),
        { status: "committed", id: "i-1" },
        Date.parse("2026-11-10T00:05:00.000Z"),
      );
      const second = createProgressHistory(baseDir, restored);
      const secondRecorder = createProgressRecorder(baseDir, publishJonesUpdateProgress, second);
      secondRecorder.persist({ progress: settled! });
      await secondRecorder.flushed();
      expect(ids(second.entries())).toEqual(["i-1", "d-1"]);
      expect(ids(await readJonesUpdateProgressHistory(baseDir))).toEqual(["i-1", "d-1"]);
      // The record the updater currently reports is never also served as history.
      expect(ids(second.served("i-1"))).toEqual(["d-1"]);
      expect(ids(second.served(undefined))).toEqual(["i-1", "d-1"]);
    }));

  it("fails an unmatched startup install into history as interrupted", () =>
    withBase(async (baseDir) => {
      const history = createProgressHistory(baseDir);
      const recorder = createProgressRecorder(baseDir, publishJonesUpdateProgress, history);
      const running = startProgress("download", at, { operationId: "d-1" });
      const settled = reconcileProgressAtStartup(running, undefined, Date.parse(done));
      recorder.persist({ progress: settled! });
      await recorder.flushed();
      expect(history.entries()[0]).toMatchObject({
        operationId: "d-1",
        phase: "failed",
        error: { code: "interrupted" },
      });
    }));

  it("stamps history entries with the same response clock", () => {
    const state = {
      progress: startProgress("install", at, { operationId: "i-1" }),
      progressHistory: [finished("download", "d-1")],
    } as unknown as JonesUpdateState;
    const stamped = stampProgressReportedAt(state, Date.parse(done));
    expect(stamped.progressHistory?.[0]?.reportedAt).toBe(done);
    expect(stamped.progress?.reportedAt).toBe(done);
    expect(state.progressHistory?.[0]?.reportedAt).toBe(done);
    expect(
      stampProgressReportedAt(
        { progressHistory: state.progressHistory } as JonesUpdateState,
        Date.parse(at),
      ).progressHistory?.[0]?.reportedAt,
    ).toBe(at);
  });

  it("serves history and advertises the capability only when the host keeps one", () => {
    const served = [finished("download", "d-1")];
    const without = fixture();
    expect(without.updater.snapshot().capability.progressHistory).toBeUndefined();
    expect(without.updater.snapshot().progressHistory).toBeUndefined();
    const active = fixture({
      progressHistory: (activeOperationId) =>
        served.filter((entry) => entry.operationId !== activeOperationId),
    });
    expect(active.updater.snapshot()).toMatchObject({
      capability: { progressHistory: 1 },
      progressHistory: [{ operationId: "d-1" }],
    });
    const empty = fixture({ progressHistory: () => [] });
    expect(empty.updater.snapshot().capability.progressHistory).toBe(1);
    expect(empty.updater.snapshot().progressHistory).toBeUndefined();
  });
});
