// A test run that selects no files must fail. Vitest's pass-with-no-tests switch turns an
// empty selection (a moved file, a narrowed project, an empty shard) into a green result
// that reads as evidence. This contract keeps it out of every workspace package script and
// pins the one changed-file convenience runner that may still use it.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const root = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const self = NodePath.relative(root, NodeURL.fileURLToPath(import.meta.url)).replaceAll("\\", "/");

// Command-line spellings Vitest accepts, unless explicitly set to false.
const FLAG = /--pass-?with-?no-?tests\b(?!\s*=\s*false\b)/gi;
// Config spellings that enable it: passWithNoTests: true, "passWithNoTests": true.
const CONFIG = /\bpassWithNoTests["']?\s*:\s*true\b/g;
const SCANNED = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh|toml)$/;

// Each entry is a changed-file convenience runner, never merge evidence: CI runs the
// full package suites without the switch. Keep entries narrow and exact.
const ALLOWED = [
  {
    path: "scripts/check-changed.ts",
    occurrences: 1,
    nonMergeEvidence: true,
    reason:
      "check:changed passes heuristic sibling test candidates to the root Vitest config; a candidate no project includes must not fail the local convenience run. CI runs the full suites.",
  },
];

export function enablingMatches(text) {
  return [...text.matchAll(FLAG), ...text.matchAll(CONFIG)].map((match) => match[0]);
}

export function workspacePatterns(yaml) {
  const patterns = [];
  let inPackages = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(line)) break;
    const entry = /^\s+-\s+["']?([^"'#\s]+)["']?\s*(?:#.*)?$/.exec(line);
    if (entry) patterns.push(entry[1]);
  }
  return patterns;
}

function workspaceManifests() {
  const patterns = workspacePatterns(
    NodeFS.readFileSync(NodePath.join(root, "pnpm-workspace.yaml"), "utf8"),
  );
  const directories = ["."];
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      NodeAssert.ok(!parent.includes("*"), `Unsupported workspace pattern: ${pattern}`);
      if (!NodeFS.existsSync(NodePath.join(root, parent))) continue;
      for (const name of NodeFS.readdirSync(NodePath.join(root, parent)).sort())
        if (NodeFS.statSync(NodePath.join(root, parent, name)).isDirectory())
          directories.push(`${parent}/${name}`);
    } else {
      NodeAssert.ok(!pattern.includes("*"), `Unsupported workspace pattern: ${pattern}`);
      directories.push(pattern);
    }
  }
  return directories
    .map((directory) => (directory === "." ? "package.json" : `${directory}/package.json`))
    .filter((path) => NodeFS.existsSync(NodePath.join(root, path)));
}

function trackedFiles() {
  const result = NodeChildProcess.spawnSync("git", ["ls-files", "-z", "--", ":!.repos"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  NodeAssert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
  return result.stdout.split("\0").filter(Boolean);
}

NodeTest.describe("empty test runs fail", () => {
  NodeTest.it("recognizes enabling spellings and ignores explicit false", () => {
    NodeAssert.deepEqual(enablingMatches("vp test run --passWithNoTests src"), [
      "--passWithNoTests",
    ]);
    NodeAssert.deepEqual(enablingMatches("vitest --pass-with-no-tests"), ["--pass-with-no-tests"]);
    NodeAssert.deepEqual(enablingMatches("vitest --passWithNoTests=true"), ["--passWithNoTests"]);
    NodeAssert.deepEqual(enablingMatches("vitest --passWithNoTests=false"), []);
    NodeAssert.deepEqual(enablingMatches("test: { passWithNoTests: true }"), [
      "passWithNoTests: true",
    ]);
    NodeAssert.deepEqual(enablingMatches('{ "passWithNoTests": true }'), [
      'passWithNoTests": true',
    ]);
    NodeAssert.deepEqual(enablingMatches("{ passWithNoTests: false }"), []);
  });

  NodeTest.it("reads workspace package patterns", () => {
    NodeAssert.deepEqual(
      workspacePatterns("packages:\n  - apps/*\n  - 'scripts' # tools\n\nallowBuilds:\n  - x\n"),
      ["apps/*", "scripts"],
    );
  });

  NodeTest.it("keeps the switch out of every workspace package script", () => {
    const manifests = workspaceManifests();
    // A discovery regression must not make this contract pass vacuously.
    for (const required of ["package.json", "apps/desktop/package.json", "apps/web/package.json"])
      NodeAssert.ok(manifests.includes(required), `Workspace discovery missed ${required}`);
    const offenders = [];
    for (const manifest of manifests) {
      const { scripts = {} } = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, manifest), "utf8"),
      );
      for (const [name, command] of Object.entries(scripts))
        if (typeof command === "string" && enablingMatches(command).length > 0)
          offenders.push(`${manifest} scripts.${name}: ${command}`);
    }
    NodeAssert.deepEqual(offenders, [], "Empty test runs must fail; remove the switch");
  });

  NodeTest.it("allows the switch only in labelled changed-file convenience runners", () => {
    const found = new Map();
    for (const path of trackedFiles()) {
      if (path === self || !SCANNED.test(path)) continue;
      const count = enablingMatches(NodeFS.readFileSync(NodePath.join(root, path), "utf8")).length;
      if (count > 0) found.set(path, count);
    }
    for (const entry of ALLOWED) {
      NodeAssert.equal(
        entry.nonMergeEvidence,
        true,
        `${entry.path} must be labelled non-merge-evidence`,
      );
      NodeAssert.ok(
        !entry.path.endsWith("package.json"),
        `${entry.path}: package scripts are never allowed`,
      );
      // An exact count keeps the allowance narrow and retires a stale entry.
      NodeAssert.equal(found.get(entry.path) ?? 0, entry.occurrences, `${entry.path} occurrences`);
      found.delete(entry.path);
    }
    NodeAssert.deepEqual(Object.fromEntries(found), {}, "Unlisted pass-with-no-tests use");
  });
});
