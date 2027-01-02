// oxlint-disable effecttsgo/node-builtin-import -- Executes the generated remote launcher in an isolated shell with fake commands and clock.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { build as buildVite } from "vite-plus";
import { launchOrReuseRemoteServer, type RemoteT3RunnerOptions } from "./tunnel.ts";

// Capture exactly the script sent over SSH, then run it with fake remote commands.
export const captureLauncherFor = Effect.fn("test.captureLauncher")(function* (
  runner: RemoteT3RunnerOptions,
) {
  let script = "";
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand") {
        const stdin = command.options.stdin;
        if (typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)) {
          script = yield* stdin.stream.pipe(Stream.decodeText(), Stream.mkString);
        }
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode('{"remotePort":3773}\n')),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  yield* launchOrReuseRemoteServer(
    { alias: "test", hostname: "test.invalid", username: null, port: null },
    undefined,
    runner,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
  return script;
});

export const captureLauncher = captureLauncherFor({ nodeScriptPath: "/fake/server.ts" });

function holdLock(path: string, held = true) {
  const db = new NodeSqlite.DatabaseSync(path);
  if (held) db.exec("BEGIN EXCLUSIVE;");
  return { [Symbol.dispose]: () => db.close() };
}

const repoRoot = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const sshHelperEntryPath = NodePath.join(repoRoot, "apps/server/src/cli/sshHelper.ts");
const virtualHelperEntryId = NodePath.join(
  repoRoot,
  "packages/ssh/src/__sshHelperBundleEntry.virtual.ts",
);

let archiveHelperBundleDir: string | undefined;
let archiveHelperBundlePromise: Promise<string> | undefined;
let exitCleanupRegistered = false;

/** Removes the cached bundled sshHelper artifact created for archive launcher tests. */
export function disposeArchiveHelperBundle(): void {
  const dir = archiveHelperBundleDir;
  archiveHelperBundleDir = undefined;
  archiveHelperBundlePromise = undefined;
  if (dir !== undefined) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

// Compile apps/server/src/cli/sshHelper.ts + Effect once per suite into a single
// self-contained plain JS entry so every shell poll tick runs the real sshHelperCommand
// without cold TypeScript stripping and multi-file Effect module loading.
function ensureArchiveHelperBundle(): Promise<string> {
  if (archiveHelperBundlePromise !== undefined) return archiveHelperBundlePromise;
  const entrySource = `
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Command from "effect/cli/Command";
import { sshHelperCommand } from ${JSON.stringify(sshHelperEntryPath)};
await Effect.runPromise(
  Command.runWith(sshHelperCommand, { version: "1.2.3" })(process.argv.slice(2)).pipe(
    Effect.provide(NodeServices.layer),
  ),
);
`;
  archiveHelperBundlePromise = (async () => {
    const out = await buildVite({
      configFile: false,
      logLevel: "silent",
      root: NodePath.join(repoRoot, "packages/ssh"),
      plugins: [
        {
          name: "ssh-helper-virtual-entry",
          resolveId(id) {
            return id === virtualHelperEntryId ? virtualHelperEntryId : null;
          },
          load(id) {
            return id === virtualHelperEntryId ? entrySource : null;
          },
        },
      ],
      ssr: { noExternal: true, target: "node" },
      build: {
        ssr: virtualHelperEntryId,
        write: false,
        minify: true,
        sourcemap: false,
        rolldownOptions: { output: { codeSplitting: false } },
      },
    });
    const outputs = (Array.isArray(out) ? out : [out]).flatMap((item) =>
      "output" in item ? item.output : [],
    );
    const chunks = outputs.filter((item) => item.type === "chunk");
    const entryChunk = chunks.length === 1 && chunks[0]?.isEntry ? chunks[0] : undefined;
    if (!entryChunk) {
      throw new Error(
        `Failed to bundle sshHelperCommand into a single entry chunk (got ${chunks.length} chunks)`,
      );
    }
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-helper-bundle-"));
    const bundlePath = NodePath.join(dir, "helper.mjs");
    try {
      NodeFS.writeFileSync(bundlePath, entryChunk.code);
    } catch (error) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    archiveHelperBundleDir = dir;
    if (!exitCleanupRegistered) {
      exitCleanupRegistered = true;
      process.once("exit", disposeArchiveHelperBundle);
    }
    return bundlePath;
  })().catch((error) => {
    archiveHelperBundlePromise = undefined;
    throw error;
  });
  return archiveHelperBundlePromise;
}

function execLauncherShell(
  input: string,
  options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
): Promise<{
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      "/bin/sh",
      ["-s", "--", "test-target"],
      options,
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        resolve({
          status: error ? (typeof code === "number" ? code : null) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
          ...(error && typeof code !== "number" ? { error } : {}),
        });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export interface RunLauncherOptions {
  readonly marker?: unknown;
  readonly archive?: boolean;
  readonly clearMarkerOnReady?: boolean;
  readonly recordedKind?: "managed" | "external";
  readonly clockJump?: number;
  readonly readyAt?: number;
  readonly initialPort?: number;
  // How ps reports the recorded server: exited but unreaped, or run by another account.
  readonly recordedServer?: {
    readonly stat?: string;
    readonly uid?: number;
    readonly ruid?: number;
  };
  // BusyBox ps rejects -p.
  readonly psWithoutPid?: boolean;
  // A boot service between two servers holds the home with no runtime record yet.
  readonly serviceServing?: boolean;
  // A server holds the home; `machine` is the claim file it left or still holds.
  readonly serverOwner?: { readonly machine: string; readonly held: boolean };
  readonly allowFailure?: boolean;
  // The desktop publishes runtime and removes the marker right after the first runtime read.
  readonly publishAfterFirstRuntimeRead?: boolean;
  // Writing a lock owner fails after the file is created (a full disk) until this clock time.
  readonly lockWritesFailUntil?: number;
  // Pre-existing launch locks to test recovery lock handling.
  readonly launchLocks?: {
    readonly lock?: string;
    readonly breakLock?: string;
    readonly releaseAt?: number;
  };
}

async function runLauncherAsync(script: string, options: RunLauncherOptions) {
  const helperBundlePath = options.archive ? await ensureArchiveHelperBundle() : undefined;
  const home = NodeFS.mkdtempSync(NodePath.join(repoRoot, "packages/ssh/.ssh-launcher-test-"));
  try {
    const bin = NodePath.join(home, "bin");
    const runtime = NodePath.join(home, ".t3/runtime");
    NodeFS.mkdirSync(bin);
    NodeFS.mkdirSync(runtime, { recursive: true });
    const markerPath = NodePath.join(runtime, "desktop-update-in-progress");
    if (options.marker)
      NodeFS.writeFileSync(
        markerPath,
        typeof options.marker === "string" ? options.marker : JSON.stringify(options.marker),
      );
    NodeFS.writeFileSync(NodePath.join(home, "clock"), "0");
    NodeFS.writeFileSync(NodePath.join(home, "events"), "");
    const executable = (name: string, body: string) =>
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, {
        mode: 0o755,
      });
    NodeFS.writeFileSync(
      NodePath.join(home, "clock.cjs"),
      `
const fs = require('node:fs');
Date.now = () => Number(fs.readFileSync(process.env.HOME + '/clock', 'utf8'));
`,
    );
    executable(
      options.archive ? "test-node" : "node",
      `
case "\${2:-}" in
  */server-runtime.json)
    # A started server publishes its runtime record, which the launch waits for.
    # The fake nohup runs in the background, so wait for it instead of racing it.
    if [ -e "$HOME/picked-port" ]; then
      while [ ! -e "$HOME/started-server" ]; do /bin/sleep 0.01; done
    fi
    if [ -e "$HOME/started-server" ]; then
      printf 'record %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
      printf '%s 5999' "$(cat "$HOME/started-server")"
      exit 0
    fi
    NOW="$(cat "$HOME/clock")"
    printf 'runtime %s\\n' "$NOW" >> "$HOME/events"
    if [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$2" ]; then printf '%s %s' "$TEST_SERVER_PID" 4888
    elif [ "$TEST_PUBLISH_AFTER_FIRST_READ" = 1 ]; then
      mkdir -p "\${2%/*}"
      printf '{}' > "$2"
      rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
      exit 1
    elif [ -n "$TEST_INITIAL_PORT" ]; then printf '%s %s' "$TEST_SERVER_PID" "$TEST_INITIAL_PORT"
    else exit 1; fi ;;
  */port)
    printf 'start %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
    touch "$HOME/picked-port"
    printf 5999 ;;
  [0-9]*)
    NOW="$(cat "$HOME/clock")"
    printf 'probe %s %s\\n' "$2" "$NOW" >> "$HOME/events"
    [ "$2" = 5999 ] || { [ "$2" = 4888 ] && { [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$HOME/.t3/userdata/server-runtime.json" ]; }; } ;;
  */desktop-update-in-progress)
    printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
    exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
  *) exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
esac`,
    );
    executable(
      "sleep",
      `awk -v seconds="$1" '{ printf "%.0f", $1 + seconds * 1000 }' "$HOME/clock" > "$HOME/clock.next"
mv "$HOME/clock.next" "$HOME/clock"
if [ "$TEST_CLEAR_MARKER" = 1 ] && [ "$(cat "$HOME/clock")" -ge "$TEST_READY_AT" ]; then
  rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
fi
if [ -n "$TEST_CLOCK_JUMP" ] && [ ! -e "$HOME/jumped" ]; then
  printf '%s' "$TEST_CLOCK_JUMP" > "$HOME/clock"
  touch "$HOME/jumped"
fi
if [ -n "$TEST_RELEASE_LOCKS_AT" ] && [ ! -e "$HOME/released-locks" ] && [ "$(cat "$HOME/clock")" -ge "$TEST_RELEASE_LOCKS_AT" ]; then
  rm -f "$HOME/.t3/ssh-launch/.launch.lock" "$HOME/.t3/ssh-launch/.launch.lock.break"
  touch "$HOME/released-locks"
fi`,
    );
    executable("nohup", 'printf "%s" "$$" > "$HOME/started-server"');
    // The test process stands in for a recorded server; report the serve command it would run.
    executable(
      "ps",
      `if [ "$TEST_PS_WITHOUT_PID" = 1 ]; then
  case " $* " in *" -p "*) printf 'ps: unrecognized option: p\\n' >&2; exit 1 ;; esac
fi
if [ "$*" = "-ww -o args= -p $TEST_SERVER_PID" ]; then
  printf '/bin/sh %s/.t3/ssh-launch/test-target/run-t3.sh serve --host 127.0.0.1 --port 5999\\n' "$HOME"
  exit 0
fi
if [ -n "$TEST_SERVER_STAT" ] && [ "$*" = "-o stat= -p $TEST_SERVER_PID" ]; then
  printf '%s\\n' "$TEST_SERVER_STAT"
  exit 0
fi
if [ -n "$TEST_SERVER_UID$TEST_SERVER_RUID" ] && [ "$*" = "-o ruid= -o uid= -p $TEST_SERVER_PID" ]; then
  printf '%s %s\\n' "\${TEST_SERVER_RUID:-$(id -u)}" "\${TEST_SERVER_UID:-$(id -u)}"
  exit 0
fi
PATH=/usr/bin:/bin exec ps "$@"`,
    );
    const sshLaunchDir = NodePath.join(home, ".t3/ssh-launch");
    if (options.launchLocks) {
      NodeFS.mkdirSync(sshLaunchDir, { recursive: true });
      if (options.launchLocks.lock !== undefined)
        NodeFS.writeFileSync(NodePath.join(sshLaunchDir, ".launch.lock"), options.launchLocks.lock);
      if (options.launchLocks.breakLock !== undefined)
        NodeFS.writeFileSync(
          NodePath.join(sshLaunchDir, ".launch.lock.break"),
          options.launchLocks.breakLock,
        );
    }
    if (options.recordedKind) {
      const state = NodePath.join(home, ".t3/ssh-launch/test-target");
      NodeFS.mkdirSync(state, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(state, "pid"), String(process.pid));
      NodeFS.writeFileSync(NodePath.join(state, "port"), "5999");
      NodeFS.writeFileSync(NodePath.join(state, "managed"), options.recordedKind);
      const runner = script.split("cat >\"$RUNNER_NEXT\" <<'SH'\n")[1]?.split("\nSH\n")[0];
      if (!runner) throw new Error("runner missing");
      NodeFS.writeFileSync(NodePath.join(state, "run-t3.sh"), runner + "\n");
    }
    if (options.archive) {
      executable("node", 'printf "unexpected host node invocation\\n" >&2; exit 1');
      const version = NodePath.join(home, ".t3/runtime/versions/1.2.3");
      NodeFS.mkdirSync(version, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(version, ".install-complete"), "1.2.3");
      NodeFS.writeFileSync(
        NodePath.join(version, "t3"),
        `#!/bin/sh
set -eu
if [ "$1" = --version ]; then printf 1.2.3; exit; fi
[ "$1" = __ssh-helper ]
case "$2" in
  update-remaining) printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"; exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$TEST_SSH_HELPER_BUNDLE" "$2" "$3" ;;
  home-owned | owner-elsewhere) exec "$TEST_REAL_NODE" "$TEST_SSH_HELPER_BUNDLE" "$2" "$3" ;;
  runtime-port | pick-port | wait-ready) exec "$HOME/bin/test-node" - "$3" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
    }
    using _serving = options.serviceServing
      ? holdLock(NodePath.join(runtime, "service-serving.lock"))
      : undefined;
    const userdata = NodePath.join(home, ".t3/userdata");
    const machines = NodePath.join(userdata, "server-owner-machines");
    if (options.serverOwner) NodeFS.mkdirSync(machines, { recursive: true });
    using _owner = options.serverOwner
      ? holdLock(NodePath.join(userdata, "server-owner.sqlite"))
      : undefined;
    using _machine = options.serverOwner
      ? holdLock(NodePath.join(machines, options.serverOwner.machine), options.serverOwner.held)
      : undefined;
    const result = await execLauncherShell(
      `kill() {
  if [ "$1" = -0 ]; then command kill "$@"; else
    printf 'kill %s\\n' "$*" >> "$HOME/events"
    return 1
  fi
}
printf() {
  if [ "$#" -eq 2 ] && [ "$1" = '%s\\n' ] && [ "$2" = "$$" ] && [ "$(cat "$HOME/clock")" -lt "$TEST_LOCK_WRITES_FAIL_UNTIL" ]; then
    return 1
  fi
  command printf "$@"
}
${script}`,
      {
        encoding: "utf8",
        // Archive polls start the real helper CLI in a fresh process. Budget for
        // that work separately from the fake clock that the tests assert.
        timeout: options.archive ? 50_000 : 30_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          HOME: home,
          PATH: `${bin}:/usr/bin:/bin`,
          TEST_REAL_NODE: process.execPath,
          TEST_SSH_HELPER_BUNDLE: helperBundlePath ?? "",
          TEST_CLEAR_MARKER: options.clearMarkerOnReady ? "1" : "0",
          TEST_CLOCK_JUMP: options.clockJump === undefined ? "" : String(options.clockJump),
          TEST_SERVER_PID: String(process.pid),
          TEST_READY_AT: String(options.readyAt ?? 1_000_000),
          TEST_INITIAL_PORT: options.initialPort === undefined ? "" : String(options.initialPort),
          TEST_SERVER_STAT: options.recordedServer?.stat ?? "",
          TEST_PS_WITHOUT_PID: options.psWithoutPid ? "1" : "0",
          TEST_SERVER_UID:
            options.recordedServer?.uid === undefined ? "" : String(options.recordedServer.uid),
          TEST_SERVER_RUID:
            options.recordedServer?.ruid === undefined ? "" : String(options.recordedServer.ruid),
          TEST_PUBLISH_AFTER_FIRST_READ: options.publishAfterFirstRuntimeRead ? "1" : "0",
          TEST_LOCK_WRITES_FAIL_UNTIL: String(options.lockWritesFailUntil ?? 0),
          TEST_RELEASE_LOCKS_AT:
            options.launchLocks?.releaseAt === undefined
              ? ""
              : String(options.launchLocks.releaseAt),
        },
      },
    );
    if (result.error || (result.status !== 0 && !options.allowFailure))
      throw new Error(
        `launcher failed: ${result.error ?? result.status}\n${result.stderr}\n${result.stdout}\n${NodeFS.readFileSync(NodePath.join(home, "events"), "utf8")}`,
      );
    return {
      status: result.status,
      stderr: result.stderr,
      output: result.status === 0 ? JSON.parse(result.stdout.trim()) : undefined,
      events: NodeFS.readFileSync(NodePath.join(home, "events"), "utf8").trim().split("\n"),
      now: Number(NodeFS.readFileSync(NodePath.join(home, "clock"), "utf8")),
      markerExists: NodeFS.existsSync(markerPath),
      breakLockExists: NodeFS.existsSync(NodePath.join(sshLaunchDir, ".launch.lock.break")),
    };
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}

export function runLauncher(script: string, options: RunLauncherOptions) {
  return Effect.promise(() => runLauncherAsync(script, options));
}
