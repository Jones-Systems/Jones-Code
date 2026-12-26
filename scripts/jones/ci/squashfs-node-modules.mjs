// Mounts a SquashFS image of every pnpm node_modules directory, overlaid at its repository path.
// Privileged commands run only through createPrivileged, on a GitHub-hosted Linux runner; any
// failure unmounts and reports mounted=false so the job installs the original way.
// Workflows run this on the runner's own Node.js before Vite+ installs the pinned one: built-ins only.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const SCHEMA = "jones.ci-node-modules-image/v1";
// Bump to abandon every published image, for example after changing the image layout.
export const KEY_PREFIX = "jones-nm-sqsh-v1-";
export const IMAGE_FILE = "node_modules.sqsh";
export const MANIFEST_FILE = "node_modules.manifest.json";
export const EMBEDDED_MANIFEST = ".jones-node-modules-image.json";
export const COMPRESSION = Object.freeze({ name: "zstd", level: 3, blockSize: 131072 });
export const KEEP_IMAGES = 2;
const MAX_PROBES = 2;
const INPUT_PATHSPECS = [
  ":(glob)**/package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  "patches",
  ":(exclude).repos",
  ":(exclude,glob)**/node_modules/**",
];
const DISK_INPUTS = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", ".pnpmfile.cjs"];
const SKIPPED_WALK = new Set([".git", ".repos", "node_modules"]);

// oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone helper runs on the runner's own Node.js before any application code is installed, and checks the actual host before every privileged command.
const HOST_PLATFORM = process.platform;
const sha256 = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const isAbsolute = (value) => typeof value === "string" && NodePath.isAbsolute(value);
const fail = (message) => new Error(message);

export function annotate(level, message) {
  const text = String(message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  process.stdout.write(`::${level}::${text}\n`);
}

function setOutput(env, name, value) {
  const line = `${name}=${String(value).replace(/[\r\n]+/g, " ")}\n`;
  if (env.GITHUB_OUTPUT) NodeFS.appendFileSync(env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}

// Hosted runners are fresh VMs discarded after the job. A self-hosted runner, a developer
// machine or a persistent test host never matches.
export function hostedLinuxGuard(env = process.env, platform = HOST_PLATFORM) {
  const reasons = [];
  if (platform !== "linux") reasons.push(`platform is ${platform}, not linux`);
  if (env.GITHUB_ACTIONS !== "true") reasons.push("not running in GitHub Actions");
  if (env.RUNNER_OS !== "Linux") reasons.push(`RUNNER_OS is ${env.RUNNER_OS ?? "unset"}`);
  if (env.RUNNER_ENVIRONMENT !== "github-hosted") {
    reasons.push(`RUNNER_ENVIRONMENT is ${env.RUNNER_ENVIRONMENT ?? "unset"}, not github-hosted`);
  }
  if (!isAbsolute(env.RUNNER_TEMP)) reasons.push("RUNNER_TEMP is not an absolute path");
  if (!isAbsolute(env.GITHUB_WORKSPACE)) reasons.push("GITHUB_WORKSPACE is not an absolute path");
  return reasons.length === 0 ? { ok: true } : { ok: false, reason: reasons.join("; ") };
}

const defaultSpawn = (command, args, options) =>
  NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });

export function createPrivileged({ env = process.env, platform = HOST_PLATFORM, spawn }) {
  const run = spawn ?? defaultSpawn;
  return function privileged(argv) {
    const guard = hostedLinuxGuard(env, platform);
    if (!guard.ok) throw fail(`refusing a privileged command: ${guard.reason}`);
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      argv.some((part) => typeof part !== "string")
    ) {
      throw fail("a privileged command needs an argument vector of strings");
    }
    // Non-interactive: a hosted runner has passwordless sudo, so a prompt means the wrong host.
    const result = run("sudo", ["-n", "--", ...argv], {});
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: (result.stderr || result.error?.message) ?? "",
    };
  };
}

export function enablement(env = process.env, platform = HOST_PLATFORM) {
  if ((env.JONES_CI_SQUASHFS_NM ?? "").trim().toLowerCase() === "off") {
    return { enabled: false, reason: "the JONES_CI_SQUASHFS_NM repository variable is off" };
  }
  const guard = hostedLinuxGuard(env, platform);
  return guard.ok ? { enabled: true } : { enabled: false, reason: guard.reason };
}

export function parsePnpmVersion(packageManager) {
  const match = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+.*)?$/.exec(packageManager ?? "");
  if (!match) throw fail(`package.json packageManager is not a pnpm version: ${packageManager}`);
  return match[1];
}

// A variable that is unset and one that is empty are different installs for Electron.
export function electronState(env) {
  const value = env.ELECTRON_SKIP_BINARY_DOWNLOAD;
  if (value === undefined) return "unset";
  return `set-${
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "empty"
  }`;
}

// pnpm copies `file:` directory dependencies into node_modules at install time, and the
// lockfile records only their path. Their contents are therefore install inputs.
export function directoryDependencies(lockText) {
  const found = new Set();
  for (const match of lockText.matchAll(
    /resolution: \{directory: ([^,}\s]+), type: directory\}/g,
  )) {
    found.add(match[1]);
  }
  return [...found].sort();
}

const defaultGit = (root, args, options) => {
  const result = defaultSpawn("git", args, { cwd: root, ...options });
  if (result.status !== 0) {
    throw fail(`git ${args[0]} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  }
  return result.stdout;
};

function readIfPresent(fs, filename) {
  try {
    return fs.readFileSync(filename);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

// pnpm links workspace packages, so an export map is read from the live manifest and cannot change
// an install. Counting it made each added subpath export cost every job a full install. Manifests
// inside a copied directory keep counting in full, as does one that is not JSON.
function installInputs(root, indexed, copied, git) {
  const inputs = indexed
    .split("\0")
    .filter(Boolean)
    .map((entry) => ({ entry, path: entry.slice(entry.indexOf("\t") + 1) }));
  const linked = inputs.filter(
    ({ path }) =>
      NodePath.posix.basename(path) === "package.json" &&
      !copied.some((directory) => path.startsWith(`${directory}/`)),
  );
  // Git answers in order with "<id> <type> <size>\n<contents>\n".
  const blobs = Buffer.from(
    git(root, ["cat-file", "--batch"], {
      input: linked.map(({ entry }) => `${entry.split(" ")[1]}\n`).join(""),
    }),
  );
  let offset = 0;
  for (const manifest of linked) {
    const start = blobs.indexOf("\n", offset) + 1;
    const size = Number(blobs.toString("utf8", offset, start).split(" ")[2]);
    if (!Number.isSafeInteger(size)) throw fail(`${manifest.path} is not readable from Git`);
    offset = start + size + 1;
    try {
      const { exports: _exports, ...fields } = JSON.parse(
        blobs.toString("utf8", start, start + size),
      );
      manifest.entry = `${manifest.path}\0${JSON.stringify(fields)}`;
    } catch {
      continue;
    }
  }
  return inputs.map(({ entry }) => entry);
}

export function computeKey({
  root,
  env,
  nodeVersion,
  helperSource,
  git = defaultGit,
  fs = NodeFS,
}) {
  if (!/^\d+\.\d+\.\d+$/.test(nodeVersion ?? ""))
    throw fail(`invalid Node.js version: ${nodeVersion}`);
  const rootManifest = JSON.parse(fs.readFileSync(NodePath.join(root, "package.json"), "utf8"));
  const pnpm = parsePnpmVersion(rootManifest.packageManager);
  const lockText = fs.readFileSync(NodePath.join(root, "pnpm-lock.yaml"), "utf8");
  // Git blob ids rather than file reads: a job's sparse checkout may omit files that pnpm
  // still counts, and the index lists every tracked path either way.
  const copied = directoryDependencies(lockText);
  const indexed = git(root, ["ls-files", "-s", "-z", "--", ...INPUT_PATHSPECS, ...copied]);
  if (!indexed.includes("\tpnpm-lock.yaml\0"))
    throw fail("pnpm-lock.yaml is not tracked in this checkout");
  const disk = DISK_INPUTS.map((name) => {
    const data = readIfPresent(fs, NodePath.join(root, name));
    return `${name}:${data === undefined ? "absent" : sha256(data)}`;
  });
  const os = String(env.RUNNER_OS ?? "").toLowerCase();
  const arch = String(env.RUNNER_ARCH ?? "").toLowerCase();
  const imageOs = String(env.ImageOS ?? "unknown").toLowerCase();
  const electron = electronState(env);
  for (const [name, value] of Object.entries({ os, arch, imageOs })) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(value)) throw fail(`unusable runner ${name}: ${value}`);
  }
  const parts = {
    schema: SCHEMA,
    os,
    arch,
    imageOs,
    node: nodeVersion,
    pnpm,
    electron,
    compression: `${COMPRESSION.name}-${COMPRESSION.level}-${COMPRESSION.blockSize}`,
    helper: sha256(helperSource),
    disk,
    indexed: sha256(JSON.stringify(installInputs(root, indexed, copied, git))),
  };
  const digest = sha256(JSON.stringify(parts)).slice(0, 32);
  const key = `${KEY_PREFIX}${os}-${arch}-${imageOs}-node${nodeVersion}-pnpm${pnpm}-el-${electron}-${digest}`;
  if (key.length > 400) throw fail("the cache key is unexpectedly long");
  return { key, parts };
}

function isTracked(root, relative, git) {
  return git(root, ["ls-files", "-z", "--", relative]).length > 0;
}

// The pnpm-created `node_modules` directories, by relative path. Tracked fixtures that
// happen to be named node_modules are not installs, and nothing inside one is descended.
export function discoverNodeModules({ root, git = defaultGit, fs = NodeFS }) {
  const found = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(NodePath.join(root, relative), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.name === "node_modules") {
        if (!isTracked(root, child, git)) found.push(child);
      } else if (!SKIPPED_WALK.has(entry.name)) {
        walk(child);
      }
    }
  };
  walk("");
  found.sort();
  if (!found.includes("node_modules")) throw fail("the workspace has no root node_modules");
  if (!fs.existsSync(NodePath.join(root, "node_modules", ".modules.yaml"))) {
    throw fail("node_modules/.modules.yaml is missing: pnpm has not installed here");
  }
  return found;
}

function sampleProbes(root, relative, fs) {
  const absolute = NodePath.join(root, relative);
  const probes = [];
  const names = fs.readdirSync(absolute).sort();
  for (const name of names) {
    if (probes.length >= MAX_PROBES) break;
    const entry = NodePath.join(absolute, name);
    if (!fs.lstatSync(entry).isSymbolicLink()) continue;
    let real;
    try {
      real = fs.realpathSync(entry);
    } catch {
      continue;
    }
    const inside = NodePath.relative(root, real);
    if (inside === "" || inside.startsWith("..") || NodePath.isAbsolute(inside)) continue;
    probes.push({ path: `${relative}/${name}`, real: inside });
  }
  return { entries: names.length, probes };
}

export function createManifest({ root, key, env, nodeVersion, dirs, uid, gid, fs = NodeFS }) {
  return {
    schema: SCHEMA,
    key,
    workspace: root,
    uid,
    gid,
    os: String(env.RUNNER_OS ?? "").toLowerCase(),
    arch: String(env.RUNNER_ARCH ?? "").toLowerCase(),
    imageOs: String(env.ImageOS ?? "unknown").toLowerCase(),
    node: nodeVersion,
    pnpm: parsePnpmVersion(
      JSON.parse(fs.readFileSync(NodePath.join(root, "package.json"), "utf8")).packageManager,
    ),
    electron: electronState(env),
    compression: { ...COMPRESSION },
    dirs: dirs.map((relative) => ({ path: relative, ...sampleProbes(root, relative, fs) })),
  };
}

// The sidecar adds the image size to the manifest embedded in the image itself.
const withoutSize = ({ imageBytes: _ignored, ...rest }) => rest;

function safeRelative(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !NodePath.isAbsolute(value) &&
    !/[,:\\\0\n]/.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    NodePath.posix.basename(value) === "node_modules"
  );
}

// Returns a list of problems; an empty list means the manifest matches this job.
export function validateManifest(manifest, expected) {
  const problems = [];
  const same = (name, actual, wanted) => {
    if (actual !== wanted)
      problems.push(`${name} is ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
  };
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest))
    return ["manifest is not an object"];
  same("schema", manifest.schema, SCHEMA);
  for (const name of [
    "key",
    "workspace",
    "uid",
    "gid",
    "os",
    "arch",
    "imageOs",
    "node",
    "pnpm",
    "electron",
  ]) {
    same(name, manifest[name], expected[name]);
  }
  same(
    "compression",
    JSON.stringify(manifest.compression),
    JSON.stringify(expected.compression ?? COMPRESSION),
  );
  if (expected.imageBytes !== undefined)
    same("imageBytes", manifest.imageBytes, expected.imageBytes);
  if (!Array.isArray(manifest.dirs) || manifest.dirs.length === 0) {
    problems.push("manifest lists no node_modules directories");
    return problems;
  }
  const seen = new Set();
  for (const dir of manifest.dirs) {
    if (!safeRelative(dir?.path)) {
      problems.push(`unsafe directory path: ${JSON.stringify(dir?.path)}`);
      continue;
    }
    if (seen.has(dir.path)) problems.push(`duplicate directory: ${dir.path}`);
    seen.add(dir.path);
    if (!Number.isSafeInteger(dir.entries) || dir.entries < 0)
      problems.push(`bad entry count for ${dir.path}`);
    const probes = Array.isArray(dir.probes) ? dir.probes : undefined;
    if (
      !probes ||
      probes.length > MAX_PROBES ||
      probes.some(
        (probe) =>
          !safeRelative(NodePath.posix.dirname(probe?.path ?? "")) ||
          typeof probe?.real !== "string",
      )
    ) {
      problems.push(`bad probes for ${dir.path}`);
    }
  }
  if (!seen.has("node_modules")) problems.push("manifest lacks the root node_modules");
  return problems;
}

export function buildImage({
  root,
  outDir,
  env,
  nodeVersion,
  key,
  git = defaultGit,
  fs = NodeFS,
  spawn = defaultSpawn,
  uid = process.getuid(),
  gid = process.getgid(),
}) {
  const dirs = discoverNodeModules({ root, git, fs });
  const manifest = createManifest({ root, key, env, nodeVersion, dirs, uid, gid, fs });
  const problems = validateManifest(manifest, { ...manifest });
  if (problems.length > 0) throw fail(`manifest is not valid: ${problems.join("; ")}`);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(NodePath.join(outDir, ".build-"));
  const list = NodePath.join(scratch, "dirs.list");
  fs.writeFileSync(list, `${dirs.join("\0")}\0`);
  fs.writeFileSync(
    NodePath.join(scratch, EMBEDDED_MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  const image = NodePath.join(outDir, IMAGE_FILE);
  const processors = Math.max(1, Math.min(4, NodeOS.availableParallelism?.() ?? 2));

  // tar keeps relative paths, symlinks and hard links; sqfstar turns that stream into the image.
  const script = [
    "set -eu",
    'tar --null --numeric-owner -T "$1" -cf - -C "$2" "$3" |',
    'nice -n 10 sqfstar -quiet -no-progress -processors "$4" -mem 1G \\',
    '  -b "$5" -comp "$6" -Xcompression-level "$7" "$8"',
  ].join("\n");
  const result = spawn(
    "bash",
    [
      "-o",
      "pipefail",
      "-c",
      script,
      "bash",
      list,
      scratch,
      EMBEDDED_MANIFEST,
      String(processors),
      String(COMPRESSION.blockSize),
      COMPRESSION.name,
      String(COMPRESSION.level),
      image,
    ],
    { cwd: root },
  );
  if (result.status !== 0)
    throw fail(
      `building the image failed: ${(result.stderr || result.error?.message || "").trim()}`,
    );
  fs.rmSync(scratch, { recursive: true, force: true });

  const imageBytes = fs.statSync(image).size;
  fs.writeFileSync(
    NodePath.join(outDir, MANIFEST_FILE),
    `${JSON.stringify({ ...manifest, imageBytes }, null, 2)}\n`,
  );
  return { manifest: { ...manifest, imageBytes }, imageBytes, image };
}

const SQUASHFS_OPTIONS = "ro,loop,nosuid,nodev";
const overlayOptions = (lower, upper, work) =>
  `lowerdir=${lower},upperdir=${upper},workdir=${work},nosuid,nodev`;

// The mounts for one job, in order. The image goes first; each node_modules directory
// whose project exists in this checkout then gets its own overlay. A project missing from a
// sparse checkout is skipped rather than created.
export function planMount({ manifest, workspace, stateDir, imagePath, exists }) {
  const lower = NodePath.join(stateDir, "lower");
  const unsafe = [workspace, stateDir, imagePath].filter((value) => /[,:\\\0\n]/.test(value));
  if (unsafe.length > 0)
    throw fail(`a path contains a character overlayfs options cannot carry: ${unsafe[0]}`);
  const plan = {
    lower,
    image: {
      target: lower,
      argv: ["mount", "-t", "squashfs", "-o", SQUASHFS_OPTIONS, imagePath, lower],
    },
    overlays: [],
    skipped: [],
  };
  manifest.dirs.forEach((dir, index) => {
    const target = NodePath.join(workspace, dir.path);
    const project = NodePath.dirname(target);
    if (dir.path !== "node_modules" && !exists(project)) {
      plan.skipped.push(dir.path);
      return;
    }
    const slot = String(index).padStart(3, "0");
    const upper = NodePath.join(stateDir, "upper", slot);
    const work = NodePath.join(stateDir, "work", slot);
    plan.overlays.push({
      path: dir.path,
      target,
      upper,
      work,
      argv: [
        "mount",
        "-t",
        "overlay",
        "overlay",
        "-o",
        overlayOptions(NodePath.join(lower, dir.path), upper, work),
        target,
      ],
    });
  });
  return plan;
}

function mountPoints(fs) {
  try {
    return new Set(
      fs
        .readFileSync("/proc/self/mountinfo", "utf8")
        .split("\n")
        .map((line) => line.split(" ")[4])
        .filter(Boolean)
        .map((point) =>
          point.replace(/\\(\d{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))),
        ),
    );
  } catch {
    return new Set();
  }
}

function isEmptyOrMissing(fs, directory) {
  try {
    return fs.readdirSync(directory).length === 0;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

function stateFile(stateDir) {
  return NodePath.join(stateDir, "mounts.json");
}

function unmountOne(privileged, target) {
  const first = privileged(["umount", target]);
  if (first.status === 0) return true;
  // A process still holding the directory makes a plain umount fail; detach it lazily.
  return privileged(["umount", "-l", target]).status === 0;
}

// Unmounts in reverse order and removes the job's state. Never throws: it runs on failure paths.
export function teardown({ stateDir, runnerTemp, privileged, fs = NodeFS }) {
  const result = { unmounted: [], failed: [] };
  let mounts = [];
  try {
    mounts = JSON.parse(fs.readFileSync(stateFile(stateDir), "utf8")).mounts ?? [];
  } catch {
    // No state file: this job mounted nothing.
  }
  for (const target of [...mounts].reverse()) {
    (unmountOne(privileged, target) ? result.unmounted : result.failed).push(target);
  }
  const inside = NodePath.resolve(stateDir);
  const owned =
    inside.startsWith(`${NodePath.resolve(runnerTemp)}/`) &&
    NodePath.basename(inside).startsWith("jones-node-modules");
  if (result.failed.length === 0 && owned) {
    // Overlay work directories are root-owned, so the runner user cannot remove them.
    privileged(["rm", "-rf", "--", inside]);
  }
  return result;
}

// Every file the manifest promises must be visible at its final path.
export function verifyMounted({ manifest, workspace, plan, fs = NodeFS }) {
  const problems = [];
  const mounted = new Set(plan.overlays.map((overlay) => overlay.path));
  for (const dir of manifest.dirs) {
    if (!mounted.has(dir.path)) continue;
    let count;
    try {
      count = fs.readdirSync(NodePath.join(workspace, dir.path)).length;
    } catch (error) {
      problems.push(`${dir.path} cannot be read: ${error.code ?? error.message}`);
      continue;
    }
    if (count !== dir.entries)
      problems.push(`${dir.path} has ${count} entries, expected ${dir.entries}`);
    for (const probe of dir.probes) {
      if (!mounted.has(NodePath.posix.dirname(probe.path))) continue;
      let real;
      try {
        real = NodePath.relative(workspace, fs.realpathSync(NodePath.join(workspace, probe.path)));
      } catch (error) {
        problems.push(`${probe.path} does not resolve: ${error.code ?? error.message}`);
        continue;
      }
      if (real !== probe.real)
        problems.push(`${probe.path} resolves to ${real}, expected ${probe.real}`);
    }
  }
  return problems;
}

// `allowPopulated` is for the builder's self-test, where the directories still hold the install
// the image was built from. Jobs never set it: an install already in place is left alone.
export function mountImage({
  manifest,
  workspace,
  stateDir,
  runnerTemp,
  imagePath,
  privileged,
  allowPopulated = false,
  fs = NodeFS,
  verify = verifyMounted,
}) {
  const mounted = [];
  const rollback = (reason) => {
    teardown({ stateDir, runnerTemp, privileged, fs });
    return { mounted: false, reason };
  };
  try {
    const plan = planMount({
      manifest,
      workspace,
      stateDir,
      imagePath,
      exists: (directory) => fs.existsSync(directory),
    });
    const active = mountPoints(fs);
    for (const overlay of plan.overlays) {
      if (!allowPopulated && !isEmptyOrMissing(fs, overlay.target)) {
        return { mounted: false, reason: `${overlay.path} already has content in this workspace` };
      }
      if (active.has(overlay.target))
        return { mounted: false, reason: `${overlay.path} is already a mount point` };
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.mkdirSync(plan.lower, { recursive: true, mode: 0o700 });
    for (const overlay of plan.overlays) {
      fs.mkdirSync(overlay.upper, { recursive: true, mode: 0o755 });
      fs.mkdirSync(overlay.work, { recursive: true, mode: 0o755 });
      fs.mkdirSync(overlay.target, { recursive: true });
    }
    const record = (target) => {
      mounted.push(target);
      fs.writeFileSync(
        stateFile(stateDir),
        `${JSON.stringify({ schema: "jones.ci-node-modules-mounts/v1", mounts: mounted })}\n`,
      );
    };

    const image = privileged(plan.image.argv);
    if (image.status !== 0) return rollback(`mounting the image failed: ${image.stderr.trim()}`);
    record(plan.lower);
    try {
      const embedded = JSON.parse(
        fs.readFileSync(NodePath.join(plan.lower, EMBEDDED_MANIFEST), "utf8"),
      );
      if (JSON.stringify(embedded) !== JSON.stringify(withoutSize(manifest))) {
        return rollback("the manifest inside the image differs from the one beside it");
      }
    } catch (error) {
      return rollback(`the image has no readable manifest (${error.code ?? error.message})`);
    }
    for (const overlay of plan.overlays) {
      const result = privileged(overlay.argv);
      if (result.status !== 0)
        return rollback(`overlay for ${overlay.path} failed: ${result.stderr.trim()}`);
      record(overlay.target);
    }
    const problems = verify({ manifest, workspace, plan, fs });
    if (problems.length > 0)
      return rollback(`mounted tree failed verification: ${problems.slice(0, 3).join("; ")}`);
    return { mounted: true, directories: plan.overlays.length, skipped: plan.skipped };
  } catch (error) {
    return rollback(`unexpected error while mounting: ${error.message}`);
  }
}

// Newest images stay; older ones on main are listed for deletion. Pull request copies
// belong to the PR cache capacity workflow, and other keys are not ours.
export function selectPrunable(caches, { keep = KEEP_IMAGES, current = "" } = {}) {
  return caches
    .filter((cache) => cache.ref === "refs/heads/main" && String(cache.key).startsWith(KEY_PREFIX))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id)
    .filter((cache, index) => cache.key !== current && index >= keep)
    .map((cache) => ({ id: cache.id, key: cache.key, bytes: cache.size_in_bytes }));
}

function paths(env) {
  const temp = env.RUNNER_TEMP;
  if (!isAbsolute(temp)) throw fail("RUNNER_TEMP is not set to an absolute path");
  return {
    runnerTemp: temp,
    imageDir: env.JONES_NM_IMAGE_DIR || NodePath.join(temp, "jones-node-modules-image"),
    stateDir: env.JONES_NM_STATE_DIR || NodePath.join(temp, "jones-node-modules"),
  };
}

function requireKey(env) {
  if (!env.JONES_NM_KEY) throw fail("JONES_NM_KEY is not set");
  return env.JONES_NM_KEY;
}

function readSidecar(imageDir, fs = NodeFS) {
  const manifest = JSON.parse(fs.readFileSync(NodePath.join(imageDir, MANIFEST_FILE), "utf8"));
  return { manifest, imagePath: NodePath.join(imageDir, IMAGE_FILE) };
}

function expectedFromEnv(env, { key, nodeVersion, imageBytes }) {
  return {
    key,
    workspace: env.GITHUB_WORKSPACE,
    uid: process.getuid(),
    gid: process.getgid(),
    os: String(env.RUNNER_OS ?? "").toLowerCase(),
    arch: String(env.RUNNER_ARCH ?? "").toLowerCase(),
    imageOs: String(env.ImageOS ?? "unknown").toLowerCase(),
    node: nodeVersion,
    pnpm: parsePnpmVersion(
      JSON.parse(NodeFS.readFileSync(NodePath.join(env.GITHUB_WORKSPACE, "package.json"), "utf8"))
        .packageManager,
    ),
    electron: electronState(env),
    imageBytes,
  };
}

export function commandKey(env = process.env) {
  const state = enablement(env);
  if (!state.enabled) {
    annotate(
      "notice",
      `SquashFS node_modules image disabled: ${state.reason}. Installing dependencies the original way.`,
    );
    setOutput(env, "enabled", "false");
    return;
  }
  try {
    const helperSource = NodeFS.readFileSync(NodeURL.fileURLToPath(import.meta.url));
    const { key } = computeKey({
      root: env.GITHUB_WORKSPACE,
      env,
      nodeVersion: env.JONES_NM_NODE_VERSION,
      helperSource,
    });
    setOutput(env, "key", key);
    setOutput(env, "enabled", "true");
  } catch (error) {
    annotate(
      "warning",
      `SquashFS node_modules image disabled: could not compute its key (${error.message}). Installing dependencies the original way.`,
    );
    setOutput(env, "enabled", "false");
  }
}

export function commandMount(env = process.env) {
  const fallback = (reason) => {
    annotate(
      "warning",
      `SquashFS node_modules image not used: ${reason}. Installing dependencies the original way.`,
    );
    setOutput(env, "mounted", "false");
  };
  try {
    if (env.JONES_NM_CACHE_HIT !== "true") {
      annotate(
        "notice",
        `No SquashFS node_modules image for ${env.JONES_NM_KEY}. Installing dependencies the original way.`,
      );
      setOutput(env, "mounted", "false");
      return;
    }
    const state = enablement(env);
    if (!state.enabled) return fallback(state.reason);
    const { runnerTemp, imageDir, stateDir } = paths(env);
    const key = requireKey(env);
    const { manifest, imagePath } = readSidecar(imageDir);
    const imageBytes = NodeFS.statSync(imagePath).size;
    const problems = validateManifest(
      manifest,
      expectedFromEnv(env, { key, nodeVersion: env.JONES_NM_NODE_VERSION, imageBytes }),
    );
    if (problems.length > 0)
      return fallback(`manifest rejected: ${problems.slice(0, 3).join("; ")}`);
    const privileged = createPrivileged({ env });
    const result = mountImage({
      manifest,
      workspace: env.GITHUB_WORKSPACE,
      stateDir,
      runnerTemp,
      imagePath,
      privileged,
    });
    if (!result.mounted) return fallback(result.reason);
    const skipped =
      result.skipped.length > 0 ? `; ${result.skipped.length} absent from this checkout` : "";
    process.stdout.write(
      `Mounted ${result.directories} node_modules directories from ${NodePath.basename(imagePath)}${skipped}.\n`,
    );
    setOutput(env, "mounted", "true");
  } catch (error) {
    fallback(error.message);
  }
}

export function commandBuild(env = process.env) {
  const key = requireKey(env);
  const { imageDir } = paths(env);
  const result = buildImage({
    root: env.GITHUB_WORKSPACE,
    outDir: imageDir,
    env,
    nodeVersion: env.JONES_NM_NODE_VERSION,
    key,
  });
  process.stdout.write(
    `Built ${result.manifest.dirs.length} directories into ${(result.imageBytes / 1024 ** 2).toFixed(0)} MiB.\n`,
  );
}

// The builder proves the image mounts on this kernel before it is published.
export function commandVerifyMount(env = process.env) {
  const state = enablement(env);
  if (!state.enabled) throw fail(`cannot verify a mount here: ${state.reason}`);
  const { runnerTemp, imageDir, stateDir } = paths(env);
  const key = requireKey(env);
  const { manifest, imagePath } = readSidecar(imageDir);
  const imageBytes = NodeFS.statSync(imagePath).size;
  const problems = validateManifest(
    manifest,
    expectedFromEnv(env, { key, nodeVersion: env.JONES_NM_NODE_VERSION, imageBytes }),
  );
  if (problems.length > 0) throw fail(`manifest rejected: ${problems.join("; ")}`);
  const privileged = createPrivileged({ env });
  const result = mountImage({
    manifest,
    workspace: env.GITHUB_WORKSPACE,
    stateDir,
    runnerTemp,
    imagePath,
    privileged,
    allowPopulated: true,
  });
  try {
    if (!result.mounted) throw fail(`the image did not mount: ${result.reason}`);
    process.stdout.write(`Verified ${result.directories} overlays.\n`);
  } finally {
    teardown({ stateDir, runnerTemp, privileged });
  }
}

export function commandTeardown(env = process.env) {
  const { runnerTemp, stateDir } = paths(env);
  const result = teardown({ stateDir, runnerTemp, privileged: createPrivileged({ env }) });
  if (result.failed.length > 0)
    annotate("warning", `Could not unmount: ${result.failed.join(", ")}`);
}

export function commandPrune(env = process.env, spawn = defaultSpawn) {
  if (env.GITHUB_REPOSITORY !== "Jones-Systems/Jones-Code")
    throw fail("prune is limited to Jones-Systems/Jones-Code");
  const endpoint = `repos/${env.GITHUB_REPOSITORY}/actions/caches`;
  const listing = spawn(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      `${endpoint}?per_page=100&ref=refs/heads/main&key=${KEY_PREFIX}`,
    ],
    {},
  );
  if (listing.status !== 0) throw fail(`could not list caches: ${listing.stderr}`);
  const pages = JSON.parse(listing.stdout);
  if (!Array.isArray(pages)) throw fail("unexpected cache listing");
  const caches = pages.flatMap((page) => page.actions_caches ?? []);
  for (const entry of selectPrunable(caches, { current: env.JONES_NM_KEY ?? "" })) {
    const result = spawn("gh", ["api", "--method", "DELETE", `${endpoint}/${entry.id}`], {});
    if (result.status !== 0) throw fail(`could not delete cache ${entry.id}: ${result.stderr}`);
    process.stdout.write(
      `Deleted superseded image ${entry.key} (${(entry.bytes / 1024 ** 2).toFixed(0)} MiB).\n`,
    );
  }
}

const commands = {
  key: commandKey,
  mount: commandMount,
  build: commandBuild,
  "verify-mount": commandVerifyMount,
  teardown: commandTeardown,
  prune: commandPrune,
};

if (
  process.argv[1] &&
  import.meta.url === NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href
) {
  const command = commands[process.argv[2]];
  if (!command) {
    process.stderr.write(
      `Usage: node squashfs-node-modules.mjs <${Object.keys(commands).join("|")}>\n`,
    );
    process.exitCode = 2;
  } else {
    try {
      command(process.env);
    } catch (error) {
      annotate("error", error.message);
      process.exitCode = 1;
    }
  }
}
