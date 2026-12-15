// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Standalone macOS rehearsal lab over private scratch; it never touches the live install.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeV8 from "node:v8";

import type { JonesStagedArtifact } from "@t3tools/shared/jones/jonesActions";

import { jonesNativeHelperSource } from "../../../apps/desktop/src/jones/updates/jonesNativeHelperSource.ts";
import type { DarwinStageRunner } from "../../../apps/server/src/jones/cloud/qualifiedDarwinRuntime.ts";
import {
  SYSTEM_PYTHON,
  buildManualPlan,
  materializeHelper,
  parseInstalledManifest,
  parseProcessDiscovery,
  readCandidateIdentity,
  selectPlanProcesses,
  type StateRecovery,
} from "./stage-laptop-manual-install.ts";

// Rehearses manual-install native seams on tiny real payloads under one private root in
// ~/Library/Caches. The live install, ~/.t3 and /Applications are only observed, before and after.

// oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone lab checks its actual host before creating native resources.
const HOST = `${process.platform}/${process.arch}`;
/** The lab drives real macOS tools and runs only on Apple Silicon macOS. */
export const LAB_HOST_SUPPORTED = HOST === "darwin/arm64";
export const LAB_DIRECTORY = "jones-install-rehearsal";
export const SCENARIOS = [
  "manual-happy-end-to-end",
  "attached-unmounted-owned-dmg",
  "lingering-helper-lsof-and-preparing-settle",
  "wal-relaunch-paired-invariant-recovery",
  "auto-pid-discovery-and-prehold-refusal",
  "restrictive-umask-permissions",
] as const;
export type ScenarioId = (typeof SCENARIOS)[number];

const MiB = 1024 * 1024;
export const BUDGETS = { elapsedMs: 90_000, rssBytes: 350 * MiB, scratchBytes: 100 * MiB };
/** Path segments the native helper refuses for a stable app folder. */
export const FORBIDDEN_SEGMENTS = ["tmp", "Volumes", "AppTranslocation", "jones-updates"];
const STUB_NAME = "Jones Rehearsal Stub";
const STUB_BUNDLE_ID = "com.jonessystems.rehearsal.stub";
const INSTALLED = {
  version: "0.1.12-preview.20261120.1.1",
  sourceSha: "1a".repeat(20),
  sourceTree: "2b".repeat(20),
};
const PLAN_TARGET = {
  version: "0.1.13-preview.20261201.1.1",
  sourceSha: "3c".repeat(20),
  sourceTree: "4d".repeat(20),
};
const CANDIDATE_VERSION = "0.1.14-preview.20261205.1.1";
const ENVIRONMENT_ID = "rehearsal-laptop";
const LIVE_APP_PLIST = "/Applications/Jones Code.app/Contents/Info.plist";
const REPO = NodePath.resolve(import.meta.dirname, "..", "..", "..");
const DRIVER = NodePath.join(import.meta.dirname, "rehearse-macos-lab-driver.py");
const STUB_SOURCE = NodePath.join(import.meta.dirname, "rehearse-macos-lab-stub.c");
const STAGE_SCRIPT = NodePath.join(import.meta.dirname, "stage-laptop-manual-install.ts");
const INSTALL_CLI = NodePath.join(import.meta.dirname, "rehearse-macos-lab-install-cli.mjs");
/** Node children keep a small young generation; the lab's memory budget covers every process. */
const NODE_CHILD_FLAGS = ["--max-semi-space-size=1", "--optimize-for-size"];
const HELPER_MARKER = "\nparser = argparse.ArgumentParser()\n";

// oxlint-disable-next-line effecttsgo/extends-native-error -- Plain Node CLI error; this module has no Effect failure channel.
export class LabFailure extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LabFailure(message);
}

export function forbiddenSegment(path: string): string | undefined {
  return path.split(NodePath.sep).find((part) => FORBIDDEN_SEGMENTS.includes(part));
}

/** The run directory for `runId` under `base`, refusing any segment the helper would reject. */
export function labRunRoot(base: string, runId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{7,63}$/.test(runId))
    throw new LabFailure(`Invalid lab run ID ${runId}.`);
  if (!NodePath.isAbsolute(base) || NodePath.basename(base) !== LAB_DIRECTORY)
    throw new LabFailure(`The lab base must be an absolute ${LAB_DIRECTORY} directory.`);
  const root = NodePath.join(base, runId);
  const segment = forbiddenSegment(root);
  if (segment !== undefined)
    throw new LabFailure(`The lab root ${root} contains the refused segment ${segment}.`);
  return root;
}

/**
 * Requires `target` inside `root` without following a symbolic link at any existing component.
 * Missing trailing components are allowed so new paths can be checked before creation.
 */
export function assertConfined(root: string, target: string): string {
  if (NodeFS.realpathSync(root) !== root)
    throw new LabFailure(`The lab root ${root} is not a real path.`);
  const absolute = NodePath.resolve(target);
  const relative = NodePath.relative(root, absolute);
  if (relative.startsWith("..") || NodePath.isAbsolute(relative))
    throw new LabFailure(`${target} is outside the lab root ${root}; refused.`);
  let current = root;
  for (const part of relative === "" ? [] : relative.split(NodePath.sep)) {
    current = NodePath.join(current, part);
    let info: NodeFS.Stats;
    try {
      info = NodeFS.lstatSync(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") break;
      throw cause;
    }
    if (info.isSymbolicLink())
      throw new LabFailure(`${current} is a symbolic link; the lab never follows links.`);
  }
  return absolute;
}

export interface TripwireSnapshot {
  readonly liveApp: {
    readonly sha256: string;
    readonly size: number;
    readonly mtimeMs: number;
    readonly ino: number;
  } | null;
  readonly t3: { readonly mtimeMs: number; readonly entries: ReadonlyArray<string> } | null;
  readonly images: ReadonlyArray<{
    readonly path: string;
    readonly devices: ReadonlyArray<string>;
  }>;
}

/** Human-readable differences between two live-host observations; empty when unchanged. */
export function diffTripwire(before: TripwireSnapshot, after: TripwireSnapshot): string[] {
  const changes: string[] = [];
  if (!NodeUtil.isDeepStrictEqual(before.liveApp, after.liveApp))
    changes.push(`${LIVE_APP_PLIST} changed`);
  if (!NodeUtil.isDeepStrictEqual(before.t3?.entries, after.t3?.entries))
    changes.push("~/.t3 top-level entries changed");
  else if (before.t3?.mtimeMs !== after.t3?.mtimeMs) changes.push("~/.t3 mtime changed");
  const key = (image: TripwireSnapshot["images"][number]) =>
    `${image.path} ${[...image.devices].sort().join(",")}`;
  const was = new Set(before.images.map(key));
  const now = new Set(after.images.map(key));
  for (const image of now) if (!was.has(image)) changes.push(`DMG attached: ${image}`);
  for (const image of was) if (!now.has(image)) changes.push(`DMG detached: ${image}`);
  return changes;
}

/** Minimal ad hoc ASAR with packed ordinary files, enough for both helper and server readers. */
export function buildAsar(files: Readonly<Record<string, Buffer>>): Buffer {
  type Directory = { files: Record<string, Directory | { offset: string; size: number }> };
  const header: Directory = { files: {} };
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split("/");
    let directory = header;
    for (const part of parts.slice(0, -1))
      directory = (directory.files[part] ??= { files: {} }) as Directory;
    directory.files[parts.at(-1)!] = { offset: String(offset), size: content.length };
    offset += content.length;
    chunks.push(content);
  }
  const json = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(json.length + 8, 4);
  prefix.writeUInt32LE(json.length + 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  return Buffer.concat([prefix, json, ...chunks]);
}

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function exec(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly umask?: number;
    readonly input?: string;
    readonly timeoutMs?: number;
    readonly allowFailure?: boolean;
  } = {},
): Promise<CommandResult> {
  const [file, argv] =
    options.umask === undefined
      ? [command, [...args]]
      : [
          "/bin/sh",
          [
            "-c",
            `umask ${options.umask.toString(8).padStart(3, "0")}; exec "$0" "$@"`,
            command,
            ...args,
          ],
        ];
  const traceStarted = Date.now();
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      file,
      argv,
      {
        env: options.env ?? process.env,
        encoding: "utf8",
        maxBuffer: 32 * MiB,
        timeout: options.timeoutMs ?? 120_000,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        const result = { code, stdout, stderr };
        if (process.env.JONES_LAB_TRACE === "1" && command !== "/bin/ps")
          process.stderr.write(
            `trace ${Date.now() - traceStarted}ms ${NodePath.basename(command)} ${args
              .slice(0, 3)
              .map((arg) => NodePath.basename(arg))
              .join(" ")}\n`,
          );
        if (code !== 0 && options.allowFailure !== true)
          reject(
            new LabFailure(
              `${NodePath.basename(command)} ${args.slice(0, 2).join(" ")} failed (${String(code)}): ${stderr.trim().slice(-1500)}`,
            ),
          );
        else resolve(result);
      },
    );
    child.stdin?.end(options.input);
  });
}

const sha256 = (bytes: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

function lastJson<T>(stdout: string): T {
  const lines = stdout.trim().split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const start = lines.slice(index).join("\n");
    if (!start.startsWith("{") && !start.startsWith("[")) continue;
    try {
      return JSON.parse(start) as T;
    } catch {
      continue;
    }
  }
  throw new LabFailure(`Expected JSON output, got: ${stdout.slice(-500)}`);
}

async function attachedImages(): Promise<TripwireSnapshot["images"]> {
  const plist = await exec("/usr/bin/hdiutil", ["info", "-plist"]);
  const json = await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    input: plist.stdout,
  });
  const value = JSON.parse(json.stdout) as { images?: Array<Record<string, unknown>> };
  return (value.images ?? []).map((image) => ({
    path: String(image["image-path"]),
    devices: ((image["system-entities"] as Array<Record<string, unknown>> | undefined) ?? []).map(
      (entity) => String(entity["dev-entry"]),
    ),
  }));
}

/** Read-only observation of the live host: the installed app's plist, ~/.t3 and DMG attachments. */
export async function snapshotTripwire(): Promise<TripwireSnapshot> {
  let liveApp: TripwireSnapshot["liveApp"] = null;
  try {
    const info = await NodeFSP.stat(LIVE_APP_PLIST);
    liveApp = {
      sha256: sha256(await NodeFSP.readFile(LIVE_APP_PLIST)),
      size: info.size,
      mtimeMs: info.mtimeMs,
      ino: info.ino,
    };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  const t3Path = NodePath.join(NodeOS.homedir(), ".t3");
  let t3: TripwireSnapshot["t3"] = null;
  try {
    const info = await NodeFSP.stat(t3Path);
    const entries = (await NodeFSP.readdir(t3Path, { withFileTypes: true }))
      .map(
        (entry) =>
          `${entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : "f"} ${entry.name}`,
      )
      .sort();
    t3 = { mtimeMs: info.mtimeMs, entries };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  return { liveApp, t3, images: await attachedImages() };
}

interface Identity {
  readonly pid: number;
  readonly startSec: number;
  readonly startUsec: number;
  readonly executable: string;
  readonly ppid?: number;
}
interface OwnedProcess extends Identity {
  readonly role: string;
  readonly scenario: string;
}

interface Scenario {
  readonly id: string;
  readonly dir: string;
  readonly apps: string;
  readonly app: string;
  readonly executable: string;
  readonly home: string;
  readonly userdata: string;
  readonly database: string;
  readonly runtime: string;
  readonly manifest: string;
  readonly profile: string;
  readonly pids: string;
}

interface Shared {
  readonly commit: string;
  readonly tree: string;
  readonly helper: string;
  readonly helperSha256: string;
  readonly helperMatchesHead: boolean;
  readonly installedTemplate: string;
  readonly candidateTemplate: string;
  readonly artifactDir: string;
  readonly dmg: string;
  readonly dmgSha256: string;
  readonly dmgBytes: number;
  readonly installedAppBytes: number;
  readonly candidateAppBytes: number;
}

export interface ScenarioReport {
  readonly id: ScenarioId;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly evidence: Record<string, unknown>;
  readonly error?: string;
}

export interface LabReport {
  readonly schema: 1;
  readonly ok: boolean;
  readonly runId: string;
  readonly root: string;
  readonly preservedRoot?: string;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly prepareMs: number;
  readonly host: { readonly system: string; readonly release: string };
  readonly source: {
    readonly commit: string;
    readonly tree: string;
    readonly helperSha256: string;
    readonly helperMatchesHead: boolean;
  };
  readonly metrics: {
    readonly peakRssBytes: number;
    readonly peakScratchBytes: number;
    readonly dmgBytes: number;
    readonly installedAppBytes: number;
    readonly candidateAppBytes: number;
    readonly databaseBytes: number;
  };
  readonly budgets: ReadonlyArray<{
    readonly id: string;
    readonly limit: number;
    readonly observed: number;
    readonly status: "pass" | "warn" | "fail";
  }>;
  readonly tripwire: {
    readonly before: TripwireSnapshot;
    readonly after: TripwireSnapshot;
    readonly changes: ReadonlyArray<string>;
  };
  readonly leaks: {
    readonly processes: ReadonlyArray<unknown>;
    readonly images: ReadonlyArray<unknown>;
  };
  readonly scenarios: ReadonlyArray<ScenarioReport>;
}

async function treeBytes(root: string): Promise<number> {
  let total = 0;
  const visit = async (directory: string): Promise<void> => {
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = NodePath.join(directory, entry.name);
      try {
        const info = await NodeFSP.lstat(path);
        total += info.blocks * 512;
        if (info.isDirectory()) await visit(path);
      } catch {
        // A file removed mid-walk is simply not counted.
      }
    }
  };
  await visit(root);
  return total;
}

class Lab {
  readonly owned = new Map<number, OwnedProcess>();
  databaseBytes = 0;
  peakRssBytes = 0;
  peakScratchBytes = 0;
  private sampling = false;
  private timer: NodeJS.Timeout | undefined;
  private ticks = 0;
  shared: Shared | undefined;

  readonly root: string;
  readonly runId: string;

  constructor(root: string, runId: string) {
    this.root = root;
    this.runId = runId;
  }

  path(...parts: string[]): string {
    return assertConfined(this.root, NodePath.join(this.root, ...parts));
  }

  async mkdir(path: string, mode = 0o700): Promise<string> {
    assertConfined(this.root, path);
    await NodeFSP.mkdir(path, { recursive: true, mode });
    await NodeFSP.chmod(path, mode);
    return path;
  }

  driverEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: NodeOS.homedir(),
      LANG: "C",
      JONES_REHEARSAL_ROOT: this.root,
      ...extra,
    };
  }

  driver(
    args: ReadonlyArray<string>,
    options: {
      readonly env?: Record<string, string>;
      readonly umask?: number;
      readonly allowFailure?: boolean;
    } = {},
  ): Promise<CommandResult> {
    return exec(SYSTEM_PYTHON, ["-I", "-B", DRIVER, ...args], {
      env: this.driverEnv(options.env),
      ...(options.umask === undefined ? {} : { umask: options.umask }),
      ...(options.allowFailure === undefined ? {} : { allowFailure: options.allowFailure }),
    });
  }

  async driverJson<T>(args: ReadonlyArray<string>, env?: Record<string, string>): Promise<T> {
    return lastJson<T>((await this.driver(args, env === undefined ? {} : { env })).stdout);
  }

  startSampling(): void {
    this.timer = setInterval(() => void this.sample(), 200);
  }

  stopSampling(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  /** Total RSS of this runner, its descendants and every owned stub process. */
  async sample(scratch = this.ticks++ % 3 === 0): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const output = await exec("/bin/ps", ["-axo", "pid=,ppid=,rss="], { allowFailure: true });
      const rows = output.stdout
        .trim()
        .split("\n")
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter((row) => row.length === 3 && row.every(Number.isFinite));
      const children = new Map<number, number[]>();
      const rss = new Map<number, number>();
      for (const [pid, ppid, kib] of rows as Array<[number, number, number]>) {
        rss.set(pid, kib * 1024);
        children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      const seen = new Set<number>();
      const frontier = [process.pid, ...this.owned.keys()];
      while (frontier.length > 0) {
        const pid = frontier.pop()!;
        if (seen.has(pid) || !rss.has(pid)) continue;
        seen.add(pid);
        frontier.push(...(children.get(pid) ?? []));
      }
      const total = [...seen].reduce((sum, pid) => sum + (rss.get(pid) ?? 0), 0);
      if (process.env.JONES_LAB_TRACE === "1" && total > this.peakRssBytes) {
        const names = await exec(
          "/bin/ps",
          ["-o", "pid=,rss=,command=", "-p", [...seen].join(",")],
          { allowFailure: true },
        );
        process.stderr.write(
          `rss peak ${(total / MiB).toFixed(0)} MiB\n${names.stdout
            .split("\n")
            .map((line) => line.slice(0, 160))
            .join("\n")}\n`,
        );
      }
      this.peakRssBytes = Math.max(this.peakRssBytes, total);
      if (scratch)
        this.peakScratchBytes = Math.max(this.peakScratchBytes, await treeBytes(this.root));
    } finally {
      this.sampling = false;
    }
  }

  async identities(
    pids: ReadonlyArray<number>,
  ): Promise<Record<string, Identity | { error: string }>> {
    if (pids.length === 0) return {};
    return this.driverJson(["identities", this.shared!.helper, ...pids.map(String)]);
  }

  own(identity: Identity, role: string, scenario: string): OwnedProcess {
    check(
      identity.executable.startsWith(`${this.root}/`),
      `Process ${identity.pid} runs ${identity.executable}, outside the lab root; not adopted.`,
    );
    const owned = { ...identity, role, scenario };
    this.owned.set(identity.pid, owned);
    return owned;
  }

  /** Adopts children that owned stubs recorded by spawn PID in the scenario's pid directory. */
  async adopt(scenario: Scenario): Promise<OwnedProcess[]> {
    const records = (await NodeFSP.readdir(scenario.pids))
      .map((name) => /^(\d+)\.(backend|helper)$/.exec(name))
      .filter((match) => match !== null && !this.owned.has(Number(match[1])));
    const found = await this.identities(records.map((match) => Number(match![1])));
    const adopted: OwnedProcess[] = [];
    for (const match of records) {
      const identity = found[match![1]!];
      if (identity === undefined || "error" in identity) continue;
      adopted.push(this.own(identity, match![2]!, scenario.id));
    }
    return adopted;
  }

  async waitReady(scenario: Scenario, pid: number, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!NodeFS.existsSync(NodePath.join(scenario.pids, `${pid}.ready`))) {
      if (Date.now() > deadline) throw new LabFailure(`Stub process ${pid} did not become ready.`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async alive(owned: Identity): Promise<boolean> {
    const current = (await this.identities([owned.pid]))[String(owned.pid)];
    return (
      current !== undefined &&
      !("error" in current) &&
      current.startSec === owned.startSec &&
      current.startUsec === owned.startUsec &&
      current.executable === owned.executable
    );
  }

  async waitGone(owned: Identity, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (await this.alive(owned)) {
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  /** Signals only an owned PID whose kernel identity still matches its recorded spawn. */
  async signal(owned: OwnedProcess, name: NodeJS.Signals = "SIGTERM"): Promise<boolean> {
    if (!(await this.alive(owned))) return false;
    process.kill(owned.pid, name);
    return true;
  }

  async stop(predicate: (owned: OwnedProcess) => boolean = () => true): Promise<string[]> {
    const problems: string[] = [];
    const targets = [...this.owned.values()].filter(predicate);
    for (const owned of targets) await this.signal(owned).catch(() => undefined);
    for (const owned of targets) {
      if (!(await this.waitGone(owned, 3000))) {
        await this.signal(owned, "SIGKILL").catch(() => undefined);
        if (!(await this.waitGone(owned, 2000)))
          problems.push(`${owned.role} ${owned.pid} did not stop`);
      }
      this.owned.delete(owned.pid);
    }
    return problems;
  }

  /** Detaches only attachments whose image lives in this lab root. */
  async detachOwnedImages(): Promise<string[]> {
    const detached: string[] = [];
    for (const image of await attachedImages()) {
      if (!image.path.startsWith(`${this.root}/`)) continue;
      const whole = image.devices.filter((device) => /^\/dev\/disk[0-9]+$/.test(device));
      for (const device of whole) {
        const ordinary = await exec("/usr/bin/hdiutil", ["detach", device], { allowFailure: true });
        if (ordinary.code !== 0)
          await exec("/usr/bin/hdiutil", ["detach", "-force", device], { allowFailure: true });
        detached.push(`${image.path} ${device}`);
      }
    }
    return detached;
  }
}

function infoPlist(version: string): string {
  const entries: Array<[string, string]> = [
    ["CFBundleIdentifier", STUB_BUNDLE_ID],
    ["CFBundleName", STUB_NAME],
    ["CFBundleExecutable", STUB_NAME],
    ["CFBundlePackageType", "APPL"],
    ["CFBundleShortVersionString", version],
    ["CFBundleVersion", version],
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${entries.map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join("\n")}
<key>LSBackgroundOnly</key><true/>
<key>LSUIElement</key><true/>
</dict></plist>
`;
}

async function buildApp(
  lab: Lab,
  app: string,
  stub: string,
  identity: { readonly version: string; readonly sourceSha: string; readonly sourceTree: string },
): Promise<number> {
  const contents = NodePath.join(app, "Contents");
  for (const directory of [
    app,
    contents,
    ...["MacOS", "Helpers", "Resources"].map((name) => NodePath.join(contents, name)),
  ])
    await lab.mkdir(directory, 0o755);
  const executable = NodePath.join(contents, "MacOS", STUB_NAME);
  const helper = NodePath.join(contents, "Helpers", "Jones Rehearsal Helper");
  for (const target of [executable, helper]) {
    await NodeFSP.copyFile(stub, target);
    await NodeFSP.chmod(target, 0o755);
  }
  await NodeFSP.writeFile(NodePath.join(contents, "Info.plist"), infoPlist(identity.version), {
    mode: 0o644,
  });
  const metadata = {
    name: "jones-rehearsal-stub",
    version: identity.version,
    jonesSource: {
      repository: "Jones-Systems/Jones-Code",
      sha: identity.sourceSha,
      tree: identity.sourceTree,
    },
  };
  await NodeFSP.writeFile(
    NodePath.join(contents, "Resources", "app.asar"),
    buildAsar({
      "package.json": Buffer.from(JSON.stringify(metadata)),
      "apps/server/dist/bin.mjs": Buffer.from("// Rehearsal stub: never a Jones Code server.\n"),
    }),
    { mode: 0o644 },
  );
  // Incompressible bytes keep the DMG a realistic compressed container, still well under 1 MiB.
  await NodeFSP.writeFile(
    NodePath.join(contents, "Resources", "rehearsal-payload.bin"),
    NodeCrypto.randomBytes(640 * 1024),
    {
      mode: 0o644,
    },
  );
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", helper]);
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", app]);
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  return treeBytes(app);
}

async function prepareShared(lab: Lab): Promise<Shared> {
  const shared = await lab.mkdir(lab.path("shared"));
  const commit = (await exec("git", ["-C", REPO, "rev-parse", "HEAD"])).stdout.trim();
  const tree = (await exec("git", ["-C", REPO, "rev-parse", "HEAD^{tree}"])).stdout.trim();

  // The working tree's helper, so a temporary local revert is exercised; HEAD's helper is
  // materialized beside it only to report whether they differ.
  const helper = NodePath.join(shared, "helper.py");
  check(
    jonesNativeHelperSource.split(HELPER_MARKER).length === 2,
    "The helper layout is unsupported.",
  );
  await NodeFSP.writeFile(helper, jonesNativeHelperSource, { flag: "wx", mode: 0o700 });
  const head = await materializeHelper({
    repo: REPO,
    revision: commit,
    directory: await lab.mkdir(NodePath.join(shared, "head")),
  });
  const helperSha256 = sha256(jonesNativeHelperSource);

  const build = await lab.mkdir(NodePath.join(shared, "build"));
  const stub = NodePath.join(build, "stub");
  await exec("/usr/bin/cc", [
    "-arch",
    "arm64",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-o",
    stub,
    STUB_SOURCE,
    "-lsqlite3",
  ]);
  const installedTemplate = NodePath.join(
    await lab.mkdir(NodePath.join(shared, "installed")),
    `${STUB_NAME}.app`,
  );
  const installedAppBytes = await buildApp(lab, installedTemplate, stub, INSTALLED);
  // The staging script reads exactly "Jones Code.app" from the DMG; identity stays the stub's.
  const dmgSource = await lab.mkdir(NodePath.join(shared, "dmg-source"));
  const candidateTemplate = NodePath.join(dmgSource, "Jones Code.app");
  const candidateAppBytes = await buildApp(lab, candidateTemplate, stub, {
    version: CANDIDATE_VERSION,
    sourceSha: commit,
    sourceTree: tree,
  });

  const artifactDir = await lab.mkdir(NodePath.join(shared, "artifact"));
  const artifactName = `T3-Code-${CANDIDATE_VERSION}-arm64.dmg`;
  const dmg = NodePath.join(artifactDir, artifactName);
  await exec("/usr/bin/hdiutil", [
    "create",
    "-quiet",
    "-fs",
    "HFS+",
    "-format",
    "UDZO",
    "-volname",
    STUB_NAME,
    "-srcfolder",
    dmgSource,
    "-ov",
    dmg,
  ]);
  const dmgBytes = (await NodeFSP.stat(dmg)).size;
  const dmgSha256 = sha256(await NodeFSP.readFile(dmg));
  await NodeFSP.writeFile(`${dmg}.sha256`, `${dmgSha256}  ${artifactName}\n`, { mode: 0o600 });
  await NodeFSP.writeFile(NodePath.join(artifactDir, "SOURCE_COMMIT"), `${commit}\n`, {
    mode: 0o600,
  });
  await NodeFSP.writeFile(
    NodePath.join(artifactDir, "ARTIFACT.json"),
    JSON.stringify({
      repository: "Jones-Systems/Jones-Code",
      source: commit,
      tree,
      platform: "darwin",
      architecture: "arm64",
      version: CANDIDATE_VERSION,
      artifact: artifactName,
      sha256: dmgSha256,
      signing: "ad-hoc",
    }),
    { mode: 0o600 },
  );
  return {
    commit,
    tree,
    helper,
    helperSha256,
    helperMatchesHead: head.sha256 === helperSha256,
    installedTemplate,
    candidateTemplate,
    artifactDir,
    dmg,
    dmgSha256,
    dmgBytes,
    installedAppBytes,
    candidateAppBytes,
  };
}

async function newScenario(lab: Lab, id: string): Promise<Scenario> {
  const dir = await lab.mkdir(lab.path(id));
  const apps = await lab.mkdir(NodePath.join(dir, "Applications"), 0o755);
  const home = await lab.mkdir(NodePath.join(dir, "home"));
  const userdata = await lab.mkdir(NodePath.join(home, "userdata"));
  const runtime = await lab.mkdir(NodePath.join(home, "runtime"));
  const profile = await lab.mkdir(NodePath.join(dir, "profile"));
  const pids = await lab.mkdir(NodePath.join(dir, "pids"));
  await lab.mkdir(lab.path("run", "logs"));
  const app = NodePath.join(apps, `${STUB_NAME}.app`);
  await exec("/usr/bin/ditto", [lab.shared!.installedTemplate, app]);
  const database = NodePath.join(userdata, "state.sqlite");
  await lab.driver(["db-seed", database, "480"]);
  lab.databaseBytes = Math.max(lab.databaseBytes, (await NodeFSP.stat(database)).size);
  await NodeFSP.writeFile(NodePath.join(userdata, "settings.json"), '{"rehearsal":true}\n', {
    mode: 0o600,
  });
  await NodeFSP.writeFile(NodePath.join(userdata, "environment-id"), `${ENVIRONMENT_ID}\n`, {
    mode: 0o600,
  });
  await NodeFSP.writeFile(NodePath.join(profile, "Preferences"), "{}\n", { mode: 0o600 });
  const executable = NodePath.join(app, "Contents", "MacOS", STUB_NAME);
  const { appDigest } = await lab.driverJson<{ appDigest: string }>([
    "app-digest",
    lab.shared!.helper,
    app,
  ]);
  const manifest = NodePath.join(runtime, "jones-active-install.json");
  await NodeFSP.writeFile(
    manifest,
    JSON.stringify({
      protocol: 1,
      owner: "desktop",
      generation: sha256(`${lab.runId}:${id}`),
      transactionId: "bootstrap",
      home,
      databasePath: database,
      profile,
      environmentId: ENVIRONMENT_ID,
      appPath: app,
      executablePath: executable,
      ...INSTALLED,
      bundleIdentifier: STUB_BUNDLE_ID,
      appDigest,
    }),
    { flag: "wx", mode: 0o600 },
  );
  return {
    id,
    dir,
    apps,
    app,
    executable,
    home,
    userdata,
    database,
    runtime,
    manifest,
    profile,
    pids,
  };
}

async function spawnMain(
  lab: Lab,
  scenario: Scenario,
  stub: { readonly helper?: "child" | "detached"; readonly lingerMs?: number } = {},
): Promise<{ readonly main: OwnedProcess; readonly children: OwnedProcess[] }> {
  const identity = await lab.driverJson<Identity>(
    [
      "spawn",
      lab.shared!.helper,
      scenario.executable,
      "main",
      JSON.stringify({
        T3CODE_HOME: scenario.home,
        T3CODE_DESKTOP_USER_DATA_DIR: scenario.profile,
      }),
    ],
    stubEnv(scenario, stub),
  );
  const main = lab.own(identity, "main", scenario.id);
  await lab.waitReady(scenario, main.pid);
  const children = await lab.adopt(scenario);
  for (const child of children.filter((entry) => entry.role === "helper"))
    await lab.waitReady(scenario, child.pid);
  return { main, children };
}

function stubEnv(
  scenario: Scenario,
  stub: { readonly helper?: "child" | "detached"; readonly lingerMs?: number } = {},
): Record<string, string> {
  return {
    JONES_STUB_PIDS: scenario.pids,
    JONES_STUB_HELPER: stub.helper ?? "none",
    JONES_STUB_HELPER_LINGER_MS: String(stub.lingerMs ?? 0),
    JONES_STUB_DB_ROWS: "16",
  };
}

interface HelperRun<T> {
  readonly code: number | null;
  readonly result?: T;
  readonly stderr: string;
  readonly observed: ReadonlyArray<Record<string, unknown>>;
}

async function runHelper<T>(
  lab: Lab,
  scenario: Scenario,
  helper: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: Record<string, string>; readonly umask?: number } = {},
): Promise<HelperRun<T>> {
  const observe = NodePath.join(scenario.dir, `observe-${NodeCrypto.randomUUID()}.jsonl`);
  const result = await lab.driver(["helper", helper, "--manifest", scenario.manifest, ...args], {
    env: { ...stubEnv(scenario), JONES_LAB_OBSERVE: observe, ...options.env },
    allowFailure: true,
    ...(options.umask === undefined ? {} : { umask: options.umask }),
  });
  const observed = NodeFS.existsSync(observe)
    ? (await NodeFSP.readFile(observe, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
  for (const event of observed)
    if (event.event === "launch")
      lab.own(event.identity as Identity, "candidate-main", scenario.id);
  let parsed: T | undefined;
  try {
    parsed = result.code === 0 ? lastJson<T>(result.stdout) : undefined;
  } catch {
    parsed = undefined;
  }
  return {
    code: result.code,
    ...(parsed === undefined ? {} : { result: parsed }),
    stderr: result.stderr,
    observed,
  };
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await NodeFSP.readFile(path, "utf8")) as T;
}

interface ManualPlanFiles {
  readonly plan: string;
  readonly planSha256: string;
  readonly helper: string;
  readonly candidateApp: string;
}

/** Builds the exact plan the staging script would, from a running stub, without a DMG copy. */
async function directPlan(
  lab: Lab,
  scenario: Scenario,
  stateRecovery: StateRecovery,
): Promise<ManualPlanFiles> {
  const shared = lab.shared!;
  const candidateApp = NodePath.join(
    await lab.mkdir(NodePath.join(scenario.dir, "candidate")),
    "Jones Code.app",
  );
  await exec("/usr/bin/ditto", [shared.candidateTemplate, candidateApp]);
  const manifestRaw = await NodeFSP.readFile(scenario.manifest);
  const installed = parseInstalledManifest(manifestRaw);
  const discovery = parseProcessDiscovery(
    (
      await exec(SYSTEM_PYTHON, [
        "-I",
        "-B",
        shared.helper,
        "--manifest",
        scenario.manifest,
        "--discover-processes",
      ])
    ).stdout,
    installed.executablePath,
  );
  const candidate = readCandidateIdentity({
    python: SYSTEM_PYTHON,
    helper: shared.helper,
    appPath: candidateApp,
    artifact: { version: CANDIDATE_VERSION, source: shared.commit, tree: shared.tree },
  });
  const built = buildManualPlan({
    manifestRaw,
    installed,
    candidate,
    artifactPath: shared.dmg,
    artifactSha256: shared.dmgSha256,
    processes: selectPlanProcesses(discovery, []),
    stateRecovery,
  });
  const plan = NodePath.join(scenario.dir, "manual-plan.json");
  await NodeFSP.writeFile(plan, built.bytes, { flag: "wx", mode: 0o600 });
  return { plan, planSha256: built.sha256, helper: shared.helper, candidateApp };
}

/** Runs the real staging script against the lab artifact, under an optional umask. */
async function stageWithScript(
  lab: Lab,
  scenario: Scenario,
  umask?: number,
): Promise<ManualPlanFiles & { readonly output: string }> {
  const stage = NodePath.join(scenario.dir, "stage");
  assertConfined(lab.root, stage);
  const result = await exec(
    process.execPath,
    [
      ...NODE_CHILD_FLAGS,
      STAGE_SCRIPT,
      "--artifact-dir",
      lab.shared!.artifactDir,
      "--manifest",
      scenario.manifest,
      "--stage-dir",
      stage,
      "--repo",
      REPO,
    ],
    {
      env: { ...process.env, T3CODE_HOME: scenario.home },
      ...(umask === undefined ? {} : { umask }),
    },
  );
  const plan = /^Plan: (.+)$/m.exec(result.stdout)?.[1];
  const planSha256 = /^Plan sha256: ([a-f0-9]{64})$/m.exec(result.stdout)?.[1];
  check(
    plan !== undefined && planSha256 !== undefined,
    `The staging script printed no plan: ${result.stdout.slice(-400)}`,
  );
  return {
    plan: assertConfined(lab.root, plan),
    planSha256,
    helper: NodePath.join(stage, "helper.py"),
    candidateApp: NodePath.join(stage, "candidate", "Jones Code.app"),
    output: result.stdout,
  };
}

interface DoctorReport {
  readonly status: string;
  readonly transactions: ReadonlyArray<{
    readonly class: string;
    readonly reason?: string;
    readonly diagnostic?: string;
    readonly stoppedAt?: string;
    readonly fix?: unknown;
  }>;
}

async function t3(
  lab: Lab,
  scenario: Scenario,
  args: ReadonlyArray<string>,
): Promise<CommandResult> {
  assertConfined(lab.root, scenario.home);
  return exec(
    process.execPath,
    [...NODE_CHILD_FLAGS, INSTALL_CLI, "jones", "install", ...args, "--base-dir", scenario.home],
    {
      env: { ...process.env, T3CODE_HOME: scenario.home },
      allowFailure: true,
    },
  );
}

async function doctor(
  lab: Lab,
  scenario: Scenario,
  helper: string,
  fix = false,
): Promise<{ readonly code: number | null; readonly report: DoctorReport }> {
  const result = await t3(lab, scenario, [
    "doctor",
    "--json",
    "--helper",
    helper,
    ...(fix ? ["--fix"] : []),
  ]);
  return { code: result.code, report: lastJson<DoctorReport>(result.stdout) };
}

interface DatabaseStats {
  readonly seedRows: number;
  readonly events: ReadonlyArray<{
    readonly role: string;
    readonly pid: number;
    readonly executable: string;
    readonly rows: number;
  }>;
  readonly quickCheck: ReadonlyArray<string>;
  readonly files: Record<
    string,
    { readonly bytes: number; readonly mtimeNs: number; readonly inode: number }
  >;
}

const dbStats = (lab: Lab, database: string, copy?: string) =>
  lab.driverJson<DatabaseStats>(["db-stats", database, ...(copy === undefined ? [] : [copy])]);

async function manualDirectories(scenario: Scenario): Promise<string[]> {
  const root = NodePath.join(scenario.runtime, "jones-manual-installs");
  return NodeFS.existsSync(root)
    ? (await NodeFSP.readdir(root)).map((name) => NodePath.join(root, name))
    : [];
}

async function reserveFiles(scenario: Scenario): Promise<string[]> {
  const found: string[] = [];
  for (const directory of await manualDirectories(scenario))
    for (const name of await NodeFSP.readdir(directory))
      if (name.endsWith("reserve.bin")) found.push(NodePath.join(directory, name));
  for (const name of await NodeFSP.readdir(scenario.apps))
    if (name.startsWith(".jones-recovery-reserve-")) found.push(name);
  return found;
}

const mode = async (path: string) => (await NodeFSP.lstat(path)).mode & 0o777;
const octal = (value: number) => value.toString(8).padStart(4, "0");

async function applyAndVerifySwap(
  lab: Lab,
  scenario: Scenario,
  staged: ManualPlanFiles,
  oldProcesses: ReadonlyArray<OwnedProcess>,
  umask?: number,
): Promise<Record<string, unknown>> {
  const args = ["--plan-sha256", staged.planSha256, "--require-clone"];
  const inspect = await runHelper<{ status: string }>(
    lab,
    scenario,
    staged.helper,
    ["--inspect-manual-install", staged.plan, ...args],
    umask === undefined ? {} : { umask },
  );
  check(inspect.result?.status === "ready", `Inspect was not ready: ${inspect.stderr.slice(-800)}`);
  check(
    (await manualDirectories(scenario)).length === 0,
    "Inspect created a manual install record.",
  );
  const before = await dbStats(lab, scenario.database);
  const installedManifest = await readJson<Record<string, unknown>>(scenario.manifest);
  const plan = await readJson<{
    candidate: { appDigest: string; executablePath: string; appPath: string };
  }>(staged.plan);
  const apply = await runHelper<{ status: string; process: Identity; receiptPath: string }>(
    lab,
    scenario,
    staged.helper,
    ["--manual-install", staged.plan, ...args],
    umask === undefined ? {} : { umask },
  );
  check(apply.result?.status === "launched", `Apply did not launch: ${apply.stderr.slice(-1200)}`);
  const launched = apply.result.process;
  check(lab.owned.has(launched.pid), "The relaunch hook did not record the launched process.");
  await lab.waitReady(scenario, launched.pid);
  await lab.adopt(scenario);
  for (const old of oldProcesses)
    check(!(await lab.alive(old)), `Old ${old.role} ${old.pid} is still running after apply.`);

  const next = await readJson<Record<string, string>>(scenario.manifest);
  const directory = NodePath.dirname(apply.result.receiptPath);
  const transaction = NodePath.basename(directory);
  check(
    next.transactionId === `manual-${transaction}` && next.generation === transaction,
    "The manifest is not the admitted manual generation.",
  );
  check(
    next.sourceSha === lab.shared!.commit && next.version === CANDIDATE_VERSION,
    "The manifest does not name the candidate.",
  );
  check(
    next.appPath === scenario.app && next.appDigest === plan.candidate.appDigest,
    "The manifest does not bind the swapped bundle.",
  );
  const swapped = await lab.driverJson<{ appDigest: string }>([
    "app-digest",
    lab.shared!.helper,
    scenario.app,
  ]);
  check(
    swapped.appDigest === plan.candidate.appDigest,
    "The stable app is not the candidate bundle.",
  );
  const previous = NodePath.join(
    NodePath.dirname(scenario.manifest),
    "jones-rollbacks",
    String(installedManifest.generation),
    NodePath.basename(scenario.app),
  );
  const rollback = await lab.driverJson<{ appDigest: string }>([
    "app-digest",
    lab.shared!.helper,
    previous,
  ]);
  check(
    rollback.appDigest === installedManifest.appDigest,
    "The rollback bundle is not the installed v1 bundle.",
  );
  check(
    launched.executable === NodePath.join(scenario.app, "Contents", "MacOS", STUB_NAME),
    "The launched process is not the stable app.",
  );

  const receipt = await readJson<Record<string, unknown>>(apply.result.receiptPath);
  check(
    receipt.phase === "launched" && receipt.recoveryReserveCleanup === undefined,
    "The receipt is not a clean launch.",
  );
  const pair = NodePath.join(directory, "previous-pair");
  const pairRecord = await readJson<{
    recovery: { method: string; strictClone: boolean };
    files: Record<string, boolean>;
  }>(NodePath.join(pair, "pair.json"));
  check(
    pairRecord.recovery.method === "clone" && pairRecord.recovery.strictClone,
    "The rollback pair was not cloned with clonefile.",
  );
  check(pairRecord.files["-wal"] === true, "The rollback pair has no WAL file.");
  const paired = await dbStats(
    lab,
    NodePath.join(pair, "state.sqlite"),
    NodePath.join(scenario.dir, "verify-pair"),
  );
  const oldMain = oldProcesses.find((entry) => entry.role === "main")!;
  check(
    paired.seedRows === before.seedRows &&
      paired.events.some((event) => event.pid === oldMain.pid && event.rows === 16),
    "The pair lost committed WAL rows.",
  );
  const after = await dbStats(lab, scenario.database);
  check(after.quickCheck.join() === "ok", "The live database failed quick_check.");
  check(
    after.seedRows === before.seedRows && after.events.some((event) => event.pid === oldMain.pid),
    "Live WAL contents did not survive the swap.",
  );
  check(
    after.events.some(
      (event) => event.pid === launched.pid && event.executable === launched.executable,
    ),
    "The relaunched candidate did not write to the live database.",
  );
  check((await reserveFiles(scenario)).length === 0, "Recovery reserves remain after launch.");
  return {
    transaction,
    inspect: inspect.result.status,
    apply: apply.result.status,
    lsofAttempts: apply.observed.filter((event) => event.event === "lsof").length,
    launchedPid: launched.pid,
    candidateDigest: plan.candidate.appDigest,
    rollbackDigest: rollback.appDigest,
    pair: { method: pairRecord.recovery.method, files: pairRecord.files, rows: paired.seedRows },
    database: {
      before: before.files,
      after: after.files,
      events: after.events.map((event) => `${event.role}:${event.pid}:${event.rows}`),
    },
    directory,
  };
}

async function manualHappyEndToEnd(lab: Lab): Promise<Record<string, unknown>> {
  const scenario = await newScenario(lab, "s1-happy");
  const at = "2026-12-01T00:00:00.000Z";
  const openPlan = {
    schema: 1,
    planId: "51515151-5151-4151-8151-515151515151",
    revision: 1,
    createdAt: at,
    origin: "update-button",
    target: { repository: "Jones-Systems/Jones-Code", ...PLAN_TARGET },
    from: { version: INSTALLED.version },
    laptop: { environmentId: ENVIRONMENT_ID, operations: [] },
    devices: [],
  };
  await exec(process.execPath, [
    ...NODE_CHILD_FLAGS,
    INSTALL_CLI,
    "seed-plan",
    scenario.home,
    scenario.profile,
    JSON.stringify(openPlan),
  ]);
  const old = await spawnMain(lab, scenario);
  const staged = await stageWithScript(lab, scenario);
  check(
    staged.output.includes(`Discovered Desktop processes: ${old.main.pid}`),
    "Staging did not discover the running stub main.",
  );
  const swap = await applyAndVerifySwap(lab, scenario, staged, [old.main, ...old.children]);

  const clean = await doctor(lab, scenario, staged.helper);
  check(
    clean.code === 0 && clean.report.status === "clean",
    `Doctor was not clean: ${JSON.stringify(clean.report)}`,
  );
  check(
    clean.report.transactions.length === 1 && clean.report.transactions[0]!.class === "clean",
    "Doctor did not classify the launch as clean.",
  );
  const journal = NodePath.join(
    scenario.runtime,
    "jones-install-plan",
    `desktop-${sha256(scenario.profile)}`,
  );
  const first = await t3(lab, scenario, ["closeout", "--json"]);
  const firstReport = lastJson<{
    ok: boolean;
    changes: string[];
    decision?: { kind: string };
    checks: Array<{ id: string; status: string }>;
  }>(first.stdout);
  check(first.code === 0 && firstReport.ok, `Closeout failed: ${first.stdout.slice(-800)}`);
  check(
    firstReport.changes.join() === "superseded-current,recorded-disposition" &&
      firstReport.decision?.kind === "supersede",
    "Closeout did not supersede the open plan.",
  );
  const planBytes = await NodeFSP.readFile(NodePath.join(journal, "plan.json"));
  const dispositionBytes = await NodeFSP.readFile(NodePath.join(journal, "dispositions.json"));
  const document = JSON.parse(planBytes.toString()) as {
    current: unknown;
    last: { planId: string; supersededAt?: string };
  };
  check(
    document.current === null &&
      document.last.planId === openPlan.planId &&
      document.last.supersededAt !== undefined,
    "The plan journal was not archived as superseded.",
  );
  const second = await t3(lab, scenario, ["closeout", "--json"]);
  const secondReport = lastJson<{ ok: boolean; changes: string[] }>(second.stdout);
  check(
    second.code === 0 && secondReport.ok && secondReport.changes.length === 0,
    "A repeated closeout changed the journal.",
  );
  check(
    (await NodeFSP.readFile(NodePath.join(journal, "plan.json"))).equals(planBytes) &&
      (await NodeFSP.readFile(NodePath.join(journal, "dispositions.json"))).equals(
        dispositionBytes,
      ),
    "A repeated closeout rewrote the journal.",
  );
  return {
    ...swap,
    discovered: [old.main.pid, ...old.children.map((child) => `${child.role}:${child.pid}`)],
    doctor: clean.report.status,
    closeout: {
      first: firstReport.changes,
      second: secondReport.changes,
      checks: firstReport.checks.map((entry) => `${entry.id}:${entry.status}`),
    },
  };
}

const realRunner: DarwinStageRunner = (input) =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      input.command,
      [...input.args],
      {
        encoding: "utf8",
        maxBuffer: 8 * MiB,
        timeout: 60_000,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : typeof error.code === "number" ? error.code : 1,
          stdout,
          stderr,
          ...(error !== null && error.killed ? { timedOut: true } : {}),
        }),
    );
    child.stdin?.end(input.stdin);
  });

async function attachedUnmountedOwnedDmg(lab: Lab): Promise<Record<string, unknown>> {
  const shared = lab.shared!;
  const dir = await lab.mkdir(lab.path("s2-dmg"));
  const home = await lab.mkdir(NodePath.join(dir, "home"));
  await lab.mkdir(NodePath.join(home, "runtime"));
  const payload = NodePath.join(
    await lab.mkdir(NodePath.join(dir, "payload")),
    NodePath.basename(shared.dmg),
  );
  await exec("/bin/cp", ["-c", shared.dmg, payload]);
  const verified = await NodeFSP.stat(payload);
  const mount = await lab.mkdir(NodePath.join(dir, "orphan-mount"));
  await exec("/usr/bin/hdiutil", [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    mount,
    payload,
  ]);
  await exec("/usr/sbin/diskutil", ["unmount", mount]);
  const orphaned = (await attachedImages()).filter((image) => image.path === payload);
  check(orphaned.length === 1, "The sandbox DMG is not attached exactly once.");
  const device = orphaned[0]!.devices.find((entry) => /^\/dev\/disk[0-9]+$/.test(entry));
  check(device !== undefined, "The orphaned attachment has no whole device.");
  const unmounted = JSON.parse(
    (
      await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
        input: (await exec("/usr/bin/hdiutil", ["info", "-plist"])).stdout,
      })
    ).stdout,
  ) as { images: Array<Record<string, unknown>> };
  const entities = unmounted.images.find((image) => image["image-path"] === payload)?.[
    "system-entities"
  ] as Array<Record<string, unknown>>;
  check(
    entities.every((entity) => entity["mount-point"] === undefined),
    "The orphaned attachment still has a mounted volume.",
  );

  const artifact = {
    candidate: {
      platform: "darwin",
      architecture: "arm64",
      source: shared.commit,
      tree: shared.tree,
    },
    receipt: { version: CANDIDATE_VERSION },
    payloadPath: payload,
  } as unknown as JonesStagedArtifact;
  const { extractQualifiedDarwinRuntime } =
    await import("../../../apps/server/src/jones/cloud/qualifiedDarwinRuntime.ts");
  let refusal = "";
  try {
    await extractQualifiedDarwinRuntime({
      artifact,
      destination: await lab.mkdir(NodePath.join(dir, "refused")),
      payloadVerification: "staging",
      baseDir: home,
      run: realRunner,
    });
  } catch (cause) {
    refusal = cause instanceof Error ? cause.message : String(cause);
  }
  check(
    /already has an attachment/.test(refusal),
    `Without reclamation the orphan was not refused: ${refusal}`,
  );
  check(
    (await attachedImages()).some(
      (image) => image.path === payload && image.devices.includes(device),
    ),
    "The refused path did not preserve the orphan.",
  );

  const destination = await lab.mkdir(NodePath.join(dir, "extracted"));
  await extractQualifiedDarwinRuntime({
    artifact,
    destination,
    payloadVerification: "staging",
    baseDir: home,
    run: realRunner,
    reclaimOrphanedAttachment: true,
  });
  const after = await attachedImages();
  check(
    !after.some((image) => image.path === payload),
    "The sandbox DMG is still attached after extraction.",
  );
  check(
    !after.some((image) => image.devices.includes(device) && image.path.startsWith(`${lab.root}/`)),
    "The orphaned device lingers.",
  );
  check(
    NodeFS.existsSync(NodePath.join(destination, "Jones Code.app", "Contents", "MacOS", STUB_NAME)),
    "The app was not extracted.",
  );
  const reused = await NodeFSP.stat(payload);
  check(
    reused.ino === verified.ino &&
      reused.mtimeMs === verified.mtimeMs &&
      sha256(await NodeFSP.readFile(payload)) === shared.dmgSha256,
    "The verified DMG was replaced instead of reused.",
  );
  check(
    (await NodeFSP.readdir(NodePath.dirname(payload))).length === 1,
    "Extraction downloaded or copied another payload.",
  );
  return {
    device,
    refusal: refusal.slice(0, 160),
    reclaimed: true,
    reusedInode: reused.ino,
    extracted: NodePath.join(destination, "Jones Code.app"),
  };
}

async function lingeringHelperLsofAndPreparingSettle(lab: Lab): Promise<Record<string, unknown>> {
  // A: a reparented helper keeps a profile writer for ~1.5 s after main stops. Only the bounded
  // lsof recheck can see it leave; the install must still complete.
  const exiting = await newScenario(lab, "s3a-exiting-helper");
  const old = await spawnMain(lab, exiting, { helper: "detached", lingerMs: 1500 });
  const helperA = old.children.find((child) => child.role === "helper");
  check(
    helperA !== undefined && helperA.ppid === 1,
    "The exiting helper is not reparented outside main's lineage.",
  );
  const planA = await directPlan(lab, exiting, "clone-required");
  const swap = await applyAndVerifySwap(lab, exiting, planA, [
    old.main,
    ...old.children.filter((child) => child.role === "backend"),
  ]);
  const lsofAttempts = Number(swap.lsofAttempts);
  check(
    lsofAttempts >= 3,
    `The exiting helper did not need an lsof recheck (${lsofAttempts} observations).`,
  );
  check(await lab.waitGone(helperA, 1000), "The exiting helper outlived its linger.");

  // B: a helper that never leaves. Apply refuses while preparing; the doctor proves abort-clean and
  // its settlement releases the recorded reserve without touching the installed app.
  const persistent = await newScenario(lab, "s3b-persistent-helper");
  const stuck = await spawnMain(lab, persistent, { helper: "detached", lingerMs: -1 });
  const helperB = stuck.children.find((child) => child.role === "helper")!;
  const planB = await directPlan(lab, persistent, "clone-required");
  const manifestBefore = await NodeFSP.readFile(persistent.manifest);
  const held = await runHelper(lab, persistent, planB.helper, [
    "--manual-install",
    planB.plan,
    "--plan-sha256",
    planB.planSha256,
    "--require-clone",
  ]);
  check(
    held.code !== 0 && /open writers; recovery held/.test(held.stderr),
    `Apply did not refuse the persistent writer: ${held.stderr.slice(-600)}`,
  );
  const [directory] = await manualDirectories(persistent);
  check(directory !== undefined, "The refused apply left no receipt.");
  const receipt = await readJson<{
    phase: string;
    stoppedAt: string;
    diagnostics: { error: string; attempts: number };
    recoveryReserves: Array<{ path: string; purpose: string }>;
  }>(NodePath.join(directory, "receipt.json"));
  check(
    receipt.phase === "held" && receipt.stoppedAt === "preparing",
    "The refusal is not a preparing hold.",
  );
  check(
    receipt.diagnostics.error === "descriptor-writer" && receipt.diagnostics.attempts > 1,
    "The hold does not record the bounded lsof retries.",
  );
  const reservesHeld = await reserveFiles(persistent);
  check(
    reservesHeld.length === 1 && reservesHeld[0]!.endsWith("recovery-reserve.bin"),
    "The hold does not keep exactly its recovery reserve.",
  );
  await lab.sample(true);
  check(await lab.alive(helperB), "The persistent helper was signaled; helpers are only awaited.");
  const inspect = await doctor(lab, persistent, planB.helper);
  check(
    inspect.code === 1 &&
      inspect.report.status === "fixable" &&
      inspect.report.transactions[0]?.class === "abort-clean",
    `Doctor did not prove abort-clean: ${JSON.stringify(inspect.report)}`,
  );
  const fixed = await doctor(lab, persistent, planB.helper, true);
  check(
    fixed.code === 0 && fixed.report.transactions[0]?.class === "settled",
    `Doctor --fix did not settle: ${JSON.stringify(fixed.report)}`,
  );
  check((await reserveFiles(persistent)).length === 0, "Settlement left the recovery reserve.");
  check(
    NodeFS.existsSync(NodePath.join(directory, "aborted-before-swap.json")),
    "Settlement left no abort record.",
  );
  check(
    (await NodeFSP.readFile(persistent.manifest)).equals(manifestBefore),
    "Settlement changed the active manifest.",
  );
  await lab.stop((owned) => owned.pid === helperB.pid);
  return {
    exitingHelper: {
      pid: helperA.pid,
      ppid: helperA.ppid,
      lsofAttempts,
      launched: swap.launchedPid,
    },
    persistentHelper: {
      pid: helperB.pid,
      hold: `${receipt.phase}/${receipt.stoppedAt}`,
      diagnostics: receipt.diagnostics,
      doctor: [inspect.report.transactions[0]?.class, fixed.report.transactions[0]?.class],
    },
  };
}

async function walRelaunchPairedInvariantRecovery(lab: Lab): Promise<Record<string, unknown>> {
  const scenario = await newScenario(lab, "s4-wal-relaunch");
  const old = await spawnMain(lab, scenario);
  const plan = await directPlan(lab, scenario, "clone-required");
  const message = `Rehearsal interruption after pairing (${NodeCrypto.randomUUID()}).`;
  const held = await runHelper(
    lab,
    scenario,
    plan.helper,
    ["--manual-install", plan.plan, "--plan-sha256", plan.planSha256, "--require-clone"],
    {
      env: { JONES_LAB_FAULT: "after-paired", JONES_LAB_FAULT_MESSAGE: message },
    },
  );
  check(held.code !== 0, "The injected post-pair interruption did not fail the apply.");
  const [directory] = await manualDirectories(scenario);
  const receipt = await readJson<{ phase: string; stoppedAt: string; message: string }>(
    NodePath.join(directory!, "receipt.json"),
  );
  check(
    receipt.phase === "held" && receipt.stoppedAt === "paired" && receipt.message === message,
    "The hold is not a paired pre-swap hold.",
  );
  const pair = NodePath.join(directory!, "previous-pair");
  const pairRecord = await readJson<{
    files: Record<string, boolean>;
    recovery: { method: string };
  }>(NodePath.join(pair, "pair.json"));
  check(
    pairRecord.recovery.method === "clone" && pairRecord.files["-wal"],
    "The paired hold has no cloned WAL pair.",
  );
  for (const process of [old.main, ...old.children])
    check(!(await lab.alive(process)), "Apply did not stop the old app.");
  const atHold = await dbStats(lab, scenario.database);
  await lab.sample(true);

  // The operator (or the Dock) reopens the old app: it writes new WAL rows and keeps writing.
  const relaunched = await spawnMain(lab, scenario);
  const live = await dbStats(lab, scenario.database);
  check(
    live.events.some((event) => event.pid === relaunched.main.pid),
    "The relaunched app wrote no rows.",
  );
  check(
    !NodeUtil.isDeepStrictEqual(live.files["state.sqlite-wal"], atHold.files["state.sqlite-wal"]),
    "The relaunch did not change the live WAL.",
  );
  const inspect = await doctor(lab, scenario, plan.helper);
  const entry = inspect.report.transactions[0];
  check(
    inspect.code === 1 &&
      entry?.class === "abort-clean" &&
      entry.reason === "pre-swap-invariants-proved" &&
      entry.diagnostic === message,
    `Doctor did not prove the paired hold abort-clean while the old app writes: ${JSON.stringify(inspect.report)}`,
  );
  const fixed = await doctor(lab, scenario, plan.helper, true);
  check(
    fixed.code === 0 && fixed.report.transactions[0]?.class === "settled",
    `Doctor --fix did not settle: ${JSON.stringify(fixed.report)}`,
  );
  check(
    !NodeFS.existsSync(pair) && (await reserveFiles(scenario)).length === 0,
    "Settlement left the pair or reserves.",
  );
  check(await lab.alive(relaunched.main), "Settlement disturbed the live writer.");
  const afterSettle = await dbStats(lab, scenario.database);
  check(
    afterSettle.quickCheck.join() === "ok" &&
      afterSettle.events.some((event) => event.pid === relaunched.main.pid),
    "The live database changed under settlement.",
  );
  return {
    hold: `${receipt.phase}/${receipt.stoppedAt}`,
    message,
    walAtHold: atHold.files["state.sqlite-wal"],
    walAfterRelaunch: live.files["state.sqlite-wal"],
    relaunchedPid: relaunched.main.pid,
    doctor: [entry?.class, fixed.report.transactions[0]?.class],
  };
}

async function autoPidDiscoveryAndPreholdRefusal(lab: Lab): Promise<Record<string, unknown>> {
  const scenario = await newScenario(lab, "s5-discovery");
  const running = await spawnMain(lab, scenario, { helper: "child" });
  const discovery = lastJson<{
    status: string;
    processes: Array<{ pid: number; ppid: number; role: string; executable: string }>;
  }>(
    (
      await exec(SYSTEM_PYTHON, [
        "-I",
        "-B",
        lab.shared!.helper,
        "--manifest",
        scenario.manifest,
        "--discover-processes",
      ])
    ).stdout,
  );
  const backend = running.children.find((child) => child.role === "backend")!;
  const helper = running.children.find((child) => child.role === "helper")!;
  const roles = Object.fromEntries(discovery.processes.map((entry) => [entry.pid, entry.role]));
  check(
    discovery.status === "running" && discovery.processes.length === 3,
    `Discovery is incomplete: ${JSON.stringify(discovery)}`,
  );
  check(
    roles[running.main.pid] === "main" &&
      roles[backend.pid] === "backend" &&
      roles[helper.pid] === "helper",
    `Discovery roles are wrong: ${JSON.stringify(roles)}`,
  );
  check(
    discovery.processes.find((entry) => entry.role === "main")?.ppid === 1,
    "Discovery's main is not launchd's child.",
  );
  const plan = await directPlan(lab, scenario, "clone-required");
  const planned = (await readJson<{ processes: Identity[] }>(plan.plan)).processes
    .map((entry) => entry.pid)
    .sort();
  check(
    NodeUtil.isDeepStrictEqual(planned, [running.main.pid, backend.pid].sort()),
    "The plan does not capture exactly main and backend.",
  );

  // A captured writer exits between discovery and inspect: no hold, reserve or signal may follow.
  await lab.stop((owned) => owned.pid === backend.pid);
  const manifest = await NodeFSP.readFile(scenario.manifest);
  const refusals: string[] = [];
  for (const action of ["--inspect-manual-install", "--manual-install"]) {
    const result = await runHelper(lab, scenario, plan.helper, [
      action,
      plan.plan,
      "--plan-sha256",
      plan.planSha256,
      "--require-clone",
    ]);
    check(
      result.code !== 0 &&
        result.stderr.includes(`Captured process ${backend.pid} is no longer running`),
      `${action} did not refuse the exited writer: ${result.stderr.slice(-600)}`,
    );
    refusals.push(/RuntimeError: (.*)$/m.exec(result.stderr)?.[1] ?? "refused");
  }
  check(
    (await manualDirectories(scenario)).length === 0 && (await reserveFiles(scenario)).length === 0,
    "A refusal took a hold or reserve.",
  );
  check(
    (await NodeFSP.readFile(scenario.manifest)).equals(manifest),
    "A refusal changed the manifest.",
  );
  check(await lab.alive(running.main), "A refusal signaled the live main process.");
  check(await lab.alive(helper), "A refusal signaled the helper.");
  return {
    discovery: discovery.processes.map((entry) => `${entry.role}:${entry.pid}:ppid=${entry.ppid}`),
    killed: backend.pid,
    refusals,
  };
}

async function restrictiveUmaskPermissions(lab: Lab): Promise<Record<string, unknown>> {
  const scenario = await newScenario(lab, "s6-umask");
  const old = await spawnMain(lab, scenario);
  const staged = await stageWithScript(lab, scenario, 0o077);
  const template = await lab.driverJson<{ appDigest: string }>([
    "app-digest",
    lab.shared!.helper,
    lab.shared!.candidateTemplate,
  ]);
  const copied = await lab.driverJson<{ appDigest: string }>([
    "app-digest",
    lab.shared!.helper,
    staged.candidateApp,
  ]);
  const executable = NodePath.join(staged.candidateApp, "Contents", "MacOS", STUB_NAME);
  check(
    copied.appDigest === template.appDigest,
    "The umask 077 staging copy changed bundle bytes or modes.",
  );
  check(
    (await mode(executable)) === 0o755 && (await mode(staged.candidateApp)) === 0o755,
    `Staged modes changed: ${octal(await mode(executable))}.`,
  );
  check(
    (await mode(NodePath.join(scenario.dir, "stage"))) === 0o700 &&
      (await mode(staged.plan)) === 0o600,
    "Staging outputs are not private.",
  );
  const swap = await applyAndVerifySwap(lab, scenario, staged, [old.main, ...old.children], 0o077);
  const directory = String(swap.directory);
  const modes = {
    stableExecutable: octal(
      await mode(NodePath.join(scenario.app, "Contents", "MacOS", STUB_NAME)),
    ),
    stableApp: octal(await mode(scenario.app)),
    manualRoot: octal(await mode(NodePath.dirname(directory))),
    transaction: octal(await mode(directory)),
    receipt: octal(await mode(NodePath.join(directory, "receipt.json"))),
    pair: octal(await mode(NodePath.join(directory, "previous-pair"))),
    pairDatabase: octal(await mode(NodePath.join(directory, "previous-pair", "state.sqlite"))),
    liveDatabase: octal(await mode(scenario.database)),
    manifest: octal(await mode(scenario.manifest)),
  };
  check(
    modes.stableExecutable === "0755" && modes.stableApp === "0755",
    `The swapped app is not usable: ${JSON.stringify(modes)}`,
  );
  check(
    modes.manualRoot === "0700" &&
      modes.transaction === "0700" &&
      modes.receipt === "0600" &&
      modes.pair === "0700" &&
      modes.manifest === "0600",
    `Private runtime modes changed: ${JSON.stringify(modes)}`,
  );
  check(modes.pairDatabase === modes.liveDatabase, "The pair does not keep the database mode.");
  return { ...swap, modes, stagedDigest: copied.appDigest };
}

const RUNNERS: Record<ScenarioId, (lab: Lab) => Promise<Record<string, unknown>>> = {
  "manual-happy-end-to-end": manualHappyEndToEnd,
  "attached-unmounted-owned-dmg": attachedUnmountedOwnedDmg,
  "lingering-helper-lsof-and-preparing-settle": lingeringHelperLsofAndPreparingSettle,
  "wal-relaunch-paired-invariant-recovery": walRelaunchPairedInvariantRecovery,
  "auto-pid-discovery-and-prehold-refusal": autoPidDiscoveryAndPreholdRefusal,
  "restrictive-umask-permissions": restrictiveUmaskPermissions,
};

export async function runLab(
  options: {
    readonly scenarios?: ReadonlyArray<ScenarioId>;
    readonly log?: (line: string) => void;
  } = {},
): Promise<LabReport> {
  if (!LAB_HOST_SUPPORTED)
    throw new LabFailure("The macOS rehearsal lab runs only on Apple Silicon macOS.");
  const log = options.log ?? (() => undefined);
  const selected = options.scenarios ?? SCENARIOS;
  const started = Date.now();
  const runId = `lab-${new Date(started)
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  const base = NodePath.join(NodeOS.homedir(), "Library", "Caches", LAB_DIRECTORY);
  const root = labRunRoot(base, runId);
  await NodeFSP.mkdir(base, { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(root, { mode: 0o700 });
  check(NodeFS.realpathSync(root) === root, `The lab root ${root} is not a real path.`);
  const before = await snapshotTripwire();
  const lab = new Lab(root, runId);
  lab.startSampling();
  log(`Lab root: ${root}`);
  const scenarios: ScenarioReport[] = [];
  let prepareMs = 0;
  let fatal: string | undefined;
  try {
    const prepareStarted = Date.now();
    lab.shared = await prepareShared(lab);
    prepareMs = Date.now() - prepareStarted;
    log(`Prepared stub apps, ${lab.shared.dmgBytes} byte DMG and helper in ${prepareMs} ms.`);
    for (const id of selected) {
      const scenarioStarted = Date.now();
      try {
        const evidence = await RUNNERS[id](lab);
        scenarios.push({ id, ok: true, elapsedMs: Date.now() - scenarioStarted, evidence });
        log(`PASS ${id} (${Date.now() - scenarioStarted} ms)`);
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause);
        scenarios.push({
          id,
          ok: false,
          elapsedMs: Date.now() - scenarioStarted,
          evidence: {},
          error,
        });
        log(`FAIL ${id}: ${error}`);
      } finally {
        await lab.sample(true);
        const problems = await lab.stop();
        if (problems.length > 0) fatal = `Owned processes did not stop: ${problems.join("; ")}`;
      }
    }
  } catch (cause) {
    fatal = cause instanceof Error ? cause.message : String(cause);
    log(`FATAL ${fatal}`);
  } finally {
    lab.stopSampling();
  }
  await lab.sample(true);
  const stopProblems = await lab.stop();
  const detached = await lab.detachOwnedImages();
  const leakedProcesses =
    lab.shared === undefined
      ? []
      : await lab
          .driverJson<unknown[]>(["scan", lab.shared.helper])
          .catch((cause: unknown) => [String(cause)]);
  const leakedImages = [...detached, ...stopProblems];
  const after = await snapshotTripwire();
  const changes = diffTripwire(before, after);
  const elapsedMs = Date.now() - started;
  const budgets = [
    {
      id: "elapsed-ms",
      limit: BUDGETS.elapsedMs,
      observed: elapsedMs,
      status: elapsedMs <= BUDGETS.elapsedMs ? "pass" : "warn",
    },
    {
      id: "peak-rss-bytes",
      limit: BUDGETS.rssBytes,
      observed: lab.peakRssBytes,
      status: lab.peakRssBytes <= BUDGETS.rssBytes ? "pass" : "fail",
    },
    {
      id: "peak-scratch-bytes",
      limit: BUDGETS.scratchBytes,
      observed: lab.peakScratchBytes,
      status: lab.peakScratchBytes <= BUDGETS.scratchBytes ? "pass" : "fail",
    },
  ] as const;
  const ok =
    fatal === undefined &&
    scenarios.length === selected.length &&
    scenarios.every((scenario) => scenario.ok) &&
    changes.length === 0 &&
    leakedProcesses.length === 0 &&
    leakedImages.length === 0 &&
    budgets.every((budget) => budget.status !== "fail");
  if (ok) {
    assertConfined(base, root);
    await NodeFSP.rm(root, { recursive: true });
    await NodeFSP.rmdir(base).catch(() => undefined);
  } else log(`Lab scratch preserved for debugging: ${root}`);
  if (fatal !== undefined) log(`Lab error: ${fatal}`);
  for (const change of changes) log(`LIVE HOST CHANGED: ${change}`);
  const shared = lab.shared;
  return {
    schema: 1,
    ok,
    runId,
    root,
    ...(ok ? {} : { preservedRoot: root }),
    startedAt: new Date(started).toISOString(),
    elapsedMs,
    prepareMs,
    host: { system: HOST, release: NodeOS.release() },
    source: {
      commit: shared?.commit ?? "",
      tree: shared?.tree ?? "",
      helperSha256: shared?.helperSha256 ?? "",
      helperMatchesHead: shared?.helperMatchesHead ?? false,
    },
    metrics: {
      peakRssBytes: lab.peakRssBytes,
      peakScratchBytes: lab.peakScratchBytes,
      dmgBytes: shared?.dmgBytes ?? 0,
      installedAppBytes: shared?.installedAppBytes ?? 0,
      candidateAppBytes: shared?.candidateAppBytes ?? 0,
      databaseBytes: lab.databaseBytes,
    },
    budgets,
    tripwire: { before, after, changes },
    leaks: { processes: leakedProcesses, images: leakedImages },
    scenarios,
  };
}

/** Regressions of `current` against a saved report: newly failing scenarios and failed budgets. */
export function compareReports(
  baseline: LabReport,
  current: LabReport,
): { readonly regressions: string[]; readonly lines: string[] } {
  const regressions: string[] = [];
  const lines: string[] = [];
  for (const scenario of current.scenarios) {
    const previous = baseline.scenarios.find((entry) => entry.id === scenario.id);
    const delta =
      previous === undefined
        ? ""
        : ` (${scenario.elapsedMs - previous.elapsedMs >= 0 ? "+" : ""}${scenario.elapsedMs - previous.elapsedMs} ms)`;
    lines.push(
      `${scenario.ok ? "PASS" : "FAIL"} ${scenario.id} ${scenario.elapsedMs} ms${delta}${previous === undefined ? " (new)" : previous.ok ? "" : " (was failing)"}`,
    );
    if (previous?.ok === true && !scenario.ok) regressions.push(`${scenario.id} regressed`);
  }
  for (const key of ["peakRssBytes", "peakScratchBytes", "dmgBytes"] as const)
    lines.push(`${key}: ${baseline.metrics[key]} -> ${current.metrics[key]}`);
  lines.push(`elapsedMs: ${baseline.elapsedMs} -> ${current.elapsedMs}`);
  for (const budget of current.budgets)
    if (budget.status === "fail") regressions.push(`${budget.id} over budget`);
  if (current.tripwire.changes.length > 0) regressions.push("live host changed");
  return { regressions, lines };
}

const USAGE = `Usage: node scripts/jones/updates/rehearse-macos-lab.ts [--json] [--compare BASELINE.json] [--scenario ID ...]

Runs the isolated macOS manual-install rehearsal lab under ~/Library/Caches/${LAB_DIRECTORY}.
It never touches ~/.t3, /Applications or the running Jones Code; it fails if any of them change.
Scenarios: ${SCENARIOS.join(", ")}.
Budgets: 90 s (warning), 350 MiB peak RSS and 100 MiB peak scratch (failures).
JONES_LAB_TRACE=1 prints command durations and the process mix at each new memory peak.
`;

export async function main(argv: ReadonlyArray<string>): Promise<number> {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      json: { type: "boolean" },
      compare: { type: "string" },
      scenario: { type: "string", multiple: true },
      help: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help === true) {
    process.stdout.write(USAGE);
    return 0;
  }
  const scenarios = (values.scenario ?? [...SCENARIOS]).map((id) => {
    if (!(SCENARIOS as ReadonlyArray<string>).includes(id))
      throw new LabFailure(`Unknown scenario ${id}.\n\n${USAGE}`);
    return id as ScenarioId;
  });
  const baseline =
    values.compare === undefined
      ? undefined
      : await readJson<LabReport>(NodePath.resolve(values.compare));
  const log = (line: string) => process.stderr.write(`${line}\n`);
  const report = await runLab({ scenarios, log });
  const comparison = baseline === undefined ? undefined : compareReports(baseline, report);
  if (values.json === true) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const lines = [
      `macOS rehearsal lab: ${report.ok ? "PASS" : "FAIL"} in ${(report.elapsedMs / 1000).toFixed(1)} s (prepare ${(report.prepareMs / 1000).toFixed(1)} s)`,
      ...report.scenarios.map(
        (scenario) =>
          `  ${scenario.ok ? "PASS" : "FAIL"} ${scenario.id} ${(scenario.elapsedMs / 1000).toFixed(1)} s${scenario.error === undefined ? "" : `: ${scenario.error}`}`,
      ),
      `Peak RSS ${(report.metrics.peakRssBytes / MiB).toFixed(1)} MiB, peak scratch ${(report.metrics.peakScratchBytes / MiB).toFixed(1)} MiB, DMG ${(report.metrics.dmgBytes / MiB).toFixed(2)} MiB, DB ${(report.metrics.databaseBytes / MiB).toFixed(2)} MiB`,
      `Live-host tripwire: ${report.tripwire.changes.length === 0 ? "unchanged" : report.tripwire.changes.join("; ")}`,
      `Leaks: ${report.leaks.processes.length} processes, ${report.leaks.images.length} DMG attachments`,
      ...(report.preservedRoot === undefined ? [] : [`Scratch preserved: ${report.preservedRoot}`]),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  if (comparison !== undefined) {
    process.stderr.write(
      `Comparison with ${values.compare}:\n${comparison.lines.map((line) => `  ${line}`).join("\n")}\n`,
    );
    if (comparison.regressions.length > 0)
      process.stderr.write(`Regressions: ${comparison.regressions.join("; ")}\n`);
  }
  return report.ok && (comparison?.regressions.length ?? 0) === 0 ? 0 : 1;
}

if (import.meta.main) {
  // The memory budget covers this runner too; keep its young generation and code small.
  for (const flag of NODE_CHILD_FLAGS) NodeV8.setFlagsFromString(flag);
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
