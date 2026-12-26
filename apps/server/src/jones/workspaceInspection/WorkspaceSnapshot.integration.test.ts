/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases written with service mocks before this rule;
   migrate them to Story or real in-memory layers before adding cases. */
/* oxlint-disable effecttsgo/node-builtin-import -- synthetic source and destination Git repositories. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_WORKSPACE_BUNDLE_BYTES,
  WORKSPACE_FETCH_VERSION,
  WORKSPACE_SNAPSHOT_ROUTE,
} from "@t3tools/contracts/jones/workspaceInspection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vite-plus/test";

import * as Auth from "../../auth/EnvironmentAuth.ts";
import * as Config from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Links from "../../peer/PeerLinks.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as Settings from "../../serverSettings.ts";
import { runMigrations as runJonesMigrations } from "../persistence/JonesMigrations.ts";
import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";
import { makeBoundedGit } from "./git.ts";
import { diff, read } from "./inspect.ts";
import { applySnapshot } from "./snapshotApply.ts";
import { bundleDigest, exportSnapshot } from "./snapshotExport.ts";
import { decodeSnapshot, routeLayer } from "./snapshotHttp.ts";
import * as Fetch from "./WorkspaceFetch.ts";
import * as Inspection from "./WorkspaceInspection.ts";

const peerId = AuthSessionId.make("synthetic-link");
const threadId = ThreadId.make("synthetic-source-thread");
const childId = ThreadId.make("synthetic-child-thread");
const projectId = ProjectId.make("synthetic-source-project");
const targetProject = ProjectId.make("synthetic-target-project");
const sourceId = EnvironmentId.make("synthetic-source");
const targetId = EnvironmentId.make("synthetic-target");
const origin = "https://fixture.invalid";
const token = "synthetic-test-bearer";
const date = "2026-01-01T00:00:00.000Z";
const renewedLinkEnd = DateTime.makeUnsafe("2026-02-20T00:00:00.000Z");

const runGit = (cwd: string, args: ReadonlyArray<string>, input?: string) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).trim();

const git = (cwd: string, ...args: string[]) => runGit(cwd, args);

const scratchDirectory = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-snapshot-test-"))),
  ),
  (scratch) => Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
);

function createFixture(scratch: string) {
  const source = NodePath.join(scratch, "source");
  const target = NodePath.join(scratch, "target");
  const child = NodePath.join(scratch, "child");
  const write = (path: string, contents: string | Buffer) =>
    NodeFS.writeFileSync(NodePath.join(source, path), contents);
  NodeFS.mkdirSync(source);
  git(source, "init", "--initial-branch=main");
  write("story.txt", "base\n");
  write("delete.txt", "delete me\n");
  write("tracked.key", "shared-secret-placeholder\n");
  write("tracked-ignore.txt", "shared-ignored-placeholder\n");
  write(".gitignore", "ignored.txt\ntracked-ignore.txt\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "shared base");
  const base = git(source, "rev-parse", "HEAD");
  git(scratch, "clone", "--no-hardlinks", source, target);
  git(target, "remote", "set-url", "origin", "git@github.com:fixture/transfer.git");
  git(source, "remote", "add", "origin", "https://github.com/fixture/transfer");
  git(source, "update-ref", "refs/remotes/origin/main", base);
  git(source, "worktree", "add", "-b", "descendant", child, base);
  write("committed.txt", "unpushed\n");
  git(source, "add", "committed.txt");
  git(source, "commit", "-m", "permitted unpushed commit");
  const head = git(source, "rev-parse", "HEAD");
  write("story.txt", "staged\n");
  write("tracked.key", "staged-secret-placeholder\n");
  git(source, "add", "story.txt", "tracked.key");
  git(source, "rm", "delete.txt");
  write("story.txt", "unstaged\n");
  write("delete.txt", "untracked replacement\n");
  write("binary.dat", Buffer.from([0, 255, 42]));
  write(".env", "working-secret-placeholder\n");
  write("local.key", "another-secret-placeholder\n");
  write("ignored.txt", "ignored-placeholder\n");
  write("tracked-ignore.txt", "ignored-tracked-change\n");
  const excludes = NodePath.join(scratch, "git-excludes");
  NodeFS.writeFileSync(excludes, "global-ignore.txt\n");
  git(source, "config", "core.excludesFile", excludes);
  write("global-ignore.txt", "explicit-exclude\n");
  NodeFS.symlinkSync("story.txt", NodePath.join(source, "within-link"));
  NodeFS.symlinkSync(NodePath.join(scratch, "outside.txt"), NodePath.join(source, "outside-link"));
  NodeFS.writeFileSync(NodePath.join(scratch, "outside.txt"), "outside-placeholder");
  write(
    "pointer.dat",
    "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) + "\nsize 10\n",
  );
  git(source, "update-index", "--add", "--cacheinfo", "160000," + base + ",module");
  return { source, target, child, base, head, write };
}

function evidence(root: string) {
  const fields = new Map<string, unknown>();
  function walk(path: string, relative: string) {
    const stat = NodeFS.lstatSync(path, { bigint: true });
    const identity = [stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
    if (stat.isDirectory()) {
      fields.set(relative, identity);
      for (const entry of NodeFS.readdirSync(path))
        walk(NodePath.join(path, entry), relative + "/" + entry);
    } else {
      const contents = stat.isSymbolicLink()
        ? NodeFS.readlinkSync(path)
        : NodeFS.readFileSync(path);
      fields.set(relative, [
        ...identity,
        NodeCrypto.createHash("sha256").update(contents).digest("hex"),
      ]);
    }
  }
  walk(root, "");
  return fields;
}

const gitForTest = () => makeBoundedGit(Infinity, new AbortController().signal, 15_000);
const readFile = (root: string, path: string) =>
  NodeFS.readFileSync(NodePath.join(root, path), "utf8");
const baseLayer = Layer.mergeAll(
  Config.layerTest("/unused", { prefix: "workspace-fetch-state-" }),
  NodeSqliteClient.layer({ filename: ":memory:" }),
).pipe(Layer.provide(NodeServices.layer));
const layer = Inspection.layer.pipe(
  Layer.provideMerge(baseLayer),
  Layer.provideMerge(NodeServices.layer),
);

const readCheckout = (root: string) => ({
  root,
  head: git(root, "rev-parse", "HEAD"),
  branch: git(root, "branch", "--show-current"),
  detached: false,
  checkoutId: "file-view-fixture",
  threadIds: [threadId],
});

it.effect("lists top-level file names in a checkout with a large index", () =>
  Effect.gen(function* () {
    const root = yield* scratchDirectory;
    git(root, "init", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(root, "zz-last.txt"), "last\n");
    git(root, "add", "zz-last.txt");
    git(root, "commit", "-m", "base");
    const blob = git(root, "rev-parse", "HEAD:zz-last.txt");
    runGit(
      root,
      ["update-index", "--index-info"],
      Array.from({ length: 20_001 }, (_, i) => `100644 ${blob}\taa/${i}.txt\n`).join(""),
    );
    NodeFS.mkdirSync(NodePath.join(root, "aa"));
    const checkout = readCheckout(root);
    const result = yield* Effect.promise(() =>
      read(gitForTest(), checkout, { threadId, checkoutId: checkout.checkoutId, path: "" }, []),
    );
    expect(result).toMatchObject({
      kind: "directory",
      entries: [
        { name: "aa", kind: "directory" },
        { name: "zz-last.txt", kind: "file" },
      ],
      nextOffset: null,
    });
  }),
);

it.effect("shows only branch changes when comparing to its configured upstream", () =>
  Effect.gen(function* () {
    const root = yield* scratchDirectory;
    git(root, "init", "--initial-branch=main");
    git(root, "commit", "--allow-empty", "-m", "base");
    git(root, "checkout", "-b", "topic");
    git(root, "branch", "--set-upstream-to=main");
    NodeFS.writeFileSync(NodePath.join(root, "topic.txt"), "topic\n");
    git(root, "add", "topic.txt");
    git(root, "commit", "-m", "topic work");
    git(root, "checkout", "main");
    NodeFS.writeFileSync(NodePath.join(root, "base-only.txt"), "upstream\n");
    git(root, "add", "base-only.txt");
    git(root, "commit", "-m", "upstream work");
    const base = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "topic");
    const checkout = readCheckout(root);
    const input = { threadId, checkoutId: checkout.checkoutId, mode: "committed" } as const;
    const implicit = yield* Effect.promise(() => diff(gitForTest(), checkout, input, []));
    expect(implicit.base).toBe(base);
    expect(implicit.patches.map((patch) => patch.path)).toEqual(["topic.txt"]);
    const explicit = yield* Effect.promise(() =>
      diff(gitForTest(), checkout, { ...input, base }, []),
    );
    expect(explicit.patches.map((patch) => patch.path)).toEqual(["base-only.txt", "topic.txt"]);
  }),
);

it.effect(
  "checks the inbound grant on the HTTP route and pulls a faithful local copy through the MCP service",
  () =>
    Effect.gen(function* () {
      const scratch = yield* scratchDirectory;
      const fixture = createFixture(scratch);
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* runJonesMigrations();
      for (const [id, root] of [
        [projectId, fixture.source],
        [targetProject, fixture.target],
      ]) {
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${id}, 'Fixture', ${root}, '[]', ${date}, ${date})`;
      }
      for (const [id, child] of [
        [threadId, false],
        [childId, true],
      ] as const) {
        const payload = {
          worktreePath: child ? fixture.child : null,
          lineage: {
            parentThreadId: child ? threadId : null,
            relationshipToParent: child ? "subagent" : null,
            rootThreadId: threadId,
          },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, ${projectId}, 'Fixture', 'codex', 'full-access', 'default', ${date}, ${date}, ${JSON.stringify(payload)})`;
      }
      yield* sql`INSERT INTO auth_sessions
      (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
      VALUES (${peerId}, 'mcp-client', '[]', 'bearer-access-token', 'Fixture', 'bot', ${date}, '2099-01-01T00:00:00Z')`;
      const grants = makePeerLinkSourceReadGrants(sql);
      yield* grants.record(peerId);
      const updateGrant = (expectedRevision: number, excludedProjectIds: ProjectId[]) =>
        grants.set({ sessionId: peerId, expectedRevision, enabled: true, excludedProjectIds });
      const inspection = yield* Inspection.WorkspaceInspection;
      const settings = Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          worktreesDirectory: NodePath.join(scratch, "worktrees"),
        }),
      });
      const env = Layer.mock(Environment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(sourceId),
      });
      const auth = Layer.mock(Auth.EnvironmentAuth)({
        authenticateMcpClient: (request) => {
          const bearer = request.headers.authorization;
          if (bearer !== "Bearer " + token && bearer !== "Bearer ordinary")
            return Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
          return Effect.succeed({
            sessionId: peerId,
            label: "Fixture",
            access: "read-only",
            peerLink: bearer !== "Bearer ordinary",
            linkExpiresAt: renewedLinkEnd,
          });
        },
      });
      const routes = routeLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            settings,
            env,
            auth,
            HttpServer.layerServices,
            Layer.succeed(Inspection.WorkspaceInspection, inspection),
          ),
        ),
      );
      const web = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        ({ dispose }) => Effect.promise(dispose),
      );
      const request = (bearer: string, input: object = { threadId }) =>
        Effect.promise(() =>
          web.handler(
            new Request(origin + WORKSPACE_SNAPSHOT_ROUTE, {
              method: "POST",
              headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
              body: JSON.stringify(input),
            }),
          ),
        );
      expect((yield* request("unknown")).status).toBe(401);
      expect((yield* request("ordinary")).status).toBe(403);
      expect((yield* request(token)).status).toBe(403);
      yield* updateGrant(0, [projectId]);
      expect(
        yield* Effect.promise(() =>
          web.handler(
            new Request(origin + WORKSPACE_SNAPSHOT_ROUTE, {
              method: "POST",
              headers: { origin, authorization: "Bearer " + token },
            }),
          ),
        ),
      ).toMatchObject({ status: 403 });
      expect((yield* request(token)).status).toBe(403);
      yield* updateGrant(1, []);

      const before = evidence(fixture.source);
      const childBefore = evidence(fixture.child);
      const peerScope: McpInvocationScope = {
        environmentId: sourceId,
        capabilities: new Set(),
        issuedAt: 0,
        requestNamespace: "fixture",
        thread: undefined,
        client: { sessionId: peerId, label: "Fixture", access: "read-only", linked: true },
      };
      const status = yield* inspection.status(peerScope, { threadId });
      const checkoutId = status.checkouts.find((checkout) =>
        checkout.threadIds.includes(childId),
      )!.checkoutId;
      const childResponse = yield* request(token, {
        threadId,
        checkoutId,
        worktreePath: fixture.child,
        includeWorkingTree: false,
      });
      expect(childResponse.status).toBe(200);
      const childPackage = decodeSnapshot(
        Buffer.from(yield* Effect.promise(() => childResponse.arrayBuffer())),
      );
      expect(childPackage.manifest).toMatchObject({
        snapshotHead: fixture.base,
        stagedRestored: 0,
        workingTreeRestored: 0,
      });
      expect(
        (yield* request(token, { threadId, checkoutId, worktreePath: fixture.target })).status,
      ).toBe(422);

      const linkEnds: Array<{ generation: string; expiresAt: DateTime.Utc }> = [];
      const link = Layer.mock(Links.PeerLinks)({
        enabled: Effect.succeed(true),
        recordExpiry: (_environmentId, generation, expiresAt) =>
          Effect.sync(() => void linkEnds.push({ generation, expiresAt })),
        currentGeneration: () => Effect.succeedSome("generation"),
        resolve: () =>
          Effect.succeed({
            url: origin,
            generation: "generation",
            token,
            capabilities: {
              repositoryIdentity: true,
              workspaceFetchVersion: WORKSPACE_FETCH_VERSION,
            },
          } as Links.ResolvedPeerLink),
      });
      const local = Fetch.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            link,
            settings,
            FetchHttpClient.layer.pipe(
              Layer.provide(
                Layer.succeed(FetchHttpClient.Fetch, (input, init) =>
                  web.handler(new Request(input, init)),
                ),
              ),
            ),
          ),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const fetch = yield* Fetch.WorkspaceFetch;
        const scope = { ...peerScope, environmentId: targetId, client: undefined };
        const input = {
          sourceEnvironmentId: sourceId,
          threadId,
          projectId: targetProject,
          branch: "fetch/fixture",
        };
        const refused = yield* fetch
          .fetch(
            scope,
            input,
            Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: "Mode changed." }),
            ),
          )
          .pipe(Effect.flip);
        expect(refused.code).toBe("capability_denied");
        expect(NodeFS.existsSync(NodePath.join(scratch, "worktrees"))).toBe(false);
        return yield* fetch.fetch(scope, input, Effect.void);
      }).pipe(Effect.provide(local));

      // Both downloads used the link, so both keep the end the source answered with.
      expect(linkEnds).toEqual(
        Array.from({ length: 2 }, () => ({ generation: "generation", expiresAt: renewedLinkEnd })),
      );
      expect(result).toMatchObject({
        localCopy: true,
        baseCommit: fixture.base,
        snapshotHead: fixture.head,
        branch: "fetch/fixture",
        stagedRestored: 2,
        workingTreeRestored: 4,
      });
      const copy = result.worktreePath;
      expect(git(copy, "rev-parse", "HEAD")).toBe(fixture.head);
      expect(git(copy, "show", ":story.txt")).toBe("staged");
      expect(readFile(copy, "story.txt")).toBe("unstaged\n");
      expect(git(copy, "status", "--short")).toContain("MM story.txt");
      expect(git(copy, "status", "--short")).toContain("D  delete.txt");
      expect(readFile(copy, "delete.txt")).toBe("untracked replacement\n");
      expect(readFile(copy, "committed.txt")).toBe("unpushed\n");
      expect(NodeFS.readFileSync(NodePath.join(copy, "binary.dat"))).toEqual(
        Buffer.from([0, 255, 42]),
      );
      expect(NodeFS.readlinkSync(NodePath.join(copy, "within-link"))).toBe("story.txt");
      for (const name of [
        ".env",
        "local.key",
        "tracked.key",
        "ignored.txt",
        "tracked-ignore.txt",
        "global-ignore.txt",
        "module",
        "pointer.dat",
        "outside-link",
      ])
        expect(NodeFS.existsSync(NodePath.join(copy, name))).toBe(false);
      expect(result.omissions).toEqual(
        expect.arrayContaining([
          { path: null, reason: "protected_path" },
          { path: "ignored.txt", reason: "ignored" },
          { path: "tracked-ignore.txt", reason: "ignored" },
          { path: "global-ignore.txt", reason: "ignored" },
          { path: "outside-link", reason: "unsafe_type" },
          { path: "module", reason: "submodule" },
          { path: "pointer.dat", reason: "lfs_pointer" },
        ]),
      );
      expect(evidence(fixture.source)).toEqual(before);
      expect(evidence(fixture.child)).toEqual(childBefore);
    }).pipe(Effect.provide(layer)),
);

const checkout = (fixture: ReturnType<typeof createFixture>) => ({
  root: fixture.source,
  head: git(fixture.source, "rev-parse", "HEAD"),
  branch: "main",
  detached: false,
  checkoutId: "fixture",
  threadIds: [threadId],
});

it.effect(
  "verifies corrupt packs and missing bases before creating a worktree, and rolls back a late branch failure",
  () =>
    Effect.gen(function* () {
      const scratch = yield* scratchDirectory;
      const fixture = createFixture(scratch);
      const packed = yield* Effect.promise(() =>
        exportSnapshot(gitForTest(), checkout(fixture), [], true),
      );
      const parent = NodePath.join(scratch, "copies");
      const corrupt = Buffer.from(packed.bundle);
      corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
      const attempt = (branch: string, snapshot = packed) =>
        // oxlint-disable-next-line effecttsgo/effect-try-without-catch -- the test asserts only that applying fails; the failure value is unused.
        Effect.tryPromise(() =>
          applySnapshot(gitForTest(), fixture.target, parent, branch, snapshot, []),
        ).pipe(Effect.flip);
      yield* attempt("corrupt", {
        bundle: corrupt,
        manifest: { ...packed.manifest, bundleSha256: bundleDigest(corrupt) },
      });
      yield* attempt("missing-base", {
        ...packed,
        manifest: { ...packed.manifest, baseCommit: "f".repeat(40) },
      });
      expect(NodeFS.existsSync(parent)).toBe(false);
      git(fixture.target, "branch", "occupied");
      yield* attempt("occupied/path");
      expect(NodeFS.readdirSync(parent)).toEqual([]);
      expect(git(fixture.target, "worktree", "list", "--porcelain")).not.toContain(parent);
      expect(git(fixture.target, "branch", "--list", "occupied*")).toBe("occupied");
    }),
);

it.effect(
  "refuses historical protected content and caps the pack while reporting an oversized standalone file",
  () =>
    Effect.gen(function* () {
      const scratch = yield* scratchDirectory;
      const fixture = createFixture(scratch);
      const pack = () => exportSnapshot(gitForTest(), checkout(fixture), [], true);
      const large = NodePath.join(fixture.source, "large.dat");
      NodeFS.closeSync(NodeFS.openSync(large, "wx"));
      NodeFS.truncateSync(large, MAX_WORKSPACE_BUNDLE_BYTES + 1);
      const packed = yield* Effect.promise(pack);
      expect(packed.manifest.omissions).toContainEqual({ path: "large.dat", reason: "size_limit" });
      fixture.write("random-a.dat", NodeCrypto.randomBytes(26 * 1024 * 1024));
      fixture.write("random-b.dat", NodeCrypto.randomBytes(26 * 1024 * 1024));
      yield* Effect.promise(async () => expect(pack()).rejects.toThrow("50 MiB"));
      fixture.write(".netrc", "committed-secret-placeholder");
      git(fixture.source, "add", ".netrc");
      git(fixture.source, "commit", "--only", ".netrc", "-m", "private fixture");
      git(fixture.source, "rm", ".netrc");
      git(fixture.source, "commit", "--only", ".netrc", "-m", "remove private fixture");
      yield* Effect.promise(async () => expect(pack()).rejects.toThrow("protected_path"));
    }),
);
