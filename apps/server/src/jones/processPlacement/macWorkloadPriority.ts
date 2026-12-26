// oxlint-disable effecttsgo/node-builtin-import -- the lookup must match, and run beside, a synchronous spawn.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * A macOS host can run the server at a negative nice value, and children inherit it, so agents
 * would compete with the app as equals. macOS has no reset-on-fork: `nice` raises the value in the
 * child itself, before the workload runs and can fork, then execs it. PID, process group, stdio,
 * signals and exit status stay the workload's own.
 */
const NICE = "/usr/bin/nice";
const MAX_INCREMENT = 20;
// execvp's search path when the environment has no PATH.
const DEFAULT_PATH = "/usr/bin:/bin";

/** The server's nice value now. Read for each launch: it can change while the server runs. */
export const ServerNice = Context.Reference<() => number>(
  "t3/jones/processPlacement/macWorkloadPriority/ServerNice",
  { defaultValue: () => () => NodeOS.getPriority() },
);

export interface PriorityHost {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly nice: () => number;
}

const currentHost: PriorityHost = {
  platform: HostProcess.Platform.defaultValue(),
  execPath: HostProcess.ExecutablePath.defaultValue(),
  nice: ServerNice.defaultValue(),
};

const hostContext = Effect.gen(function* () {
  return {
    platform: yield* HostProcess.Platform,
    execPath: yield* HostProcess.ExecutablePath,
    nice: yield* ServerNice,
  } satisfies PriorityHost;
});

type Environment = Readonly<Record<string, unknown>>;

interface Launch {
  readonly command: string;
  readonly args: ReadonlyArray<unknown>;
}

interface LaunchOptions {
  readonly env?: Environment | undefined;
  readonly cwd?: string | undefined;
}

/** The file execvp would run, or undefined when the launch would fail. */
function findExecutable(command: string, env: Environment, cwd: string): string | undefined {
  const search = typeof env.PATH === "string" ? env.PATH : DEFAULT_PATH;
  const candidates = command.includes("/")
    ? [NodePath.resolve(cwd, command)]
    : search.split(":").map((directory) => NodePath.resolve(cwd, directory, command));
  for (const candidate of candidates) {
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      if (NodeFS.statSync(candidate).isFile()) return NodeFS.realpathSync(candidate);
    } catch {
      // Try the next directory, as execvp does.
    }
  }
  return undefined;
}

const isDirectory = (path: string) => {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
};

// A launch that would fail starts unchanged to keep its native error. So does the server's own app
// bundle, which the host raises by path, and an environment with DYLD_* variables, which macOS
// strips when a system binary such as `nice` starts.
function raise<Input extends Launch>(input: Input, options: LaunchOptions, host: PriorityHost) {
  // A second increment would push the workload past 0.
  if (host.platform !== "darwin" || input.command === NICE) return input;
  const nice = host.nice();
  if (nice >= 0) return input;
  const env = options.env ?? process.env;
  if (Object.keys(env).some((key) => env[key] !== undefined && key.startsWith("DYLD_")))
    return input;
  const cwd = NodePath.resolve(options.cwd ?? ".");
  if (!isDirectory(cwd)) return input;
  const executable = findExecutable(input.command, env, cwd);
  if (executable === undefined) return input;
  const bundle = /^.*?\.app\/Contents\//.exec(host.execPath)?.[0];
  if (bundle !== undefined && executable.startsWith(bundle)) return input;
  if (findExecutable(NICE, env, cwd) === undefined) return input;
  return {
    command: NICE,
    args: ["-n", String(Math.min(-nice, MAX_INCREMENT)), input.command, ...input.args],
  };
}

/** Starts `command` at nice 0 when a macOS server runs below 0; otherwise returns `input` itself. */
export function atNormalPriority<Input extends Launch>(
  input: Input,
  options: LaunchOptions,
  host: PriorityHost = currentHost,
): Input | { readonly command: string; readonly args: ReadonlyArray<Input["args"][number]> } {
  try {
    return raise(input, options, host);
  } catch {
    // Priority is best effort: a failed lookup, such as a deleted server cwd, must not stop a launch.
    return input;
  }
}

// In-app helpers that share AgentScope: search workers and the browser the user watches.
const isInAppHelper = (name: string) =>
  name === "preview-browser" || name.startsWith("server-compute-");

/** Agents, terminals and MCP servers all launch through `AgentScope.wrap`. */
export const layerAgentScope = Layer.effect(
  AgentScope,
  Effect.gen(function* () {
    const underlying = yield* AgentScope;
    const host = yield* hostContext;
    if (host.platform !== "darwin") return underlying;
    const environment = yield* HostProcess.Environment;
    return {
      ...underlying,
      wrap: (input) =>
        underlying.wrap(input).pipe(
          Effect.map((launch) =>
            isInAppHelper(input.name)
              ? launch
              : {
                  ...launch,
                  ...atNormalPriority(launch, { env: input.env ?? environment }, host),
                },
          ),
        ),
    } satisfies AgentScopeShape;
  }),
);

// Provider CLIs that title and text generation run directly, without AgentScope.
const WORKLOADS = new Set(["git", "claude", "codex"]);
// PortScanner.AGENT_THREAD_ENV, as a literal because PortScanner imports the process launcher.
const AGENT_THREAD_ENV = "T3CODE_THREAD_ID";

/** The server's own helpers share this spawner and keep its priority, so workloads are named. */
const isWorkload = ({ command, options }: ChildProcess.StandardCommand) =>
  Boolean(options.shell) ||
  WORKLOADS.has(NodePath.basename(command)) ||
  options.env?.[AGENT_THREAD_ENV] !== undefined;

function prioritize(command: ChildProcess.Command, host: PriorityHost): ChildProcess.Command {
  if (command._tag === "PipedCommand") {
    const left = prioritize(command.left, host);
    const right = prioritize(command.right, host);
    return left === command.left && right === command.right
      ? command
      : ChildProcess.pipeTo(left, right, command.options);
  }
  const { shell, env, extendEnv, cwd } = command.options;
  // Effect rejects a shell command with arguments itself.
  if (!isWorkload(command) || (shell && command.args.length > 0)) return command;
  const given = Object.fromEntries(
    Object.entries(env ?? {}).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );
  // Node's shell mode on Unix, spelled out so `nice` can run it.
  const input = shell
    ? { command: typeof shell === "string" ? shell : "/bin/sh", args: ["-c", command.command] }
    : command;
  const launch = atNormalPriority(
    input,
    { cwd, env: env === undefined || extendEnv === true ? { ...process.env, ...given } : given },
    host,
  );
  return launch === input
    ? command
    : ChildProcess.make(launch.command, launch.args, { ...command.options, shell: false });
}

/** Git, shell commands, agents' own terminals and direct provider CLI runs. */
export const layerSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const underlying = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* hostContext;
    if (host.platform !== "darwin") return underlying;
    return ChildProcessSpawner.make((command) =>
      Effect.suspend(() => underlying.spawn(prioritize(command, host))),
    );
  }),
);
