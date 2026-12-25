/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Test fixture manages temporary Git repositories and worktrees.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeAll, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import { aroundEach, describe, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { assertBranchNotFenced } from "./takeoverGuard.ts";
import * as WorktreePublish from "./WorktreePublishService.ts";
import { makeWorktreePublishStore } from "./WorktreePublishStore.ts";

// Fault seam: the common-directory digest that keys takeover fences reports "unknown" (null)
// when Git cannot resolve it, as it does under a timeout. Everything else is the real module.
const testFixture = new NodeAsyncHooks.AsyncLocalStorage<{
  commonDirDigestUnavailable: boolean;
  cleanups: Array<() => void>;
}>();

vi.mock("./publishGit.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./publishGit.ts")>();
  return {
    ...actual,
    computeCommonDirDigest: (root: string) =>
      testFixture.getStore()?.commonDirDigestUnavailable
        ? Promise.resolve(null)
        : actual.computeCommonDirDigest(root),
  };
});

function runGit(cwd: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      LC_ALL: "C",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
  }).trim();
}

aroundEach(async (runTest) => {
  const scope = { commonDirDigestUnavailable: false, cleanups: [] as Array<() => void> };
  try {
    await testFixture.run(scope, runTest);
  } finally {
    for (const cleanup of scope.cleanups.reverse()) cleanup();
  }
});

let template: { root: string; taskHead: string; database: string };
beforeAll(() =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-wt-publish-template-")),
      ),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const remote = NodePath.join(root, "remote.git");
    const repo = NodePath.join(root, "repo");
    const worktree = NodePath.join(root, "seed");
    runGit(root, ["init", "--bare", remote]);
    runGit(root, ["init", "-b", "main", repo]);
    runGit(repo, ["config", "user.name", "Test Owner"]);
    runGit(repo, ["config", "user.email", "owner@example.com"]);
    runGit(repo, ["remote", "add", "origin", remote]);

    NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), ".env\n*.ignored\n");
    NodeFS.writeFileSync(NodePath.join(repo, "app.ts"), "export const v = 1;\n");
    runGit(repo, ["add", ".gitignore", "app.ts"]);
    runGit(repo, ["commit", "-m", "initial commit"]);
    runGit(repo, ["push", "-u", "origin", "main"]);

    // Keep the unpublished commit object without leaving a branch or worktree registration.
    runGit(repo, ["worktree", "add", "--detach", worktree, "main"]);
    NodeFS.writeFileSync(NodePath.join(worktree, "app.ts"), "export const v = 2;\n");
    runGit(worktree, ["add", "app.ts"]);
    runGit(worktree, ["commit", "-m", "feat: bump v to 2"]);
    const taskHead = runGit(worktree, ["rev-parse", "HEAD"]);
    runGit(repo, ["worktree", "remove", worktree]);
    const database = NodePath.join(root, "state-template.sqlite");
    // Use the real schema and seed rows, then copy a standalone database without
    // an open connection or WAL. Each case still opens the production SQLite layer.
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${database}`;
    }).pipe(
      Effect.provide(
        Sqlite.layerFromPath(NodePath.join(root, "migration-source.sqlite")).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    template = { root, taskHead, database };
  }),
);

function setupRepoFixture(branchName = "feat/demo-work") {
  const scope = testFixture.getStore()!;
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-wt-publish-test-"));
  scope.cleanups.push(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }));

  const remoteDir = NodePath.join(tmpDir, "remote.git");
  const repoDir = NodePath.join(tmpDir, "repo");
  const worktreeDir = NodePath.join(tmpDir, "wt-task");
  const stateDir = NodePath.join(tmpDir, "state");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const dbPath = NodePath.join(stateDir, "statev2.sqlite");
  NodeFS.copyFileSync(template.database, dbPath);
  NodeFS.cpSync(NodePath.join(template.root, "remote.git"), remoteDir, { recursive: true });
  NodeFS.cpSync(NodePath.join(template.root, "repo"), repoDir, { recursive: true });
  runGit(repoDir, ["remote", "set-url", "origin", remoteDir]);
  runGit(repoDir, ["worktree", "add", "-b", branchName, worktreeDir, template.taskHead]);

  const projectId = ProjectId.make("proj-worktree-publish-1");
  const threadId = ThreadId.make("thread-worktree-publish-1");
  const sessionId = AuthSessionId.make("sess-peer-mini-1");
  const peer: WorktreePublish.PeerPublishPrincipal = {
    sessionId,
    label: "Mac Mini",
  };

  const configLayer = ServerConfig.ServerConfig.layerTest(repoDir, stateDir).pipe(
    Layer.provide(NodeServices.layer),
  );
  const sqliteLayer = Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
  const serviceLayer = WorktreePublish.layer.pipe(
    Layer.provide(sqliteLayer),
    Layer.provide(configLayer),
  );
  const layer = Layer.mergeAll(sqliteLayer, serviceLayer);

  const seed = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const nowDt = yield* DateTime.now;
    const now = DateTime.formatIso(nowDt);
    const expires = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(nowDt) + 86_400_000 * 30),
    );
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at
      ) VALUES (
        ${projectId}, 'Demo Repo', ${repoDir}, NULL, '[]', ${now}, ${now}
      )
    `;
    const threadPayload = JSON.stringify({
      id: threadId,
      projectId,
      title: "Origin Laptop Thread",
      worktreePath: worktreeDir,
      branch: branchName,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, ${projectId}, 'Origin Laptop Thread', 'codex', 'full-access', 'default',
        ${now}, ${now}, ${threadPayload}
      )
    `;
    yield* sql`
      INSERT INTO auth_sessions (
        session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at
      ) VALUES (
        ${sessionId}, 'mcp-client', '[]', 'bearer-access-token', 'Mac Mini', 'bot', ${now}, ${expires}
      )
    `;
  });

  return {
    tmpDir,
    remoteDir,
    repoDir,
    worktreeDir,
    projectId,
    threadId,
    sessionId,
    peer,
    layer,
    seed,
  };
}

type RepoFixture = ReturnType<typeof setupRepoFixture>;

/** HEAD plus every ref in the shared repository, so any fetch or merge shows up. */
function readGitRefState(cwd: string) {
  return {
    head: runGit(cwd, ["rev-parse", "HEAD"]),
    refs: runGit(cwd, ["for-each-ref", "--format=%(refname) %(objectname)"]),
  };
}

function remoteBranchSha(remoteDir: string, branch: string): string | null {
  try {
    return runGit(remoteDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    return null;
  }
}

/** Commit on a separate clone of the remote and push it, as the takeover holder would. */
function pushPeerCommit(fx: RepoFixture, branch: string, value: number): string {
  const peerClone = NodePath.join(fx.tmpDir, `peer-clone-${value}`);
  runGit(fx.tmpDir, ["clone", "--branch", branch, fx.remoteDir, peerClone]);
  runGit(peerClone, ["config", "user.name", "Mini Agent"]);
  runGit(peerClone, ["config", "user.email", "mini@example.com"]);
  NodeFS.writeFileSync(NodePath.join(peerClone, "app.ts"), `export const v = ${value};\n`);
  runGit(peerClone, ["add", "app.ts"]);
  runGit(peerClone, ["commit", "-m", `feat: peer commit ${value}`]);
  runGit(peerClone, ["push", "origin", branch]);
  return runGit(peerClone, ["rev-parse", "HEAD"]);
}

const readFenceRow = Effect.fn("test.readFenceRow")(function* (fenceId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Record<string, unknown>>`
    SELECT * FROM jones_worktree_takeover_fences WHERE fence_id = ${fenceId}
  `;
  return rows[0] ?? null;
});

const countFenceRows = Effect.fn("test.countFenceRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ total: number }>`
    SELECT COUNT(*) AS total FROM jones_worktree_takeover_fences
  `;
  return Number(row?.total ?? 0);
});

/** Submits a takeover request and returns its idle preflight, ready for an owner decision. */
const submitIdleTakeover = Effect.fn("test.submitIdleTakeover")(function* (
  fx: RepoFixture,
  clientRequestId: string,
) {
  const svc = yield* WorktreePublish.WorktreePublish;
  const submitted = yield* svc.submitPeerRequest(fx.peer, {
    threadId: fx.threadId,
    intent: "takeover",
    content: "commits",
    reason: "Take over branch on Mac Mini",
    clientRequestId,
  });
  const inspected = yield* svc.getOwnerRequest(submitted.requestId);
  expect(inspected.preflight?.activeConsumers.length).toBe(0);
  return { requestId: submitted.requestId, preflight: inspected.preflight! };
});

/** Hands the branch over, then has the holder push a commit and request release. */
const handOverAndRelease = Effect.fn("test.handOverAndRelease")(function* (
  fx: RepoFixture,
  branch: string,
) {
  const svc = yield* WorktreePublish.WorktreePublish;
  const handoffSha = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);
  const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-takeover-release");
  const handedOver = yield* svc.decideOwnerRequest(requestId, {
    decision: "hand_over",
    expectedBindingDigest: preflight.bindingDigest,
  });
  expect(handedOver.item.result?.ownership).toBe("transferred");
  const fenceId = handedOver.item.result!.fenceId!;
  expect(handedOver.item.result?.fenceGeneration).toBe(1);

  const releaseSha = pushPeerCommit(fx, branch, 3);
  const released = yield* svc.releasePeerTakeover(fx.peer, requestId, {
    releaseSha,
    expectedGeneration: 1,
  });
  expect(released.state).toBe("release_requested");
  expect(released.generation).toBe(2);
  return { requestId, fenceId, handoffSha, releaseSha, generation: released.generation };
});

describe.concurrent("WorktreePublishService", () => {
  it.effect(
    "keeps peer view opaque before approval, supports idempotency, and pushes clean unpushed commits on owner approval",
    () => {
      const fx = setupRepoFixture();
      const expectedHead = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);
      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;

        const submitted = yield* svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "snapshot",
          content: "commits",
          reason: "Continue verification on Mac Mini",
          clientRequestId: "req-clean-1",
        });
        expect(submitted.status).toBe("pending");
        expect(submitted.result).toBeNull();

        const deduped = yield* svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "snapshot",
          content: "commits",
          reason: "Continue verification on Mac Mini",
          clientRequestId: "req-clean-1",
        });
        expect(deduped.requestId).toBe(submitted.requestId);

        const conflict = yield* Effect.result(
          svc.submitPeerRequest(fx.peer, {
            threadId: fx.threadId,
            intent: "takeover",
            content: "commits",
            reason: "Changed intent",
            clientRequestId: "req-clean-1",
          }),
        );
        expect(conflict._tag).toBe("Failure");
        if (conflict._tag === "Failure") {
          expect(conflict.failure.code).toBe("conflict");
        }

        const ownerItem = yield* svc.getOwnerRequest(submitted.requestId);
        expect(ownerItem.preflight).not.toBeNull();
        expect(ownerItem.preflight?.branch).toBe("feat/demo-work");
        expect(ownerItem.preflight?.headSha).toBe(expectedHead);
        expect(ownerItem.preflight?.unpushedCount).toBe(1);
        expect(ownerItem.preflight?.isFastForward).toBe(true);
        expect(ownerItem.preflight?.hasDirtyTracked).toBe(false);

        const decided = yield* svc.decideOwnerRequest(submitted.requestId, {
          decision: "push_branch",
          expectedBindingDigest: ownerItem.preflight!.bindingDigest,
        });
        expect(decided.stale).toBe(false);
        expect(decided.item.status).toBe("published");
        expect(decided.item.result?.ref).toBe("refs/heads/feat/demo-work");
        expect(decided.item.result?.sha).toBe(expectedHead);
        expect(decided.item.result?.ownership).toBe("origin");

        const remoteTip = runGit(fx.remoteDir, ["rev-parse", "refs/heads/feat/demo-work"]);
        expect(remoteTip).toBe(expectedHead);

        const peerAfter = yield* svc.getPeerStatus(fx.peer, submitted.requestId);
        expect(peerAfter.status).toBe("published");
        expect(peerAfter.result?.sha).toBe(expectedHead);
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "captures staged + unstaged tracked changes and opt-in safe untracked files onto a transfer ref without mutating origin worktree or index, while excluding .env and secrets",
    () => {
      const fx = setupRepoFixture("feat/wip-snapshot");
      const headBefore = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);

      NodeFS.writeFileSync(
        NodePath.join(fx.worktreeDir, "app.ts"),
        "export const v = 'staged-A';\n",
      );
      runGit(fx.worktreeDir, ["add", "app.ts"]);
      NodeFS.writeFileSync(
        NodePath.join(fx.worktreeDir, "app.ts"),
        "export const v = 'working-B';\n",
      );
      NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "notes.md"), "safe design notes\n");
      NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, ".env"), "DATABASE_URL=secret\n");
      NodeFS.writeFileSync(
        NodePath.join(fx.worktreeDir, "leaked.txt"),
        "token = ghp_abcdefghijklmnopqrstuvwxyz123456\n",
      );
      const indexBefore = runGit(fx.worktreeDir, ["ls-files", "--stage"]);

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;

        const submitted = yield* svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "snapshot",
          content: "commits_and_wip",
          suggestedUntrackedPaths: ["notes.md", ".env", "leaked.txt"],
          reason: "Need WIP edits to run build",
          clientRequestId: "req-wip-1",
        });

        const inspected = yield* svc.getOwnerRequest(submitted.requestId);
        const pf = inspected.preflight!;
        expect(pf.hasDirtyTracked).toBe(true);
        expect(pf.stagedFiles.map((f) => f.path)).toContain("app.ts");
        expect(pf.unstagedFiles.map((f) => f.path)).toContain("app.ts");
        expect(pf.untrackedCandidates.map((f) => f.path)).toEqual(["notes.md"]);
        expect(pf.ignoredCount).toBeGreaterThanOrEqual(1);
        expect(
          pf.omittedFiles.some((o) => o.path === "leaked.txt" && o.reason === "secret_suspected"),
        ).toBe(true);

        const staleAttempt = yield* svc.decideOwnerRequest(submitted.requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: "0".repeat(64),
          approvedUntrackedPaths: ["notes.md"],
        });
        expect(staleAttempt.stale).toBe(true);
        expect(staleAttempt.item.status).toBe("pending");
        expect(staleAttempt.item.staleCount).toBe(1);

        const approved = yield* svc.decideOwnerRequest(submitted.requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: staleAttempt.item.preflight!.bindingDigest,
          approvedUntrackedPaths: ["notes.md"],
        });
        expect(approved.stale).toBe(false);
        expect(approved.item.status).toBe("published");
        const res = approved.item.result!;
        expect(res.mode).toBe("wip_snapshot");
        expect(res.ref.startsWith("refs/heads/jones-transfer/feat-wip-snapshot-")).toBe(true);
        expect(res.baseCommit).toBe(headBefore);
        expect(res.stagedCommit).not.toBeNull();
        expect(res.workingCommit).toBe(res.sha);
        expect(res.includedUntrackedCount).toBe(1);

        expect(runGit(fx.worktreeDir, ["ls-files", "--stage"])).toBe(indexBefore);
        expect(NodeFS.readFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "utf8")).toBe(
          "export const v = 'working-B';\n",
        );
        expect(() => runGit(fx.worktreeDir, ["cat-file", "-t", res.workingCommit!])).toThrow();

        expect(runGit(fx.remoteDir, ["show", `${res.stagedCommit}:app.ts`])).toBe(
          "export const v = 'staged-A';",
        );
        expect(runGit(fx.remoteDir, ["show", `${res.workingCommit}:app.ts`])).toBe(
          "export const v = 'working-B';",
        );
        expect(runGit(fx.remoteDir, ["show", `${res.workingCommit}:notes.md`])).toBe(
          "safe design notes",
        );
        const remoteFiles = runGit(fx.remoteDir, [
          "ls-tree",
          "-r",
          "--name-only",
          res.workingCommit!,
        ])
          .split("\n")
          .filter(Boolean);
        expect(remoteFiles).not.toContain(".env");
        expect(remoteFiles).not.toContain("leaked.txt");
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "enforces quiescence and takeover fence lifecycle including push guard, holder release, and owner reclaim fast-forward",
    () => {
      const fx = setupRepoFixture("feat/takeover-branch");
      const handoffSha = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json
          ) VALUES (
            'run-active-1', ${fx.threadId}, 1, 'codex', 'running', ${now}, '{}'
          )
        `;

        const submitted = yield* svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "takeover",
          content: "commits",
          reason: "Take over branch on Mac Mini",
          clientRequestId: "req-takeover-1",
        });

        const preflightBusy = yield* svc.getOwnerRequest(submitted.requestId);
        expect(preflightBusy.preflight?.activeConsumers.length).toBe(1);

        const blockedHandover = yield* Effect.result(
          svc.decideOwnerRequest(submitted.requestId, {
            decision: "hand_over",
            expectedBindingDigest: preflightBusy.preflight!.bindingDigest,
          }),
        );
        expect(blockedHandover._tag).toBe("Failure");
        if (blockedHandover._tag === "Failure") {
          expect(blockedHandover.failure.code).toBe("precondition_failed");
        }

        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-active-1'`;
        const preflightIdle = yield* svc.getOwnerRequest(submitted.requestId, { refresh: true });
        expect(preflightIdle.preflight?.activeConsumers.length).toBe(0);

        const handedOver = yield* svc.decideOwnerRequest(submitted.requestId, {
          decision: "hand_over",
          expectedBindingDigest: preflightIdle.preflight!.bindingDigest,
        });
        expect(handedOver.item.status).toBe("published");
        expect(handedOver.item.result?.ownership).toBe("transferred");
        const fenceId = handedOver.item.result!.fenceId!;
        expect(fenceId).toBeTruthy();

        const guardWhileHeld = yield* Effect.result(
          assertBranchNotFenced(Option.some(sql), fx.worktreeDir, "feat/takeover-branch"),
        );
        expect(guardWhileHeld._tag).toBe("Failure");

        const peerClone = NodePath.join(fx.tmpDir, "peer-clone");
        runGit(fx.tmpDir, ["clone", "--branch", "feat/takeover-branch", fx.remoteDir, peerClone]);
        runGit(peerClone, ["config", "user.name", "Mini Agent"]);
        runGit(peerClone, ["config", "user.email", "mini@example.com"]);
        NodeFS.writeFileSync(NodePath.join(peerClone, "app.ts"), "export const v = 3;\n");
        runGit(peerClone, ["add", "app.ts"]);
        runGit(peerClone, ["commit", "-m", "feat: peer commit on handed-over branch"]);
        runGit(peerClone, ["push", "origin", "feat/takeover-branch"]);
        const releaseSha = runGit(peerClone, ["rev-parse", "HEAD"]);
        expect(releaseSha).not.toBe(handoffSha);

        const released = yield* svc.releasePeerTakeover(fx.peer, submitted.requestId, {
          releaseSha,
          expectedGeneration: 1,
        });
        expect(released.state).toBe("release_requested");
        expect(released.releaseSha).toBe(releaseSha);

        const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
          expectedGeneration: released.generation,
          fastForward: true,
        });
        expect(reclaimed.fence.state).toBe("reclaimed");
        expect(reclaimed.fastForwarded).toBe(true);
        expect(reclaimed.localDiverged).toBe(false);
        expect(runGit(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(releaseSha);

        const guardAfterReclaim = yield* Effect.result(
          assertBranchNotFenced(Option.some(sql), fx.worktreeDir, "feat/takeover-branch"),
        );
        expect(guardAfterReclaim._tag).toBe("Success");
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "supports opt-in auto_clean policy on worker peers while blocking unpushed commits with secrets",
    () => {
      const fx = setupRepoFixture("feat/auto-clean-branch");

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;

        const initial = yield* svc.getOwnerPolicy();
        expect(initial.autoPublishEnabled).toBe(false);
        const envUpdated = yield* svc.updateOwnerPolicy({
          kind: "environment",
          autoPublishEnabled: true,
          expectedRevision: initial.settingsRevision,
        });
        expect(envUpdated.autoPublishEnabled).toBe(true);
        const policyUpdated = yield* svc.updateOwnerPolicy({
          kind: "link",
          sessionId: fx.sessionId,
          mode: "auto_clean",
          excludedProjectIds: [],
          expectedRevision: 0,
        });
        expect(policyUpdated.policies.find((p) => p.sessionId === fx.sessionId)?.mode).toBe(
          "auto_clean",
        );

        const autoPublished = yield* svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "snapshot",
          content: "commits",
          reason: "Automated worker fetch",
          clientRequestId: "req-auto-1",
        });
        expect(autoPublished.status).toBe("published");
        expect(autoPublished.result?.branch).toBe("feat/auto-clean-branch");

        NodeFS.writeFileSync(
          NodePath.join(fx.worktreeDir, "config.ts"),
          "export const key = 'AKIAIOSFODNN7EXAMPLE';\n",
        );
        runGit(fx.worktreeDir, ["add", "config.ts"]);
        runGit(fx.worktreeDir, ["commit", "-m", "oops secret"]);

        const escalated = yield* svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "snapshot",
          content: "commits",
          reason: "Push secret commit",
          clientRequestId: "req-auto-secret-2",
        });
        expect(escalated.status).toBe("pending");

        const ownerDetail = yield* svc.getOwnerRequest(escalated.requestId);
        expect(ownerDetail.preflight?.secretWarnings.some((w) => w.rule === "aws_access_key")).toBe(
          true,
        );
      }).pipe(Effect.provide(fx.layer));
    },
  );
});

describe.concurrent("WorktreePublishService takeover reclaim fencing", () => {
  it.effect(
    "rejects a stale-generation reclaim before any Git change, leaving HEAD, refs and the fence untouched",
    () => {
      const branch = "feat/stale-reclaim";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        const { requestId, fenceId, handoffSha, releaseSha, generation } =
          yield* handOverAndRelease(fx, branch);

        const gitBefore = readGitRefState(fx.worktreeDir);
        expect(gitBefore.head).toBe(handoffSha);
        const fenceBefore = yield* readFenceRow(fenceId);
        expect(fenceBefore?.state).toBe("release_requested");
        expect(fenceBefore?.generation).toBe(generation);

        const stale = yield* Effect.result(
          svc.reclaimOwnerTakeover(fenceId, { expectedGeneration: 1, fastForward: true }),
        );
        expect(stale._tag).toBe("Failure");
        if (stale._tag === "Failure") {
          expect(stale.failure.code).toBe("conflict");
        }
        expect(readGitRefState(fx.worktreeDir)).toEqual(gitBefore);
        expect(yield* readFenceRow(fenceId)).toEqual(fenceBefore);

        // The current generation still reclaims and fast-forwards to the recorded release commit.
        const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
          expectedGeneration: generation,
          fastForward: true,
        });
        expect(reclaimed.fence.state).toBe("reclaimed");
        expect(reclaimed.fence.generation).toBe(generation + 1);
        expect(reclaimed.fastForwarded).toBe(true);
        expect(runGit(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(releaseSha);

        // A holder release that arrives after the reservation cannot reopen the fence.
        const lateRelease = yield* Effect.result(
          svc.releasePeerTakeover(fx.peer, requestId, { releaseSha }),
        );
        expect(lateRelease._tag).toBe("Failure");
        if (lateRelease._tag === "Failure") {
          expect(lateRelease.failure.code).toBe("conflict");
        }
        const fenceAfter = yield* readFenceRow(fenceId);
        expect(fenceAfter?.state).toBe("reclaimed");
        expect(fenceAfter?.generation).toBe(generation + 1);
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "serializes a racing holder release and owner reclaim so exactly one wins and a losing reclaim changes no Git state",
    () => {
      const branch = "feat/racing-reclaim";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        const { requestId, fenceId, handoffSha, releaseSha, generation } =
          yield* handOverAndRelease(fx, branch);
        const nextReleaseSha = pushPeerCommit(fx, branch, 4);
        const gitBefore = readGitRefState(fx.worktreeDir);

        const [release, reclaim] = yield* Effect.all(
          [
            Effect.result(
              svc.releasePeerTakeover(fx.peer, requestId, {
                releaseSha: nextReleaseSha,
                expectedGeneration: generation,
              }),
            ),
            Effect.result(
              svc.reclaimOwnerTakeover(fenceId, {
                expectedGeneration: generation,
                fastForward: true,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );

        expect([release._tag, reclaim._tag].filter((tag) => tag === "Success")).toHaveLength(1);
        const fenceAfter = yield* readFenceRow(fenceId);
        expect(fenceAfter?.generation).toBe(generation + 1);
        if (reclaim._tag === "Success") {
          // The fast-forward target is the release recorded at the reserved generation.
          expect(fenceAfter?.state).toBe("reclaimed");
          expect(fenceAfter?.release_sha).toBe(releaseSha);
          expect(runGit(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(releaseSha);
        } else {
          expect(reclaim.failure.code).toBe("conflict");
          expect(fenceAfter?.state).toBe("release_requested");
          expect(fenceAfter?.release_sha).toBe(nextReleaseSha);
          expect(readGitRefState(fx.worktreeDir)).toEqual(gitBefore);
          expect(runGit(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(handoffSha);
        }
      }).pipe(Effect.provide(fx.layer));
    },
  );
});

describe.concurrent("WorktreePublishService takeover restart recovery", () => {
  it.effect(
    "does not report a transferred takeover when a crash left an executing request without a fence",
    () => {
      const branch = "feat/crash-before-fence";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-crash-no-fence");

        // State left by a crash between recording executing intent and writing the fence,
        // with the remote already at the pinned HEAD.
        runGit(fx.worktreeDir, ["push", "origin", branch]);
        expect(remoteBranchSha(fx.remoteDir, branch)).toBe(preflight.headSha);
        yield* sql`
          UPDATE jones_worktree_publish_requests
          SET status = 'executing', decision = 'hand_over', decided_by = 'owner'
          WHERE request_id = ${requestId}
        `;
        expect(yield* countFenceRows()).toBe(0);

        yield* svc.reconcileInterrupted();

        const after = yield* svc.getOwnerRequest(requestId);
        expect(after.status).toBe("failed");
        expect(after.failureCode).toBe("takeover_fence_missing");
        expect(after.result).toBeNull();
        const peerView = yield* svc.getPeerStatus(fx.peer, requestId);
        expect(peerView.status).toBe("failed");
        expect(peerView.result).toBeNull();
        expect(yield* countFenceRows()).toBe(0);
        expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "records executing intent and the preparing fence together, and aborts both when a crash precedes the push",
    () => {
      const branch = "feat/crash-after-claim";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const store = makeWorktreePublishStore(sql);
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-crash-after-claim");
        const stored = (yield* store.findById(requestId))!;

        // The claim is the last durable step before the push; stop there as a crash would.
        const claim = yield* store.claimExecution({
          requestId,
          decision: "hand_over",
          decidedBy: "owner",
          policyRevision: 0,
          approvedUntrackedPaths: [],
          preflight,
          fence: {
            commonDirDigest: "a".repeat(64),
            projectId: fx.projectId,
            projectTitle: "Demo Repo",
            branchRef: `refs/heads/${branch}`,
            branch,
            checkoutId: stored.item.checkoutId,
            holderSessionId: fx.sessionId,
            holderLabel: "Mac Mini",
            residualLocalChanges: false,
          },
        });
        expect(claim.status).toBe("claimed");
        const fence = claim.status === "claimed" ? claim.fence : null;
        expect(fence?.state).toBe("preparing");
        expect((yield* store.findById(requestId))?.item.status).toBe("executing");
        expect(remoteBranchSha(fx.remoteDir, branch)).toBeNull();

        yield* svc.reconcileInterrupted();

        const after = yield* svc.getOwnerRequest(requestId);
        expect(after.status).toBe("failed");
        expect(after.failureCode).toBe("interrupted_during_publish");
        expect(after.result).toBeNull();
        expect((yield* readFenceRow(fence!.fenceId))?.state).toBe("aborted");
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "fails closed without Git side effects when the preparing fence cannot be written",
    () => {
      const branch = "feat/fence-write-fails";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-fence-write-fails");
        yield* sql`
          CREATE TRIGGER test_fail_fence_insert BEFORE INSERT ON jones_worktree_takeover_fences
          BEGIN SELECT RAISE(ABORT, 'injected fence write failure'); END
        `;

        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, {
            decision: "hand_over",
            expectedBindingDigest: preflight.bindingDigest,
          }),
        );
        expect(decided._tag).toBe("Failure");
        if (decided._tag === "Failure") {
          expect(decided.failure.code).toBe("unavailable");
        }

        // Neither the executing intent nor the fence was recorded, and nothing was pushed.
        const after = yield* svc.getOwnerRequest(requestId);
        expect(after.status).toBe("pending");
        expect(after.decision).toBeNull();
        expect(after.result).toBeNull();
        expect(yield* countFenceRows()).toBe(0);
        expect(remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "keeps a takeover executing until the fence is verifiably held, then recovers it as transferred",
    () => {
      const branch = "feat/fence-promotion-fails";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const store = makeWorktreePublishStore(sql);
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-fence-promotion");
        yield* sql`
          CREATE TRIGGER test_fail_fence_hold BEFORE UPDATE ON jones_worktree_takeover_fences
          WHEN NEW.state = 'held'
          BEGIN SELECT RAISE(ABORT, 'injected fence promotion failure'); END
        `;

        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, {
            decision: "hand_over",
            expectedBindingDigest: preflight.bindingDigest,
          }),
        );
        expect(decided._tag).toBe("Failure");
        if (decided._tag === "Failure") {
          expect(decided.failure.code).toBe("unavailable");
        }
        expect(remoteBranchSha(fx.remoteDir, branch)).toBe(preflight.headSha);
        const fence = (yield* store.findFenceByRequestId(requestId))!;
        expect(fence.state).toBe("preparing");
        expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");

        // Recovery cannot promote the fence either, so it reports the failure and publishes nothing.
        const blockedRecovery = yield* Effect.result(svc.reconcileInterrupted());
        expect(blockedRecovery._tag).toBe("Failure");
        if (blockedRecovery._tag === "Failure") {
          expect(blockedRecovery.failure.code).toBe("unavailable");
        }
        const stillExecuting = yield* svc.getOwnerRequest(requestId);
        expect(stillExecuting.status).toBe("executing");
        expect(stillExecuting.result).toBeNull();
        expect((yield* readFenceRow(fence.fenceId))?.state).toBe("preparing");

        yield* sql`DROP TRIGGER test_fail_fence_hold`;
        yield* svc.reconcileInterrupted();

        const recovered = yield* svc.getOwnerRequest(requestId);
        expect(recovered.status).toBe("published");
        expect(recovered.result?.ownership).toBe("transferred");
        expect(recovered.result?.fenceId).toBe(fence.fenceId);
        expect(recovered.result?.fenceGeneration).toBe(1);
        const held = yield* readFenceRow(fence.fenceId);
        expect(held?.state).toBe("held");
        expect(held?.handoff_sha).toBe(preflight.headSha);
      }).pipe(Effect.provide(fx.layer));
    },
  );
});

/** Commits on the origin checkout so that a branch push has new work to send. */
function commitOnCheckout(fx: RepoFixture, value: number): string {
  NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), `export const v = ${value};\n`);
  runGit(fx.worktreeDir, ["add", "app.ts"]);
  runGit(fx.worktreeDir, ["commit", "-m", `feat: local commit ${value}`]);
  return runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);
}

function installRemoteHook(fx: RepoFixture, name: string, script: string): () => void {
  const hookPath = NodePath.join(fx.remoteDir, "hooks", name);
  NodeFS.mkdirSync(NodePath.dirname(hookPath), { recursive: true });
  NodeFS.writeFileSync(hookPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return () => NodeFS.rmSync(hookPath, { force: true });
}

/** The remote refuses every push, so a push fails without changing the remote. */
function rejectRemotePushes(fx: RepoFixture): () => void {
  return installRemoteHook(fx, "pre-receive", "echo 'injected push rejection' >&2\nexit 1");
}

/** The push is accepted, then the remote moves the branch, so post-push verification fails. */
function moveRemoteBranchAfterPush(fx: RepoFixture, branch: string, sha: string): () => void {
  return installRemoteHook(
    fx,
    "post-receive",
    `while read old new ref; do\n  if [ "$ref" = "refs/heads/${branch}" ]; then git update-ref "$ref" ${sha}; fi\ndone`,
  );
}

/** Makes the remote unreadable, as an outage would, until the returned function restores it. */
function takeRemoteOffline(fx: RepoFixture): () => void {
  const offline = `${fx.remoteDir}.offline`;
  NodeFS.renameSync(fx.remoteDir, offline);
  return () => NodeFS.renameSync(offline, fx.remoteDir);
}

/** Makes every takeover-fence lookup fail with a SQL error. */
const breakFenceLookups = Effect.fn("test.breakFenceLookups")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE jones_worktree_takeover_fences RENAME COLUMN branch_ref TO branch_ref_injected_fault
  `;
});

const countActiveFenceRows = Effect.fn("test.countActiveFenceRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ total: number }>`
    SELECT COUNT(*) AS total FROM jones_worktree_takeover_fences
    WHERE state IN ('preparing', 'held', 'release_requested')
  `;
  return Number(row?.total ?? 0);
});

/** Hands the branch over so a held takeover fence protects it, then commits on top locally. */
const holdBranchUnderFence = Effect.fn("test.holdBranchUnderFence")(function* (
  fx: RepoFixture,
  branch: string,
) {
  const svc = yield* WorktreePublish.WorktreePublish;
  const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-fence-holder");
  const handedOver = yield* svc.decideOwnerRequest(requestId, {
    decision: "hand_over",
    expectedBindingDigest: preflight.bindingDigest,
  });
  expect(handedOver.item.result?.ownership).toBe("transferred");
  const handoffSha = remoteBranchSha(fx.remoteDir, branch);
  expect(handoffSha).toBe(preflight.headSha);
  const localSha = commitOnCheckout(fx, 7);
  expect(localSha).not.toBe(handoffSha);
  return { fenceId: handedOver.item.result!.fenceId!, handoffSha };
});

const enableAutoCleanPolicy = Effect.fn("test.enableAutoCleanPolicy")(function* (fx: RepoFixture) {
  const svc = yield* WorktreePublish.WorktreePublish;
  const initial = yield* svc.getOwnerPolicy();
  const current = initial.policies.find((p) => p.sessionId === fx.sessionId);
  yield* svc.updateOwnerPolicy({
    kind: "environment",
    autoPublishEnabled: true,
    expectedRevision: initial.settingsRevision,
  });
  yield* svc.updateOwnerPolicy({
    kind: "link",
    sessionId: fx.sessionId,
    mode: "auto_clean",
    excludedProjectIds: [],
    expectedRevision: current?.revision ?? 0,
  });
});

/** Every path that publishes a branch: an owner handover, an owner-approved push, and a policy push. */
const BRANCH_PUBLISH_MODES = ["hand_over", "owner_push_branch", "auto_clean_push"] as const;
type BranchPublishMode = (typeof BRANCH_PUBLISH_MODES)[number];
// Owner decisions (hand_over, push_branch) share one preflight before branching on the decision,
// so fence-state failures need only one owner decision beside the separate auto-publish path.
const FENCE_FAILURE_MODES = [
  "hand_over",
  "auto_clean_push",
] as const satisfies ReadonlyArray<BranchPublishMode>;

/**
 * Attempts a branch publication in one mode. `injectFault` runs once the request is ready
 * for its decision: after the owner's review, or before submission for a policy push.
 */
const attemptBranchPublish = Effect.fn("test.attemptBranchPublish")(function* (
  fx: RepoFixture,
  mode: BranchPublishMode,
  clientRequestId: string,
  injectFault: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> = Effect.void,
) {
  const svc = yield* WorktreePublish.WorktreePublish;
  if (mode === "auto_clean_push") {
    yield* enableAutoCleanPolicy(fx);
    yield* injectFault;
    const status = yield* svc.submitPeerRequest(fx.peer, {
      threadId: fx.threadId,
      intent: "snapshot",
      content: "commits",
      reason: "Automated worker fetch",
      clientRequestId,
    });
    return { requestId: status.requestId, failure: null, status: status.status };
  }
  const submitted = yield* svc.submitPeerRequest(fx.peer, {
    threadId: fx.threadId,
    intent: mode === "hand_over" ? "takeover" : "snapshot",
    content: "commits",
    reason: "Continue on Mac Mini",
    clientRequestId,
  });
  const reviewed = yield* svc.getOwnerRequest(submitted.requestId);
  expect(reviewed.preflight?.activeConsumers.length).toBe(0);
  yield* injectFault;
  const decided = yield* Effect.result(
    svc.decideOwnerRequest(submitted.requestId, {
      decision: mode === "hand_over" ? "hand_over" : "push_branch",
      expectedBindingDigest: reviewed.preflight!.bindingDigest,
    }),
  );
  const after = yield* svc.getPeerStatus(fx.peer, submitted.requestId);
  return {
    requestId: submitted.requestId,
    failure: decided._tag === "Failure" ? decided.failure : null,
    status: after.status,
  };
});

/** A refused publication leaves the request pending for review and reports the given code. */
function expectRefused(
  attempt: {
    readonly failure: WorktreePublish.WorktreePublishError | null;
    readonly status: string;
  },
  mode: BranchPublishMode,
  code: WorktreePublish.WorktreePublishError["code"],
) {
  expect(attempt.status).toBe("pending");
  if (mode === "auto_clean_push") {
    expect(attempt.failure).toBeNull();
  } else {
    expect(attempt.failure?.code).toBe(code);
  }
}

describe.concurrent("takeover fence push guard", () => {
  it.effect("refuses a push when the fence key cannot be computed, and allows it otherwise", () => {
    const branch = "feat/guard-digest";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      const unfenced = yield* Effect.result(
        assertBranchNotFenced(Option.some(sql), fx.worktreeDir, branch),
      );
      expect(unfenced._tag).toBe("Success");

      testFixture.getStore()!.commonDirDigestUnavailable = true;
      const guarded = yield* Effect.result(
        assertBranchNotFenced(Option.some(sql), fx.worktreeDir, branch),
      );
      expect(guarded._tag).toBe("Failure");
      if (guarded._tag === "Failure") {
        expect(guarded.failure._tag).toBe("GitCommandError");
        expect(guarded.failure.detail).toContain("could not be verified");
      }
      const checked = yield* Effect.result(svc.checkBranchFenced(fx.worktreeDir, branch));
      expect(checked._tag).toBe("Failure");
      if (checked._tag === "Failure") {
        expect(checked.failure.code).toBe("unavailable");
      }
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("refuses a push when the fence lookup fails", () => {
    const branch = "feat/guard-sql";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      yield* breakFenceLookups();
      const guarded = yield* Effect.result(
        assertBranchNotFenced(Option.some(sql), fx.worktreeDir, branch),
      );
      expect(guarded._tag).toBe("Failure");
      if (guarded._tag === "Failure") {
        expect(guarded.failure.detail).toContain("could not be verified");
      }
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("checks the checked-out branch when the caller names none", () => {
    const branch = "feat/guard-unnamed";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      yield* holdBranchUnderFence(fx, branch);
      const guarded = yield* Effect.result(
        assertBranchNotFenced(Option.some(sql), fx.worktreeDir, null),
      );
      expect(guarded._tag).toBe("Failure");
      if (guarded._tag === "Failure") {
        expect(guarded.failure.detail).toContain("handed over");
      }
    }).pipe(Effect.provide(fx.layer));
  });
});

describe.concurrent("WorktreePublishService branch publication fencing", () => {
  it.effect.each(BRANCH_PUBLISH_MODES)(
    "%s: refuses to publish over an existing takeover fence",
    (mode) => {
      const branch = `feat/fenced-${mode}`;
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const { fenceId, handoffSha } = yield* holdBranchUnderFence(fx, branch);

        const attempt = yield* attemptBranchPublish(fx, mode, `req-fenced-${mode}`);

        expectRefused(attempt, mode, "conflict");
        expect(remoteBranchSha(fx.remoteDir, branch)).toBe(handoffSha);
        expect(yield* countActiveFenceRows()).toBe(1);
        expect((yield* readFenceRow(fenceId))?.state).toBe("held");
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect.each(FENCE_FAILURE_MODES)(
    "%s: fails closed when the fence key cannot be computed",
    (mode) => {
      const branch = `feat/digest-${mode}`;
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const attempt = yield* attemptBranchPublish(
          fx,
          mode,
          `req-digest-${mode}`,
          Effect.sync(() => {
            testFixture.getStore()!.commonDirDigestUnavailable = true;
          }),
        );

        expectRefused(attempt, mode, "unavailable");
        expect(remoteBranchSha(fx.remoteDir, branch)).toBeNull();
        expect(yield* countFenceRows()).toBe(0);
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect.each(FENCE_FAILURE_MODES)("%s: fails closed when the fence lookup fails", (mode) => {
    const branch = `feat/sql-${mode}`;
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const attempt = yield* attemptBranchPublish(fx, mode, `req-sql-${mode}`, breakFenceLookups());

      expectRefused(attempt, mode, "unavailable");
      expect(remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      expect(yield* countFenceRows()).toBe(0);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("refuses a branch push claim when a fence appeared after its preflight", () => {
    const branch = "feat/fenced-after-preflight";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
      const { fenceId } = yield* holdBranchUnderFence(fx, branch);
      const fence = (yield* readFenceRow(fenceId))!;
      const submitted = yield* svc.submitPeerRequest(fx.peer, {
        threadId: fx.threadId,
        intent: "snapshot",
        content: "commits",
        reason: "Continue on Mac Mini",
        clientRequestId: "req-fenced-after-preflight",
      });
      const reviewed = yield* svc.getOwnerRequest(submitted.requestId);

      // As if the preflight had run before the handover: it saw no fence.
      const claim = yield* store.claimExecution({
        requestId: submitted.requestId,
        decision: "push_branch",
        decidedBy: "owner",
        policyRevision: 0,
        approvedUntrackedPaths: [],
        preflight: { ...reviewed.preflight!, existingFence: null },
        fence: null,
        fencedBranch: {
          commonDirDigest: String(fence.common_dir_digest),
          branchRef: String(fence.branch_ref),
        },
      });

      expect(claim.status).toBe("fenced");
      expect((yield* store.findById(submitted.requestId))?.item.status).toBe("pending");
    }).pipe(Effect.provide(fx.layer));
  });
});

describe.concurrent("WorktreePublishService failed push cleanup", () => {
  it.effect(
    "aborts the fence and fails the request when a rejected push left the remote unchanged",
    () => {
      const branch = "feat/push-rejected";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-push-rejected");
        rejectRemotePushes(fx);

        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, {
            decision: "hand_over",
            expectedBindingDigest: preflight.bindingDigest,
          }),
        );
        expect(decided._tag).toBe("Failure");
        if (decided._tag === "Failure") {
          expect(decided.failure.code).toBe("git_failed");
        }
        const after = yield* svc.getOwnerRequest(requestId);
        expect(after.status).toBe("failed");
        expect(after.failureCode).toBe("git_command_failed");
        expect((yield* store.findFenceByRequestId(requestId))?.state).toBe("aborted");
        expect(remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect(
    "keeps the request executing with its fence when the fence abort cannot be written",
    () => {
      const branch = "feat/fence-abort-fails";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const store = makeWorktreePublishStore(sql);
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-fence-abort-fails");
        rejectRemotePushes(fx);
        yield* sql`
        CREATE TRIGGER test_fail_fence_abort BEFORE UPDATE ON jones_worktree_takeover_fences
        WHEN NEW.state = 'aborted'
        BEGIN SELECT RAISE(ABORT, 'injected fence abort failure'); END
      `;

        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, {
            decision: "hand_over",
            expectedBindingDigest: preflight.bindingDigest,
          }),
        );
        expect(decided._tag).toBe("Failure");
        // Neither write applied, so restart recovery still sees an executing takeover with its fence.
        const stranded = yield* svc.getOwnerRequest(requestId);
        expect(stranded.status).toBe("executing");
        expect(stranded.failureCode).toBeNull();
        const fence = (yield* store.findFenceByRequestId(requestId))!;
        expect(fence.state).toBe("preparing");
        expect(remoteBranchSha(fx.remoteDir, branch)).toBeNull();
        if (decided._tag === "Failure") {
          expect(decided.failure.code).toBe("unavailable");
        }

        yield* sql`DROP TRIGGER test_fail_fence_abort`;
        yield* svc.reconcileInterrupted();

        const recovered = yield* svc.getOwnerRequest(requestId);
        expect(recovered.status).toBe("failed");
        expect(recovered.failureCode).toBe("interrupted_during_publish");
        expect((yield* readFenceRow(fence.fenceId))?.state).toBe("aborted");
        expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("keeps the fence preparing when the failed request cannot be finalized", () => {
    const branch = "feat/finalize-fails";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      const store = makeWorktreePublishStore(sql);
      const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-finalize-fails");
      rejectRemotePushes(fx);
      yield* sql`
        CREATE TRIGGER test_fail_request_finalize BEFORE UPDATE ON jones_worktree_publish_requests
        WHEN NEW.status = 'failed'
        BEGIN SELECT RAISE(ABORT, 'injected request finalization failure'); END
      `;

      const decided = yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "hand_over",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect(decided._tag).toBe("Failure");
      // The fence abort rolled back with the failed finalization.
      const stranded = yield* svc.getOwnerRequest(requestId);
      expect(stranded.status).toBe("executing");
      const fence = (yield* store.findFenceByRequestId(requestId))!;
      expect(fence.state).toBe("preparing");
      if (decided._tag === "Failure") {
        expect(decided.failure.code).toBe("unavailable");
      }

      yield* sql`DROP TRIGGER test_fail_request_finalize`;
      yield* svc.reconcileInterrupted();

      const recovered = yield* svc.getOwnerRequest(requestId);
      expect(recovered.status).toBe("failed");
      expect(recovered.failureCode).toBe("interrupted_during_publish");
      expect((yield* readFenceRow(fence.fenceId))?.state).toBe("aborted");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("settles a push whose outcome was unknown without waiting for a restart", () => {
    const branch = "feat/unknown-outcome";
    const fx = setupRepoFixture(branch);
    const mainSha = runGit(fx.remoteDir, ["rev-parse", "refs/heads/main"]);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const localSha = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);
      const removeHook = moveRemoteBranchAfterPush(fx, branch, mainSha);
      const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-unknown-outcome");
      expect(attempt.failure?.code).toBe("git_failed");
      expect(attempt.status).toBe("executing");

      removeHook();
      runGit(fx.worktreeDir, ["push", "origin", `${localSha}:refs/heads/${branch}`]);
      yield* TestClock.adjust("5 minutes");
      // The test clock stands still here, so only a settled request ends the wait.
      const settled = yield* svc.getPeerStatus(fx.peer, attempt.requestId, 25_000);
      expect(settled.status).toBe("published");
      expect(settled.result?.sha).toBe(localSha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect(
    "preserves a takeover whose post-push verification failed until recovery can read the remote",
    () => {
      const branch = "feat/verification-fails";
      const fx = setupRepoFixture(branch);
      const mainSha = runGit(fx.remoteDir, ["rev-parse", "refs/heads/main"]);

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        const store = makeWorktreePublishStore(sql);
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-verification-fails");
        const removeHook = moveRemoteBranchAfterPush(fx, branch, mainSha);

        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, {
            decision: "hand_over",
            expectedBindingDigest: preflight.bindingDigest,
          }),
        );
        expect(decided._tag).toBe("Failure");
        if (decided._tag === "Failure") {
          expect(decided.failure.code).toBe("git_failed");
        }
        // The push was sent, so its outcome is unknown: no failure, and the fence stays.
        const uncertain = yield* svc.getOwnerRequest(requestId);
        expect(uncertain.status).toBe("executing");
        expect(uncertain.failureCode).toBeNull();
        expect(uncertain.result).toBeNull();
        const fence = (yield* store.findFenceByRequestId(requestId))!;
        expect(fence.state).toBe("preparing");
        expect(remoteBranchSha(fx.remoteDir, branch)).toBe(mainSha);
        expect(
          yield* Effect.result(assertBranchNotFenced(Option.some(sql), fx.worktreeDir, branch)),
        ).toMatchObject({ _tag: "Failure" });

        // Recovery that cannot read the remote leaves the evidence in place.
        removeHook();
        const restoreRemote = takeRemoteOffline(fx);
        const offlineRecovery = yield* Effect.result(svc.reconcileInterrupted());
        expect(offlineRecovery._tag).toBe("Failure");
        if (offlineRecovery._tag === "Failure") {
          expect(offlineRecovery.failure.code).toBe("unavailable");
        }
        expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
        expect((yield* readFenceRow(fence.fenceId))?.state).toBe("preparing");
        restoreRemote();

        // The remote settles at the pinned commit; recovery then completes the transfer.
        runGit(fx.worktreeDir, ["push", "origin", `${preflight.headSha}:refs/heads/${branch}`]);
        yield* svc.reconcileInterrupted();

        const recovered = yield* svc.getOwnerRequest(requestId);
        expect(recovered.status).toBe("published");
        expect(recovered.result?.ownership).toBe("transferred");
        expect(recovered.result?.fenceId).toBe(fence.fenceId);
        const held = yield* readFenceRow(fence.fenceId);
        expect(held?.state).toBe("held");
        expect(held?.handoff_sha).toBe(preflight.headSha);
      }).pipe(Effect.provide(fx.layer));
    },
  );
});
