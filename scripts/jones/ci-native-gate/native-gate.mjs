// Decides whether an advisory native workflow needs its macOS job for a pull request.
// The shared organization macOS runners are scarce, so a Linux job reads the exact PR
// diff first. Every uncertain case runs macOS: an unreadable diff, an unknown lockfile
// shape, a parse surprise or a failed command all select the macOS job. Only a complete
// diff whose matching paths are all proved irrelevant to the macOS job skips it.
// Plain ESM with no dependencies: the gate job runs it on the runner's own Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** A test, spec or node-test source; no macOS job here bundles one into its build. */
const TEST_FILE = /\.(?:test|spec|node-test|source-test)\.[A-Za-z0-9]+$/;
const TEST_DIRECTORY = /(?:^|\/)__tests__\//;
/** Changes here change the decision itself, so they always run macOS. */
export const GATE_PREFIX = "scripts/jones/ci-native-gate/";

/**
 * Each profile names the workflow whose `on.pull_request.paths` lists the macOS inputs,
 * the test files that workflow's macOS job executes (those are never ignored), and the
 * workspace importers whose lockfile closure the macOS build installs.
 */
export const PROFILES = {
  "desktop-artifact": {
    workflow: ".github/workflows/artifact-desktop-mac.yml",
    executedTests: [],
    // The DMG bundles desktop, server and web, and the build scripts install from the
    // root and scripts importers. Workspace links from these are followed.
    lockfileImporters: [".", "apps/desktop", "apps/server", "apps/web", "scripts"],
  },
  "thread-monitor": {
    workflow: ".github/workflows/jones-thread-monitor-native.yml",
    executedTests: [
      "apps/desktop/scripts/jones-thread-monitor-mac-smoke.test.mjs",
      "apps/desktop/scripts/ui-evidence/main-window.test.mjs",
    ],
    lockfileImporters: [".", "apps/desktop", "apps/server", "apps/web"],
    // The workflow also lists busy shared modules (the orchestrator, contracts index,
    // environment). Their pull requests rarely touch the monitor, so the nightly main
    // run qualifies them; only the monitor's own sources select macOS on a PR.
    directPatterns: [
      ".github/workflows/jones-thread-monitor-native.yml",
      "apps/desktop/scripts/jones-thread-monitor-mac-smoke*",
      "apps/desktop/scripts/ui-evidence/scenario-api.mjs",
      "apps/desktop/scripts/ui-evidence/main-window.mjs",
      "apps/desktop/scripts/ui-evidence/provenance.mjs",
      "apps/desktop/src/jones/threadMonitor/**",
      "apps/web/src/jones/threadMonitor/**",
      "apps/web/thread-monitor.html",
      "packages/contracts/src/jones/desktopThreadMonitor*",
      "packages/client-runtime/src/jones/threadMonitor/**",
      "apps/server/src/jones/threadMonitor/**",
    ],
  },
};

/** GitHub path-filter semantics: `*` stays within a segment, `**` crosses segments. */
export function globToRegExp(pattern) {
  let source = "";
  for (const part of pattern.split(/(\*\*\/|\*\*|\*)/)) {
    if (part === "**/") source += "(?:.*/)?";
    else if (part === "**") source += ".*";
    else if (part === "*") source += "[^/]*";
    else source += part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "s");
}

/** The workflow's `on.pull_request.paths`; throws on any shape it cannot read exactly. */
export function pullRequestPaths(workflowText) {
  const trigger = workflowText.match(/^ {2}pull_request:\n([\s\S]*?)(?=^ {2}\S|^\S)/m)?.[1];
  const block = trigger?.split(/^ {4}paths:\n/m)[1];
  if (block === undefined) throw new Error("No pull_request path filter.");
  const lines = block.split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
  if (!lines.every((line) => /^ {6}- [\w./*-]+$/.test(line)))
    throw new Error("Unsupported pull_request path filter structure.");
  const patterns = lines.map((line) => line.slice(8));
  if (patterns.length === 0) throw new Error("Empty pull_request path filter.");
  return patterns;
}

export function isTestOnly(path) {
  return TEST_FILE.test(path) || TEST_DIRECTORY.test(path);
}

// ---------------------------------------------------------------------------
// pnpm lockfile closure

const unquote = (value) => {
  const text = value.trim();
  return /^'.*'$/.test(text)
    ? text.slice(1, -1).replaceAll("''", "'")
    : /^".*"$/.test(text)
      ? JSON.parse(text)
      : text;
};
/** `name@version(peers)(patch)` without the parenthesized suffixes. */
const packageIdentity = (key) => {
  const index = key.indexOf("(");
  return index === -1 ? key : key.slice(0, index);
};

/** Splits a block of lines into `indent`-level `key:` entries. */
function entries(lines, indent) {
  const result = new Map();
  const keyLine = new RegExp(`^ {${indent}}(\\S.*?):(?: (.*))?$`);
  const pad = " ".repeat(indent);
  let current;
  let explicit = false;
  for (let line of lines) {
    if (line.trim() === "") continue;
    const leading = line.length - line.trimStart().length;
    if (leading < indent) throw new Error(`Unexpected lockfile indentation: ${line.slice(0, 80)}`);
    // YAML writes keys over 1024 characters as `? key` followed by `: first-child`.
    if (leading === indent && line.startsWith(`${pad}? `)) {
      current = unquote(line.slice(indent + 2));
      if (result.has(current)) throw new Error(`Duplicate lockfile key: ${current}`);
      result.set(current, { value: "", lines: [] });
      explicit = true;
      continue;
    }
    if (explicit) {
      explicit = false;
      if (!line.startsWith(`${pad}: `)) throw new Error("Explicit lockfile key without a value.");
      const rest = line.slice(indent + 2);
      // `: child: value` opens the mapping; a bare `: value` is the scalar itself.
      if (/^\S.*?:(?: .*)?$/.test(rest)) result.get(current).lines.push(`${pad}  ${rest}`);
      else result.get(current).value = rest;
      continue;
    }
    if (leading === indent) {
      const match = line.match(keyLine);
      if (!match) throw new Error(`Unreadable lockfile key: ${line.slice(0, 80)}`);
      current = unquote(match[1]);
      if (result.has(current)) throw new Error(`Duplicate lockfile key: ${current}`);
      result.set(current, { value: match[2] ?? "", lines: [] });
    } else {
      if (current === undefined) throw new Error("Lockfile content before its first key.");
      result.get(current).lines.push(line);
    }
  }
  return result;
}

/** The dependency key a `name: version` entry resolves to, or a workspace link. */
function dependencyTarget(name, version, importer) {
  if (version.startsWith("link:"))
    return {
      link: NodePath.posix.normalize(NodePath.posix.join(importer ?? "", version.slice(5))),
    };
  const bare = packageIdentity(version);
  // An alias (`npm:other@1`) records the full target key as its version.
  return { key: bare.lastIndexOf("@") > 0 ? version : `${name}@${version}` };
}

const DEPENDENCY_GROUPS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);

/**
 * Parses the main document of a pnpm v9 lockfile into comparable blocks and dependency
 * edges. Earlier documents (the package-manager environment) are compared as text.
 */
export function parseLockfile(text) {
  const documents = text.split(/^---\n/m).filter((document) => document.trim() !== "");
  const main = documents.findLast((document) => /^settings:$/m.test(document));
  if (!main) throw new Error("No main lockfile document.");
  const prelude = documents.slice(0, documents.indexOf(main)).join("---\n");
  const top = entries(main.split("\n"), 0);
  if (top.get("lockfileVersion")?.value !== "'9.0'")
    throw new Error("Unsupported lockfileVersion.");
  for (const required of ["importers", "settings"])
    if (!top.has(required)) throw new Error(`Lockfile has no ${required}.`);
  const sections = new Map();
  for (const [key, entry] of top)
    if (!["importers", "packages", "snapshots"].includes(key))
      sections.set(key, [entry.value, ...entry.lines].join("\n"));
  sections.set("<prelude>", prelude);

  const importers = new Map();
  const importerEdges = new Map();
  for (const [name, entry] of entries(top.get("importers").lines, 2)) {
    importers.set(name, entry.lines.join("\n"));
    const edges = [];
    for (const [group, block] of entries(entry.lines, 4)) {
      if (!DEPENDENCY_GROUPS.has(group)) continue;
      for (const [dependency, fields] of entries(block.lines, 6)) {
        const version = entries(fields.lines, 8).get("version");
        if (!version) throw new Error(`No version for ${name} → ${dependency}.`);
        edges.push(dependencyTarget(dependency, unquote(version.value), name === "." ? "" : name));
      }
    }
    importerEdges.set(name, edges);
  }

  const packages = new Map();
  for (const [key, entry] of entries(top.get("packages")?.lines ?? [], 2))
    packages.set(key, entry.lines.join("\n"));
  const snapshots = new Map();
  const snapshotEdges = new Map();
  for (const [key, entry] of entries(top.get("snapshots")?.lines ?? [], 2)) {
    snapshots.set(key, entry.lines.join("\n"));
    const edges = [];
    for (const [group, block] of entries(entry.lines, 4)) {
      if (group !== "dependencies" && group !== "optionalDependencies") continue;
      for (const [dependency, fields] of entries(block.lines, 6))
        edges.push(dependencyTarget(dependency, unquote(fields.value)).key);
    }
    snapshotEdges.set(key, edges);
  }
  return { sections, importers, importerEdges, packages, snapshots, snapshotEdges };
}

/** Workspace importers and package identities a set of root importers installs. */
export function lockfileClosure(lockfile, roots) {
  for (const root of roots)
    if (!lockfile.importers.has(root)) throw new Error(`Lockfile has no ${root} importer.`);
  const importers = new Set();
  const pending = [...roots];
  const keys = [];
  while (pending.length) {
    const importer = pending.pop();
    if (importers.has(importer)) continue;
    importers.add(importer);
    for (const edge of lockfile.importerEdges.get(importer) ?? []) {
      if (edge.link !== undefined) {
        const target = edge.link === "" ? "." : edge.link;
        // A link outside the workspace importers (a plain directory) cannot be followed.
        if (!lockfile.importers.has(target)) throw new Error(`Unknown workspace link ${target}.`);
        pending.push(target);
      } else keys.push(edge.key);
    }
  }
  const visited = new Set();
  while (keys.length) {
    const key = keys.pop();
    if (visited.has(key)) continue;
    visited.add(key);
    for (const next of lockfile.snapshotEdges.get(key) ?? []) keys.push(next);
  }
  return { importers, identities: new Set([...visited].map(packageIdentity)) };
}

const changedKeys = (before, after) =>
  [...new Set([...before.keys(), ...after.keys()])].filter(
    (key) => before.get(key) !== after.get(key),
  );

/**
 * Whether a lockfile change can alter what the macOS build installs. Settings, catalogs,
 * overrides, patches and the package-manager prelude always count; an importer counts
 * when either side's closure reaches it; a package or snapshot counts when either side's
 * closure installs that package identity.
 */
export function lockfileImpact(baseText, headText, roots) {
  const base = parseLockfile(baseText);
  const head = parseLockfile(headText);
  const sections = changedKeys(base.sections, head.sections);
  if (sections.length) return { impact: true, reason: `lockfile ${sections.join(", ")} changed` };
  const closures = [lockfileClosure(base, roots), lockfileClosure(head, roots)];
  const importer = changedKeys(base.importers, head.importers).find((name) =>
    closures.some((closure) => closure.importers.has(name)),
  );
  if (importer) return { impact: true, reason: `lockfile importer ${importer} changed` };
  const installed = [
    ...changedKeys(base.packages, head.packages),
    ...changedKeys(base.snapshots, head.snapshots),
  ]
    .map(packageIdentity)
    .find((identity) => closures.some((closure) => closure.identities.has(identity)));
  if (installed) return { impact: true, reason: `installed package ${installed} changed` };
  return { impact: false, reason: "lockfile changes are outside the macOS build closure" };
}

// ---------------------------------------------------------------------------
// Decision

/**
 * @param {{ profile: keyof typeof PROFILES, workflowText: string,
 *   paths: string[], read: (side: "base" | "head", path: string) => string | null }} input
 * `paths` holds every changed path, with a rename listed under both names.
 */
export function decide({ profile: name, workflowText, paths, read }) {
  const profile = PROFILES[name];
  if (!profile) return { macos: true, reasons: [`unknown profile ${name}`] };
  let matchers;
  try {
    matchers = pullRequestPaths(workflowText).map(globToRegExp);
  } catch (error) {
    return { macos: true, reasons: [`path filter unreadable: ${error.message}`] };
  }
  if (paths.length === 0) return { macos: true, reasons: ["the diff lists no files"] };
  const direct = profile.directPatterns?.map(globToRegExp);
  const ignored = [];
  for (const path of [...new Set(paths)].sort()) {
    if (path.startsWith(GATE_PREFIX))
      return { macos: true, reasons: [`gate source ${path} changed`] };
    if (!matchers.some((matcher) => matcher.test(path))) continue;
    if (isTestOnly(path) && !profile.executedTests.includes(path)) {
      ignored.push(`${path} (test not run by the macOS job)`);
      continue;
    }
    if (direct && !direct.some((matcher) => matcher.test(path))) {
      ignored.push(`${path} (shared input; the nightly main run qualifies it)`);
      continue;
    }
    if (path === "pnpm-lock.yaml") {
      try {
        const before = read("base", path);
        const after = read("head", path);
        if (before === null || after === null)
          return { macos: true, reasons: ["lockfile added or removed"] };
        const result = lockfileImpact(before, after, profile.lockfileImporters);
        if (result.impact) return { macos: true, reasons: [result.reason] };
        ignored.push(`${path} (${result.reason})`);
        continue;
      } catch (error) {
        return { macos: true, reasons: [`lockfile not analyzable: ${error.message}`] };
      }
    }
    return { macos: true, reasons: [`${path} is a macOS input`] };
  }
  return { macos: false, reasons: ignored.length ? ignored : ["no macOS input changed"] };
}

// ---------------------------------------------------------------------------
// CLI: node native-gate.mjs <profile>
// Reads the pull_request event, fetches the exact merge base and head into a
// blob-less scratch repository and writes `macos=true|false` to GITHUB_OUTPUT.

function run(command, args, options = {}) {
  return NodeChildProcess.execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
}

function writeOutput(macos, reasons) {
  const summary = `macOS job ${macos ? "selected" : "skipped"}:\n${reasons.map((reason) => `- ${reason}`).join("\n")}\n`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.GITHUB_OUTPUT)
    NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, `macos=${macos}\n`);
}

function collect(profile) {
  const event = JSON.parse(NodeFS.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const repository = process.env.GITHUB_REPOSITORY;
  const head = event.pull_request?.head?.sha;
  const base = event.pull_request?.base?.sha;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Unknown repository.");
  if (![head, base].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? "")))
    throw new Error("No exact PR SHAs.");
  const mergeBase = run("gh", [
    "api",
    `repos/${repository}/compare/${base}...${head}`,
    "--jq",
    ".merge_base_commit.sha",
  ]).trim();
  if (!/^[0-9a-f]{40}$/.test(mergeBase)) throw new Error("No merge base.");
  const scratch = NodeFS.mkdtempSync(
    NodePath.join(process.env.RUNNER_TEMP ?? process.cwd(), "native-gate-"),
  );
  const git = (...args) =>
    run("git", ["-C", scratch, "-c", "protocol.version=2", "-c", "credential.helper=", ...args], {
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${repository}.git`);
  git("fetch", "-q", "--no-tags", "--depth=1", "--filter=blob:none", "origin", mergeBase, head);
  // Renames are listed as a deletion and an addition, so both names are checked.
  const fields = git("diff", "--no-renames", "--name-only", "-z", mergeBase, head).split("\0");
  const paths = fields.filter((field) => field !== "");
  const workflowText = git("cat-file", "blob", `${head}:${PROFILES[profile].workflow}`);
  const read = (side, path) => {
    const revision = side === "base" ? mergeBase : head;
    const exists = git("ls-tree", "--name-only", revision, "--", path).trim() === path;
    return exists ? git("cat-file", "blob", `${revision}:${path}`) : null;
  };
  return { paths, workflowText, read };
}

export function main(argv = process.argv.slice(2)) {
  const [profile] = argv;
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") {
    writeOutput(true, [`${process.env.GITHUB_EVENT_NAME ?? "unknown"} events always run macOS`]);
    return;
  }
  let result;
  try {
    if (!PROFILES[profile]) throw new Error(`Unknown profile ${profile}.`);
    result = decide({ profile, ...collect(profile) });
  } catch (error) {
    result = { macos: true, reasons: [`diff not resolved: ${error.message}`] };
  }
  writeOutput(result.macos, result.reasons);
}

if (
  process.argv[1] &&
  NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href === import.meta.url
)
  main();
