// oxlint-disable effecttsgo/node-builtin-import -- Synthetic filesystem and Git repository for a no-write assertion.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, vi } from "vite-plus/test";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as Config from "../../config.ts";
import {
  type McpCapability,
  McpInvocationContext,
  type McpInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { runMigrations as runJonesMigrations } from "../persistence/JonesMigrations.ts";
import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";
import { handlersLayer, toolkit } from "./tools.ts";
import * as Fetch from "./WorkspaceFetch.ts";
import * as Inspection from "./WorkspaceInspection.ts";

const projectId = ProjectId.make("fixture-project");
const foreignProjectId = ProjectId.make("foreign-project");
const rootId = ThreadId.make("root");
const sharedId = ThreadId.make("shared");
const childId = ThreadId.make("subagent");
const deepId = ThreadId.make("thread:delegated-task:".padEnd(700, "a"));
const detachedId = ThreadId.make("detached");
const missingId = ThreadId.make("missing");
const crossId = ThreadId.make("cross");
const sideId = ThreadId.make("side");
const peerId = AuthSessionId.make("paired-generation-1");
const environmentId = EnvironmentId.make("source-host");
const date = "2026-01-01T00:00:00.000Z";

const caller: McpInvocationScope = {
  environmentId,
  client: undefined,
  thread: {
    threadId: rootId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "caller",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "fixture",
};
const peerCaller: McpInvocationScope = {
  ...caller,
  thread: undefined,
  client: { sessionId: peerId, linked: true, label: "Fixture VPS", access: "read-only" },
};

function snapshots(root: string) {
  const result: Record<string, unknown> = {};
  function walk(path: string, relative: string) {
    const metadata = NodeFS.lstatSync(path, { bigint: true });
    const identity = [metadata.mode, metadata.size, metadata.mtimeNs, metadata.ctimeNs].map(String);
    if (metadata.isSymbolicLink()) result[relative] = [...identity, NodeFS.readlinkSync(path)];
    else if (metadata.isDirectory()) {
      result[relative] = identity;
      for (const child of NodeFS.readdirSync(path))
        walk(NodePath.join(path, child), relative + "/" + child);
    } else {
      result[relative] = [
        ...identity,
        NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex"),
      ];
    }
  }
  walk(root, "");
  return result;
}

function createRepo(scratch: string) {
  const root = NodePath.join(scratch, "repo");
  const home = NodePath.join(scratch, "home");
  NodeFS.mkdirSync(root);
  NodeFS.mkdirSync(home);
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", root, ...args], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(root, path), content);
  const childPath = NodePath.join(scratch, "child");
  const detached = NodePath.join(scratch, "detached");
  git("init", "--initial-branch=main");
  write("notes.txt", "base\n");
  write("release.txt", "first\n");
  write(".env.production", "initial-secret\n");
  write(".env.example", "safe-example\n");
  write("tracked-cache.txt", "tracked-ignore\n");
  write("tracked-global.txt", "tracked-global-ignore\n");
  write(".gitignore", "tracked-cache.txt\nignored.txt\n");
  git("add", ".");
  git("commit", "-m", "fixture base");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", ".");
  git("update-ref", "refs/remotes/origin/main", base);
  git("branch", "--set-upstream-to=origin/main");
  write("release.txt", "released\n");
  write(".env.production", "committed-secret\n");
  git("add", ".");
  git("commit", "-m", "sensitive message mentioning .env.production");
  const commit = git("rev-parse", "HEAD");
  write(".netrc", "only-secret\n");
  git("add", ".netrc");
  git("commit", "-m", "private-only");
  const secretOnlyCommit = git("rev-parse", "HEAD");
  git("worktree", "add", "-b", "child", childPath, base);
  git("worktree", "add", "--detach", detached, base);
  git("worktree", "add", "--detach", NodePath.join(scratch, "unowned"), base);

  write("notes.txt", "staged\n");
  write(".env.production", "staged-secret\n");
  git("add", "notes.txt", ".env.production");
  write("notes.txt", "working-1\nworking-2\n");
  write(".env.production", "working-secret\n");
  write("tracked-cache.txt", "ignored tracked text\n");
  write("tracked-global.txt", "global ignored tracked text\n");
  write("ignored.txt", "ignored untracked text\n");
  write("global.txt", "global ignored untracked text\n");
  write("untracked.txt", "eligible untracked\n");
  write("private.key", "untracked-secret\n");
  write("binary.dat", "binary\0payload");
  NodeFS.writeFileSync(NodePath.join(scratch, "outside.txt"), "outside-secret");
  NodeFS.symlinkSync(NodePath.join(scratch, "outside.txt"), NodePath.join(root, "outside-link"));
  NodeFS.symlinkSync(scratch, NodePath.join(root, "outside-dir"));
  NodeFS.writeFileSync(
    NodePath.join(home, ".gitconfig"),
    "[include]\n\tpath = ~/.gitconfig-included\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(home, ".gitconfig-included"),
    "[core]\n\texcludesFile = ~/ignored-files\n",
  );
  NodeFS.writeFileSync(NodePath.join(home, "ignored-files"), "global.txt\ntracked-global.txt\n");

  return { root, home, childPath, detached, base, commit, secretOnlyCommit };
}

const baseLayer = Layer.mergeAll(
  Config.layerTest("/unused", { prefix: "workspace-inspection-state-" }),
  NodeSqliteClient.layer({ filename: ":memory:" }),
).pipe(Layer.provide(NodeServices.layer));

const testLayer = Inspection.layer.pipe(Layer.provideMerge(baseLayer));

it.effect(
  "enforces the current inbound grant, attributable checkout scope and a shared disclosure policy",
  () =>
    Effect.gen(function* () {
      const scratch = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-workspaceinspection-")),
          ),
        ),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true })),
      );
      const fixture = yield* Effect.sync(() => createRepo(scratch));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("HOME", fixture.home);
          vi.stubEnv("XDG_CONFIG_HOME", "");
        }),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Inspection.WorkspaceInspection;
      yield* runMigrations();
      yield* runJonesMigrations();
      yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Fixture', ${fixture.root}, '[]', ${date}, ${date})`;
      const seedThread = (
        id: ThreadId,
        worktreePath: string | null,
        parentThreadId: ThreadId | null,
        project = projectId,
        relationshipToParent = parentThreadId === null ? null : "subagent",
        origin?: AuthSessionId,
      ) =>
        sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json)
        VALUES (${id}, ${project}, 'Fixture', 'codex', 'full-access', 'default', ${date}, ${date},
          ${JSON.stringify({
            worktreePath,
            lineage: { parentThreadId, relationshipToParent, rootThreadId: rootId },
            ...(origin === undefined ? {} : { linkOrigin: { sessionId: origin } }),
          })})`;
      yield* seedThread(rootId, null, null);
      yield* seedThread(childId, fixture.childPath, rootId);
      yield* seedThread(deepId, fixture.childPath, childId);
      yield* seedThread(sharedId, null, rootId);
      yield* seedThread(detachedId, fixture.detached, rootId);
      yield* seedThread(missingId, NodePath.join(scratch, "missing"), rootId);
      yield* seedThread(crossId, null, rootId, foreignProjectId);
      yield* seedThread(sideId, null, rootId, projectId, "conversation");
      const peerThreadId = ThreadId.make("peer-thread");
      yield* seedThread(peerThreadId, null, null, projectId, null, peerId);
      const issueSession = (id: AuthSessionId) => sql`INSERT INTO auth_sessions
      (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
      VALUES (${id}, 'mcp-client', '[]', 'bearer-access-token', 'Fixture VPS', 'bot', ${date},
        '2099-01-01T00:00:00.000Z')`;
      yield* issueSession(peerId);
      const grants = makePeerLinkSourceReadGrants(sql);
      yield* grants.record(peerId);
      expect(yield* grants.list()).toMatchObject([
        { sessionId: peerId, enabled: false, revision: 0, updatedAt: null },
      ]);
      expect(
        yield* service.status(peerCaller, { threadId: rootId }).pipe(Effect.flip),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* service
          .status(
            { ...caller, thread: { ...caller.thread!, threadId: peerThreadId } },
            { threadId: rootId },
          )
          .pipe(Effect.flip),
      ).toMatchObject({ code: "capability_denied" });

      expect(
        yield* grants.set({
          sessionId: peerId,
          enabled: true,
          expectedRevision: 0,
          excludedProjectIds: [],
        }),
      ).toMatchObject({ enabled: true, revision: 1 });
      const before = snapshots(fixture.root);
      const childBefore = snapshots(fixture.childPath);
      const actual = yield* service.status(peerCaller, { threadId: rootId });
      expect(actual).toMatchObject({
        state: "available",
        checkouts: [
          {
            branch: "main",
            ahead: 2,
            behind: 0,
            staged: 1,
            unstaged: 1,
            threadIds: [rootId, sharedId],
          },
          { status: "detached", threadIds: [detachedId] },
          { branch: "child", threadIds: [childId, deepId] },
        ],
        excluded: [
          { threadId: crossId, reason: "cross_project" },
          { threadId: missingId, reason: "missing_worktree" },
        ],
        unattributedWorktreeCount: 1,
      });
      expect(actual.checkouts[0]).toMatchObject({
        omissions: expect.arrayContaining([
          { reason: "protected_path", count: expect.any(Number) },
          { reason: "ignored", count: expect.any(Number) },
        ]),
      });
      expect(yield* service.status(caller, { threadId: missingId })).toMatchObject({
        state: "unavailable",
        checkouts: [],
        excluded: [{ threadId: missingId, reason: "missing_worktree" }],
      });
      const target = { threadId: rootId, checkoutId: actual.checkouts[0]!.checkoutId };
      const result = yield* service.diff(peerCaller, {
        ...target,
        mode: "all",
        log: true,
        limit: 20,
      });
      expect(result.base).toBe(fixture.base);
      expect(result.patches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "release.txt",
            mode: "committed",
            patch: expect.stringContaining("+released"),
          }),
          expect.objectContaining({
            path: "notes.txt",
            mode: "staged",
            patch: expect.stringContaining("+staged"),
          }),
          expect.objectContaining({
            path: "notes.txt",
            mode: "unstaged",
            patch: expect.stringContaining("+working-2"),
          }),
          expect.objectContaining({
            path: "untracked.txt",
            mode: "untracked",
            patch: expect.stringContaining("+eligible untracked"),
          }),
        ]),
      );
      expect(result.commits).toEqual([{ id: fixture.commit, paths: ["release.txt"] }]);
      expect(result.commits.map((item) => item.id)).not.toContain(fixture.secretOnlyCommit);
      const firstDiff = yield* service.diff(peerCaller, {
        ...target,
        mode: "all",
        log: true,
        limit: 1,
      });
      expect(firstDiff).toMatchObject({
        patches: [{ path: "release.txt" }],
        nextOffset: 1,
        nextLogOffset: 1,
      });
      expect(
        yield* service.diff(peerCaller, {
          ...target,
          mode: "all",
          log: true,
          limit: 1,
          offset: 1,
          logOffset: 1,
        }),
      ).toMatchObject({
        patches: [{ path: "notes.txt", mode: "staged" }],
        commits: [{ id: fixture.commit }],
      });
      const serialized = JSON.stringify(result);
      for (const hidden of [
        "committed-secret",
        "working-secret",
        "staged-secret",
        "untracked-secret",
        "outside-secret",
        ".env.production",
        ".netrc",
        "private.key",
        "tracked-global.txt",
        "tracked-cache.txt",
        "binary.dat",
      ])
        expect(serialized).not.toContain(hidden);
      expect(result.omissions).toContainEqual({ reason: "binary", count: 1 });

      const list = yield* service.read(peerCaller, { ...target, path: "" });
      expect(list).toMatchObject({
        kind: "directory",
        entries: expect.arrayContaining([
          { name: ".env.example", kind: "file" },
          { name: "outside-dir", kind: "symlink" },
        ]),
      });
      expect(JSON.stringify(list)).not.toMatch(
        /(?:global\.txt|ignored\.txt|private\.key|\.env\.production)/,
      );
      const first = yield* service.read(peerCaller, { ...target, path: "notes.txt", limit: 1 });
      expect(first).toMatchObject({ kind: "file", lines: ["working-1"], nextOffset: 1 });
      expect(
        yield* service.read(peerCaller, { ...target, path: "notes.txt", offset: 1, limit: 1 }),
      ).toMatchObject({ kind: "file", lines: ["working-2"] });
      expect(yield* service.read(peerCaller, { ...target, path: "outside-link" })).toMatchObject({
        kind: "symlink",
      });
      for (const path of [
        "../outside.txt",
        "outside-dir/outside.txt",
        ".git/config",
        ".env.production",
        "private.key",
        "global.txt",
        "tracked-cache.txt",
        "binary.dat",
      ]) {
        expect(yield* service.read(peerCaller, { ...target, path })).toMatchObject({
          kind: "omitted",
          redactedCount: 1,
        });
      }
      expect(snapshots(fixture.root)).toEqual(before);
      expect(snapshots(fixture.childPath)).toEqual(childBefore);

      expect(
        yield* grants.set({
          sessionId: peerId,
          enabled: true,
          expectedRevision: 1,
          excludedProjectIds: [projectId],
        }),
      ).toMatchObject({ revision: 2 });
      expect(
        yield* service
          .read(peerCaller, { ...target, path: "notes.txt", offset: 1 })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "capability_denied" });
      expect(yield* service.read(caller, { ...target, path: "notes.txt" })).toMatchObject({
        kind: "file",
      });
      expect(
        yield* grants.set({
          sessionId: peerId,
          enabled: true,
          expectedRevision: 1,
          excludedProjectIds: [],
        }),
      ).toBe("conflict");
      const replacement = AuthSessionId.make("paired-generation-2");
      yield* issueSession(replacement);
      yield* grants.record(replacement);
      expect(yield* grants.get(replacement)).toMatchObject({ enabled: false });
      yield* sql`UPDATE auth_sessions SET revoked_at = ${date} WHERE session_id = ${peerId}`;
      expect(yield* grants.get(peerId)).toBeNull();
      expect(
        yield* grants.set({
          sessionId: peerId,
          enabled: true,
          expectedRevision: 2,
          excludedProjectIds: [],
        }),
      ).toBeNull();
    }).pipe(Effect.provide(testLayer)),
);

const linkedId = EnvironmentId.make("linked-host");
const checkoutId = "a".repeat(64);
const outsideClient: McpInvocationScope = {
  ...caller,
  thread: undefined,
  client: { sessionId: "outside", label: "Fixture client", access: "read-only" },
};

it.effect.each([
  ["t3_work_status", { threadId: sharedId }],
  ["t3_work_diff", { threadId: sharedId, checkoutId, mode: "all" }],
  ["t3_work_read", { threadId: sharedId, checkoutId, path: "" }],
] as const)("%s runs on the linked environment it names, never here instead", ([name, input]) => {
  const sent: unknown[] = [];
  // Stands in for the linked environment's MCP transport.
  const layerPeerClient = Layer.succeed(
    PeerMcpClient.PeerMcpClient,
    PeerMcpClient.PeerMcpClient.of({
      call: (request) => {
        sent.push({
          environmentId: request.environmentId,
          tool: request.tool,
          arguments: request.arguments,
        });
        return Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "answered there" }),
        );
      },
    }),
  );
  const services = Layer.mergeAll(
    Inspection.layer,
    McpToolAccessTestkit.liveThreadsLayer,
    Layer.succeed(
      Fetch.WorkspaceFetch,
      Fetch.WorkspaceFetch.of({ fetch: () => Effect.die("Inspection never copies a checkout.") }),
    ),
  ).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({ name: "workspace-inspection-forwarding" }),
    ),
  );
  return Effect.gen(function* () {
    const tools = yield* toolkit;
    const call = (scope: McpInvocationScope, target?: EnvironmentId) =>
      tools
        .handle(name, { ...input, ...(target === undefined ? {} : { environmentId: target }) })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
          Effect.provideService(McpInvocationContext, scope),
        );
    const once = [{ environmentId: linkedId, tool: name, arguments: input }];
    expect(yield* call(caller, linkedId)).toMatchObject({ message: "answered there" });
    expect(sent).toEqual(once);

    // This environment's link must not serve callers that hold no such access of their own.
    for (const refused of [
      outsideClient,
      peerCaller,
      { ...caller, linkedEnvironments: false },
      { ...caller, capabilities: new Set<McpCapability>() },
    ])
      expect(yield* call(refused, linkedId)).toMatchObject({ code: "capability_denied" });
    // No target, or this environment's own ID, stays here, where the thread does not exist.
    expect(yield* call(caller)).toMatchObject({ code: "thread_not_found" });
    expect(yield* call(caller, environmentId)).toMatchObject({ code: "thread_not_found" });
    expect(sent).toEqual(once);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(handlersLayer).pipe(
        Layer.provide(PeerForwarding.layer.pipe(Layer.provide(layerPeerClient))),
        Layer.provideMerge(services),
      ),
    ),
  );
});
