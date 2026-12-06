// @effect-diagnostics nodeBuiltinImport:off -- Test fixture manages temporary Git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { assertBranchNotFenced } from "./takeoverGuard.ts";
import * as WorktreePublish from "./WorktreePublishService.ts";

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

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function setupRepoFixture(branchName = "feat/demo-work") {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-wt-publish-test-"));
  cleanups.push(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }));

  const remoteDir = NodePath.join(tmpDir, "remote.git");
  const repoDir = NodePath.join(tmpDir, "repo");
  const worktreeDir = NodePath.join(tmpDir, "wt-task");
  const stateDir = NodePath.join(tmpDir, "state");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const dbPath = NodePath.join(stateDir, "statev2.sqlite");

  runGit(tmpDir, ["init", "--bare", remoteDir]);
  runGit(tmpDir, ["init", "-b", "main", repoDir]);
  runGit(repoDir, ["config", "user.name", "Test Owner"]);
  runGit(repoDir, ["config", "user.email", "owner@example.com"]);
  runGit(repoDir, ["remote", "add", "origin", remoteDir]);

  NodeFS.writeFileSync(NodePath.join(repoDir, ".gitignore"), ".env\n*.ignored\n");
  NodeFS.writeFileSync(NodePath.join(repoDir, "app.ts"), "export const v = 1;\n");
  runGit(repoDir, ["add", ".gitignore", "app.ts"]);
  runGit(repoDir, ["commit", "-m", "initial commit"]);
  runGit(repoDir, ["push", "-u", "origin", "main"]);

  runGit(repoDir, ["worktree", "add", "-b", branchName, worktreeDir, "main"]);
  NodeFS.writeFileSync(NodePath.join(worktreeDir, "app.ts"), "export const v = 2;\n");
  runGit(worktreeDir, ["add", "app.ts"]);
  runGit(worktreeDir, ["commit", "-m", "feat: bump v to 2"]);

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

describe("WorktreePublishService", () => {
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
