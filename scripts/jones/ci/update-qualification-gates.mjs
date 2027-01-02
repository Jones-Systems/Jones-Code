// Reads the Jones update qualification workflow's three path gates and walks the
// Jones-owned import closure of the install and update entry points, so a test can
// prove that editing any of those files selects update qualification.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("../../..", import.meta.url)));
const WORKFLOW = ".github/workflows/jones-update-qualification.yml";

/** Install and update entry points whose Jones-owned imports must select qualification. */
export const ENTRY_POINTS = [
  "apps/web/src/jones/installStatus/InstallStatusPanel.tsx",
  "apps/web/src/jones/installStatus/InstallStatusPage.tsx",
  "apps/web/src/jones/updates/fixtures/install-preview-entry.ts",
  "apps/desktop/src/jones/installPlan/coordinator.ts",
  "apps/desktop/src/jones/updates/JonesDesktopUpdates.ts",
  "apps/server/src/jones/fleetUpdates/service.ts",
  "apps/server/src/jones/updates/installDoctorCli.ts",
  "apps/server/src/jones/updates/installCloseoutCli.ts",
  "scripts/jones/updates/stage-laptop-manual-install.ts",
];

/** The renderer Preview builds this entry; its Jones closure must select Preview. */
export const PREVIEW_ENTRY = "apps/web/src/jones/updates/fixtures/install-preview-entry.ts";

/**
 * Jones-owned modules reached from an install entry point that are shared
 * infrastructure rather than install or update behavior. Each needs a reason;
 * the walk stops at them and their own imports are not followed.
 */
export const SHARED_JONES_INFRASTRUCTURE = new Map([
  [
    "apps/web/src/jones/environmentFilters/model.ts",
    "Sidebar environment filters; install status reuses their machine labels.",
  ],
  [
    "apps/web/src/jones/environmentFilters/SidebarEnvironmentFilters.tsx",
    "The renderer Preview fixture mounts the ordinary sidebar filter control beside install status.",
  ],
  [
    "apps/web/src/jones/remoteAgentLineage/model.ts",
    "Remote agent lineage labels; install status reuses their device naming.",
  ],
  [
    "apps/server/src/jones/liveness/keepRunning.ts",
    "Shared server loop supervision helper; fleet updates quiet-signal tracking reuses it to survive inherited interrupts.",
  ],
]);

function workflowText() {
  return NodeFS.readFileSync(NodePath.join(ROOT, WORKFLOW), "utf8");
}

/** `on.pull_request.paths`, which GitHub matches with `*` stopping at `/`. */
export function pullRequestPaths(text = workflowText()) {
  const start = text.indexOf("\n  pull_request:\n");
  const block = text.slice(start, text.indexOf("\n  workflow_dispatch:", start));
  const paths = block.slice(block.indexOf("    paths:\n"));
  return [...paths.matchAll(/^ {6}- (\S+)$/gm)].map((match) => match[1]);
}

/** The macOS gate's `update_paths` array, which Bash matches with `*` crossing `/`. */
export function macosUpdatePaths(text = workflowText()) {
  const start = text.indexOf("update_paths=(");
  const block = text.slice(start, text.indexOf("\n          )\n", start));
  return [...block.matchAll(/^ {12}'([^']+)'$/gm)].map((match) => match[1]);
}

/** The Preview gate's `git diff` pathspecs. */
export function previewPathspecs(text = workflowText()) {
  const start = text.indexOf("\n  preview-changes:");
  const step = text.slice(start, text.indexOf("\n  preview:", start));
  if (!step.includes('git diff --name-only "$BASE_SHA...$HEAD_SHA" -- "${preview_paths[@]}"'))
    throw new Error("The Preview gate no longer selects preview_paths with git diff.");
  const array = step.slice(step.indexOf("preview_paths=("), step.indexOf("\n            )\n"));
  return [...array.matchAll(/^ {14}'?([^'\s]+)'?$/gm)].map((match) => match[1]);
}

const escape = (value) => value.replace(/[.+^${}()|[\]\\]/g, "\\$&");

function globExpression(pattern, starCrossesSlash) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (character === "*") source += starCrossesSlash ? ".*" : "[^/]*";
    else if (character === "?") source += starCrossesSlash ? "." : "[^/]";
    else source += escape(character);
  }
  return new RegExp(`^${source}$`);
}

export const matchesPullRequestPath = (file, patterns) =>
  patterns.some((pattern) => globExpression(pattern, false).test(file));

export const matchesMacosPath = (file, patterns) =>
  patterns.some((pattern) => globExpression(pattern, true).test(file));

/** Git pathspecs: a directory prefix, an exact path, or an fnmatch glob whose `*` crosses `/`. */
export const matchesPathspec = (file, pathspecs) =>
  pathspecs.some((pathspec) => {
    if (/[*?[]/.test(pathspec)) return globExpression(pathspec, true).test(file);
    const directory = pathspec.endsWith("/") ? pathspec : `${pathspec}/`;
    return file === pathspec || file.startsWith(directory);
  });

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs"];
const IMPORT_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

export function importSpecifiers(source) {
  const text = stripComments(source);
  const specifiers = new Set();
  for (const pattern of IMPORT_PATTERNS)
    for (const match of text.matchAll(pattern)) specifiers.add(match[1]);
  return [...specifiers];
}

function existingFile(candidate) {
  for (const extension of ["", ...SOURCE_EXTENSIONS]) {
    const file = candidate + extension;
    if (NodeFS.statSync(NodePath.join(ROOT, file), { throwIfNoEntry: false })?.isFile())
      return file;
  }
  for (const extension of SOURCE_EXTENSIONS) {
    const file = `${candidate}/index${extension}`;
    if (NodeFS.existsSync(NodePath.join(ROOT, file))) return file;
  }
  // TypeScript lets a `.js` specifier name its `.ts` source.
  const stem = candidate.replace(/\.(?:m|c)?js$/, "");
  if (stem !== candidate) return existingFile(stem);
  return undefined;
}

let workspacePackages;
function packages() {
  if (workspacePackages !== undefined) return workspacePackages;
  workspacePackages = new Map();
  for (const group of ["apps", "packages"]) {
    for (const name of NodeFS.readdirSync(NodePath.join(ROOT, group))) {
      const manifest = NodePath.join(ROOT, group, name, "package.json");
      if (!NodeFS.existsSync(manifest)) continue;
      const value = JSON.parse(NodeFS.readFileSync(manifest, "utf8"));
      if (typeof value.name === "string")
        workspacePackages.set(value.name, {
          directory: `${group}/${name}`,
          exports: value.exports,
        });
    }
  }
  return workspacePackages;
}

function exportTarget(entry) {
  if (typeof entry === "string") return entry;
  if (entry === null || typeof entry !== "object") return undefined;
  for (const key of ["types", "import", "default", "require"])
    if (typeof entry[key] === "string") return entry[key];
  return undefined;
}

function resolvePackage(specifier) {
  const match = /^(@[^/]+\/[^/]+|[^@/][^/]*)(\/.*)?$/.exec(specifier);
  if (match === null) return undefined;
  const owner = packages().get(match[1]);
  if (owner === undefined) return undefined;
  const subpath = `.${match[2] ?? ""}`;
  const exports = owner.exports ?? {};
  let target = exportTarget(exports[subpath]);
  if (target === undefined) {
    for (const [key, value] of Object.entries(exports)) {
      if (!key.includes("*")) continue;
      const [prefix, suffix] = key.split("*");
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
        const wildcard = subpath.slice(prefix.length, subpath.length - suffix.length);
        target = exportTarget(value)?.replace("*", wildcard);
        break;
      }
    }
  }
  if (target === undefined) return undefined;
  return existingFile(NodePath.posix.join(owner.directory, target));
}

export function resolveImport(from, specifier) {
  if (specifier.startsWith("."))
    return existingFile(NodePath.posix.join(NodePath.posix.dirname(from), specifier));
  if (specifier.startsWith("~/") && from.startsWith("apps/web/"))
    return existingFile(`apps/web/src/${specifier.slice(2)}`);
  if (specifier.startsWith("node:")) return undefined;
  return resolvePackage(specifier);
}

const isJonesOwned = (file) => /(^|\/)jones\//.test(file) && !/\.(?:test|spec)\./.test(file);

/**
 * Follows imports from each entry point through Jones-owned modules only. An
 * upstream module ends the walk: its imports are not install behavior.
 */
export function jonesClosure(entries, stopAt = SHARED_JONES_INFRASTRUCTURE) {
  const seen = new Set();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (stopAt.has(file)) continue;
    const source = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    for (const specifier of importSpecifiers(source)) {
      const resolved = resolveImport(file, specifier);
      if (resolved !== undefined && isJonesOwned(resolved) && !seen.has(resolved))
        pending.push(resolved);
    }
  }
  return [...seen].toSorted();
}
