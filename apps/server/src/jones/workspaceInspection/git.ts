// oxlint-disable effecttsgo/node-builtin-import -- A bounded Git child with an isolated environment.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const gitOutputLimit = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const gitEnvironment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: NodeOS.homedir(),
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  LC_ALL: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
});

interface Options {
  readonly input?: string | Uint8Array;
  readonly limit?: number;
  readonly global?: boolean;
  readonly checkIgnore?: boolean;
  readonly allowMissing?: boolean;
  readonly indexFile?: string;
}

// Write-capable commands are used only against explicitly owned snapshot destinations.
export function makeBoundedGit(deadline: number, signal: AbortSignal, stepMs: number) {
  const environment = gitEnvironment();
  const bytes = (root: string, args: readonly string[], options: Options = {}) =>
    new Promise<Buffer>((resolve, reject) => {
      const timeout = Math.floor(Math.min(stepMs, deadline - performance.now()));
      if (timeout <= 0 || signal.aborted) {
        reject(new Error("Git inspection deadline elapsed."));
        return;
      }
      const child = NodeChildProcess.execFile(
        "git",
        [
          "--no-pager",
          "--no-optional-locks",
          "--no-replace-objects",
          ...(options.checkIgnore ? [] : ["--literal-pathspecs"]),
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.untrackedCache=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.attributesFile=/dev/null",
          "-C",
          root,
          ...args,
        ],
        {
          env: {
            ...environment,
            ...(options.global ? { GIT_CONFIG_GLOBAL: undefined } : {}),
            ...(options.indexFile === undefined ? {} : { GIT_INDEX_FILE: options.indexFile }),
          },
          encoding: "buffer",
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: options.limit ?? gitOutputLimit,
          signal,
        },
        (error, stdout) => {
          if (error !== null && !(options.allowMissing && error.code === 1)) reject(error);
          else resolve(stdout);
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    });
  const text = async (root: string, args: readonly string[], options?: Options) =>
    utf8.decode(await bytes(root, args, options));
  return {
    bytes,
    text,
    assertActive() {
      if (performance.now() >= deadline || signal.aborted)
        throw new Error("Workspace inspection deadline elapsed.");
    },
    defaultExcludes: NodePath.join(
      environment.XDG_CONFIG_HOME || NodePath.join(NodeOS.homedir(), ".config"),
      "git",
      "ignore",
    ),
  };
}

export type Git = ReturnType<typeof makeBoundedGit>;

export const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const nul = (value: string) => value.split("\0").filter((item) => item !== "");

export async function globalExcludes(git: Git, root: string) {
  const value = await git.text(
    root,
    ["config", "--null", "--global", "--includes", "--path", "--get", "core.excludesFile"],
    { global: true, allowMissing: true, limit: 4096 },
  );
  const configured = nul(value)[0];
  return configured === undefined ? git.defaultExcludes : NodePath.resolve(root, configured);
}

export interface NativeCheckout {
  readonly root: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
}

export async function nativeCheckouts(git: Git, root: string) {
  const out = await git.text(root, ["worktree", "list", "--porcelain", "-z"]);
  return out.split("\0\0").flatMap((record): NativeCheckout[] => {
    const [location, ...fields] = nul(record);
    if (!location?.startsWith("worktree ") || fields.includes("bare")) return [];
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice(18);
    const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5);
    return [
      {
        root: NodePath.normalize(location.slice(9)),
        head: head !== undefined && oid.test(head) && !/^0+$/.test(head) ? head : null,
        branch:
          branch !== undefined && branch.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(branch)
            ? branch
            : null,
        detached: fields.includes("detached"),
      },
    ];
  });
}

export async function resolveBase(git: Git, root: string, base: string | undefined) {
  // Only immutable IDs and named refs are accepted. Revision expressions can
  // inspect other trees or interpret caller-supplied reflog selectors.
  if (
    base !== undefined &&
    !oid.test(base) &&
    (!/^(?:refs\/(?:heads|tags|remotes)\/)?[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(base) ||
      base.includes("..") ||
      base.endsWith("/") ||
      base.includes("//"))
  ) {
    return null;
  }
  const result = await git.text(
    root,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base ?? "@{upstream}"}^{commit}`],
    { allowMissing: true, limit: 1024 },
  );
  const id = result.trim();
  return oid.test(id) ? id : null;
}

export async function workingStatus(git: Git, root: string, excludes: string) {
  // Status may use a clean filter when index stat data differs. Neutralize each
  // configured driver, including long-running processes and required filters.
  const keys = nul(
    await git.text(
      root,
      [
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        "^filter\\..*\\.(clean|smudge|process|required)$",
      ],
      { allowMissing: true, limit: 32 * 1024 },
    ),
  );
  const filters = [...new Set(keys)].flatMap((key) => [
    "-c",
    `${key}=${key.endsWith(".required") ? "false" : ""}`,
  ]);
  const status = await git.text(root, [
    ...filters,
    "-c",
    `core.excludesFile=${excludes}`,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--ignore-submodules=all",
    "--ignored=matching",
  ]);
  return nul(status).map((record) => ({
    path: record.slice(3).replace(/\/$/, ""),
    ignored: record.startsWith("!! "),
    staged: record[0] !== " " && record[0] !== "?" && record[0] !== "!",
    unstaged: record[1] !== " " && record[1] !== "?" && record[1] !== "!",
    untracked: record.startsWith("?? "),
  }));
}
