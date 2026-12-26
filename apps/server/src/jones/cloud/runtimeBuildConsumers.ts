// oxlint-disable effecttsgo/node-builtin-import -- Detached launcher boundary uses Node built-ins.
// Who may still start or be running an installed build, outside Jones Code's own records. Every
// reader either proves what it saw or throws: an unreadable consumer keeps every build.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Text each consumer uses to name a program. A build whose version appears in any of it is in use. */
export interface BuildConsumerSource {
  readonly processes: () => Promise<ReadonlyArray<string>>;
  readonly services: () => Promise<ReadonlyArray<string>>;
  readonly commands: (baseDir: string) => Promise<ReadonlyArray<string>>;
}

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCRIPT_BYTES = 64 * 1024;
const MAX_ENTRIES = 20_000;
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const absent = (error: unknown) =>
  code(error) === "ENOENT" || code(error) === "ENOTDIR" || code(error) === "ESRCH";
const denied = (error: unknown) => code(error) === "EACCES" || code(error) === "EPERM";

/** `undefined` when the path is gone; every other failure is an unknown consumer. */
const present = <A>(read: Promise<A>): Promise<A | undefined> =>
  read.catch((error: unknown) => {
    if (absent(error)) return undefined;
    throw error;
  });

function output(command: string, args: ReadonlyArray<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024 * 1024, killSignal: "SIGKILL" },
      (error, stdout) =>
        error === null ? resolve(stdout) : reject(new Error(`${command} did not answer.`)),
    );
    child.stdin?.end();
  });
}

/** Executables of running processes, resolved by the kernel, so an alias cannot hide a build. */
async function runningExecutables(platform: NodeJS.Platform): Promise<ReadonlyArray<string>> {
  const found: string[] = [];
  if (platform === "linux") {
    for (const pid of await NodeFSP.readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const executable = await present(
        NodeFSP.readlink(`/proc/${pid}/exe`).catch((error: unknown) => {
          // Another user's process hides its executable but not its command line.
          if (denied(error)) return NodeFSP.readFile(`/proc/${pid}/cmdline`, "utf8");
          throw error;
        }),
      );
      if (executable !== undefined) found.push(executable);
    }
  } else if (platform === "darwin") {
    // lsof resolves this user's executables; ps still names those of other users.
    found.push(await output("/usr/sbin/lsof", ["-nP", "-w", "-d", "txt", "-F", "n"]));
    found.push(await output("/bin/ps", ["-axo", "comm="]));
  } else throw new Error("Running processes cannot be listed on this platform.");
  // A scan that misses this very process cannot prove that another build is idle.
  const self = await NodeFSP.realpath(process.execPath);
  if (!found.some((entry) => entry.includes(self)))
    throw new Error("The process list does not include this process.");
  return found;
}

/** Text of a small file. Both encodings, because a binary property list may hold UTF-16 names. */
async function definitionText(path: string): Promise<string | undefined> {
  const stat = await present(NodeFSP.stat(path));
  if (stat === undefined || !stat.isFile()) return undefined;
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${path} is too large to check.`);
  const raw = await present(NodeFSP.readFile(path));
  if (raw === undefined) return undefined;
  const wide = raw.subarray(0, 8).toString("latin1") === "bplist00";
  return raw.toString("latin1") + (wide ? raw.toString("latin1").replaceAll("\0", "") : "");
}

export async function systemdUnits(root: string, user: boolean): Promise<ReadonlyArray<string>> {
  const found: string[] = [];
  let entries = 0;
  const visit = async (directory: string, unit: string | undefined): Promise<void> => {
    for (const name of (await present(NodeFSP.readdir(directory))) ?? []) {
      if ((entries += 1) > MAX_ENTRIES) throw new Error(`${root} has too many units to check.`);
      const path = NodePath.join(directory, name);
      const info = await present(NodeFSP.lstat(path));
      if (info === undefined) continue;
      if (info.isDirectory()) {
        // `x.service.d` holds drop-ins; `x.wants` and similar hold links to other units.
        await visit(path, name.endsWith(".d") ? name.slice(0, -2) : undefined);
        continue;
      }
      if (info.isSymbolicLink()) found.push(await NodeFSP.readlink(path));
      try {
        const text = await definitionText(path);
        if (text !== undefined) found.push(text);
      } catch (error) {
        if (!denied(error)) throw error;
        // Some units are private to root. The manager still tells everyone what they run.
        const shown = await output("/usr/bin/systemctl", [
          ...(user ? ["--user"] : []),
          "show",
          "--property=LoadState,ExecStart,ExecStartPre,ExecStartPost,ExecStop,Environment",
          "--",
          unit ?? name,
        ]);
        if (!/^LoadState=loaded$/m.test(shown))
          throw new Error(`${path} cannot be read.`, { cause: error });
        found.push(shown);
      }
    }
  };
  await visit(root, undefined);
  return found;
}

async function serviceDefinitions(platform: NodeJS.Platform): Promise<ReadonlyArray<string>> {
  const { homedir, uid } = NodeOS.userInfo();
  if (platform === "linux") {
    const config = process.env.XDG_CONFIG_HOME || NodePath.join(homedir, ".config");
    // Named one by one: these runtime folders also hold entries nobody may open.
    const runtime = ["transient", "generator", "generator.early", "generator.late"];
    const under = (root: string, names: ReadonlyArray<string>) =>
      names.map((name) => NodePath.join(root, name));
    const userRoots = [
      ...new Set([config, NodePath.join(homedir, ".config")]),
      "/etc",
      NodePath.join(homedir, ".local", "share"),
    ].flatMap((root) => under(NodePath.join(root, "systemd"), ["user", "user.control"]));
    const found: string[] = [];
    for (const root of [
      ...userRoots,
      ...under(`/run/user/${uid}/systemd`, ["user", "user.control", ...runtime]),
    ])
      found.push(...(await systemdUnits(root, true)));
    for (const root of [
      ...under("/etc/systemd", ["system", "system.control"]),
      ...under("/run/systemd", ["system", "system.control", ...runtime]),
      "/usr/local/lib/systemd/system",
    ])
      found.push(...(await systemdUnits(root, false)));
    return found;
  }
  if (platform !== "darwin") throw new Error("Services cannot be listed on this platform.");
  const found: string[] = [];
  for (const root of [
    NodePath.join(homedir, "Library", "LaunchAgents"),
    "/Library/LaunchAgents",
    "/Library/LaunchDaemons",
  ])
    for (const name of (await present(NodeFSP.readdir(root))) ?? []) {
      const text = await definitionText(NodePath.join(root, name));
      if (text !== undefined) found.push(text);
    }
  return found;
}

/** What a command on disk runs: its links, resolved as far as they go, and a wrapper's text. */
async function commandText(path: string): Promise<ReadonlyArray<string>> {
  const info = await present(NodeFSP.lstat(path));
  if (info === undefined) return [];
  const found: string[] = [];
  if (info.isSymbolicLink()) {
    found.push(await NodeFSP.readlink(path));
    const target = await present(NodeFSP.realpath(path));
    if (target === undefined) return found;
    found.push(target);
  }
  const file = await present(NodeFSP.stat(path));
  if (file?.isFile() === true && file.size <= MAX_SCRIPT_BYTES)
    found.push((await present(NodeFSP.readFile(path, "latin1"))) ?? "");
  return found;
}

async function commandLinks(baseDir: string): Promise<ReadonlyArray<string>> {
  const home = NodeOS.userInfo().homedir;
  // The user's own folders can hold a wrapper under any name.
  const own = [
    NodePath.join(home, ".local", "bin"),
    NodePath.join(home, "bin"),
    ...(process.env.T3CODE_INSTALL_BIN_DIR ? [process.env.T3CODE_INSTALL_BIN_DIR] : []),
  ];
  // A service does not see the interactive PATH, so the usual shared folders are always checked.
  const shared = [
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/usr/bin",
    ...(process.env.PATH ?? "").split(":").filter((directory) => NodePath.isAbsolute(directory)),
  ];
  const paths = new Set<string>();
  for (const directory of own)
    for (const name of (await present(NodeFSP.readdir(directory))) ?? [])
      paths.add(NodePath.join(directory, name));
  const versions = NodePath.join(baseDir, "runtime", "versions");
  for (const directory of shared) {
    // The service's own PATH may name a build. That build's entry is the build, not a command.
    if (!NodePath.relative(versions, directory).startsWith("..")) continue;
    for (const name of (await present(NodeFSP.readdir(directory))) ?? [])
      if (/^(?:t3|jones)/i.test(name)) paths.add(NodePath.join(directory, name));
  }
  if (paths.size > MAX_ENTRIES) throw new Error("There are too many commands to check.");
  // Install scripts and `t3 update` record launchers that live anywhere else.
  const recorded =
    (await present(NodeFSP.readFile(NodePath.join(baseDir, "runtime", "launchers"), "utf8"))) ?? "";
  for (const line of recorded.split(/\r?\n/)) if (NodePath.isAbsolute(line)) paths.add(line);
  const found: string[] = [];
  for (const path of paths) found.push(...(await commandText(path)));
  return found;
}

/** Reads this host. It starts, signals and changes nothing. */
export const hostBuildConsumers = (
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The detached launcher runs outside any Effect runtime.
  platform: NodeJS.Platform = process.platform,
): BuildConsumerSource => ({
  processes: () => runningExecutables(platform),
  services: () => serviceDefinitions(platform),
  commands: commandLinks,
});
