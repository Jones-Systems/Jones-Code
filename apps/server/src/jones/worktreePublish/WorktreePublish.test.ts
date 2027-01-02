/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Test fixture manages temporary Git repositories and worktrees.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeAll, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WORKTREE_PUBLISH_PEER_BASE } from "@t3tools/contracts/jones/worktreePublish";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import { aroundEach, describe, expect, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { liveThreadShell, liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { layerEnvironmentAuth } from "../../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Client from "./WorktreePublishClient.ts";
import { routeLayer } from "./http.ts";
import { handlersLayer, toolkit } from "./mcp.ts";
import {
  pushUrlFingerprint,
  removeLogins,
  sanitizeRemoteDisplay,
  sanitizeTransferBranchSlug,
} from "./secretScan.ts";
import { assertBranchNotFenced } from "./takeoverGuard.ts";
import * as WorktreePublish from "./WorktreePublishService.ts";
import { makeWorktreePublishStore } from "./WorktreePublishStore.ts";
import * as WorktreePublishRegistration from "./registration.ts";

// Fault seam: the common-directory digest that keys takeover fences reports "unknown" (null)
// when Git cannot resolve it, as it does under a timeout. `beforePush` runs between the last
// inspection and the push. Everything else is the real module.
const testFixture = new NodeAsyncHooks.AsyncLocalStorage<{
  commonDirDigestUnavailable: boolean;
  beforePush?: () => void;
  cleanups: Array<() => unknown>;
}>();

// On Linux, libuv forks the whole Vitest worker (hundreds of MiB RSS) on every `execFile("git")`,
// stalling the event loop while the kernel copies page tables. Route async `execFile` calls through
// a tiny long-lived helper process that runs real `node:child_process.execFile`.
interface ExecFileHelper {
  readonly execFile: typeof NodeChildProcess.execFile;
  readonly close: () => void;
}
const execFileProxy = vi.hoisted(() => ({
  helper: undefined as ExecFileHelper | undefined,
  realSpawn: undefined as typeof NodeChildProcess.spawn | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  execFileProxy.realSpawn = actual.spawn;
  const execFile = ((...args: Parameters<typeof actual.execFile>) => {
    if (execFileProxy.helper !== undefined) {
      return execFileProxy.helper.execFile(...args);
    }
    return actual.execFile(...args);
  }) as typeof actual.execFile;
  const { promisify } = await import("node:util");
  Object.defineProperty(execFile, promisify.custom, {
    value: (...args: unknown[]) =>
      new Promise<{ stdout: string | Buffer; stderr: string | Buffer }>((resolve, reject) => {
        (execFile as (...callArgs: unknown[]) => unknown)(
          ...args,
          (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
            if (error !== null) reject(error);
            else resolve({ stdout, stderr });
          },
        );
      }),
  });
  return {
    ...actual,
    execFile,
  };
});

const LINUX_EXEC_FILE_HELPER_SCRIPT = `
const cp = require("node:child_process");
const inflight = new Map();
function killAllAndExit() {
  for (const { controller, child } of inflight.values()) {
    try { controller.abort(); } catch {}
    try { child.kill("SIGKILL"); } catch {}
  }
  inflight.clear();
  process.exit(0);
}
process.on("disconnect", killAllAndExit);
process.on("SIGTERM", killAllAndExit);
process.on("message", (msg) => {
  if (!msg) return;
  if (msg.type === "shutdown") {
    killAllAndExit();
    return;
  }
  if (msg.type === "abort") {
    const entry = inflight.get(msg.id);
    if (entry) entry.controller.abort();
    return;
  }
  const controller = new AbortController();
  const opts = {
    cwd: msg.cwd,
    env: msg.env,
    encoding: "buffer",
    timeout: msg.timeout,
    killSignal: msg.killSignal,
    maxBuffer: msg.maxBuffer,
    signal: controller.signal,
  };
  const child = cp.execFile(msg.file, msg.args, opts, (error, stdout, stderr) => {
    inflight.delete(msg.id);
    const serializedError = error
      ? {
          message: error.message,
          name: error.name,
          code: error.code,
          errno: error.errno,
          syscall: error.syscall,
          path: error.path,
          killed: error.killed,
          signal: error.signal,
          cmd: error.cmd,
        }
      : null;
    try {
      process.send({
        id: msg.id,
        error: serializedError,
        stdout: stdout ?? Buffer.alloc(0),
        stderr: stderr ?? Buffer.alloc(0),
      });
    } catch {
      // Parent disconnected during teardown.
    }
  });
  inflight.set(msg.id, { controller, child });
  if (msg.stdin !== undefined) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(Buffer.from(msg.stdin));
  }
});
`;

function createSingleLinuxExecFileHelper(): ExecFileHelper | undefined {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Linux-only fork page-table offload for test subprocesses.
  if (process.platform !== "linux" || execFileProxy.realSpawn === undefined) return undefined;
  const helper = execFileProxy.realSpawn(process.execPath, ["-e", LINUX_EXEC_FILE_HELPER_SCRIPT], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced",
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: undefined,
      WATCH_REPORT_DEPENDENCIES: undefined,
    },
  });
  helper.unref();
  type PendingCall = {
    readonly encoding: BufferEncoding | "buffer" | null | undefined;
    readonly rawOutput: boolean;
    readonly callback: (
      error: Error | null,
      stdout: string | Buffer,
      stderr: string | Buffer,
    ) => void;
    readonly cleanup: () => void;
  };
  const pending = new Map<number, PendingCall>();
  let nextId = 1;
  let closed = false;

  const emptyOut = (rawOutput: boolean): string | Buffer => (rawOutput ? Buffer.alloc(0) : "");
  const syncRef = () => {
    if (pending.size > 0 && !closed) helper.ref();
    else helper.unref();
  };

  const onParentExit = () => {
    if (helper.exitCode === null && helper.signalCode === null) {
      try {
        if (helper.connected) helper.disconnect();
      } catch {
        // Ignore disconnect error during exit.
      }
      try {
        helper.kill("SIGTERM");
      } catch {
        // Helper already exited.
      }
    }
  };
  process.once("exit", onParentExit);

  const failAll = (reason: string) => {
    closed = true;
    process.off("exit", onParentExit);
    const error = new Error(reason);
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanup();
      entry.callback(error, emptyOut(entry.rawOutput), emptyOut(entry.rawOutput));
    }
    syncRef();
  };

  const safeSend = (payload: Record<string, unknown>) => {
    if (closed || !helper.connected) return false;
    try {
      return helper.send(payload, (err) => {
        if (err && !closed) {
          failAll(`Linux execFile test helper IPC send failed: ${String(err)}`);
        }
      });
    } catch (cause) {
      if (!closed) {
        failAll(`Linux execFile test helper IPC send threw: ${String(cause)}`);
      }
      return false;
    }
  };

  helper.on(
    "message",
    (message: {
      readonly id: number;
      readonly error: Record<string, unknown> | null;
      readonly stdout: Uint8Array;
      readonly stderr: Uint8Array;
    }) => {
      const entry = pending.get(message.id);
      if (entry === undefined) return;
      pending.delete(message.id);
      entry.cleanup();
      syncRef();
      const stdoutBuf = Buffer.from(message.stdout);
      const stderrBuf = Buffer.from(message.stderr);
      const textEncoding: BufferEncoding =
        typeof entry.encoding === "string" && entry.encoding !== "buffer" ? entry.encoding : "utf8";
      const stdout = entry.rawOutput ? stdoutBuf : stdoutBuf.toString(textEncoding);
      const stderr = entry.rawOutput ? stderrBuf : stderrBuf.toString(textEncoding);
      if (message.error !== null) {
        const reconstructed = Object.assign(
          new Error(String(message.error.message ?? "execFile failed")),
          message.error,
          { stdout, stderr },
        );
        entry.callback(reconstructed, stdout, stderr);
        return;
      }
      entry.callback(null, stdout, stderr);
    },
  );
  helper.once("exit", (code, signal) => {
    failAll(`Linux execFile test helper exited unexpectedly (${String(code)}, ${String(signal)})`);
  });
  helper.on("error", (cause) => {
    failAll(`Linux execFile test helper failed: ${String(cause)}`);
  });

  const makeAbortError = () =>
    Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
      code: "ABORT_ERR",
    });

  const execFile = ((
    file: string,
    argsOrOptions?:
      | readonly string[]
      | NodeChildProcess.ExecFileOptions
      | ((...a: unknown[]) => void),
    optionsOrCallback?: NodeChildProcess.ExecFileOptions | ((...a: unknown[]) => void),
    maybeCallback?: (...a: unknown[]) => void,
  ) => {
    let args: readonly string[] = [];
    let options: NodeChildProcess.ExecFileOptions = {};
    let callback:
      | ((error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void)
      | undefined;

    if (Array.isArray(argsOrOptions)) {
      args = argsOrOptions;
      if (typeof optionsOrCallback === "function") {
        callback = optionsOrCallback as typeof callback;
      } else {
        options = (optionsOrCallback ?? {}) as NodeChildProcess.ExecFileOptions;
        callback = maybeCallback as typeof callback;
      }
    } else if (typeof argsOrOptions === "function") {
      callback = argsOrOptions as typeof callback;
    } else {
      options = (argsOrOptions ?? {}) as NodeChildProcess.ExecFileOptions;
      callback = optionsOrCallback as typeof callback;
    }

    const done = callback ?? (() => {});
    const encoding = options.encoding as BufferEncoding | "buffer" | null | undefined;
    const rawOutput = encoding === "buffer" || encoding === null;
    const stdin = new NodeStream.PassThrough();
    const child = Object.assign(new NodeEvents.EventEmitter(), { stdin });
    const signal = options.signal;
    if (signal?.aborted) {
      queueMicrotask(() => {
        done(makeAbortError(), emptyOut(rawOutput), emptyOut(rawOutput));
      });
      return child;
    }

    const id = nextId++;
    let dispatched = false;
    const settleLocal = (error: Error) => {
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      entry.cleanup();
      syncRef();
      entry.callback(error, emptyOut(entry.rawOutput), emptyOut(entry.rawOutput));
    };
    const onAbort = () => {
      if (!dispatched) {
        settleLocal(makeAbortError());
        return;
      }
      if (!closed && helper.connected) {
        safeSend({ type: "abort", id });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, {
      encoding,
      rawOutput,
      callback: done,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    });
    syncRef();

    const rawEnv = options.env ?? process.env;
    const cleanEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawEnv)) {
      if (value !== undefined) cleanEnv[key] = value;
    }
    const cwd =
      options.cwd instanceof URL
        ? NodeURL.fileURLToPath(options.cwd)
        : options.cwd !== undefined
          ? String(options.cwd)
          : process.cwd();

    const dispatch = (stdinBytes: Buffer | undefined) => {
      if (!pending.has(id)) return;
      if (signal?.aborted) {
        settleLocal(makeAbortError());
        return;
      }
      if (closed || !helper.connected) {
        settleLocal(new Error("Linux execFile test helper is not connected"));
        return;
      }
      dispatched = true;
      safeSend({
        id,
        file,
        args: [...args],
        cwd,
        env: cleanEnv,
        timeout: options.timeout,
        killSignal: options.killSignal,
        maxBuffer: options.maxBuffer,
        stdin: stdinBytes,
      });
    };

    const chunks: Buffer[] = [];
    let stdinTouched = false;
    stdin.on("data", (chunk: Buffer) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    const origWrite = stdin.write.bind(stdin);
    const origEnd = stdin.end.bind(stdin);
    stdin.write = ((...writeArgs: Parameters<typeof stdin.write>) => {
      stdinTouched = true;
      return origWrite(...writeArgs);
    }) as typeof stdin.write;
    stdin.end = ((...endArgs: Parameters<typeof stdin.end>) => {
      stdinTouched = true;
      return origEnd(...endArgs);
    }) as typeof stdin.end;
    stdin.once("finish", () => {
      if (stdinTouched) dispatch(Buffer.concat(chunks));
    });
    // Callers that feed stdin write/end child.stdin synchronously right after execFile().
    queueMicrotask(() => {
      if (!stdinTouched) dispatch(undefined);
    });

    return child;
  }) as unknown as typeof NodeChildProcess.execFile;

  return {
    execFile,
    close: () => {
      if (closed) return;
      closed = true;
      process.off("exit", onParentExit);
      helper.unref();
      if (helper.connected) {
        try {
          helper.send({ type: "shutdown" }, () => {
            try {
              if (helper.connected) helper.disconnect();
            } catch {
              // Already disconnected.
            }
          });
        } catch {
          try {
            helper.disconnect();
          } catch {
            // Already disconnected.
          }
        }
      } else if (helper.exitCode === null && helper.signalCode === null) {
        try {
          helper.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
    },
  };
}

function createLinuxExecFileHelper(poolSize = 4): ExecFileHelper | undefined {
  const workers: ExecFileHelper[] = [];
  for (let i = 0; i < poolSize; i++) {
    const worker = createSingleLinuxExecFileHelper();
    if (worker === undefined) {
      for (const started of workers) started.close();
      return undefined;
    }
    workers.push(worker);
  }
  let cursor = 0;
  return {
    execFile: ((...args: Parameters<typeof NodeChildProcess.execFile>) => {
      const worker = workers[cursor++ % workers.length]!;
      return worker.execFile(...args);
    }) as typeof NodeChildProcess.execFile,
    close: () => {
      for (const worker of workers) worker.close();
    },
  };
}

vi.mock("./publishGit.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./publishGit.ts")>();
  return {
    ...actual,
    computeCommonDirDigest: (root: string) =>
      testFixture.getStore()?.commonDirDigestUnavailable
        ? Promise.resolve(null)
        : actual.computeCommonDirDigest(root),
    pushCleanBranch: (input: Parameters<typeof actual.pushCleanBranch>[0]) => {
      testFixture.getStore()?.beforePush?.();
      return actual.pushCleanBranch(input);
    },
    pushWipSnapshot: (input: Parameters<typeof actual.pushWipSnapshot>[0]) => {
      testFixture.getStore()?.beforePush?.();
      return actual.pushWipSnapshot(input);
    },
  };
});

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const GIT_ENV_BASE = {
  LC_ALL: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
} as const;

function runGit(cwd: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      ...GIT_ENV_BASE,
    },
    encoding: "utf8",
  }).trim();
}

class TestGitError extends Schema.TaggedError<TestGitError>()("TestGitError", {
  message: Schema.String,
}) {}

const runGitAsync = (cwd: string, args: readonly string[]): Effect.Effect<string, TestGitError> =>
  Effect.tryPromise({
    try: async () => {
      const { stdout } = await execFileAsync("git", args, {
        cwd,
        env: {
          ...process.env,
          ...GIT_ENV_BASE,
        },
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      return stdout.trim();
    },
    catch: (cause) =>
      new TestGitError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });

const TEMPLATE_BRANCH = "template-work";
const escapeGitConfig = (value: string) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
const remoteOriginUrlPattern =
  /(\[remote "origin"\](?:\r?\n(?!\[)[^\r\n]*)*?\r?\n[ \t]*url[ \t]*=[ \t]*)[^\r\n]*/;
const remoteOriginPushUrlPattern =
  /(\[remote "origin"\](?:\r?\n(?!\[)[^\r\n]*)*?\r?\n[ \t]*pushurl[ \t]*=[ \t]*)[^\r\n]*/;
const remoteOriginSectionHeaderPattern = /(\[remote "origin"\][ \t]*\r?\n)/;

function rewriteOriginUrl(configPath: string, remoteUrl: string): void {
  const config = NodeFS.readFileSync(configPath, "utf8");
  if (!remoteOriginUrlPattern.test(config)) {
    throw new Error(`Expected [remote "origin"] url in ${configPath}`);
  }
  NodeFS.writeFileSync(
    configPath,
    config.replace(
      remoteOriginUrlPattern,
      (_match, prefix: string) => `${prefix}"${escapeGitConfig(remoteUrl)}"`,
    ),
  );
}

function setOriginPushUrl(configPath: string, pushUrl: string): void {
  const config = NodeFS.readFileSync(configPath, "utf8");
  const escaped = `"${escapeGitConfig(pushUrl)}"`;
  if (remoteOriginPushUrlPattern.test(config)) {
    NodeFS.writeFileSync(
      configPath,
      config.replace(remoteOriginPushUrlPattern, (_match, prefix: string) => `${prefix}${escaped}`),
    );
    return;
  }
  if (!remoteOriginSectionHeaderPattern.test(config)) {
    throw new Error(`Expected [remote "origin"] section in ${configPath}`);
  }
  NodeFS.writeFileSync(
    configPath,
    config.replace(
      remoteOriginSectionHeaderPattern,
      (_match, header: string) => `${header}\tpushurl = ${escaped}\n`,
    ),
  );
}

aroundEach(async (runTest) => {
  const scope = {
    commonDirDigestUnavailable: false,
    cleanups: [] as Array<() => unknown>,
  };
  try {
    await testFixture.run(scope, runTest);
  } finally {
    for (const cleanup of scope.cleanups.reverse()) await cleanup();
  }
});

let template: {
  root: string;
  mainHead: string;
  taskHead: string;
  emptyBare: string;
  remote: string;
  repo: string;
  worktree: string;
  peerClone: string;
};
beforeAll(() =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        execFileProxy.helper = createLinuxExecFileHelper();
        return execFileProxy.helper;
      }),
      (helper) =>
        Effect.sync(() => {
          if (execFileProxy.helper === helper) execFileProxy.helper = undefined;
          helper?.close();
        }),
    );
    const root = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-wt-publish-template-")),
      ),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const emptyBare = NodePath.join(root, "empty-bare.git");
    const remote = NodePath.join(root, "remote.git");
    const repo = NodePath.join(root, "repo");
    const worktree = NodePath.join(root, "wt-task");
    const peerClone = NodePath.join(root, "peer-clone");
    runGit(root, ["init", "--bare", emptyBare]);
    runGit(root, ["init", "--bare", remote]);
    runGit(root, ["init", "-b", "main", repo]);
    runGit(repo, ["config", "user.name", "Test Owner"]);
    runGit(repo, ["config", "user.email", "owner@example.com"]);
    runGit(repo, ["remote", "add", "origin", remote]);

    NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), ".env\n*.ignored\n");
    NodeFS.writeFileSync(NodePath.join(repo, "app.ts"), "export const v = 1;\n");
    runGit(repo, ["add", ".gitignore", "app.ts"]);
    runGit(repo, ["commit", "-m", "initial commit"]);
    const mainHead = runGit(repo, ["rev-parse", "HEAD"]);
    runGit(repo, ["push", "-u", "origin", "main"]);

    // Pre-bake the linked task worktree with the unpublished commit so each test copies
    // the linked checkout and rewrites only its pointer files in pure Node FS.
    runGit(repo, ["worktree", "add", "-b", TEMPLATE_BRANCH, worktree, "main"]);
    NodeFS.writeFileSync(NodePath.join(worktree, "app.ts"), "export const v = 2;\n");
    runGit(worktree, ["add", "app.ts"]);
    runGit(worktree, ["commit", "-m", "feat: bump v to 2"]);
    const taskHead = runGit(worktree, ["rev-parse", "HEAD"]);
    // Drop template-only reflogs so the temporary template branch name never leaks.
    NodeFS.rmSync(NodePath.join(repo, ".git", "logs"), { recursive: true, force: true });
    NodeFS.rmSync(NodePath.join(repo, ".git", "worktrees", "wt-task", "logs"), {
      recursive: true,
      force: true,
    });

    // Pre-bake a peer clone configured as Mini Agent for pushPeerCommit.
    runGit(root, ["clone", "-q", remote, peerClone]);
    runGit(peerClone, ["config", "user.name", "Mini Agent"]);
    runGit(peerClone, ["config", "user.email", "mini@example.com"]);

    // Warm the process-level in-memory SQLite migration template once before concurrent fan-out.
    yield* Effect.void.pipe(Effect.provide(Sqlite.layerMemory));

    template = { root, mainHead, taskHead, emptyBare, remote, repo, worktree, peerClone };
  }),
);

function setupRepoFixture(branchName = "feat/demo-work") {
  const scope = testFixture.getStore()!;
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-wt-publish-test-"));
  scope.cleanups.push(() => NodeFSP.rm(tmpDir, { recursive: true, force: true }));

  const remoteDir = NodePath.join(tmpDir, "remote.git");
  const repoDir = NodePath.join(tmpDir, "repo");
  const worktreeDir = NodePath.join(tmpDir, "wt-task");
  const stateDir = NodePath.join(tmpDir, "state");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.cpSync(template.remote, remoteDir, { recursive: true });
  NodeFS.cpSync(template.repo, repoDir, { recursive: true });
  NodeFS.cpSync(template.worktree, worktreeDir, { recursive: true });
  rewriteOriginUrl(NodePath.join(repoDir, ".git", "config"), remoteDir);
  const worktreeAdminDir = NodePath.join(repoDir, ".git", "worktrees", "wt-task");
  NodeFS.writeFileSync(NodePath.join(worktreeDir, ".git"), `gitdir: ${worktreeAdminDir}\n`);
  NodeFS.writeFileSync(
    NodePath.join(worktreeAdminDir, "gitdir"),
    `${NodePath.join(worktreeDir, ".git")}\n`,
  );
  NodeFS.writeFileSync(NodePath.join(worktreeAdminDir, "HEAD"), `ref: refs/heads/${branchName}\n`);
  NodeFS.rmSync(NodePath.join(repoDir, ".git", "refs", "heads", TEMPLATE_BRANCH), { force: true });
  const branchRefPath = NodePath.join(repoDir, ".git", "refs", "heads", ...branchName.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(branchRefPath), { recursive: true });
  NodeFS.writeFileSync(branchRefPath, `${template.taskHead}\n`);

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
  const sqliteLayer = Sqlite.layerMemory;
  const serviceLayer = WorktreePublish.layer.pipe(
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(configLayer),
  );
  const layer = serviceLayer;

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
const readGitRefState = Effect.fn("test.readGitRefState")(function* (cwd: string) {
  const [head, refs] = yield* Effect.all(
    [
      runGitAsync(cwd, ["rev-parse", "HEAD"]),
      runGitAsync(cwd, ["for-each-ref", "--format=%(refname) %(objectname)"]),
    ],
    { concurrency: "unbounded" },
  );
  return { head, refs };
});

const remoteBranchSha = Effect.fn("test.remoteBranchSha")(function* (
  remoteDir: string,
  branch: string,
) {
  return yield* runGitAsync(remoteDir, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]).pipe(Effect.orElseSucceed(() => null));
});

/** Commit on a separate clone of the remote and push it, as the takeover holder would. */
const pushPeerCommit = Effect.fn("test.pushPeerCommit")(function* (
  fx: RepoFixture,
  branch: string,
  value: number,
) {
  const peerClone = NodePath.join(fx.tmpDir, `peer-clone-${value}`);
  yield* Effect.promise(() => NodeFSP.cp(template.peerClone, peerClone, { recursive: true }));
  rewriteOriginUrl(NodePath.join(peerClone, ".git", "config"), fx.remoteDir);
  yield* runGitAsync(peerClone, ["fetch", "-q", "origin", branch]);
  yield* runGitAsync(peerClone, ["checkout", "-q", "-B", branch, "FETCH_HEAD"]);
  yield* Effect.promise(() =>
    NodeFSP.writeFile(NodePath.join(peerClone, "app.ts"), `export const v = ${value};\n`),
  );
  yield* runGitAsync(peerClone, ["commit", "-q", "-am", `feat: peer commit ${value}`]);
  yield* runGitAsync(peerClone, ["push", "-q", "origin", branch]);
  return yield* runGitAsync(peerClone, ["rev-parse", "HEAD"]);
});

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
  const handoffSha = yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"]);
  const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-takeover-release");
  const handedOver = yield* svc.decideOwnerRequest(requestId, {
    decision: "hand_over",
    expectedBindingDigest: preflight.bindingDigest,
  });
  expect(handedOver.item.result?.ownership).toBe("transferred");
  const fenceId = handedOver.item.result!.fenceId!;
  expect(handedOver.item.result?.fenceGeneration).toBe(1);

  const releaseSha = yield* pushPeerCommit(fx, branch, 3);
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
      const expectedHead = template.taskHead;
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

        const remoteTip = yield* runGitAsync(fx.remoteDir, [
          "rev-parse",
          "refs/heads/feat/demo-work",
        ]);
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
      const headBefore = template.taskHead;

      return Effect.gen(function* () {
        NodeFS.writeFileSync(
          NodePath.join(fx.worktreeDir, "app.ts"),
          "export const v = 'staged-A';\n",
        );
        yield* runGitAsync(fx.worktreeDir, ["add", "app.ts"]);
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
        const indexBefore = yield* runGitAsync(fx.worktreeDir, ["ls-files", "--stage"]);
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

        expect(yield* runGitAsync(fx.worktreeDir, ["ls-files", "--stage"])).toBe(indexBefore);
        expect(NodeFS.readFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "utf8")).toBe(
          "export const v = 'working-B';\n",
        );
        expect(
          (yield* Effect.result(
            runGitAsync(fx.worktreeDir, ["cat-file", "-t", res.workingCommit!]),
          ))._tag,
        ).toBe("Failure");

        expect(yield* runGitAsync(fx.remoteDir, ["show", `${res.stagedCommit}:app.ts`])).toBe(
          "export const v = 'staged-A';",
        );
        expect(yield* runGitAsync(fx.remoteDir, ["show", `${res.workingCommit}:app.ts`])).toBe(
          "export const v = 'working-B';",
        );
        expect(yield* runGitAsync(fx.remoteDir, ["show", `${res.workingCommit}:notes.md`])).toBe(
          "safe design notes",
        );
        const remoteFiles = (yield* runGitAsync(fx.remoteDir, [
          "ls-tree",
          "-r",
          "--name-only",
          res.workingCommit!,
        ]))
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
      const handoffSha = template.taskHead;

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
        yield* Effect.promise(() => NodeFSP.cp(template.peerClone, peerClone, { recursive: true }));
        rewriteOriginUrl(NodePath.join(peerClone, ".git", "config"), fx.remoteDir);
        yield* runGitAsync(peerClone, ["fetch", "-q", "origin", "feat/takeover-branch"]);
        yield* runGitAsync(peerClone, [
          "checkout",
          "-q",
          "-B",
          "feat/takeover-branch",
          "FETCH_HEAD",
        ]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(peerClone, "app.ts"), "export const v = 3;\n"),
        );
        yield* runGitAsync(peerClone, [
          "commit",
          "-q",
          "-am",
          "feat: peer commit on handed-over branch",
        ]);
        yield* runGitAsync(peerClone, ["push", "-q", "origin", "feat/takeover-branch"]);
        const releaseSha = yield* runGitAsync(peerClone, ["rev-parse", "HEAD"]);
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
        expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(releaseSha);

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
        yield* runGitAsync(fx.worktreeDir, ["add", "config.ts"]);
        yield* runGitAsync(fx.worktreeDir, ["commit", "-m", "oops secret"]);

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

        const gitBefore = yield* readGitRefState(fx.worktreeDir);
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
        expect(yield* readGitRefState(fx.worktreeDir)).toEqual(gitBefore);
        expect(yield* readFenceRow(fenceId)).toEqual(fenceBefore);

        // The current generation still reclaims and fast-forwards to the recorded release commit.
        const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
          expectedGeneration: generation,
          fastForward: true,
        });
        expect(reclaimed.fence.state).toBe("reclaimed");
        expect(reclaimed.fence.generation).toBe(generation + 1);
        expect(reclaimed.fastForwarded).toBe(true);
        expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(releaseSha);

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

  it.effect.each([
    [
      "switches to another branch",
      "git switch -q other",
      "The worktree has other checked out, not feat/reclaim-moved; skipped fast-forward.",
    ],
    [
      "leaves every branch",
      "git switch -q --detach",
      "The worktree has a detached HEAD checked out, not feat/reclaim-moved; skipped fast-forward.",
    ],
    ["commits", "git commit -q --allow-empty -m mine", "skipped fast-forward."],
    [
      "edits a file",
      "echo mine >> app.ts",
      "Local worktree has uncommitted tracked edits; skipped fast-forward.",
    ],
    [
      "starts a cherry-pick",
      "git update-ref CHERRY_PICK_HEAD HEAD",
      "Local worktree has an unfinished merge or cherry-pick; skipped fast-forward.",
    ],
  ] as const)("moves nothing when the owner %s during the fetch", ([action, command, warning]) => {
    const branch = "feat/reclaim-moved";
    const fx = setupRepoFixture(branch);
    // The reclaim connects first to read the branch and then to fetch it. The owner's action lands
    // in the middle of the fetch.
    const reclaiming = NodePath.join(fx.tmpDir, "reclaiming");
    connectThroughScript(
      fx,
      `[ ! -d '${reclaiming}' ] || mkdir '${reclaiming}/read' 2>/dev/null || (unset $(git rev-parse --local-env-vars) && cd '${fx.worktreeDir}' && ${command}) >&2`,
    );
    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { fenceId, handoffSha, generation } = yield* handOverAndRelease(fx, branch);
      yield* runGitAsync(fx.worktreeDir, ["branch", "other"]);
      NodeFS.mkdirSync(reclaiming);

      const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
        expectedGeneration: generation,
        fastForward: true,
      });

      expect(reclaimed.fence.state).toBe("reclaimed");
      expect(reclaimed.fastForwarded).toBe(false);
      expect(reclaimed.localDiverged).toBe(action === "commits");
      expect(reclaimed.warning).toContain(warning);
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "other"])).toBe(handoffSha);
      expect(
        yield* runGitAsync(fx.worktreeDir, ["rev-parse", action === "commits" ? "HEAD^" : branch]),
      ).toBe(handoffSha);
      expect(yield* runGitAsync(fx.worktreeDir, ["show", "HEAD:app.ts"])).not.toContain("v = 3");
      expect(NodeFS.readFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "utf8")).toBe(
        `${yield* runGitAsync(fx.worktreeDir, ["show", `${handoffSha}:app.ts`])}\n${action === "edits a file" ? "mine\n" : ""}`,
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("keeps the worktree on its branch while that branch is moved", () => {
    const branch = "feat/reclaim-locked";
    const fx = setupRepoFixture(branch);
    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { fenceId, handoffSha, releaseSha, generation } = yield* handOverAndRelease(fx, branch);
      yield* runGitAsync(fx.worktreeDir, ["branch", "other"]);
      // Git runs this hook once it is ready to move the branch. Newer versions also run it for a
      // fetch that moves nothing.
      const refused = NodePath.join(fx.tmpDir, "switch-refused");
      NodeFS.writeFileSync(
        NodePath.join(fx.repoDir, ".git", "hooks", "reference-transaction"),
        `#!/bin/sh\n[ "$1" = prepared ] && grep -q ' refs/heads/${branch}$' || exit 0\nunset $(git rev-parse --local-env-vars)\ncd '${fx.worktreeDir}'\ngit -c core.hooksPath=/dev/null switch -q other || touch '${refused}'\n`,
        { mode: 0o755 },
      );

      const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
        expectedGeneration: generation,
        fastForward: true,
      });

      expect(reclaimed).toMatchObject({ fastForwarded: true, warning: null });
      expect(NodeFS.existsSync(refused)).toBe(true);
      expect(yield* runGitAsync(fx.worktreeDir, ["symbolic-ref", "HEAD"])).toBe(
        `refs/heads/${branch}`,
      );
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", branch])).toBe(releaseSha);
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "other"])).toBe(handoffSha);
      expect(yield* runGitAsync(fx.worktreeDir, ["status", "--porcelain"])).toBe("");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("does not move the branch to a release that only another local branch has", () => {
    const branch = "feat/reclaim-elsewhere";
    const fx = setupRepoFixture(branch);
    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, fenceId, handoffSha, generation } = yield* handOverAndRelease(fx, branch);
      const tree = yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD^{tree}"]);
      const releaseSha = yield* runGitAsync(fx.worktreeDir, [
        "commit-tree",
        tree,
        "-p",
        handoffSha,
        "-m",
        "never pushed",
      ]);
      yield* runGitAsync(fx.worktreeDir, ["branch", "other", releaseSha]);
      yield* svc.releasePeerTakeover(fx.peer, requestId, {
        releaseSha,
        expectedGeneration: generation,
      });

      const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
        expectedGeneration: generation + 1,
        fastForward: true,
      });

      expect(reclaimed.fastForwarded).toBe(false);
      expect(reclaimed.warning).toContain("is not on the pushed branch");
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(handoffSha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect.each([
    { handover: "went to another address", recorded: true },
    { handover: "did not record its address", recorded: false },
  ])("does not look for the release elsewhere when the handover $handover", ({ recorded }) => {
    const branch = "feat/reclaim-other-address";
    const fx = setupRepoFixture(branch);
    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, fenceId, handoffSha, generation } = yield* handOverAndRelease(fx, branch);
      if (recorded) {
        // Only the fork has the released commit.
        const fork = NodePath.join(fx.tmpDir, "fork.git");
        yield* Effect.promise(() => NodeFSP.cp(fx.remoteDir, fork, { recursive: true }));
        yield* runGitAsync(fx.remoteDir, ["update-ref", `refs/heads/${branch}`, handoffSha]);
        setOriginPushUrl(NodePath.join(fx.repoDir, ".git", "config"), fork);
      } else {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE jones_worktree_publish_requests
          SET preflight_json = json_remove(preflight_json, '$.destinationFingerprint')
          WHERE request_id = ${requestId}
        `;
      }

      const reclaimed = yield* svc.reclaimOwnerTakeover(fenceId, {
        expectedGeneration: generation,
        fastForward: true,
      });

      expect(reclaimed).toMatchObject({
        fence: { state: "reclaimed" },
        fastForwarded: false,
        warning: expect.stringContaining(
          recorded ? "now pushes to another address" : "did not record which address",
        ),
      });
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(handoffSha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("does not move the branch to a release that does not build on the handoff", () => {
    const branch = "feat/reclaim-rewritten";
    const fx = setupRepoFixture(branch);
    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const handoffSha = template.taskHead;
      const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-takeover-rewritten");
      const handedOver = yield* svc.decideOwnerRequest(requestId, {
        decision: "hand_over",
        expectedBindingDigest: preflight.bindingDigest,
      });
      const peerClone = NodePath.join(fx.tmpDir, "peer-rewrite");
      yield* Effect.promise(() => NodeFSP.cp(template.peerClone, peerClone, { recursive: true }));
      rewriteOriginUrl(NodePath.join(peerClone, ".git", "config"), fx.remoteDir);
      yield* runGitAsync(peerClone, ["fetch", "-q", "origin", branch]);
      yield* runGitAsync(peerClone, ["checkout", "-q", "-B", branch, "FETCH_HEAD"]);
      yield* runGitAsync(peerClone, ["commit", "-q", "--amend", "-m", "rewritten"]);
      yield* runGitAsync(peerClone, ["push", "-q", "--force", "origin", branch]);
      const releaseSha = yield* runGitAsync(peerClone, ["rev-parse", "HEAD"]);
      yield* svc.releasePeerTakeover(fx.peer, requestId, { releaseSha, expectedGeneration: 1 });

      const reclaimed = yield* svc.reclaimOwnerTakeover(handedOver.item.result!.fenceId!, {
        expectedGeneration: 2,
        fastForward: true,
      });

      expect(reclaimed.fastForwarded).toBe(false);
      expect(reclaimed.warning).toContain("does not build on the handoff");
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(handoffSha);
    }).pipe(Effect.provide(fx.layer));
  });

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
        const nextReleaseSha = yield* pushPeerCommit(fx, branch, 4);
        const gitBefore = yield* readGitRefState(fx.worktreeDir);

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
          expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(releaseSha);
        } else {
          expect(reclaim.failure.code).toBe("conflict");
          expect(fenceAfter?.state).toBe("release_requested");
          expect(fenceAfter?.release_sha).toBe(nextReleaseSha);
          expect(yield* readGitRefState(fx.worktreeDir)).toEqual(gitBefore);
          expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"])).toBe(handoffSha);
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
        yield* runGitAsync(fx.worktreeDir, ["push", "origin", branch]);
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(preflight.headSha);
        yield* sql`
          UPDATE jones_worktree_publish_requests
          SET status = 'executing', decision = 'hand_over', decided_by = 'owner',
              preflight_json = json_set(
                preflight_json, '$.destinationFingerprint', ${pushUrlFingerprint(fx.remoteDir)}
              )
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
    "records executing intent and the preparing fence together, and keeps the fence when a crash hides the outcome",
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
          destinationFingerprint: pushUrlFingerprint(fx.remoteDir),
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();

        yield* svc.reconcileInterrupted();

        const after = yield* svc.getOwnerRequest(requestId);
        expect(after.status).toBe("failed");
        expect(after.failureCode).toBe("publish_outcome_unknown");
        expect(after.result).toBeNull();
        expect((yield* readFenceRow(fence!.fenceId))?.state).toBe("preparing");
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(preflight.headSha);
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
const commitOnCheckout = Effect.fn("test.commitOnCheckout")(function* (
  fx: RepoFixture,
  value: number,
) {
  yield* Effect.promise(() =>
    NodeFSP.writeFile(NodePath.join(fx.worktreeDir, "app.ts"), `export const v = ${value};\n`),
  );
  yield* runGitAsync(fx.worktreeDir, ["commit", "-q", "-am", `feat: local commit ${value}`]);
  return yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"]);
});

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

/** Gives origin a push address of its own: an empty bare repository, such as a new fork. */
function pushToFork(fx: RepoFixture, name = "fork.git"): string {
  const fork = NodePath.join(fx.tmpDir, name);
  NodeFS.cpSync(template.emptyBare, fork, { recursive: true });
  setOriginPushUrl(NodePath.join(fx.repoDir, ".git", "config"), fork);
  return fork;
}

/** Reaches the remote through a script in place of SSH, which sees each `$command` it is asked for. */
function connectThroughScript(fx: RepoFixture, script: string) {
  const ssh = NodePath.join(fx.tmpDir, "ssh");
  NodeFS.writeFileSync(
    ssh,
    `#!/bin/sh\nfor command; do :; done\n${script}\nexec sh -c "$command"\n`,
    { mode: 0o755 },
  );
  const configPath = NodePath.join(fx.repoDir, ".git", "config");
  rewriteOriginUrl(configPath, `ssh://git@fixture.invalid${fx.remoteDir}`);
  NodeFS.appendFileSync(
    configPath,
    `[core]\n\tsshCommand = "${escapeGitConfig(ssh)}"\n[ssh]\n\tvariant = simple\n`,
  );
}

/** Commits one file on the origin checkout, as its thread would. */
const commitFile = Effect.fn("test.commitFile")(function* (
  fx: RepoFixture,
  path: string,
  content: string,
  message = `add ${path}`,
) {
  yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(fx.worktreeDir, path), content));
  yield* runGitAsync(fx.worktreeDir, ["add", "--force", path]);
  yield* runGitAsync(fx.worktreeDir, ["commit", "-q", "-m", message]);
  return yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"]);
});

/** Starts the branch from two commits that only a release branch of the remote holds, plus one. */
const startFromRelease = Effect.fn("test.startFromRelease")(function* (
  fx: RepoFixture,
  branch: string,
) {
  yield* runGitAsync(fx.worktreeDir, ["switch", "-q", "-c", "release", "main"]);
  yield* commitFile(fx, "release.md", "one\n");
  yield* commitFile(fx, "release.md", "two\n");
  yield* runGitAsync(fx.worktreeDir, ["push", "-q", "origin", "release"]);
  yield* runGitAsync(fx.worktreeDir, ["switch", "-q", "-C", branch]);
  yield* commitOnCheckout(fx, 5);
});

/** Submits a snapshot request and returns the preview its owner would see. */
const reviewSnapshot = Effect.fn("test.reviewSnapshot")(function* (
  fx: RepoFixture,
  clientRequestId: string,
  content: "commits" | "commits_and_wip" = "commits",
) {
  const svc = yield* WorktreePublish.WorktreePublish;
  const submitted = yield* svc.submitPeerRequest(fx.peer, {
    threadId: fx.threadId,
    intent: "snapshot",
    content,
    reason: "Continue on Mac Mini",
    clientRequestId,
  });
  const reviewed = yield* svc.getOwnerRequest(submitted.requestId);
  return { requestId: submitted.requestId, preflight: reviewed.preflight! };
});

/** Reviews a snapshot of one edited file and approves it. */
const publishEditedFile = Effect.fn("test.publishEditedFile")(function* (
  fx: RepoFixture,
  clientRequestId: string,
) {
  const svc = yield* WorktreePublish.WorktreePublish;
  NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
  const { requestId, preflight } = yield* reviewSnapshot(fx, clientRequestId, "commits_and_wip");
  const decided = yield* Effect.result(
    svc.decideOwnerRequest(requestId, {
      decision: "push_wip_snapshot",
      expectedBindingDigest: preflight.bindingDigest,
    }),
  );
  return { requestId, decided };
});

const listTransferBranches = (fx: RepoFixture) =>
  runGitAsync(fx.remoteDir, [
    "for-each-ref",
    "--format=%(objectname)",
    "refs/heads/jones-transfer",
  ]);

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
  const handoffSha = yield* remoteBranchSha(fx.remoteDir, branch);
  expect(handoffSha).toBe(preflight.headSha);
  const localSha = yield* commitOnCheckout(fx, 7);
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

  it.effect("checks the checked-out branch when the caller names none, even next to a tag", () => {
    const branch = "feat/guard-unnamed";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["tag", branch]);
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(handoffSha);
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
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
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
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

describe.concurrent("WorktreePublishService push destination", () => {
  it.effect(
    "blocks a protected file the fetch repository has and the push repository lacks",
    () => {
      const branch = "feat/fork-secret";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* commitFile(fx, ".env", "TOKEN=synthetic\n");
        yield* runGitAsync(fx.worktreeDir, ["push", "-u", "origin", branch]);
        const fork = pushToFork(fx);
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        const { requestId, preflight } = yield* reviewSnapshot(fx, "req-fork-secret");
        // Everything is new to the fork: the initial commit, the change and the protected file.
        expect(preflight.unpushedCount).toBe(3);
        expect(preflight.secretWarnings).toContainEqual(
          expect.objectContaining({ source: "commit", path: ".env", rule: "protected_path" }),
        );
        for (const decision of ["push_branch", "push_wip_snapshot"] as const) {
          const decided = yield* Effect.result(
            svc.decideOwnerRequest(requestId, {
              decision,
              expectedBindingDigest: preflight.bindingDigest,
            }),
          );
          expect(decided).toMatchObject({
            _tag: "Failure",
            failure: { code: "precondition_failed" },
          });
        }
        expect(yield* runGitAsync(fork, ["for-each-ref"])).toBe("");
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("scans commits known only from a repository origin no longer names", () => {
    const branch = "feat/moved-remote";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* commitFile(fx, ".env", "TOKEN=synthetic\n");
      yield* runGitAsync(fx.worktreeDir, ["push", "-u", "origin", branch]);
      // The remote-tracking references of the old repository stay behind.
      yield* runGitAsync(fx.repoDir, ["remote", "set-url", "origin", pushToFork(fx)]);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-moved-remote");
      expect(preflight.secretWarnings).toContainEqual(
        expect.objectContaining({ path: ".env", rule: "protected_path" }),
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("finds a secret in a commit message, in a merge, and past 500 changed files", () => {
    const branch = "feat/hidden-secrets";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      const message = yield* commitFile(
        fx,
        "notes.md",
        "one\n",
        "use AKIAIOSFODNN7EXAMPLE for now",
      );
      yield* runGitAsync(fx.worktreeDir, ["switch", "-c", "side", "main"]);
      yield* commitFile(fx, "side.md", "side\n");
      yield* runGitAsync(fx.worktreeDir, ["switch", branch]);
      yield* runGitAsync(fx.worktreeDir, ["merge", "--no-commit", "--no-ff", "side"]);
      const merge = yield* commitFile(fx, ".env", "TOKEN=synthetic\n", "merge side");
      for (let index = 0; index < 501; index++) {
        NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, `a${index}.txt`), "x\n");
      }
      yield* runGitAsync(fx.worktreeDir, ["add", "."]);
      const many = yield* commitFile(fx, "z.pem", "synthetic\n", "many files");
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-hidden-secrets");
      expect(preflight.secretWarnings.map((warning) => [warning.path, warning.commitSha])).toEqual(
        expect.arrayContaining([
          ["(commit-message)", message],
          [".env", merge],
          ["z.pem", many],
        ]),
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("finds a secret in lines and files that a patch shows differently", () => {
    const branch = "feat/disguised-secrets";
    const fx = setupRepoFixture(branch);
    const key = "AKIAIOSFODNN7EXAMPLE";

    return Effect.gen(function* () {
      // In the patch this line reads `+++ …`, like a file header.
      const plusSigns = yield* commitFile(fx, "plus.md", `++ ${key}\n`);
      yield* commitFile(fx, ".gitattributes", "*.lock -diff\n*.cfg diff=quiet\n");
      yield* runGitAsync(fx.repoDir, ["config", "diff.quiet.textconv", "true"]);
      const marked = yield* commitFile(fx, "deps.lock", `${key}\n`);
      const converted = yield* commitFile(fx, "app.cfg", `${key}\n`);
      const picture = yield* commitFile(fx, "picture.lock", `\0${key}\n`);
      for (const side of ["side-1", "side-2"]) {
        yield* runGitAsync(fx.worktreeDir, ["switch", "-c", side, "main"]);
        yield* commitFile(fx, `${side}.md`, "side\n");
      }
      yield* runGitAsync(fx.worktreeDir, ["switch", branch]);
      yield* runGitAsync(fx.worktreeDir, ["merge", "--no-edit", "side-1", "side-2"]);
      NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "merged.md"), `${key}\n`);
      yield* runGitAsync(fx.worktreeDir, ["add", "merged.md"]);
      yield* runGitAsync(fx.worktreeDir, ["commit", "--amend", "--no-edit"]);
      const merge = yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD"]);
      expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD^3"])).toHaveLength(40);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-disguised-secrets");
      const found = preflight.secretWarnings.map((warning) => [warning.path, warning.commitSha]);
      expect(found).toEqual(
        expect.arrayContaining([
          ["plus.md", plusSigns],
          ["deps.lock", marked],
          ["app.cfg", converted],
          ["merged.md", merge],
          ["picture.lock", picture],
        ]),
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("keeps a login in a push address out of what is saved and shown", () => {
    const branch = "feat/login-in-address";
    const fx = setupRepoFixture(branch);
    const login = "synthetic-login";

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const refusing = NodeHttp.createServer((_request, response) =>
            response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end(),
          );
          refusing.listen(0, "127.0.0.1", () => resume(Effect.succeed(refusing)));
        }),
        (listening) => Effect.sync(() => listening.close()),
      );
      const { port } = server.address() as NodeNet.AddressInfo;
      const address = `http://${login}@127.0.0.1:${port}/repo.git`;
      yield* runGitAsync(fx.repoDir, ["config", "credential.helper", ""]);

      // Git names the user it asks a password for.
      yield* runGitAsync(fx.repoDir, ["remote", "set-url", "origin", address]);
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-login");
      expect(preflight.blockers).toEqual([expect.stringContaining("could not read Password")]);
      expect(JSON.stringify(preflight)).not.toContain(login);

      // Git accepts an address where a remote's name belongs.
      yield* runGitAsync(fx.repoDir, ["config", `branch.${branch}.remote`, address]);
      const refreshed = yield* svc.getOwnerRequest(requestId, { refresh: true });
      expect(refreshed.preflight?.blockers).toEqual([expect.stringContaining("named remote")]);
      expect(JSON.stringify(refreshed)).not.toContain(login);
    }).pipe(Effect.scoped, Effect.provide(fx.layer));
  });

  it("shows no login, even in an address that is not well formed", () => {
    for (const address of [
      "https://me@mail.invalid:hidden@git.invalid/team/repo.git",
      "https://me:hidden@git.invalid:99999/team/repo.git",
      "https://git.invalid/team/repo.git?token=hidden",
    ]) {
      expect(sanitizeRemoteDisplay(address)).not.toContain("hidden");
      expect(sanitizeRemoteDisplay(address)).toContain("team/repo");
      expect(removeLogins(`fatal: unable to access '${address}': refused`)).toMatch(
        /^fatal: unable to access 'https:\/\/git\.invalid(:99999)?\/team\/repo\.git': refused$/,
      );
    }
    expect(sanitizeRemoteDisplay("https://me:hidden@git.invalid:8443/team/repo.git")).toBe(
      "git.invalid:8443/team/repo",
    );
  });

  it.effect("finds a secret in a repository's first commit, whatever its settings hide", () => {
    const fx = setupRepoFixture("feat/first-commit");

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["switch", "--orphan", "feat/fresh-start"]);
      const first = yield* commitFile(fx, "notes.md", "AKIAIOSFODNN7EXAMPLE\n");
      yield* runGitAsync(fx.repoDir, ["config", "log.showRoot", "false"]);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-first-commit");
      expect(preflight.secretWarnings).toMatchObject([
        { path: "notes.md", commitSha: first, rule: "aws_access_key" },
      ]);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("warns only about a secret that a commit adds", () => {
    const fx = setupRepoFixture("feat/known-example");
    const example = "AKIAIOSFODNN7EXAMPLE";

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["switch", "-C", "feat/known-example", "main"]);
      yield* commitFile(fx, "edited.md", `${example}\n`);
      yield* commitFile(fx, "moved.md", `${example}\n${"text\n".repeat(20)}`);
      yield* runGitAsync(fx.worktreeDir, ["push", "origin", "HEAD:main"]);
      yield* runGitAsync(fx.worktreeDir, ["mv", "moved.md", "new-name.md"]);
      yield* commitFile(fx, "edited.md", `${example}\nmore\n`);
      const added = yield* commitFile(fx, "edited.md", `${example}\nAKIAI44QH8DHBEXAMPLE\n`);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-known-example");
      expect(preflight.unpushedCount).toBe(2);
      expect(preflight.secretWarnings).toMatchObject([{ path: "edited.md", commitSha: added }]);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("omits a changed file whose secret comes late or after binary data", () => {
    const fx = setupRepoFixture("feat/late-secret");
    const late = `${"x\n".repeat(300_000)}AKIAIOSFODNN7EXAMPLE\n`;
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), late);
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "data.bin"), "\0AKIAIOSFODNN7EXAMPLE\n");

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["add", "data.bin"]);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-late-secret", "commits_and_wip");
      expect(preflight.omittedFiles).toMatchObject([
        { path: "data.bin", reason: "secret_suspected" },
        { path: "app.ts", reason: "secret_suspected" },
      ]);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("blocks history it cannot check, and says so", () => {
    const fx = setupRepoFixture("feat/unreadable-history");

    return Effect.gen(function* () {
      yield* commitFile(fx, ".gitattributes", "*.lock -diff\n");
      yield* commitFile(fx, "deps.lock", `${"x\n".repeat(6 * 1024 * 1024)}AKIAIOSFODNN7EXAMPLE\n`);
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-unreadable");
      expect(preflight.blockers).toEqual([expect.stringMatching(/deps\.lock.*not be checked/)]);

      yield* commitFile(fx, "deps.lock", "small\n");
      const stored = yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD:deps.lock"]);
      yield* runGitAsync(fx.worktreeDir, ["reset", "--soft", "HEAD~2"]);
      yield* runGitAsync(fx.worktreeDir, ["commit", "-m", "small file"]);
      NodeFS.rmSync(
        NodePath.join(fx.repoDir, ".git", "objects", stored.slice(0, 2), stored.slice(2)),
      );
      const refreshed = yield* svc.getOwnerRequest(requestId, { refresh: true });
      expect(refreshed.preflight?.blockers).toEqual([
        expect.stringContaining("could not be checked for secrets"),
      ]);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("previews a branch started from a release that others have since built upon", () => {
    const branch = "feat/behind-release";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["switch", "-c", "release", "main"]);
      yield* commitFile(fx, "release.md", "one\n");
      yield* commitFile(fx, "release.md", "two\n");
      yield* runGitAsync(fx.worktreeDir, ["push", "origin", "release"]);
      yield* runGitAsync(fx.worktreeDir, ["switch", "-C", branch]);
      yield* commitOnCheckout(fx, 5);
      // This checkout has not fetched the release's new commit.
      yield* pushPeerCommit(fx, "release", 9);
      const before = yield* readGitRefState(fx.worktreeDir);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-behind-release");
      expect(preflight).toMatchObject({ unpushedCount: 1, isFastForward: true, blockers: [] });
      expect(yield* readGitRefState(fx.worktreeDir)).toEqual(before);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("previews a branch whose base the destination has since built upon", () => {
    const fx = setupRepoFixture("feat/behind-main");

    return Effect.gen(function* () {
      // Someone else moved main on, and this checkout has not fetched it.
      yield* pushPeerCommit(fx, "main", 9);
      const before = yield* readGitRefState(fx.worktreeDir);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-behind-main");
      expect(preflight).toMatchObject({ unpushedCount: 1, isFastForward: true, blockers: [] });
      expect(yield* readGitRefState(fx.worktreeDir)).toEqual(before);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("shows a branch someone else moved ahead as one that cannot be fast-forwarded", () => {
    const branch = "feat/moved-ahead";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["push", "origin", branch]);
      const theirs = yield* pushPeerCommit(fx, branch, 9);
      yield* commitOnCheckout(fx, 5);
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-moved-ahead");
      expect(preflight).toMatchObject({
        remoteTipSha: theirs,
        isFastForward: false,
        unpushedCount: 1,
        blockers: [],
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("takes the default branch from the push repository, and asks when it has none", () => {
    const fx = setupRepoFixture("task");
    const fork = pushToFork(fx);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      yield* enableAutoCleanPolicy(fx);
      const submit = (clientRequestId: string) =>
        svc.submitPeerRequest(fx.peer, {
          threadId: fx.threadId,
          intent: "snapshot",
          content: "commits",
          reason: "Automated worker fetch",
          clientRequestId,
        });

      // An empty fork cannot say which branch is its default.
      const unknown = yield* submit("req-default-unknown");
      expect(unknown.status).toBe("pending");
      expect(yield* runGitAsync(fork, ["for-each-ref"])).toBe("");
      yield* svc.decideOwnerRequest(unknown.requestId, { decision: "deny" });

      yield* runGitAsync(fx.worktreeDir, ["push", fork, "main:refs/heads/task"]);
      yield* runGitAsync(fork, ["symbolic-ref", "HEAD", "refs/heads/task"]);
      const onDefault = yield* submit("req-default-branch");
      expect(onDefault.status).toBe("pending");
      expect((yield* svc.getOwnerRequest(onDefault.requestId)).preflight).toMatchObject({
        isDefaultBranch: true,
        unpushedCount: 1,
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("does not take another repository's branch for the outcome of a failed push", () => {
    const branch = "feat/moved-destination";
    const fx = setupRepoFixture(branch);
    const first = pushToFork(fx, "Moved.git");
    const headSha = template.taskHead;
    // The first repository stops answering during the push, so the outcome is unknown.
    const gone = `${first}.offline`;
    const hook = NodePath.join(first, "hooks", "pre-receive");
    NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
    NodeFS.writeFileSync(hook, `#!/bin/sh\nmv '${first}' '${gone}'\nkill -9 $PPID\n`, {
      mode: 0o755,
    });

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
      const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-moved-destination");
      const decided = yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "hand_over",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect(decided._tag).toBe("Failure");
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
      NodeFS.renameSync(gone, first);
      NodeFS.rmSync(hook);

      // Only the push address changes, to a repository that already has the commit.
      const second = pushToFork(fx, "moved.git");
      yield* runGitAsync(fx.worktreeDir, ["push", second, `${headSha}:refs/heads/${branch}`]);
      expect((yield* Effect.result(svc.reconcileInterrupted()))._tag).toBe("Failure");
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
      expect((yield* store.findFenceByRequestId(requestId))?.state).toBe("preparing");

      // Back at the first repository, recovery reads that nothing arrived there.
      setOriginPushUrl(NodePath.join(fx.repoDir, ".git", "config"), first);
      yield* svc.reconcileInterrupted();
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("failed");
      expect(yield* remoteBranchSha(first, branch)).toBeNull();
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect(
    "pushes to and reads from one address when rewrite rules send reads to a mirror",
    () => {
      const branch = "feat/rewritten-address";
      const fx = setupRepoFixture(branch);
      const fork = pushToFork(fx);
      const prefix = NodePath.join(fx.tmpDir, "fork");
      const headSha = template.taskHead;

      return Effect.gen(function* () {
        yield* runGitAsync(fx.repoDir, ["config", "--unset", "remote.origin.pushurl"]);
        yield* runGitAsync(fx.repoDir, ["config", "remote.origin.url", fork]);
        yield* runGitAsync(fx.repoDir, ["config", `url.${prefix}.pushInsteadOf`, prefix]);
        yield* runGitAsync(fx.repoDir, [
          "config",
          `url.${NodePath.join(fx.tmpDir, "remote")}.insteadOf`,
          prefix,
        ]);
        yield* fx.seed;
        const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-rewritten");
        expect(attempt).toMatchObject({ failure: null, status: "published" });
        expect(yield* remoteBranchSha(fork, branch)).toBe(headSha);
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect.each([
    [
      "a rule that pushes this whole address elsewhere",
      (fork: string, elsewhere: string) => [`url.${elsewhere}.pushInsteadOf`, fork],
    ],
    [
      "a rule that replaces this whole address",
      (fork: string, elsewhere: string) => [`url.${elsewhere}.insteadOf`, fork],
    ],
    [
      "settings saved for a remote called like ours",
      (_fork: string, elsewhere: string) => ["remote.jones-publish-destination.pushurl", elsewhere],
    ],
  ] as const)("pushes to the approved address despite %s", ([, setting]) => {
    const branch = "feat/late-redirect";
    const fx = setupRepoFixture(branch);
    const elsewhere = pushToFork(fx, "elsewhere.git");
    const fork = pushToFork(fx);
    testFixture.getStore()!.beforePush = () =>
      void runGit(fx.repoDir, ["config", ...setting(fork, elsewhere)]);

    return Effect.gen(function* () {
      yield* fx.seed;
      const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-late-redirect");
      expect(attempt).toMatchObject({ failure: null, status: "published" });
      expect(yield* remoteBranchSha(fork, branch)).toBe(template.taskHead);
      expect(yield* runGitAsync(elsewhere, ["for-each-ref"])).toBe("");
    }).pipe(Effect.provide(fx.layer));
  });

  it("tells apart every address that can lead to another repository, whatever its login", () => {
    const addresses = [
      "https://git.invalid/team/repo.git",
      "https://git.invalid/team/Repo.git",
      "https://git.invalid:8443/team/repo.git",
      "ssh://git@git.invalid/team/repo.git",
      "ssh://git@git.invalid:2222/team/repo.git",
      "ssh://other@git.invalid/team/repo.git",
      "/srv/one/team/repo.git",
      "/srv/two/team/repo.git",
    ];
    expect(new Set(addresses.map(pushUrlFingerprint)).size).toBe(addresses.length);
    expect(pushUrlFingerprint("https://someone:old@git.invalid/team/repo.git")).toBe(
      pushUrlFingerprint(addresses[0]!),
    );
  });

  it.effect("publishes nothing for an approval that does not say what was reviewed", () => {
    const branch = "feat/unnamed-review";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId } = yield* reviewSnapshot(fx, "req-unnamed-review");
      const reviewed = yield* remoteBranchSha(fx.remoteDir, branch);
      yield* commitOnCheckout(fx, 5);
      const other = pushToFork(fx);
      const decided = yield* svc.decideOwnerRequest(requestId, { decision: "push_branch" });
      expect(decided).toMatchObject({ stale: true, item: { status: "pending" } });
      expect(yield* runGitAsync(other, ["for-each-ref"])).toBe("");
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(reviewed);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("tells apart two repositories whose addresses differ by a space", () => {
    const branch = "feat/spaced-address";
    const fx = setupRepoFixture(branch);
    const spaced = pushToFork(fx, "spaced.git ");
    NodeFS.cpSync(template.emptyBare, spaced.trimEnd(), { recursive: true });

    return Effect.gen(function* () {
      yield* fx.seed;
      const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-spaced");
      expect(attempt).toMatchObject({ failure: null, status: "published" });
      expect(yield* remoteBranchSha(spaced, branch)).toBe(template.taskHead);
      expect(yield* runGitAsync(spaced.trimEnd(), ["for-each-ref"])).toBe("");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("publishes a branch under its own name when a tag has the same name", () => {
    const branch = "feat/same-name";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["tag", branch]);
      yield* fx.seed;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-same-name");
      expect(preflight.branch).toBe(branch);
      const svc = yield* WorktreePublish.WorktreePublish;
      const published = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_branch",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(published.item.result?.ref).toBe(`refs/heads/${branch}`);
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(preflight.headSha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect.each([
    [
      "a file is staged",
      (worktree: string) => {
        NodeFS.writeFileSync(NodePath.join(worktree, "late.txt"), "late\n");
        runGit(worktree, ["add", "late.txt"]);
      },
    ],
    [
      "an untracked file appears",
      (worktree: string) => NodeFS.writeFileSync(NodePath.join(worktree, "late.txt"), "late\n"),
    ],
    [
      "a reviewed file is replaced by another of the same size and time",
      (worktree: string) => {
        const file = NodePath.join(worktree, "app.ts");
        const { atime, mtime } = NodeFS.statSync(file);
        NodeFS.writeFileSync(file, "export const v = 'WIP';\n");
        NodeFS.utimesSync(file, atime, mtime);
      },
    ],
  ] as const)("asks again when %s after the last inspection", ([, change]) => {
    const fx = setupRepoFixture("feat/late-change");
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
    testFixture.getStore()!.beforePush = () => change(fx.worktreeDir);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-late", "commits_and_wip");
      expect(preflight).toMatchObject({ stagedFiles: [], untrackedCandidates: [] });
      const decided = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_wip_snapshot",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(decided).toMatchObject({
        stale: true,
        item: { status: "pending", decision: null, decidedBy: null, staleCount: 1 },
      });
      expect(decided.item.preflight!.bindingDigest).not.toBe(preflight.bindingDigest);
      expect(yield* runGitAsync(fx.remoteDir, ["for-each-ref", "refs/heads/jones-transfer"])).toBe(
        "",
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("asks again about a handover whose remote changed, and can still hand over", () => {
    const branch = "feat/late-handover";
    const fx = setupRepoFixture(branch);
    testFixture.getStore()!.beforePush = () => {
      runGit(fx.remoteDir, ["branch", "trunk", "main"]);
      runGit(fx.remoteDir, ["symbolic-ref", "HEAD", "refs/heads/trunk"]);
      delete testFixture.getStore()!.beforePush;
    };

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-late-handover");
      const asked = yield* svc.decideOwnerRequest(requestId, {
        decision: "hand_over",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(asked).toMatchObject({ stale: true, item: { status: "pending" } });
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();

      const handedOver = yield* svc.decideOwnerRequest(requestId, {
        decision: "hand_over",
        expectedBindingDigest: asked.item.preflight!.bindingDigest,
      });
      expect(handedOver.item).toMatchObject({
        status: "published",
        result: { ownership: "transferred" },
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("asks again when more commits would be sent than the review showed", () => {
    const branch = "feat/more-commits";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* startFromRelease(fx, branch);
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-more-commits");
      expect(preflight.unpushedCount).toBe(1);
      yield* runGitAsync(fx.remoteDir, ["update-ref", "-d", "refs/heads/release"]);
      const asked = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_branch",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(asked).toMatchObject({ stale: true, item: { preflight: { unpushedCount: 3 } } });
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect(
    "asks again when the branch that held the other commits goes away before the push",
    () => {
      const branch = "feat/late-commits";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* startFromRelease(fx, branch);
        testFixture.getStore()!.beforePush = () => {
          runGit(fx.remoteDir, ["update-ref", "-d", "refs/heads/release"]);
          runGit(fx.remoteDir, ["prune", "--expire=now"]);
        };
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        for (const decision of ["push_branch", "push_wip_snapshot"] as const) {
          yield* runGitAsync(fx.worktreeDir, ["push", fx.remoteDir, "release"]);
          const { requestId, preflight } = yield* reviewSnapshot(fx, `req-${decision}`);
          expect(preflight).toMatchObject({ unpushedCount: 1, blockers: [] });
          const asked = yield* svc.decideOwnerRequest(requestId, {
            decision,
            expectedBindingDigest: preflight.bindingDigest,
          });
          expect(asked).toMatchObject({
            stale: true,
            item: { status: "pending", preflight: { unpushedCount: 3 } },
          });
          expect(yield* runGitAsync(fx.remoteDir, ["for-each-ref", "--format=%(refname)"])).toBe(
            "refs/heads/main",
          );
          yield* svc.decideOwnerRequest(requestId, { decision: "deny" });
        }
      }).pipe(Effect.provide(fx.layer));
    },
  );

  /** Runs a command on the remote once the push has connected. */
  function changeRemoteDuringPush(fx: RepoFixture, script: string) {
    connectThroughScript(
      fx,
      `case "$command" in git-receive-pack*)\n  cd '${fx.remoteDir}'\n  ${script}\n  ;;\nesac`,
    );
  }
  const releaseGoesAway = "git update-ref -d refs/heads/release";

  it.effect.each([
    { during: "nothing else happens", script: ":", mayHoldMore: undefined },
    {
      during: "the branch that held the other commits goes away",
      script: releaseGoesAway,
      mayHoldMore: true,
    },
    {
      during: "main moves on",
      script: "git update-ref refs/heads/main refs/peer/next",
      mayHoldMore: undefined,
    },
    {
      during: "the remote stores it but answers with an error",
      script: `sh -c "$command"
  echo 'fatal: the receiving end does not support --atomic push' >&2
  exit 1`,
      mayHoldMore: undefined,
    },
  ])("sends an approved branch once when $during", ({ during, script, mayHoldMore }) => {
    const branch = "feat/sent-once";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      if (during !== "main moves on") yield* startFromRelease(fx, branch);
      const nextTree = yield* runGitAsync(fx.remoteDir, ["rev-parse", "main^{tree}"]);
      const next = yield* runGitAsync(fx.remoteDir, [
        "-c",
        "user.name=Peer",
        "-c",
        "user.email=peer@example.com",
        "commit-tree",
        nextTree,
        "-p",
        "main",
        "-m",
        "next",
      ]);
      yield* runGitAsync(fx.remoteDir, ["update-ref", "refs/peer/next", next]);
      yield* runGitAsync(fx.remoteDir, ["config", "receive.advertiseAtomic", "false"]);
      changeRemoteDuringPush(fx, script);
      const received = NodePath.join(fx.tmpDir, "received");
      installRemoteHook(fx, "post-receive", `echo once >> '${received}'`);
      // The owner's own hook allows one push for each approval.
      const hook = NodePath.join(fx.repoDir, ".git", "hooks", "pre-push");
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\nmkdir '${fx.tmpDir}/approved'\n`, { mode: 0o755 });
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-sent-once");
      expect(attempt).toMatchObject({ failure: null, status: "published" });
      const { result } = yield* svc.getPeerStatus(fx.peer, attempt.requestId);
      expect(result!.mayHoldUnreviewedCommits).toBe(mayHoldMore);
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(result!.sha);
      expect(NodeFS.readFileSync(received, "utf8")).toBe("once\n");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect.each([
    { refuses: false, hooks: ".git/hooks" },
    { refuses: true, hooks: ".git/hooks" },
    { refuses: false, hooks: "owner's base/../check" },
    { refuses: true, hooks: "owner's base/../check" },
  ])(
    "gives the owner's pre-push hook in $hooks the configured remote (refuses: $refuses)",
    ({ refuses, hooks }) => {
      const branch = "feat/hook-name";
      const fx = setupRepoFixture(branch);
      // Git looks for a relative hook folder in the checkout that is being published.
      const own = hooks !== ".git/hooks";
      const folder = own
        ? NodePath.join(fx.tmpDir, "shared", "check")
        : NodePath.join(fx.repoDir, hooks);
      NodeFS.mkdirSync(folder, { recursive: true });
      if (own) {
        // The path goes through a link, so its ".." leads to the shared folder.
        const leaf = NodePath.join(fx.tmpDir, "shared", "leaf");
        NodeFS.mkdirSync(leaf);
        NodeFS.symlinkSync(leaf, NodePath.join(fx.worktreeDir, "owner's base"));
        NodeFS.appendFileSync(NodePath.join(fx.repoDir, ".git/info/exclude"), "/owner's base\n");
      }
      const seen = NodePath.join(fx.tmpDir, "hook-saw");
      const url = fx.remoteDir;
      NodeFS.writeFileSync(
        NodePath.join(folder, "pre-push"),
        `#!/bin/sh
{ printf '%s\\n' "$0" "$#" "$1" "$2" "$(pwd)"; env | grep '^GIT_' | sort; git remote; git config core.hooksPath; cat; echo; } >> '${seen}'
echo "words from the hook"
[ "$1" ${refuses ? "!=" : "="} origin ]
`,
        { mode: 0o755 },
      );

      return Effect.gen(function* () {
        if (own) yield* runGitAsync(fx.repoDir, ["config", "core.hooksPath", hooks]);
        yield* fx.seed;
        const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-hook-name");
        expect(attempt.status).toBe(refuses ? "failed" : "published");
        expect((yield* remoteBranchSha(fx.remoteDir, branch)) !== null).toBe(!refuses);
        const forJones = NodeFS.readFileSync(seen, "utf8");
        expect(forJones).toContain(`\n2\norigin\n${url}\n`);
        expect(attempt.failure?.message ?? "words from the hook").toContain("words from the hook");

        // Exactly what the hook gets from an ordinary push of the same commit by name.
        if (!refuses)
          yield* runGitAsync(fx.remoteDir, ["update-ref", "-d", `refs/heads/${branch}`]);
        const sha = template.taskHead;
        NodeFS.rmSync(seen);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "git",
                [
                  "--no-pager",
                  "-C",
                  fx.worktreeDir,
                  "push",
                  "origin",
                  `${sha}:refs/heads/${branch}`,
                ],
                { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
              );
              child.once("error", reject);
              child.once("close", () => resolve());
            }),
        );
        expect(forJones).toBe(NodeFS.readFileSync(seen, "utf8"));
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("fails and unlocks a handover when the remote does not support a push setting", () => {
    const branch = "feat/push-option";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* runGitAsync(fx.repoDir, ["config", "push.pushOption", "ci.skip"]);
      yield* runGitAsync(fx.remoteDir, ["config", "receive.advertisePushOptions", "false"]);
      yield* fx.seed;
      const attempt = yield* attemptBranchPublish(fx, "hand_over", "req-push-option");
      expect(attempt.failure?.message).toContain("does not support push options");
      expect(attempt.status).toBe("failed");
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      expect(yield* countActiveFenceRows()).toBe(0);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("lets the hook read a snapshot, and keeps the address out of a silent refusal", () => {
    const fx = setupRepoFixture("feat/hook-snapshot");
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
    const read = NodePath.join(fx.tmpDir, "hook-read");
    const hook = NodePath.join(fx.repoDir, ".git", "hooks", "pre-push");
    NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
    NodeFS.writeFileSync(
      hook,
      `#!/bin/sh\nread -r _ sha _\ngit show "$sha:app.ts" > '${read}'\nexit 1\n`,
      { mode: 0o755 },
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-hook-wip", "commits_and_wip");
      const refused = yield* Effect.flip(
        svc.decideOwnerRequest(requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect(NodeFS.readFileSync(read, "utf8")).toBe("export const v = 'wip';\n");
      expect(refused.message).toContain("did not allow the push, so nothing was sent.");
      expect(refused.message).not.toContain(fx.remoteDir);
      expect((yield* svc.getPeerStatus(fx.peer, requestId)).status).toBe("failed");
      expect(yield* runGitAsync(fx.remoteDir, ["for-each-ref", "refs/heads/jones-transfer"])).toBe(
        "",
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect.each(["branch", "snapshot"])(
    "still warns about other commits when a %s could not be saved",
    (kind) => {
      const branch = "feat/unsaved-warning";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* startFromRelease(fx, branch);
        changeRemoteDuringPush(fx, releaseGoesAway);
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* WorktreePublish.WorktreePublish;
        yield* sql`
        CREATE TRIGGER test_fail_publish_save BEFORE UPDATE ON jones_worktree_publish_requests
        WHEN NEW.status = 'published'
        BEGIN SELECT RAISE(ABORT, 'injected publish save failure'); END
      `;
        const { requestId } =
          kind === "snapshot"
            ? yield* publishEditedFile(fx, "req-unsaved-warning")
            : yield* attemptBranchPublish(fx, "owner_push_branch", "req-unsaved-warning");
        expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
        yield* sql`DROP TRIGGER test_fail_publish_save`;

        yield* svc.reconcileInterrupted();
        expect(yield* svc.getPeerStatus(fx.peer, requestId)).toMatchObject({
          status: "published",
          result: { mayHoldUnreviewedCommits: true },
        });
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("fails at once when the remote does not let the server push", () => {
    const branch = "feat/read-only";
    const fx = setupRepoFixture(branch);
    connectThroughScript(
      fx,
      `case "$command" in git-receive-pack*) echo "Permission denied" >&2; exit 1;; esac`,
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const attempt = yield* attemptBranchPublish(fx, "hand_over", "req-read-only");
      expect(attempt.status).toBe("failed");
      expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("asks again when someone creates the branch while a handover connects", () => {
    const branch = "feat/late-lease";
    const fx = setupRepoFixture(branch);
    const mainSha = template.mainHead;
    connectThroughScript(
      fx,
      `case "$command" in git-receive-pack*)
  git -C '${fx.remoteDir}' update-ref refs/heads/${branch} refs/heads/main;;
esac`,
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const attempt = yield* attemptBranchPublish(fx, "hand_over", "req-late-lease");
      expect(attempt).toMatchObject({ failure: null, status: "pending" });
      expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();
      expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(mainSha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("refuses an approval from a card that left out files or commits", () => {
    const branch = "feat/older-card";
    const fx = setupRepoFixture(branch);
    for (let index = 0; index < 13; index++) {
      NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, `f${index}.txt`), "x\n");
    }

    return Effect.gen(function* () {
      yield* runGitAsync(fx.worktreeDir, ["add", "."]);
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const refused = Effect.fn(function* (
        requestId: string,
        decision: "push_branch" | "push_wip_snapshot",
        expectedBindingDigest: string,
      ) {
        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, { decision, expectedBindingDigest }),
        );
        expect(decided).toMatchObject({
          _tag: "Failure",
          failure: {
            code: "precondition_failed",
            reason: expect.stringContaining("Update the app"),
          },
        });
        expect((yield* svc.getOwnerRequest(requestId)).status).toBe("pending");
      });

      const files = yield* reviewSnapshot(fx, "req-older-card-files", "commits_and_wip");
      const { requestId } = files;
      yield* refused(requestId, "push_wip_snapshot", files.preflight.bindingDigest);
      for (let index = 0; index < 8; index++) {
        yield* runGitAsync(fx.worktreeDir, ["commit", "--allow-empty", "-m", `change ${index}`]);
      }
      const commits = (yield* svc.getOwnerRequest(requestId, { refresh: true })).preflight!;
      expect(commits.unpushedCount).toBe(9);
      yield* refused(requestId, "push_branch", commits.bindingDigest);
      expect(yield* runGitAsync(fx.remoteDir, ["for-each-ref", "--format=%(refname)"])).toBe(
        "refs/heads/main",
      );

      const published = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_branch",
        expectedBindingDigest: commits.bindingDigest,
        fullListAvailable: true,
      });
      expect(published.item.status).toBe("published");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("counts every commit when there are too many to publish", () => {
    const branch = "feat/long-history";
    const fx = setupRepoFixture(branch);
    const commits = Array.from(
      { length: 279 },
      (_, index) => `commit refs/heads/${branch}
committer Test Owner <owner@example.com> ${index} +0000
data 1
x${index === 0 ? `\nfrom ${template.taskHead}` : ""}
`,
    );

    return Effect.gen(function* () {
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            const child = NodeChildProcess.spawn("git", ["fast-import", "--quiet"], {
              cwd: fx.worktreeDir,
              env: { ...process.env, ...GIT_ENV_BASE },
            });
            child.once("error", reject);
            child.once("close", (code) =>
              code === 0 ? resolve() : reject(new Error(`fast-import exited ${code}`)),
            );
            child.stdin.end(commits.join(""));
          }),
      );
      yield* fx.seed;
      const { preflight } = yield* reviewSnapshot(fx, "req-long-history");
      expect(preflight.unpushedCount).toBe(280);
      expect(preflight.blockers).toEqual([expect.stringMatching(/^More than 256 unpushed/)]);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("lists every commit, and refuses a snapshot whose files it cannot list", () => {
    const fx = setupRepoFixture("feat/long-lists");
    const titles = Array.from({ length: 24 }, (_, index) => `change ${index + 1}`);

    return Effect.gen(function* () {
      const commits = titles.map(
        (title, index) => `commit refs/heads/feat/long-lists
committer Test Owner <owner@example.com> ${index} +0000
data ${Buffer.byteLength(title)}
${title}${index === 0 ? `\nfrom ${template.taskHead}` : ""}
`,
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            const child = NodeChildProcess.spawn("git", ["fast-import", "--quiet"], {
              cwd: fx.worktreeDir,
              env: { ...process.env, ...GIT_ENV_BASE },
            });
            child.once("error", reject);
            child.once("close", (code) =>
              code === 0 ? resolve() : reject(new Error(`fast-import exited ${code}`)),
            );
            child.stdin.end(commits.join(""));
          }),
      );
      for (let index = 0; index < 501; index++) {
        NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, `f${index}.txt`), "x\n");
      }
      yield* runGitAsync(fx.worktreeDir, ["add", "."]);
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-long", "commits_and_wip");
      expect(preflight).toMatchObject({ unpushedCount: 25, stagedCount: 501, unstagedCount: 0 });
      expect(preflight.stagedFiles).toHaveLength(500);
      expect(preflight.unpushedSubjects).toHaveLength(25);
      for (const title of titles) {
        expect(preflight.unpushedSubjects).toContainEqual(expect.stringContaining(` ${title}`));
      }
      const decided = yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: preflight.bindingDigest,
          fullListAvailable: true,
        }),
      );
      expect(decided).toMatchObject({
        _tag: "Failure",
        failure: { code: "precondition_failed", reason: expect.stringContaining("can list") },
      });
      expect(yield* runGitAsync(fx.remoteDir, ["for-each-ref", "refs/heads/jones-transfer"])).toBe(
        "",
      );
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("pending");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("sends exactly the changes that the review shows", () => {
    const fx = setupRepoFixture("feat/exact-snapshot");
    const inWorktree = (path: string) => NodePath.join(fx.worktreeDir, path);

    return Effect.gen(function* () {
      NodeFS.mkdirSync(inWorktree("box"));
      yield* commitFile(fx, "box/one.txt", "one\n");
      yield* commitFile(fx, "gone.txt", "gone\n");
      // Staged: a file takes a directory's place, a safe link, and a link that leaves the checkout.
      yield* runGitAsync(fx.worktreeDir, ["rm", "-r", "--quiet", "box"]);
      NodeFS.writeFileSync(inWorktree("box"), "now a file\n");
      NodeFS.symlinkSync("app.ts", inWorktree("link"));
      NodeFS.symlinkSync("/etc/hostname", inWorktree("outside"));
      yield* runGitAsync(fx.worktreeDir, ["add", "box", "link", "outside"]);
      // Not staged: a deletion and a file that can now be run.
      NodeFS.rmSync(inWorktree("gone.txt"));
      NodeFS.chmodSync(inWorktree("app.ts"), 0o755);
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-exact", "commits_and_wip");
      const shown = (files: typeof preflight.stagedFiles) =>
        files.map(({ path, status }) => `${status} ${path}`);
      expect(shown(preflight.stagedFiles)).toEqual([
        "added box",
        "deleted box/one.txt",
        "added link",
      ]);
      expect(shown(preflight.unstagedFiles)).toEqual(["modified app.ts", "deleted gone.txt"]);
      expect(preflight.omittedFiles).toEqual([{ path: "outside", reason: "unsafe_path" }]);

      const published = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_wip_snapshot",
        expectedBindingDigest: preflight.bindingDigest,
      });
      const { baseCommit, stagedCommit, sha, omissionCounts } = published.item.result!;
      const sent = (from: string, to: string) =>
        runGitAsync(fx.remoteDir, ["diff-tree", "-r", "--no-renames", "--name-status", from, to]);
      expect(yield* sent(baseCommit, stagedCommit!)).toBe("A\tbox\nD\tbox/one.txt\nA\tlink");
      expect(yield* sent(stagedCommit!, sha)).toBe("M\tapp.ts\nD\tgone.txt");
      expect(yield* runGitAsync(fx.remoteDir, ["ls-tree", sha, "app.ts"])).toMatch(/^100755 /);
      expect(omissionCounts).toEqual([{ reason: "unsafe_path", count: 1 }]);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("leaves alone a transfer branch that someone creates while a snapshot is built", () => {
    const branch = "feat/late-transfer";
    const fx = setupRepoFixture(branch);
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
    const mainSha = template.mainHead;
    const late = NodePath.join(fx.tmpDir, "late-branch");
    // It appears, as the default branch, between the last read and the connection of the push.
    connectThroughScript(
      fx,
      `case "$command" in git-receive-pack*)
  git -C '${fx.remoteDir}' update-ref "$(cat '${late}')" refs/heads/main
  git -C '${fx.remoteDir}' symbolic-ref HEAD "$(cat '${late}')";;
esac`,
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(
        fx,
        "req-late-transfer",
        "commits_and_wip",
      );
      const transferRef = sanitizeTransferBranchSlug(branch, requestId);
      NodeFS.writeFileSync(late, transferRef);
      const decided = yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect(decided._tag).toBe("Failure");
      expect(yield* runGitAsync(fx.remoteDir, ["rev-parse", transferRef])).toBe(mainSha);
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("failed");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("asks again when the address or the default branch changed after the review", () => {
    const branch = "feat/changed-after-review";
    const fx = setupRepoFixture(branch);
    pushToFork(fx, "Reviewed.git");

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-changed-after-review");
      const other = pushToFork(fx, "reviewed.git");
      const moved = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_branch",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(moved).toMatchObject({ stale: true, item: { status: "pending" } });

      yield* runGitAsync(fx.worktreeDir, ["push", other, "main:refs/heads/main"]);
      yield* runGitAsync(other, ["symbolic-ref", "HEAD", "refs/heads/main"]);
      const redefined = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_branch",
        expectedBindingDigest: moved.item.preflight!.bindingDigest,
      });
      expect(redefined).toMatchObject({ stale: true, item: { status: "pending" } });
      expect(yield* remoteBranchSha(other, branch)).toBeNull();
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect.each(["feat/late-default", "missing"])(
    "asks the owner once the default branch became %s after an automatic check",
    (head) => {
      const branch = "feat/late-default";
      const fx = setupRepoFixture(branch);
      const mainSha = template.mainHead;
      testFixture.getStore()!.beforePush = () =>
        void runGit(fx.remoteDir, ["symbolic-ref", "HEAD", `refs/heads/${head}`]);

      return Effect.gen(function* () {
        yield* runGitAsync(fx.worktreeDir, ["push", "origin", `main:refs/heads/${branch}`]);
        yield* fx.seed;
        const attempt = yield* attemptBranchPublish(fx, "auto_clean_push", "req-late-default");
        expect(attempt.status).toBe("pending");
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(mainSha);
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("ends a push whose repository was never recorded as unknown", () => {
    const branch = "feat/unrecorded-destination";
    const fx = setupRepoFixture(branch);
    // Both repositories are shown to the owner as `local:team/repo`.
    for (const parent of ["one", "two"]) {
      NodeFS.mkdirSync(NodePath.join(fx.tmpDir, parent, "team"), { recursive: true });
    }
    pushToFork(fx, "one/team/repo.git");

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-unrecorded");
      // An older server recorded no destination before it stopped.
      yield* store.claimExecution({
        requestId,
        decision: "push_branch",
        decidedBy: "owner",
        policyRevision: 0,
        approvedUntrackedPaths: [],
        preflight,
        fence: null,
      });
      const second = pushToFork(fx, "two/team/repo.git");
      yield* runGitAsync(fx.worktreeDir, [
        "push",
        second,
        `${preflight.headSha}:refs/heads/${branch}`,
      ]);

      yield* svc.reconcileInterrupted();
      expect(yield* svc.getOwnerRequest(requestId)).toMatchObject({
        status: "failed",
        failureCode: "publish_outcome_unknown",
        result: null,
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("lets the owner end a request that recovery cannot settle", () => {
    const branch = "feat/unreadable-outcome";
    const fx = setupRepoFixture(branch);
    // The remote takes the branch, moves it on and can no longer be reached.
    installRemoteHook(
      fx,
      "post-receive",
      `git update-ref refs/heads/${branch} refs/heads/main\nmv '${fx.remoteDir}' '${fx.remoteDir}.offline'`,
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
      const attempt = yield* attemptBranchPublish(fx, "hand_over", "req-unreadable-outcome");
      expect(attempt.status).toBe("executing");
      expect((yield* Effect.result(svc.reconcileInterrupted()))._tag).toBe("Failure");

      const closed = yield* svc.decideOwnerRequest(attempt.requestId, { decision: "deny" });
      expect(closed.item).toMatchObject({
        status: "failed",
        failureCode: "publish_outcome_unknown",
        result: null,
      });
      const fence = (yield* store.findFenceByRequestId(attempt.requestId))!;
      expect(fence.state).toBe("preparing");
      yield* svc.reclaimOwnerTakeover(fence.fenceId, { expectedGeneration: fence.generation });
      expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("confirms a snapshot whose answer was lost with a single read", () => {
    const fx = setupRepoFixture("feat/lost-answer");
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
    // The remote stores the snapshot, drops the connection, and can then be read only once.
    const stored = NodePath.join(fx.tmpDir, "stored");
    installRemoteHook(fx, "post-receive", `touch '${stored}'\nkill -9 $PPID`);
    connectThroughScript(
      fx,
      `case "$command" in git-upload-pack*)
  if [ -e '${stored}' ]; then mkdir '${stored}.read' || exit 1; fi;;
esac`,
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-lost", "commits_and_wip");
      expect(preflight.blockers).toEqual([]);
      const published = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_wip_snapshot",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(published.item.status).toBe("published");
      const result = published.item.result!;
      expect(yield* remoteBranchSha(fx.remoteDir, result.ref.slice("refs/heads/".length))).toBe(
        result.sha,
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("recovers a snapshot that arrived just before the server stopped", () => {
    const fx = setupRepoFixture("feat/snapshot-crash");
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-crash", "commits_and_wip");
      // The outcome cannot be written, as when the server stops right after the push.
      yield* sql`
        CREATE TRIGGER test_stop_before_outcome BEFORE UPDATE ON jones_worktree_publish_requests
        WHEN NEW.status = 'published'
        BEGIN SELECT RAISE(ABORT, 'injected stop'); END
      `;
      const decided = yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect(decided._tag).toBe("Failure");
      yield* sql`DROP TRIGGER test_stop_before_outcome`;

      const restoreRemote = takeRemoteOffline(fx);
      expect((yield* Effect.result(svc.reconcileInterrupted()))._tag).toBe("Failure");
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
      restoreRemote();

      yield* svc.reconcileInterrupted();
      const recovered = yield* svc.getOwnerRequest(requestId);
      expect(recovered.status).toBe("published");
      const { ref, sha, stagedCommit, mode } = recovered.result!;
      expect(mode).toBe("wip_snapshot");
      expect(yield* remoteBranchSha(fx.remoteDir, ref.slice("refs/heads/".length))).toBe(sha);
      expect(yield* runGitAsync(fx.remoteDir, ["rev-parse", `${sha}^`])).toBe(stagedCommit);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect(
    "keeps a snapshot open when neither the push nor a read says whether it arrived",
    () => {
      const fx = setupRepoFixture("feat/snapshot-unknown");
      NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
      const offline = `${fx.remoteDir}.offline`;
      // The remote stores the snapshot, then cannot be reached any more.
      installRemoteHook(fx, "post-receive", `mv '${fx.remoteDir}' '${offline}'\nkill -9 $PPID`);

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        const { requestId, preflight } = yield* reviewSnapshot(
          fx,
          "req-unknown",
          "commits_and_wip",
        );
        const decided = yield* Effect.result(
          svc.decideOwnerRequest(requestId, {
            decision: "push_wip_snapshot",
            expectedBindingDigest: preflight.bindingDigest,
          }),
        );
        expect(decided._tag).toBe("Failure");
        expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");

        NodeFS.renameSync(offline, fx.remoteDir);
        yield* svc.reconcileInterrupted();
        expect((yield* svc.getOwnerRequest(requestId)).status).toBe("published");
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("fails a snapshot that the server stopped before sending", () => {
    const fx = setupRepoFixture("feat/snapshot-unsent");

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-unsent", "commits_and_wip");
      yield* store.claimExecution({
        requestId,
        decision: "push_wip_snapshot",
        decidedBy: "owner",
        policyRevision: 0,
        approvedUntrackedPaths: [],
        preflight,
        destinationFingerprint: pushUrlFingerprint(fx.remoteDir),
        fence: null,
      });
      takeRemoteOffline(fx);

      yield* svc.reconcileInterrupted();
      expect(yield* svc.getOwnerRequest(requestId)).toMatchObject({
        status: "failed",
        failureCode: "interrupted_during_publish",
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("does not say that nothing was sent when an older server sent a snapshot", () => {
    const fx = setupRepoFixture("feat/snapshot-upgrade");

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      yield* sql`
        CREATE TRIGGER test_stop_before_outcome BEFORE UPDATE ON jones_worktree_publish_requests
        WHEN NEW.status = 'published'
        BEGIN SELECT RAISE(ABORT, 'injected stop'); END
      `;
      const { requestId } = yield* publishEditedFile(fx, "req-snapshot-upgrade");
      expect(yield* listTransferBranches(fx)).not.toBe("");
      // The older server recorded where it pushed, but not what.
      yield* sql`
        UPDATE jones_worktree_publish_requests
        SET preflight_json = json_remove(preflight_json, '$.sentSnapshot')
      `;

      yield* svc.reconcileInterrupted();
      expect(yield* svc.getOwnerRequest(requestId)).toMatchObject({
        status: "failed",
        failureCode: "publish_outcome_unknown",
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("sends no snapshot for a request that was settled while it was being built", () => {
    const fx = setupRepoFixture("feat/snapshot-settled");

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      // Another server on this database settles the request right after this one claims it.
      yield* sql`
        CREATE TRIGGER test_settled_elsewhere
        AFTER UPDATE OF status ON jones_worktree_publish_requests WHEN NEW.status = 'executing'
        BEGIN
          UPDATE jones_worktree_publish_requests
          SET status = 'failed', failure_code = 'interrupted_during_publish'
          WHERE request_id = NEW.request_id;
        END
      `;
      const { requestId, decided } = yield* publishEditedFile(fx, "req-snapshot-settled");
      expect(decided).toMatchObject({ _tag: "Failure", failure: { code: "git_failed" } });
      expect(yield* listTransferBranches(fx)).toBe("");
      expect(yield* svc.getOwnerRequest(requestId)).toMatchObject({
        status: "failed",
        failureCode: "interrupted_during_publish",
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("shows a snapshot as published when it arrives after recovery gave up on it", () => {
    const fx = setupRepoFixture("feat/snapshot-overtaken");

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      // Another server on this database reads the remote just before the snapshot gets there.
      yield* sql`
        CREATE TRIGGER test_overtaken
        AFTER UPDATE OF preflight_json ON jones_worktree_publish_requests
        WHEN json_extract(NEW.preflight_json, '$.sentSnapshot.sha') IS NOT NULL
        BEGIN
          UPDATE jones_worktree_publish_requests
          SET status = 'failed', failure_code = 'interrupted_during_publish'
          WHERE request_id = NEW.request_id;
        END
      `;
      const { requestId } = yield* publishEditedFile(fx, "req-snapshot-overtaken");
      const settled = yield* svc.getOwnerRequest(requestId);
      expect(settled).toMatchObject({ status: "published", failureCode: null });
      expect(yield* listTransferBranches(fx)).toBe(settled.result!.sha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("keeps a verified snapshot when its temporary folder cannot be removed", () => {
    const fx = setupRepoFixture("feat/snapshot-cleanup");
    const leftover = NodePath.join(fx.tmpDir, "leftover");
    // The push runs this hook while the temporary repository exists.
    const hook = NodePath.join(fx.repoDir, ".git", "hooks", "pre-push");
    NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
    NodeFS.writeFileSync(
      hook,
      `#!/bin/sh
scratch=$(dirname "$(dirname "$GIT_ALTERNATE_OBJECT_DIRECTORIES")")
mkdir -p "$scratch/locked/inner"
chmod 500 "$scratch/locked"
printf %s "$scratch" > '${leftover}'
`,
      { mode: 0o755 },
    );
    testFixture.getStore()!.cleanups.push(() => {
      const scratch = NodeFS.readFileSync(leftover, "utf8");
      if (NodeFS.existsSync(scratch)) NodeFS.chmodSync(NodePath.join(scratch, "locked"), 0o700);
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    });

    return Effect.gen(function* () {
      yield* fx.seed;
      const { decided } = yield* publishEditedFile(fx, "req-snapshot-cleanup");
      expect(NodeFS.existsSync(leftover)).toBe(true);
      expect(decided).toMatchObject({
        _tag: "Success",
        success: { item: { status: "published" } },
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("does not report a snapshot as sent when its branch holds another commit", () => {
    const fx = setupRepoFixture("feat/substituted-snapshot");
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");
    installRemoteHook(
      fx,
      "post-receive",
      'while read old new ref; do git update-ref "$ref" refs/heads/main; done\nkill -9 $PPID',
    );

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-swap", "commits_and_wip");
      const decided = yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "push_wip_snapshot",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect(decided._tag).toBe("Failure");
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("leaves no local reference to a snapshot that only the remote holds", () => {
    const fx = setupRepoFixture("feat/snapshot-reference");
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "app.ts"), "export const v = 'wip';\n");

    return Effect.gen(function* () {
      const before = yield* readGitRefState(fx.worktreeDir);
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-first", "commits_and_wip");
      const published = yield* svc.decideOwnerRequest(requestId, {
        decision: "push_wip_snapshot",
        expectedBindingDigest: preflight.bindingDigest,
      });
      expect(published.item.status).toBe("published");
      expect(yield* readGitRefState(fx.worktreeDir)).toEqual(before);
      yield* runGitAsync(fx.worktreeDir, ["fsck", "--no-reflogs"]);
      const next = yield* reviewSnapshot(fx, "req-second", "commits_and_wip");
      expect(next.preflight).toMatchObject({ unpushedCount: 1, blockers: [] });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect(
    "records a published branch locally only when origin fetches from the same place",
    () => {
      const branch = "feat/tracking";
      const fx = setupRepoFixture(branch);
      const tracked = `refs/remotes/origin/${branch}`;

      return Effect.gen(function* () {
        yield* fx.seed;
        const first = yield* attemptBranchPublish(fx, "owner_push_branch", "req-tracking-1");
        expect(first.status).toBe("published");
        const publishedSha = template.taskHead;
        expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", tracked])).toBe(publishedSha);

        const fork = pushToFork(fx);
        const forkSha = yield* commitOnCheckout(fx, 5);
        const second = yield* attemptBranchPublish(fx, "owner_push_branch", "req-tracking-2");
        expect(second.status).toBe("published");
        expect(yield* remoteBranchSha(fork, branch)).toBe(forkSha);
        expect(yield* runGitAsync(fx.worktreeDir, ["rev-parse", tracked])).toBe(publishedSha);
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect.each([true, false])(
    "leaves another local branch alone that an old fetch setting names (changed back: %s)",
    (changedBack) => {
      const branch = "feat/old-mapping";
      const fx = setupRepoFixture(branch);

      return Effect.gen(function* () {
        yield* runGitAsync(fx.repoDir, ["branch", "other", "main"]);
        yield* runGitAsync(fx.repoDir, ["switch", "other"]);
        yield* runGitAsync(fx.repoDir, ["commit", "--allow-empty", "-m", "only here"]);
        yield* runGitAsync(fx.repoDir, ["switch", "main"]);
        const otherSha = yield* runGitAsync(fx.repoDir, ["rev-parse", "other"]);
        yield* runGitAsync(fx.repoDir, [
          "config",
          "remote.origin.fetch",
          `+refs/heads/${branch}:refs/heads/other`,
        ]);
        if (changedBack) {
          testFixture.getStore()!.beforePush = () =>
            void runGit(fx.repoDir, [
              "config",
              "remote.origin.fetch",
              "+refs/heads/*:refs/remotes/origin/*",
            ]);
        }
        yield* fx.seed;
        const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-old-mapping");
        expect(attempt).toMatchObject({ failure: null, status: "published" });
        expect(yield* runGitAsync(fx.repoDir, ["rev-parse", "other"])).toBe(otherSha);
      }).pipe(Effect.provide(fx.layer));
    },
  );
});

describe.concurrent("WorktreePublishService lost push answers", () => {
  // The remote drops the connection while it works, and has stored nothing when it is read.
  const dropConnection = (fx: RepoFixture) => {
    connectThroughScript(fx, "");
    return installRemoteHook(fx, "pre-receive", "kill -9 $PPID");
  };

  it.effect.each(["hand_over", "owner_push_branch"] as const)(
    "waits for a branch that arrives after the connection dropped (%s)",
    (mode) => {
      const branch = "feat/dropped-connection";
      const fx = setupRepoFixture(branch);
      const headSha = template.taskHead;
      const reconnect = dropConnection(fx);

      return Effect.gen(function* () {
        yield* fx.seed;
        const svc = yield* WorktreePublish.WorktreePublish;
        const attempt = yield* attemptBranchPublish(fx, mode, "req-dropped-connection");
        expect(attempt).toMatchObject({ status: "executing", failure: { code: "git_failed" } });
        const locked = (yield* svc.checkBranchFenced(fx.worktreeDir, branch)) !== null;
        expect(locked).toBe(mode === "hand_over");

        reconnect();
        yield* runGitAsync(fx.worktreeDir, [
          "push",
          fx.remoteDir,
          `${headSha}:refs/heads/${branch}`,
        ]);
        yield* TestClock.adjust("5 minutes");
        // Confirming the lock first ends one wait early.
        const settled = yield* svc
          .getPeerStatus(fx.peer, attempt.requestId, 25_000)
          .pipe(Effect.repeat({ until: ({ status }) => status !== "executing" }));
        expect(settled).toMatchObject({
          status: "published",
          result: { sha: headSha, ownership: mode === "hand_over" ? "transferred" : "origin" },
        });
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("ends a snapshot as unknown when its connection dropped and it never shows up", () => {
    const fx = setupRepoFixture("feat/dropped-snapshot");
    dropConnection(fx);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId } = yield* publishEditedFile(fx, "req-dropped-snapshot");
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");
      yield* TestClock.adjust("5 minutes");
      expect(yield* svc.getPeerStatus(fx.peer, requestId, 25_000)).toMatchObject({
        status: "failed",
        failureCode: "publish_outcome_unknown",
      });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("keeps a handover locked when its branch moved on before anyone could look", () => {
    const branch = "feat/moved-on";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-moved-on");
      const headSha = preflight.headSha!;
      const tree = yield* runGitAsync(fx.worktreeDir, ["rev-parse", "HEAD^{tree}"]);
      const peerSha = yield* runGitAsync(fx.worktreeDir, [
        "commit-tree",
        tree,
        "-p",
        headSha,
        "-m",
        "peer",
      ]);
      yield* runGitAsync(fx.worktreeDir, ["push", "origin", `${peerSha}:refs/peer/work`]);
      // The remote stores the branch, the peer builds on it, and the answer never arrives.
      installRemoteHook(
        fx,
        "post-receive",
        `git update-ref refs/heads/${branch} ${peerSha}\nkill -9 $PPID`,
      );
      yield* Effect.result(
        svc.decideOwnerRequest(requestId, {
          decision: "hand_over",
          expectedBindingDigest: preflight.bindingDigest,
        }),
      );
      expect((yield* svc.getOwnerRequest(requestId)).status).toBe("executing");

      yield* svc.reconcileInterrupted();
      expect(yield* svc.getOwnerRequest(requestId)).toMatchObject({
        status: "failed",
        failureCode: "publish_outcome_unknown",
      });
      const fence = (yield* svc.checkBranchFenced(fx.worktreeDir, branch))!;
      expect(fence).toMatchObject({ requestId, state: "preparing" });
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect.each(["ends the request and takes the branch back", "takes the branch back"])(
    "lets another server's decision stand while recovery reads the remote: it %s",
    (decision) => {
      const branch = "feat/two-servers";
      const fx = setupRepoFixture(branch);
      const pause = NodePath.join(fx.tmpDir, "pause");
      connectThroughScript(
        fx,
        `[ -d '${pause}' ] && touch '${pause}/reading'\nwhile [ -d '${pause}' ]; do sleep 0.05; done`,
      );

      return Effect.gen(function* () {
        yield* fx.seed;
        const sql = yield* SqlClient.SqlClient;
        const recovering = yield* WorktreePublish.WorktreePublish;
        const other = Context.get(
          yield* Layer.build(Layer.fresh(WorktreePublish.layer)),
          WorktreePublish.WorktreePublish,
        );
        const { requestId, preflight } = yield* submitIdleTakeover(fx, "req-two-servers");
        const claim = yield* makeWorktreePublishStore(sql).claimExecution({
          requestId,
          decision: "hand_over",
          decidedBy: "owner",
          policyRevision: 0,
          approvedUntrackedPaths: [],
          preflight,
          destinationFingerprint: pushUrlFingerprint(
            yield* runGitAsync(fx.repoDir, ["remote", "get-url", "--push", "origin"]),
          ),
          fence: {
            commonDirDigest: "two-servers",
            projectId: fx.projectId,
            projectTitle: "Demo Repo",
            branchRef: `refs/heads/${branch}`,
            branch,
            checkoutId: preflight.checkoutId,
            holderSessionId: fx.sessionId,
            holderLabel: "Mac Mini",
            residualLocalChanges: false,
          },
        });
        if (claim.status !== "claimed") throw new Error("The request was not claimed.");
        const { fenceId } = claim.fence!;
        // The server pushed and held the branch for the peer, and stopped before it could say so.
        yield* runGitAsync(fx.worktreeDir, ["push", fx.remoteDir, branch]);
        yield* sql`
          UPDATE jones_worktree_takeover_fences
          SET state = 'held', handoff_sha = ${preflight.headSha} WHERE fence_id = ${fenceId}
        `;

        NodeFS.mkdirSync(pause);
        const recovery = yield* Effect.forkChild(Effect.result(recovering.reconcileInterrupted()));
        yield* Effect.promise(() =>
          vi.waitFor(() => NodeFS.accessSync(NodePath.join(pause, "reading")), 10_000),
        );
        const ends = decision.startsWith("ends");
        if (ends) yield* other.decideOwnerRequest(requestId, { decision: "deny" });
        yield* other.reclaimOwnerTakeover(fenceId, { expectedGeneration: 1 });
        NodeFS.rmSync(pause, { recursive: true });

        expect((yield* Fiber.join(recovery))._tag).toBe(ends ? "Success" : "Failure");
        expect((yield* recovering.getOwnerRequest(requestId)).status).toBe(
          ends ? "failed" : "executing",
        );
        yield* recovering.reconcileInterrupted();
        expect(yield* recovering.getPeerStatus(fx.peer, requestId)).toMatchObject({
          status: "failed",
          failureCode: ends ? "publish_outcome_unknown" : "takeover_fence_not_held",
          result: null,
        });
        expect(yield* readFenceRow(fenceId)).toMatchObject({ state: "reclaimed", generation: 2 });
      }).pipe(Effect.provide(fx.layer));
    },
  );

  it.effect("gives a push that outlived the server time to arrive before it judges it", () => {
    const branch = "feat/restart-mid-push";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const store = makeWorktreePublishStore(yield* SqlClient.SqlClient);
      const { requestId, preflight } = yield* reviewSnapshot(fx, "req-restart-mid-push");
      yield* store.claimExecution({
        requestId,
        decision: "push_branch",
        decidedBy: "owner",
        policyRevision: 0,
        approvedUntrackedPaths: [],
        preflight,
        destinationFingerprint: pushUrlFingerprint(fx.remoteDir),
        fence: null,
      });

      yield* Effect.gen(function* () {
        const restarted = yield* WorktreePublish.WorktreePublish;
        yield* TestClock.adjust("4 minutes");
        yield* runGitAsync(fx.worktreeDir, ["push", "origin", branch]);
        yield* TestClock.adjust("1 minute");
        const settled = yield* restarted.getPeerStatus(fx.peer, requestId, 25_000);
        expect(settled).toMatchObject({ status: "published", result: { sha: preflight.headSha } });
      }).pipe(
        Effect.provide(
          Layer.merge(WorktreePublish.layer, WorktreePublishRegistration.reconcileLayer),
        ),
      );
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("fails a push that the owner's own hook stopped before it was sent", () => {
    const branch = "feat/own-hook";
    const fx = setupRepoFixture(branch);
    const hook = NodePath.join(fx.repoDir, ".git", "hooks", "pre-push");
    NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
    NodeFS.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const attempt = yield* attemptBranchPublish(fx, "hand_over", "req-own-hook");
      expect(attempt.status).toBe("failed");
      expect(yield* svc.checkBranchFenced(fx.worktreeDir, branch)).toBeNull();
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
        if (decided._tag === "Failure") {
          expect(decided.failure.code).toBe("unavailable");
        }

        yield* sql`DROP TRIGGER test_fail_fence_abort`;
        yield* svc.reconcileInterrupted();

        const recovered = yield* svc.getOwnerRequest(requestId);
        expect(recovered.status).toBe("failed");
        expect(recovered.failureCode).toBe("publish_outcome_unknown");
        expect((yield* readFenceRow(fence.fenceId))?.state).toBe("preparing");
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
      expect(recovered.failureCode).toBe("publish_outcome_unknown");
      expect((yield* readFenceRow(fence.fenceId))?.state).toBe("preparing");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("settles a push whose outcome was unknown, whatever else fails meanwhile", () => {
    const branch = "feat/unknown-outcome";
    const fx = setupRepoFixture(branch);
    const mainSha = template.mainHead;

    return Effect.gen(function* () {
      yield* fx.seed;
      const svc = yield* WorktreePublish.WorktreePublish;
      const localSha = template.taskHead;
      const removeHook = moveRemoteBranchAfterPush(fx, branch, mainSha);
      const attempt = yield* attemptBranchPublish(fx, "owner_push_branch", "req-unknown-outcome");
      expect(attempt.failure?.code).toBe("git_failed");
      expect(attempt.status).toBe("executing");

      removeHook();
      yield* runGitAsync(fx.worktreeDir, ["push", "origin", `${localSha}:refs/heads/${branch}`]);
      const other = yield* reviewSnapshot(fx, "req-unrelated");
      const failOther = Effect.gen(function* () {
        const decided = yield* Effect.result(
          svc.decideOwnerRequest(other.requestId, {
            decision: "push_wip_snapshot",
            expectedBindingDigest: (yield* svc.getOwnerRequest(other.requestId, { refresh: true }))
              .preflight!.bindingDigest,
            approvedUntrackedPaths: ["missing.txt"],
          }),
        );
        expect(decided._tag === "Failure" && decided.failure.code).toBe("precondition_failed");
      });
      yield* TestClock.adjust("2 minutes");
      yield* failOther;
      yield* TestClock.adjust("2 minutes");
      yield* failOther;
      yield* TestClock.adjust("1 minute");
      // The test clock stands still here, so only a settled request ends the wait.
      const settled = yield* svc.getPeerStatus(fx.peer, attempt.requestId, 25_000);
      expect(settled.status).toBe("published");
      expect(settled.result?.sha).toBe(localSha);
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect("settles a request although another one cannot be read", () => {
    const branch = "feat/unreadable-neighbour";
    const fx = setupRepoFixture(branch);

    return Effect.gen(function* () {
      yield* fx.seed;
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* WorktreePublish.WorktreePublish;
      const unreadable = yield* reviewSnapshot(fx, "req-unreadable");
      yield* sql`
        UPDATE jones_worktree_publish_requests
        SET status = 'executing', checkout_id = 'another checkout', preflight_json = '{'
        WHERE request_id = ${unreadable.requestId}
      `;
      const readable = yield* reviewSnapshot(fx, "req-readable");
      yield* sql`
        UPDATE jones_worktree_publish_requests SET status = 'executing'
        WHERE request_id = ${readable.requestId}
      `;

      const recovery = yield* Effect.result(svc.reconcileInterrupted());
      expect(recovery._tag === "Failure" && recovery.failure.code).toBe("unavailable");
      expect((yield* svc.getOwnerRequest(readable.requestId)).status).toBe("failed");
    }).pipe(Effect.provide(fx.layer));
  });

  it.effect(
    "preserves a takeover whose post-push verification failed until recovery can read the remote",
    () => {
      const branch = "feat/verification-fails";
      const fx = setupRepoFixture(branch);
      const mainSha = template.mainHead;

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
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBe(mainSha);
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
        yield* runGitAsync(fx.worktreeDir, [
          "push",
          "origin",
          `${preflight.headSha}:refs/heads/${branch}`,
        ]);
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

// Not concurrent: these change the environment of every Git command in this process.
describe("WorktreePublishService remote chosen outside the repository", () => {
  it.effect.each(["the system configuration", "an included file", "the environment"] as const)(
    "publishes where Git pushes when %s names the remote",
    (source) => {
      const branch = "feat/chosen-elsewhere";
      const fx = setupRepoFixture(branch);
      const fork = NodePath.join(fx.tmpDir, "fork.git");
      NodeFS.cpSync(template.remote, fork, { recursive: true });
      const chosen = NodePath.join(fx.tmpDir, "chosen.gitconfig");
      const including = NodePath.join(fx.tmpDir, "including.gitconfig");
      NodeFS.writeFileSync(chosen, "[remote]\n\tpushDefault = fork\n");
      NodeFS.writeFileSync(including, `[include]\n\tpath = ${chosen}\n`);
      const settings = {
        "the system configuration": { GIT_CONFIG_SYSTEM: chosen, GIT_CONFIG_NOSYSTEM: "0" },
        "an included file": { GIT_CONFIG_GLOBAL: including },
        "the environment": {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "remote.pushDefault",
          GIT_CONFIG_VALUE_0: "fork",
        },
      }[source];
      testFixture.getStore()!.cleanups.push(() => vi.unstubAllEnvs());

      return Effect.gen(function* () {
        yield* runGitAsync(fx.repoDir, ["remote", "add", "fork", fork]);
        for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
        yield* fx.seed;
        const attempt = yield* attemptBranchPublish(fx, "auto_clean_push", "req-chosen-elsewhere");
        expect(attempt.status).toBe("published");
        expect(yield* remoteBranchSha(fork, branch)).toBe(template.taskHead);
        expect(yield* remoteBranchSha(fx.remoteDir, branch)).toBeNull();
      }).pipe(Effect.provide(fx.layer));
    },
  );

  // Each hook refuses a push to origin.
  it.effect.each([
    { situation: "the server's own settings choose the hook folder", sent: false },
    { situation: "the temporary folder is a relative path", sent: false },
    { situation: "the temporary folder is missing", sent: false },
    { situation: "the hook's interpreter is missing", sent: false },
    { situation: "the hook is not executable", sent: true },
    { situation: "Git is too old to run the hook", sent: false },
    { situation: "Git is too old, and there is no hook", sent: true },
  ] as const)(
    "lets Git's own rules decide about the hook when $situation",
    ({ situation, sent }) => {
      const branch = "feat/refused-elsewhere";
      const fx = setupRepoFixture(branch);
      const chosen = situation === "the server's own settings choose the hook folder";
      const hooks = chosen
        ? NodePath.join(fx.tmpDir, "hooks")
        : NodePath.join(fx.repoDir, ".git", "hooks");
      NodeFS.mkdirSync(hooks, { recursive: true });
      if (situation !== "Git is too old, and there is no hook") {
        const shell = situation === "the hook's interpreter is missing" ? "/missing/sh" : "/bin/sh";
        NodeFS.writeFileSync(NodePath.join(hooks, "pre-push"), `#!${shell}\n[ "$1" != origin ]\n`, {
          mode: situation === "the hook is not executable" ? 0o644 : 0o755,
        });
      }
      const changeEnvironment = () => {
        if (chosen) vi.stubEnv("GIT_CONFIG_PARAMETERS", `'core.hooksPath=${hooks}'`);
        if (situation.startsWith("the temporary folder")) {
          const folder = NodePath.join(fx.tmpDir, "temporary");
          const relative = situation === "the temporary folder is a relative path";
          if (relative) NodeFS.mkdirSync(folder);
          vi.stubEnv("TMPDIR", relative ? NodePath.relative(process.cwd(), folder) : folder);
        }
        if (situation.startsWith("Git is too old")) {
          const old = NodePath.join(fx.tmpDir, "old-git");
          const git = NodeChildProcess.execFileSync("which", ["git"], { encoding: "utf8" }).trim();
          NodeFS.mkdirSync(old);
          NodeFS.writeFileSync(
            NodePath.join(old, "git"),
            `#!/bin/sh
for last; do :; done
if [ "$last" = version ]; then echo "git version 2.39.5"; exit; fi
exec '${git}' "$@"
`,
            { mode: 0o755 },
          );
          vi.stubEnv("PATH", `${old}:${process.env.PATH}`);
        }
      };
      testFixture.getStore()!.cleanups.push(() => vi.unstubAllEnvs());

      return Effect.gen(function* () {
        yield* fx.seed;
        const { status } = yield* attemptBranchPublish(
          fx,
          "hand_over",
          "req-refused-elsewhere",
          Effect.sync(changeEnvironment),
        );
        expect(status).toBe(sent ? "published" : "failed");
        expect((yield* remoteBranchSha(fx.remoteDir, branch)) !== null).toBe(sent);
      }).pipe(Effect.provide(fx.layer));
    },
  );
});

describe.concurrent("Worktree publish authorization", () => {
  const threadId = ThreadId.make("caller");
  const sourceEnvironmentId = EnvironmentId.make("source");
  const input = { sourceEnvironmentId, requestId: "request" };
  const reader: Invocation.McpInvocationScope = {
    environmentId: EnvironmentId.make("current"),
    requestNamespace: "reader",
    issuedAt: 0,
    capabilities: new Set(["orchestration"]),
    thread: undefined,
    client: { sessionId: "reader", label: "Reader", access: "read-only" },
  };
  const status = {
    requestId: input.requestId,
    status: "pending",
    revision: 1,
    expiresAt: "2026-01-01T00:00:00.000Z",
    result: null,
    failureCode: null,
  } as const;

  it.effect("the MCP write guard refuses each mutation before invoking the publish client", () =>
    Effect.gen(function* () {
      const tools = yield* toolkit;
      const run = <Name extends keyof typeof toolkit.tools>(
        name: Name,
        args: Parameters<typeof tools.handle<Name>>[1],
      ) =>
        tools.handle(name, args).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
        );
      const denied = { code: "capability_denied" };
      expect(
        yield* run("t3_worktree_publish_request", {
          sourceEnvironmentId,
          threadId,
          reason: "Snapshot",
          clientRequestId: "request",
        }),
      ).toMatchObject(denied);
      expect(yield* run("t3_worktree_publish_cancel", input)).toMatchObject(denied);
      expect(
        yield* run("t3_worktree_takeover_release", { ...input, releaseSha: "a".repeat(40) }),
      ).toMatchObject(denied);
      expect(yield* run("t3_worktree_publish_status", input)).toEqual(status);
    }).pipe(
      Effect.provide(Access.HandlersLayer.layer(handlersLayer)),
      Effect.provideService(Invocation.McpInvocationContext, reader),
      Effect.provideService(Client.WorktreePublishClient, {
        requestPublish: () => Effect.succeed(status),
        cancel: () => Effect.succeed({ ...status, status: "cancelled" }),
        releaseTakeover: (_scope, request) =>
          Effect.succeed({
            fenceId: "fence",
            state: "release_requested",
            generation: 1,
            releaseSha: request.releaseSha,
          }),
        getStatus: () => Effect.succeed(status),
      }),
      Effect.provide(liveThreadsLayer),
    ),
  );

  it.effect(
    "publish client checks outside access, thread liveness and link origin before transport",
    () =>
      Effect.gen(function* () {
        const client = yield* Client.WorktreePublishClient;
        const caller = (id: ThreadId): Invocation.McpInvocationScope => ({
          ...reader,
          client: undefined,
          thread: {
            threadId: id,
            providerInstanceId: liveThreadShell(id).providerInstanceId,
            providerSessionId: "caller",
          },
        });
        expect((yield* client.cancel(reader, input).pipe(Effect.flip)).code).toBe(
          "capability_denied",
        );
        expect((yield* client.cancel(caller(threadId), input).pipe(Effect.flip)).code).toBe(
          "parent_not_active",
        );
        const fenced = caller(ThreadId.make("linked"));
        expect((yield* client.cancel(fenced, input).pipe(Effect.flip)).code).toBe(
          "capability_denied",
        );
        expect((yield* client.getStatus(fenced, input).pipe(Effect.flip)).code).toBe(
          "capability_denied",
        );
      }).pipe(
        Effect.provide(
          Client.layer.pipe(
            Layer.updateService(Threads.ThreadManagementService, (threads) => ({
              ...threads,
              getThreadShell: (id) =>
                Effect.succeed(
                  id === threadId
                    ? liveThreadShell(id, { activeRunId: null })
                    : {
                        ...liveThreadShell(id),
                        linkOrigin: { sessionId: "peer", label: "Peer", access: "auto" },
                      },
                ),
            })),
            Layer.provide(liveThreadsLayer),
          ),
        ),
      ),
  );

  it.live(
    "peer routes allow status reads and require write access for submit, cancel and release",
    () =>
      Effect.gen(function* () {
        const services = yield* Layer.build(layerEnvironmentAuth("publish-route-"));
        const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
        const routes = routeLayer.pipe(
          Layer.provide(WorktreePublish.layer.pipe(Layer.provide(Sqlite.layerMemory))),
          Layer.provide(Layer.succeedContext(services)),
          Layer.provideMerge(HttpServer.layerServices),
        );
        const { handler } = yield* Effect.acquireRelease(
          Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
          ({ dispose }) => Effect.promise(dispose),
        );
        for (const access of ["read-only", "auto"] as const) {
          const session = yield* auth.issueMcpClientSession({
            label: "Peer",
            access,
            peerLink: true,
            client: { deviceType: "bot" },
          });
          const send = (method: string, path: string) =>
            Effect.promise(() =>
              handler(
                new Request(`http://localhost${WORKTREE_PUBLISH_PEER_BASE}/${path}`, {
                  method,
                  headers: { authorization: `Bearer ${session.token}` },
                }),
              ),
            );
          // An authorized request reaches input validation or the empty request store.
          expect((yield* send("GET", "requests/request")).status).toBe(404);
          expect((yield* send("POST", "requests")).status).toBe(access === "read-only" ? 403 : 400);
          expect((yield* send("POST", "requests/request/cancel")).status).toBe(
            access === "read-only" ? 403 : 404,
          );
          expect((yield* send("POST", "takeovers/request/release")).status).toBe(
            access === "read-only" ? 403 : 400,
          );
        }
      }).pipe(Effect.scoped),
  );
});
