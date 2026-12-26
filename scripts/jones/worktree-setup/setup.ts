// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  availableLineage,
  completionObservation,
  recordCompletion,
} from "../../../apps/server/src/jones/workspaceRetirement/CompletionObservation.ts";

import {
  createLocalMacAdmission,
  producerEnvironment,
  UnknownSamplerClosure,
  type LocalMacAdmission,
} from "./local-mac-admission.ts";

const GIB = 1024n ** 3n;
// pnpm prints this once, at the top of a long list, so the bounded failure tail
// drops it. Setup keeps the cause and the fix instead.
const RELEASE_AGE_CODE = "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION";
const RELEASE_AGE_ADVICE = [
  `Cause: a locked package version is younger than this host's pnpm minimumReleaseAge (${RELEASE_AGE_CODE}). pnpm lists only the first few.`,
  "Fix: run `node scripts/jones/ci/release-age.mjs --all` to list every such version, then land them as exact entries in pnpm-workspace.yaml minimumReleaseAgeExclude through a pull request (`--all --write` regenerates the block). Leave the host pnpm policy alone.",
].join("\n");

/** Say how to reach `vp` and `pnpm` when PATH lacks them; undefined when both resolve. */
export function toolPathAdvice(
  worktree: string,
  projectRoot: string | undefined,
  { searchPath = process.env.PATH ?? "", home = NodeOS.homedir() } = {},
): string | undefined {
  const holds = (directory: string, tool: string) =>
    ["", ".cmd", ".exe"].some((suffix) =>
      NodeFS.existsSync(NodePath.join(directory, `${tool}${suffix}`)),
    );
  const missing = (tool: string) =>
    !searchPath.split(NodePath.delimiter).some((entry) => entry !== "" && holds(entry, tool));
  const absent = ["vp", "pnpm"].filter(missing);
  if (absent.length === 0) return undefined;
  const directories: Record<string, string | undefined> = {};
  if (absent.includes("vp")) {
    // An agent host may have no global vp; then only installed checkouts carry one.
    const parent = NodePath.dirname(worktree);
    const siblings = NodeFS.readdirSync(parent).sort();
    directories.vp = [
      worktree,
      ...(projectRoot ? [projectRoot] : []),
      ...siblings.map((name) => NodePath.join(parent, name)),
    ]
      .map((checkout) => NodePath.join(checkout, "node_modules", ".bin"))
      .find((directory) => holds(directory, "vp"));
  }
  if (absent.includes("pnpm")) {
    const manifest = NodePath.join(worktree, "package.json");
    const version = NodeFS.existsSync(manifest)
      ? /"packageManager":\s*"pnpm@([^"+]+)/.exec(NodeFS.readFileSync(manifest, "utf8"))?.[1]
      : undefined;
    // Vite+ downloads the pinned pnpm to one of these. A checkout's own vp needs it for `vp i`.
    if (version)
      directories.pnpm = [
        NodePath.join(home, ".local", "share", "vite-plus"),
        NodePath.join(home, ".vite-plus"),
      ]
        .map((data) => NodePath.join(data, "package_manager", "pnpm", version, "pnpm", "bin"))
        .find((directory) => holds(directory, "pnpm"));
  }
  const found = absent.flatMap((tool) => directories[tool] ?? []);
  const unknown = absent.filter((tool) => !directories[tool]);
  const lines = [`Not on PATH: ${absent.join(", ")}.`];
  if (found.length > 0)
    lines.push(
      `For this shell only: export PATH=${found.map((directory) => JSON.stringify(directory)).join(":")}:"$PATH"`,
    );
  if (unknown.length > 0)
    lines.push(
      `No copy found of: ${unknown.join(", ")}. Install vp as README.md#install-vp describes; it manages pnpm.`,
    );
  return lines.join("\n");
}

type Options = { install: boolean; warm: boolean; reserve: bigint; peak: bigint };
type Runner = (
  command: string,
  args: string[],
  options: NodeChildProcess.SpawnOptions,
) => number | null | Promise<number | null>;
type Dependencies = {
  available: (destination: string) => bigint;
  run: Runner;
  report: (message: string) => void;
  afterInstall?: () => void;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  admission?: LocalMacAdmission;
};

export function parseOptions(args: string[]): Options {
  const options: Options = { install: false, warm: false, reserve: 30n * GIB, peak: 10n * GIB };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (seen.has(arg)) throw new Error(`Duplicate option: ${arg}`);
    seen.add(arg);
    if (arg === "--install") options.install = true;
    else if (arg === "--warm") options.warm = true;
    else if (arg === "--reserve-gib" || arg === "--peak-gib") {
      const value = args[++index];
      const minimum = arg === "--reserve-gib" ? 30n : 10n;
      if (!value || !/^[1-9][0-9]*$/.test(value) || BigInt(value) < minimum) {
        throw new Error(`${arg} requires an integer of at least ${minimum} GiB`);
      }
      if (arg === "--reserve-gib") options.reserve = BigInt(value) * GIB;
      else options.peak = BigInt(value) * GIB;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.warm && !options.install)
    throw new Error("--warm requires --install in the same invocation");
  return options;
}

export function availableBytes(destination: string): bigint {
  let ancestor = NodePath.resolve(destination);
  for (;;) {
    try {
      // stat follows symlinks so the measured volume is the actual destination.
      NodeFS.statSync(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = NodePath.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  const stats = NodeFS.statfsSync(ancestor, { bigint: true });
  if (stats.bavail < 0n || stats.bsize <= 0n) throw new Error("Invalid filesystem capacity");
  return stats.bavail * stats.bsize;
}

function linkEnvironment(projectRoot: string, worktree: string, report: Dependencies["report"]) {
  // Env files live as real files in the main checkout; worktrees only get
  // symlinks to them. Only a symlink is ever replaced, so a real env file is
  // never deleted, including when this runs in the main checkout itself.
  for (const file of [".env", NodePath.join("infra", "relay", ".env")]) {
    const source = NodePath.join(projectRoot, file);
    const sourceStat = NodeFS.lstatSync(source, { throwIfNoEntry: false });
    if (!sourceStat) continue;
    if (!sourceStat.isFile()) {
      report(`Skipping ${file}: ${source} is not a regular file.`);
      continue;
    }
    const target = NodePath.join(worktree, file);
    const existing = NodeFS.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isSymbolicLink()) continue;
    if (existing) NodeFS.rmSync(target);
    NodeFS.symlinkSync(source, target);
  }
}

export async function setupWorktree(
  args: string[],
  projectRoot: string | undefined,
  worktree: string,
  dependencies: Dependencies,
): Promise<number> {
  const options = parseOptions(args);
  if (!projectRoot) {
    throw new Error("T3CODE_PROJECT_ROOT is not set. Run this through the t3.json setup action.");
  }
  const signal = dependencies.signal ?? new AbortController().signal;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Preinstall admission reads the physical OS before application dependencies exist.
  const mac = (dependencies.platform ?? NodeOS.platform()) === "darwin";
  const admission = dependencies.admission ?? createLocalMacAdmission();
  async function admit(producer: string) {
    signal.throwIfAborted();
    const attempt = {};
    const receipt = mac ? await admission.collect(attempt, signal) : undefined;
    let available: bigint;
    try {
      available = dependencies.available(worktree);
      if (typeof available !== "bigint" || available < 0n) throw new Error("Invalid capacity");
    } catch {
      throw new Error(
        `${producer} refused: capacity unknown for ${worktree}; reserve=${options.reserve} peak=${options.peak} bytes. No cleanup performed.`,
      );
    }
    if (available < options.reserve + options.peak) {
      throw new Error(
        `${producer} refused: ${worktree} available=${available} reserve=${options.reserve} peak=${options.peak} bytes. No cleanup performed.`,
      );
    }
    signal.throwIfAborted();
    return () => {
      signal.throwIfAborted();
      if (receipt) admission.consume(receipt, attempt, signal);
    };
  }
  if (options.install) {
    dependencies.report(
      "Storage admission covers the worktree filesystem; separately configured shared package stores are not measured.",
    );
    const launchInstall = await admit("Install");
    launchInstall();
    // Resolve vp through shell PATH, including Windows command shims.
    // Pass pnpm's confirmation flag through vp; closed stdin makes other prompts fail instead of hang.
    // Require the locked dependency graph: a stale lockfile must fail, never be rewritten.
    const status = await dependencies.run("vp i --frozen-lockfile -- --yes", [], {
      cwd: worktree,
      shell: true,
      ...(mac ? { env: producerEnvironment("install") } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (status !== 0) return status ?? 1;
    dependencies.afterInstall?.();
  }
  linkEnvironment(projectRoot, worktree, dependencies.report);
  if (options.warm) {
    const launchWarm = await admit("Cache warm");
    launchWarm();
    return (
      (await dependencies.run(
        process.execPath,
        [NodePath.join(worktree, "apps", "web", "scripts", "warm-dep-cache.ts")],
        {
          ...(mac ? { env: producerEnvironment("warm") } : {}),
          cwd: worktree,
          stdio: ["ignore", "pipe", "pipe"],
        },
      )) ?? 1
    );
  }
  return 0;
}

function reportStoreFilesystem(worktree: string, report: Dependencies["report"]) {
  // pnpm cannot clone or hardlink across filesystems, so a store on another
  // device silently turns every worktree install into a full copy.
  const storeDir: unknown = JSON.parse(
    NodeFS.readFileSync(NodePath.join(worktree, "node_modules", ".modules.yaml"), "utf8"),
  ).storeDir;
  if (
    typeof storeDir === "string" &&
    NodeFS.statSync(storeDir).dev !== NodeFS.statSync(NodePath.join(worktree, "node_modules")).dev
  ) {
    report(
      [
        "",
        "WARNING: the pnpm store is on a different filesystem than this worktree.",
        `  store:    ${storeDir}`,
        `  worktree: ${worktree}`,
        "pnpm cannot hardlink or clone across filesystems, so it copied every package into node_modules.",
        "Fix: put the store on the worktree's filesystem, for example:",
        `  pnpm config set store-dir ${JSON.stringify(NodePath.join(NodePath.dirname(worktree), ".pnpm-store"))} --global`,
        "",
      ].join("\n"),
    );
  }
}

type LifecycleDependencies = {
  platform?: NodeJS.Platform;
  admission?: LocalMacAdmission;
  available: Dependencies["available"];
  spawn: typeof NodeChildProcess.spawn;
  report: Dependencies["report"];
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
  /** Test seam for the optional completion sink; production uses its bounded default. */
  record?: typeof recordCompletion;
  /** Test seam; production reads this process's PATH and home. */
  toolAdvice?: typeof toolPathAdvice;
};

export async function runSetupWorktree(
  args: string[],
  projectRoot: string | undefined,
  worktree: string,
  dependencies: LifecycleDependencies = {
    available: availableBytes,
    spawn: NodeChildProcess.spawn,
    report: (message) => process.stderr.write(`${message}\n`),
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Promise<number> {
  // T3 runs setup in the background, so agents can start before it ends.
  // `setup-running` holds this PID until setup ends with `setup-done` or
  // `setup-failed`, so agents wait instead of racing it with their own `vp i`.
  const markerDir = NodePath.join(worktree, ".t3");
  const runningMarker = NodePath.join(markerDir, "setup-running");
  const doneMarker = NodePath.join(markerDir, "setup-done");
  const failedMarker = NodePath.join(markerDir, "setup-failed");
  const unfinalizedMarker = NodePath.join(markerDir, "setup-unfinalized");
  if (
    NodeFS.existsSync(unfinalizedMarker) &&
    NodeFS.readFileSync(unfinalizedMarker, "utf8") === "sampler_closure_unknown\n"
  ) {
    throw new UnknownSamplerClosure(
      "Prior sampler closure is unresolved; setup cannot be replayed.",
    );
  }
  NodeFS.rmSync(doneMarker, { force: true });
  NodeFS.rmSync(failedMarker, { force: true });
  NodeFS.mkdirSync(markerDir, { recursive: true });
  NodeFS.writeFileSync(runningMarker, `${process.pid}\n`);
  // This small obligation survives abrupt exit; optional metadata must not fail setup.
  try {
    NodeFS.writeFileSync(unfinalizedMarker, "setup_unfinalized\n");
  } catch {
    dependencies.report("Setup finalization marker unavailable.");
  }
  let toolAdvice: string | undefined;
  try {
    toolAdvice = (dependencies.toolAdvice ?? toolPathAdvice)(worktree, projectRoot);
  } catch {
    // Advice is optional; an unreadable neighbor directory must not fail setup.
  }
  if (toolAdvice) dependencies.report(toolAdvice);
  let failureDetail = "";
  let unknownClosure = false;
  const abortController = new AbortController();
  const recordException = (error: Error) => {
    failureDetail = error.stack ?? String(error);
  };
  const finish = (code: number) => {
    if (code === 0) NodeFS.writeFileSync(doneMarker, "");
    else NodeFS.writeFileSync(failedMarker, `Setup exited with code ${code}.\n${failureDetail}\n`);
    NodeFS.rmSync(runningMarker, { force: true });
  };
  process.on("uncaughtExceptionMonitor", recordException);
  process.on("exit", finish);
  // A cancelled setup must still leave a marker, or agents would wait forever.
  // Forward cancellation to the active producer and wait for output closure.
  // A child left by the shell can hold output open after the shell exits, so
  // no completion marker appears while that child can still write outputs.
  let cancelSignal: NodeJS.Signals | undefined;
  let activeProducer: NodeChildProcess.ChildProcess | undefined;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const cancel = (signal: NodeJS.Signals) => {
    cancelSignal = signal;
    abortController.abort();
    failureDetail = `Cancelled by ${signal}.`;
    if (activeProducer) activeProducer.kill(signal);
  };
  const handlers = signals.map((signal) => () => cancel(signal));
  signals.forEach((signal, index) => process.on(signal, handlers[index]!));
  let status = 1;
  try {
    if (cancelSignal) {
      failureDetail = `Cancelled by ${cancelSignal}.`;
      return status;
    }
    status = await setupWorktree(args, projectRoot, worktree, {
      ...(dependencies.platform === undefined ? {} : { platform: dependencies.platform }),
      ...(dependencies.admission === undefined ? {} : { admission: dependencies.admission }),
      signal: abortController.signal,
      available: dependencies.available,
      report: dependencies.report,
      afterInstall: () => reportStoreFilesystem(worktree, dependencies.report),
      run: async (command, commandArgs, options) => {
        abortController.signal.throwIfAborted();
        const child = dependencies.spawn(command, commandArgs, options);
        activeProducer = child;
        let output = "";
        let releaseAgeViolation = false;
        let spawnError: Error | undefined;
        child.on("error", (error) => {
          spawnError = error;
        });
        // Piped output keeps a bounded failure tail and makes `close`, rather
        // than the shell's `exit`, the completion boundary.
        for (const [source, target] of [
          [child.stdout, dependencies.stdout],
          [child.stderr, dependencies.stderr],
        ] as const) {
          source?.setEncoding("utf8");
          // Each stream carries its last 64 characters so a code split across chunks is found.
          let carried = "";
          source?.on("data", (chunk: string) => {
            target.write(chunk);
            output = (output + chunk).slice(-8_000);
            const scanned = carried + chunk;
            releaseAgeViolation ||= scanned.includes(RELEASE_AGE_CODE);
            carried = scanned.slice(-64);
          });
        }
        const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
        activeProducer = undefined;
        if (code !== 0 || cancelSignal || spawnError) {
          failureDetail = cancelSignal
            ? `Cancelled by ${cancelSignal}.`
            : spawnError
              ? (spawnError.stack ?? String(spawnError))
              : [
                  ...(releaseAgeViolation ? [RELEASE_AGE_ADVICE, ""] : []),
                  // 127 is the shell's "command not found".
                  ...(code === 127 && toolAdvice ? [toolAdvice, ""] : []),
                  output.trimEnd().split("\n").slice(-30).join("\n"),
                ].join("\n");
          return code || 1;
        }
        return 0;
      },
    });
    if (cancelSignal) status = 1;
    return status;
  } catch (error) {
    unknownClosure = error instanceof UnknownSamplerClosure;
    if (unknownClosure) NodeFS.writeFileSync(unfinalizedMarker, "sampler_closure_unknown\n");
    failureDetail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    throw error;
  } finally {
    finish(status);
    // Known terminal state and child drain resolve the operation marker even if
    // the optional metadata sink is unavailable. Unknown exit keeps the marker.
    try {
      if (!unknownClosure) NodeFS.rmSync(unfinalizedMarker, { force: true });
    } catch {
      dependencies.report(
        "Setup finalization marker could not be cleared; known outcome recorded by the completion marker.",
      );
    }
    const outcome = cancelSignal ? "cancelled" : status === 0 ? "succeeded" : "failed";
    const result = unknownClosure
      ? { status: "unavailable", reason: "sampler_closure_unknown" }
      : (dependencies.record ?? recordCompletion)(
          completionObservation({
            producer: "jones-setup",
            owner: "jones-setup",
            worktree,
            status: outcome,
            roots: [
              status === 0 ? doneMarker : failedMarker,
              ...(args.includes("--install") ? [NodePath.join(worktree, "node_modules")] : []),
              ...(args.includes("--warm")
                ? [NodePath.join(worktree, "apps/web/node_modules/.vite")]
                : []),
            ],
            lineage: availableLineage(process.env),
            omittedEnrichment: ["package_local_output_roots_not_enumerated"],
          }),
        );
    if (result.status !== "recorded")
      dependencies.report(
        `Setup completion metadata unavailable: ${result.reason}; outcome=${outcome}.`,
      );
    process.removeListener("uncaughtExceptionMonitor", recordException);
    process.removeListener("exit", finish);
    signals.forEach((signal, index) => process.removeListener(signal, handlers[index]!));
  }
}
