// oxlint-disable effecttsgo/node-builtin-import -- The compiler-host and Git inspection CLI uses Node filesystem, worker and subprocess APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";
import type TypeScript from "typescript-legacy";

export const categories = [
  "jones-owned",
  "hook",
  "accepted-shared",
  "jones-tests-in-upstream",
  "generated",
  "lock",
  "policy",
  "upstream-deleted",
] as const;
type Category = (typeof categories)[number];
type Edge = { from: string; to: string };
export type Fragment = {
  schema: "jones.boundary-fragment/v1";
  feature: string;
  jonesOwnedPaths: string[];
  hookPaths: string[];
  tombstones: string[];
  allowedImports: Edge[];
};
export type Inventory = {
  schema: "jones.boundary-inventory/v1";
  upstream: { repository: string; commit: string } & (
    | { tag: string; ref?: never }
    | { ref: "refs/heads/main"; tag?: never }
  );
  baseline: string;
  paths: Record<string, Category>;
  jonesOwnedPaths: string[];
  tombstones: string[];
  allowedImports: Edge[];
};
export type ResolutionCase = {
  from: string;
  sourceSha256: string;
  expression: string;
  reason: string;
  anchors: { path: string; sha256: string }[];
  targets: string[];
};
export function parseResolutionCases(value: unknown): ResolutionCase[] {
  const input = object(value, ["schema", "cases"]);
  if (input.schema !== "jones.boundary-resolutions/v1" || !Array.isArray(input.cases))
    throw new Error("Invalid resolution dispositions");
  const result = input.cases.map((entry) => {
    const item = object(entry, [
      "from",
      "sourceSha256",
      "expression",
      "reason",
      "anchors",
      "targets",
    ]);
    if (
      typeof item.sourceSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.sourceSha256) ||
      typeof item.expression !== "string" ||
      !item.expression.trim() ||
      typeof item.reason !== "string" ||
      !item.reason.trim() ||
      !Array.isArray(item.anchors)
    )
      throw new Error("Invalid source-bound resolution case");
    const anchors = item.anchors.map((entry) => {
      const anchor = object(entry, ["path", "sha256"]);
      if (typeof anchor.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(anchor.sha256))
        throw new Error("Invalid resolution anchor hash");
      return { path: safePath(anchor.path), sha256: anchor.sha256 };
    });
    return {
      from: safePath(item.from),
      sourceSha256: item.sourceSha256,
      expression: item.expression,
      reason: item.reason,
      anchors,
      targets: paths(item.targets),
    };
  });
  if (new Set(result.map((entry) => `${entry.from}\0${entry.expression}`)).size !== result.length)
    throw new Error("Duplicate resolution disposition");
  return result;
}
function sha256(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex");
}
export type Tree = ReadonlyMap<string, string>;
export type Violation = { code: string; path: string; detail: string };
const sourcePattern = /\.(?:[cm]?[jt]sx?)$/;

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object");
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !keys.includes(key)) ||
    keys.some((key) => !(key in record))
  )
    throw new Error(`Expected exactly: ${keys.join(", ")}`);
  return record;
}
// Repository names are literal POSIX paths, never shell arguments, globs or URL paths.
export function safePath(value: unknown, directory = false): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.startsWith("-") ||
    value.includes("\\") ||
    /[\x00-\x1f\x7f:]/.test(value) ||
    NodePath.posix.isAbsolute(value)
  )
    throw new Error(`Unsafe repository path: ${String(value)}`);
  const checked = directory && value.endsWith("/") ? value.slice(0, -1) : value;
  if (
    checked.split("/").some((part) => !part || part === "." || part === "..") ||
    (!directory && value.endsWith("/"))
  )
    throw new Error(`Unsafe repository path: ${value}`);
  return value;
}
function paths(value: unknown, directory = false): string[] {
  if (!Array.isArray(value)) throw new Error("Expected path array");
  const result = value.map((entry) => safePath(entry, directory));
  if (new Set(result).size !== result.length) throw new Error("Duplicate path");
  return result;
}
function ownedPaths(value: unknown): string[] {
  const result = paths(value, true);
  for (const entry of result) {
    // Ownership declarations have no glob syntax; keep ambiguous patterns out of exemptions.
    if (/[*?#[\]{}]/.test(entry)) throw new Error(`Unsafe ownership path: ${entry}`);
    if (
      entry.endsWith("/") &&
      !/^(?:apps\/[^/]+\/src\/(?:jones\/[^/]+|(?:components\/)?[^/]+)|packages\/[^/]+\/src\/(?:jones\/[^/]+|[^/]+)|scripts\/jones|apps\/desktop\/scripts\/ui-evidence)\/$/.test(
        entry,
      )
    )
      throw new Error(`Ownership directory is too broad: ${entry}`);
  }
  return result;
}
function edges(value: unknown): Edge[] {
  if (!Array.isArray(value)) throw new Error("Expected import edges");
  const result = value.map((entry) => {
    const edge = object(entry, ["from", "to"]);
    return { from: safePath(edge.from), to: safePath(edge.to) };
  });
  if (new Set(result.map((edge) => JSON.stringify(edge))).size !== result.length)
    throw new Error("Duplicate import edge");
  return result;
}
export function parseInventory(value: unknown): Inventory {
  const input = object(value, [
    "schema",
    "upstream",
    "baseline",
    "paths",
    "jonesOwnedPaths",
    "tombstones",
    "allowedImports",
  ]);
  const upstream = object(
    input.upstream,
    input.upstream && typeof input.upstream === "object" && "ref" in input.upstream
      ? ["repository", "ref", "commit"]
      : ["repository", "tag", "commit"],
  );
  if (
    input.schema !== "jones.boundary-inventory/v1" ||
    upstream.repository !== "pingdotgg/t3code" ||
    !(
      (typeof upstream.tag === "string" && /^v[\w.-]+$/.test(upstream.tag)) ||
      upstream.ref === "refs/heads/main"
    )
  )
    throw new Error("Invalid inventory provenance");
  if (
    typeof upstream.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(upstream.commit) ||
    typeof input.baseline !== "string" ||
    !/^[a-f0-9]{40}$/.test(input.baseline)
  )
    throw new Error("Expected full commit SHA");
  if (!input.paths || typeof input.paths !== "object" || Array.isArray(input.paths))
    throw new Error("Expected classification map");
  const classified: Record<string, Category> = {};
  for (const [name, category] of Object.entries(input.paths)) {
    safePath(name);
    if (!categories.includes(category as Category))
      throw new Error(`Invalid category: ${String(category)}`);
    classified[name] = category as Category;
  }
  return {
    schema: input.schema,
    upstream: {
      repository: upstream.repository,
      commit: upstream.commit,
      ...(upstream.ref === "refs/heads/main"
        ? { ref: upstream.ref }
        : { tag: upstream.tag as string }),
    },
    baseline: input.baseline,
    paths: classified,
    jonesOwnedPaths: ownedPaths(input.jonesOwnedPaths),
    tombstones: paths(input.tombstones),
    allowedImports: edges(input.allowedImports),
  };
}
export function parseFragment(value: unknown): Fragment {
  const input = object(value, [
    "schema",
    "feature",
    "jonesOwnedPaths",
    "hookPaths",
    "tombstones",
    "allowedImports",
  ]);
  if (
    input.schema !== "jones.boundary-fragment/v1" ||
    typeof input.feature !== "string" ||
    !/^[a-z][a-z0-9-]*$/.test(input.feature)
  )
    throw new Error("Invalid fragment identity");
  return {
    schema: input.schema,
    feature: input.feature,
    jonesOwnedPaths: ownedPaths(input.jonesOwnedPaths),
    hookPaths: paths(input.hookPaths),
    tombstones: paths(input.tombstones),
    allowedImports: edges(input.allowedImports),
  };
}
// Feature coverage and check recipes name the tests that prove each Jones feature.
export type Registry = {
  features: { id: string; tests: string[] }[];
  groups: { id: string; tests: string[]; commands: string[] }[];
};
export function parseRegistry(features: unknown, checks: unknown): Registry {
  const coverage = object(features, ["schema", "scopeReference", "baseline", "features"]);
  const recipes = object(checks, ["schema", "groups"]);
  if (
    coverage.schema !== "jones.boundary-features/v1" ||
    recipes.schema !== "jones.boundary-checks/v1" ||
    !Array.isArray(coverage.features) ||
    !Array.isArray(recipes.groups)
  )
    throw new Error("Invalid feature coverage or check recipes");
  const id = (value: unknown) => {
    if (typeof value !== "string" || !value) throw new Error("Invalid registry id");
    return value;
  };
  // Registry test lists are path lists; a repeated entry is harmless here.
  const tests = (value: unknown) => {
    if (!Array.isArray(value)) throw new Error("Expected path array");
    return value.map((entry) => safePath(entry));
  };
  return {
    features: coverage.features.map((entry) => {
      const feature = object(
        entry,
        entry && typeof entry === "object" && "scope" in entry
          ? ["id", "tests", "scope"]
          : ["id", "tests"],
      );
      return { id: id(feature.id), tests: tests(feature.tests) };
    }),
    groups: recipes.groups.map((entry) => {
      const group = object(entry, ["id", "tests", "commands"]);
      if (
        !Array.isArray(group.commands) ||
        !group.commands.every((command) => typeof command === "string")
      )
        throw new Error(`Invalid check commands: ${String(group.id)}`);
      return { id: id(group.id), tests: tests(group.tests), commands: group.commands };
    }),
  };
}
const testFilePattern = /\.(?:node-|source-)?test\.(?:[cm]?[jt]sx?|py)$/;
// These directories mirror the package globs in pnpm-workspace.yaml.
const workspaceManifestPattern =
  /^(?:(?:apps|infra|packages)\/[^/]+|evals|oxlint-plugin-t3code|scripts)\/package\.json$/;
const recipeValueOptions = new Set([
  "--config",
  "--dir",
  "--filter",
  "--grep",
  "--maxWorkers",
  "--project",
  "--root",
  "--test-concurrency",
  "--test-name-pattern",
  "--test-skip-pattern",
  "--testNamePattern",
  "-c",
  "-t",
]);

function recipeCommands(command: string): string[][] {
  const tokens = command.match(
    /(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s;&|"'\\])+|&&|\|\||[;&|\n]/g,
  );
  const commands: string[][] = [];
  let words: string[] = [];
  for (const token of tokens ?? []) {
    if (/^(?:&&|\|\||[;&|\n])$/.test(token)) {
      commands.push(words);
      words = [];
    } else {
      words.push(token);
    }
  }
  commands.push(words);
  return commands;
}

function unquoteRecipeWord(word: string): string {
  return word.replace(
    /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])/g,
    (_part, doubleQuoted?: string, singleQuoted?: string, escaped?: string) =>
      doubleQuoted?.replace(/\\(?:(["\\$`])|\n)/g, "$1") ??
      singleQuoted ??
      (escaped === "\n" ? "" : escaped!),
  );
}

// Reads the test file names a recipe command passes, with the directories they are relative to.
// Commands are not evaluated: this follows `cd <dir> &&`, `--root <dir>` and
// `--filter <package>`, and skips globs and quoted test-name patterns.
function commandTestFiles(
  commands: string[][],
  packageDirectories: ReadonlyMap<string, string>,
): { file: string; bases: string[]; vitest: boolean }[] {
  const result: { file: string; bases: string[]; vitest: boolean }[] = [];
  let cwd = ".";
  for (const words of commands) {
    if (words.length === 2 && unquoteRecipeWord(words[0]!) === "cd") {
      cwd = NodePath.posix.join(cwd, unquoteRecipeWord(words[1]!));
      continue;
    }
    const programIndex = words.findIndex((word) => !/^\w+=/.test(word));
    if (programIndex < 0) continue;
    const program = unquoteRecipeWord(words[programIndex]!);
    // Vitest treats file arguments as filters on the collected paths.
    let vitest = false;
    const vitestProgram = /^(?:vp|vpr|vitest|pnpm)$/.test(program);
    let packageBases: string[] | undefined;
    let root: string | undefined;
    const files: string[] = [];
    let positionalOnly = false;
    for (let index = programIndex + 1; index < words.length; index += 1) {
      const word = unquoteRecipeWord(words[index]!);
      if (!positionalOnly && word === "--") {
        positionalOnly = true;
        continue;
      }
      const equals = word.indexOf("=");
      const flag = equals < 0 ? word : word.slice(0, equals);
      if (!positionalOnly && recipeValueOptions.has(flag)) {
        const value = equals < 0 ? unquoteRecipeWord(words[++index] ?? "") : word.slice(equals + 1);
        if (flag === "--root") root = value;
        if (flag === "--filter") {
          // An explicit filter with no match leaves the recipe with no search roots.
          packageBases ??= [];
          const directory = value ? packageDirectories.get(value) : undefined;
          if (directory) packageBases.push(directory);
        }
        continue;
      }
      if (!positionalOnly && vitestProgram && (word === "test" || word === "vitest")) vitest = true;
      if (testFilePattern.test(word) && /^[\w@.+/-]+$/.test(word))
        files.push(NodePath.posix.normalize(word));
    }
    const bases = ((vitest ? packageBases : undefined) ?? [cwd]).map((base) =>
      (vitest && root ? NodePath.posix.join(base, root) : base).replace(/([^/])\/+$/, "$1"),
    );
    for (const file of files) result.push({ file, bases, vitest });
  }
  return result;
}
function packageDirectories(tree: Tree): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, text] of tree) {
    if (!workspaceManifestPattern.test(name) || !text) continue;
    const metadata: unknown = JSON.parse(text);
    if (metadata && typeof metadata === "object" && "name" in metadata)
      if (typeof metadata.name === "string")
        result.set(metadata.name, NodePath.posix.dirname(name));
  }
  return result;
}
function registeredTestViolations(
  registry: Registry,
  tree: Tree,
  categoryFor: (name: string) => Category | undefined,
): Violation[] {
  const violations: Violation[] = [];
  const missing = (path: string, detail: string) =>
    violations.push({ code: "registered-test-missing", path, detail });
  for (const feature of registry.features)
    for (const test of feature.tests)
      if (!tree.has(test)) missing(test, `features.json ${feature.id} tests`);
  const directories = packageDirectories(tree);
  const names = [...tree.keys()].filter((name) => testFilePattern.test(name));
  const memberships = [
    ["features.json", new Set(registry.features.flatMap(({ tests }) => tests))],
    ["checks.json", new Set(registry.groups.flatMap(({ tests }) => tests))],
  ] as const;
  for (const name of names) {
    if (categoryFor(name) !== "jones-owned") continue;
    for (const [registryName, tests] of memberships)
      if (!tests.has(name))
        violations.push({
          code: "owned-test-unregistered",
          path: name,
          detail: `Jones-owned test is missing from ${registryName}`,
        });
  }
  for (const group of registry.groups) {
    for (const test of group.tests)
      if (!tree.has(test)) missing(test, `checks.json ${group.id} tests`);
    for (const command of group.commands) {
      const commands = recipeCommands(command);
      // Tokenization removes shell operators, so a decoded && here is an argument.
      if (
        commands.some(
          ([program, , separator]) =>
            program &&
            unquoteRecipeWord(program) === "cd" &&
            unquoteRecipeWord(separator ?? "") === "&&",
        )
      ) {
        violations.push({
          code: "invalid-check-command",
          path: "scripts/jones/boundary/checks.json",
          detail: `${group.id} command must use an unquoted && after cd: ${command}`,
        });
        continue;
      }
      for (const { file, bases, vitest } of commandTestFiles(commands, directories)) {
        const exists = bases.some((base) => {
          const path = NodePath.posix.join(base, file);
          if (!vitest) return tree.has(path);
          const inScope = (name: string) => base === "." || name.startsWith(`${base}/`);
          return (
            (inScope(path) && tree.has(path)) ||
            names.some((name) => inScope(name) && name.endsWith(`/${file}`))
          );
        });
        if (exists) continue;
        missing(file, `checks.json ${group.id} command`);
      }
    }
  }
  return violations;
}
export type ImportReference = {
  specifier: string | undefined;
  typeOnly: boolean;
  expression: string;
};
function hasWordInRange(words: readonly number[], start: number, end: number): boolean {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (words[mid]! < start) low = mid + 1;
    else high = mid;
  }
  return low < words.length && words[low]! < end;
}
// Only the threads parsing sources need the compiler.
const require = NodeModule.createRequire(import.meta.url);
let compiler: typeof TypeScript | undefined;
export function imports(name: string, text: string): ImportReference[] {
  const ts = (compiler ??= require("typescript-legacy") as typeof TypeScript);
  const file = ts.createSourceFile(
    name,
    text,
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    false,
  );
  const diagnostics = (
    file as TypeScript.SourceFile & { parseDiagnostics: readonly TypeScript.Diagnostic[] }
  ).parseDiagnostics;
  if (diagnostics.length)
    throw new Error(
      `Cannot parse source ${name}: ${ts.flattenDiagnosticMessageText(diagnostics[0]!.messageText, "\n")}`,
    );
  // Only these words start a reference, so subtrees without one are not walked. An escaped
  // identifier can spell `require` another way; such a file is walked whole.
  const words = text.includes("\\u")
    ? undefined
    : Array.from(text.matchAll(/\b(?:import|export|require)\b/g), (match) => match.index);
  const result: ImportReference[] = [];
  function add(node: TypeScript.Node | undefined, typeOnly = false) {
    result.push({
      specifier: node && ts.isStringLiteralLike(node) ? node.text : undefined,
      typeOnly,
      expression: node?.getText(file) ?? "<missing>",
    });
  }
  function visit(node: TypeScript.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      add(
        node.moduleSpecifier,
        clause?.isTypeOnly === true ||
          (!!clause &&
            !clause.name &&
            !!bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((entry) => entry.isTypeOnly)),
      );
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      add(
        node.moduleSpecifier,
        node.isTypeOnly ||
          (!!node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((entry) => entry.isTypeOnly)),
      );
    else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      add(node.moduleReference.expression, node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add(node.argument.literal, true);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      add(node.arguments[0]);
    ts.forEachChild(node, (child) => {
      if (!words || hasWordInRange(words, child.pos, child.end)) visit(child);
    });
  }
  visit(file);
  return result;
}
function packageAliases(tree: Tree): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, text] of tree) {
    if (!/^(?:(?:apps|packages)\/[^/]+|apps\/mobile\/modules\/[^/]+)\/package\.json$/.test(name))
      continue;
    const json: unknown = JSON.parse(text);
    if (!json || typeof json !== "object") throw new Error(`Invalid package metadata: ${name}`);
    const metadata = json as { name?: unknown; exports?: unknown };
    if (
      typeof metadata.name !== "string" ||
      !metadata.exports ||
      typeof metadata.exports !== "object"
    )
      continue;
    const root = NodePath.posix.dirname(name);
    function target(value: unknown): string | undefined {
      if (typeof value === "string") return value;
      if (!value || typeof value !== "object") return undefined;
      const conditions = value as Record<string, unknown>;
      return target(conditions.types) ?? target(conditions.import) ?? target(conditions.default);
    }
    for (const [subpath, value] of Object.entries(metadata.exports)) {
      const entry = target(value);
      if (!entry || !entry.startsWith("./") || !subpath.startsWith(".")) continue;
      result.set(
        metadata.name + (subpath === "." ? "" : subpath.slice(1)),
        NodePath.posix.join(root, entry),
      );
    }
  }
  return result;
}
function resolveImport(
  from: string,
  specifier: string,
  tree: Tree,
  aliases: Map<string, string>,
): { target?: string; internal: boolean } {
  let candidate: string | undefined;
  const assetSpecifier = specifier.replace(/\?(?:worker&)?(?:url|raw|inline)(?:&no-inline)?$/, "");
  if (specifier.startsWith("."))
    candidate = NodePath.posix.join(NodePath.posix.dirname(from), assetSpecifier);
  else if (specifier.startsWith("~/") && /^apps\/[^/]+\//.test(from))
    candidate = `${from.split("/").slice(0, 2).join("/")}/src/${assetSpecifier.slice(2)}`;
  else candidate = aliases.get(specifier);
  const internal =
    candidate !== undefined ||
    specifier.startsWith("@t3tools/") ||
    specifier.startsWith("~/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("#") ||
    specifier.startsWith("/");
  if (!candidate) return { internal };
  const stem = candidate.replace(/\.(?:[cm]?js|jsx)$/, "");
  const candidates = [
    candidate,
    ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"].map(
      (extension) => stem + extension,
    ),
  ];
  const resolved = candidates.find((name) => tree.has(name));
  return resolved ? { target: resolved, internal } : { internal };
}
function isSource(name: string): boolean {
  return sourcePattern.test(name) && /^(?:apps|packages|scripts)\//.test(name);
}
function sourceRules(
  inventory: Inventory,
  fragments: Fragment[],
  upstreamPaths: ReadonlySet<string>,
) {
  const ownedEntries = new Set(inventory.jonesOwnedPaths);
  // Match exact names and directory prefixes without comparing every entry with every file.
  const isOwned = (name: string) => {
    if (ownedEntries.has(name)) return true;
    for (let end = name.indexOf("/"); end >= 0; end = name.indexOf("/", end + 1))
      if (ownedEntries.has(name.slice(0, end + 1))) return true;
    return false;
  };
  const hooks = new Set<string>();
  const features = new Set<string>();
  for (const fragment of fragments) {
    if (features.has(fragment.feature))
      throw new Error(`Duplicate feature fragment: ${fragment.feature}`);
    features.add(fragment.feature);
    for (const entry of fragment.jonesOwnedPaths) {
      if (
        isOwned(entry) ||
        (entry.endsWith("/") &&
          ownedEntries.values().some((existing) => existing.startsWith(entry)))
      )
        throw new Error(`Overlapping ownership: ${entry}`);
      ownedEntries.add(entry);
    }
    for (const entry of fragment.hookPaths) {
      if (hooks.has(entry)) throw new Error(`Overlapping hook: ${entry}`);
      hooks.add(entry);
    }
  }
  function scanKind(name: string) {
    if (!isSource(name)) return;
    const isUpstream =
      upstreamPaths.has(name) || inventory.paths[name] === "hook" || hooks.has(name);
    const isJones = isOwned(name) || inventory.paths[name] === "jones-owned";
    const contract =
      isJones && name.startsWith("packages/contracts/src/") && !/\.(?:test|cases)\./.test(name);
    if (isUpstream || contract) return { isUpstream, contract };
  }
  return { isOwned, hooks, scanKind };
}
export function checkBoundary(
  inventory: Inventory,
  fragments: Fragment[],
  tree: Tree,
  upstreamPaths: ReadonlySet<string>,
  changedPaths: readonly string[],
  resolutionCases: ResolutionCase[] = [],
  registry: Registry = { features: [], groups: [] },
  precomputedImports?: ReadonlyMap<string, readonly ImportReference[]>,
) {
  const violations: Violation[] = [];
  const classified = new Map<string, Category>();
  const retired = new Set(inventory.tombstones);
  const allowed = new Set(inventory.allowedImports.map(({ from, to }) => `${from}\0${to}`));
  const { isOwned, hooks, scanKind } = sourceRules(inventory, fragments, upstreamPaths);
  for (const fragment of fragments) {
    for (const entry of fragment.hookPaths) {
      // A removed hook moves to tombstones; a stale entry would hide the lost integration.
      if (!tree.has(entry))
        violations.push({
          code: "hook-path-missing",
          path: entry,
          detail: `Fragment ${fragment.feature} lists a hook that is not in the tree`,
        });
    }
    for (const entry of fragment.tombstones) retired.add(entry);
    for (const { from, to } of fragment.allowedImports) allowed.add(`${from}\0${to}`);
  }
  // Source ancestry wins over ownership overrides: an existing upstream file cannot become an exempt directory member.
  for (const name of upstreamPaths) {
    if (isOwned(name)) throw new Error(`Jones ownership overlaps upstream source: ${name}`);
  }
  for (const entry of hooks)
    if (!upstreamPaths.has(entry) && inventory.paths[entry] !== "hook")
      throw new Error(`Hook is not upstream: ${entry}`);
  for (const edge of allowed) {
    const [from, to] = edge.split("\0");
    if (
      !from ||
      !to ||
      !(upstreamPaths.has(from) || inventory.paths[from] === "hook" || hooks.has(from)) ||
      !(isOwned(to) || inventory.paths[to] === "jones-owned")
    )
      throw new Error(`Invalid boundary edge: ${edge.replace("\0", " -> ")}`);
  }
  const categoryFor = (name: string) =>
    hooks.has(name)
      ? "hook"
      : (inventory.paths[name] ?? (isOwned(name) ? "jones-owned" : undefined));
  for (const name of changedPaths) {
    safePath(name);
    const category = categoryFor(name);
    if (category) classified.set(name, category);
    else
      violations.push({
        code: "unclassified-path",
        path: name,
        detail: "Changed path has no explicit classification",
      });
    if (category === "upstream-deleted" && tree.has(name))
      violations.push({
        code: "upstream-deleted-resurrected",
        path: name,
        detail: "Accepted upstream deletion is present again",
      });
  }
  for (const name of retired)
    if (tree.has(name))
      violations.push({
        code: "tombstone-resurrected",
        path: name,
        detail: "Retired path is present",
      });
  violations.push(...registeredTestViolations(registry, tree, categoryFor));
  const aliases = packageAliases(tree);
  const acceptedUnsupported: {
    path: string;
    expression: string;
    reason: string;
    targets: string[];
  }[] = [];
  const dispositions = new Map<string, ResolutionCase>();
  for (const disposition of resolutionCases) {
    const text = tree.get(disposition.from);
    const stale =
      text === undefined ||
      sha256(text) !== disposition.sourceSha256 ||
      disposition.anchors.some((anchor) => {
        const content = tree.get(anchor.path);
        return content === undefined || sha256(content) !== anchor.sha256;
      });
    if (stale)
      violations.push({
        code: "stale-resolution-disposition",
        path: disposition.from,
        detail: disposition.expression,
      });
    else dispositions.set(`${disposition.from}\0${disposition.expression}`, disposition);
  }
  let scannedFiles = 0;
  for (const [name, text] of tree) {
    const kind = scanKind(name);
    if (!kind) continue;
    const { isUpstream, contract } = kind;
    scannedFiles++;
    function inspectTarget(target: string, reference: ImportReference) {
      if (
        isUpstream &&
        (isOwned(target) || inventory.paths[target] === "jones-owned") &&
        !allowed.has(`${name}\0${target}`)
      )
        violations.push({ code: "unlisted-upstream-import", path: name, detail: target });
      if (contract && !reference.typeOnly && !target.startsWith("packages/contracts/src/"))
        violations.push({ code: "contract-runtime-import", path: name, detail: target });
    }
    const references = precomputedImports ? precomputedImports.get(name) : imports(name, text);
    if (!references) throw new Error(`Missing import scan result: ${name}`);
    for (const reference of references) {
      const resolved: { target?: string; internal: boolean } =
        reference.specifier === undefined
          ? { internal: true }
          : resolveImport(name, reference.specifier, tree, aliases);
      if (!resolved.target && resolved.internal) {
        const disposition = dispositions.get(`${name}\0${reference.expression}`);
        if (!disposition || contract) {
          violations.push({
            code: "unresolved-import",
            path: name,
            detail:
              reference.specifier ??
              "Computed dynamic import/require cannot be verified at this boundary",
          });
        } else {
          // An explicit unsupported loader is bound to all source bytes; this is a visible coverage disposition, not general expression evaluation.
          acceptedUnsupported.push({
            path: name,
            expression: reference.expression,
            reason: disposition.reason,
            targets: disposition.targets,
          });
          for (const target of disposition.targets) {
            if (!tree.has(target))
              violations.push({
                code: "unresolved-import",
                path: name,
                detail: `Disposition target missing: ${target}`,
              });
            else inspectTarget(target, reference);
          }
        }
        continue;
      }
      if (resolved.target) inspectTarget(resolved.target, reference);
      if (
        contract &&
        !reference.typeOnly &&
        reference.specifier &&
        (reference.specifier.startsWith("node:") ||
          /^@t3tools\/(?!contracts(?:\/|$))/.test(reference.specifier))
      )
        violations.push({
          code: "contract-runtime-import",
          path: name,
          detail: reference.specifier,
        });
    }
  }
  return {
    classified: Object.fromEntries([...classified].sort(([a], [b]) => a.localeCompare(b))),
    violations,
    acceptedUnsupported,
    scannedFiles,
    coverage:
      "TypeScript AST: import/export, import-equals, import types, literal dynamic import and bare require. Computed calls fail conservatively unless exact source/anchor hashes and expressions have visible unsupported-case dispositions; contracts cannot use these dispositions. Resolution covers relative files, Vite url/raw/inline/no-inline and worker&url asset queries, app ~/ aliases, exact workspace and nested mobile package exports (types/import/default); other internal aliases fail conservatively. Does not follow eval, indirect loaders, wildcard exports, arbitrary tsconfig aliases or external package re-exports.",
  };
}
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}
async function sourceIdentity(root: string) {
  const [head, status] = await Promise.all([
    git(root, ["rev-parse", "HEAD"]),
    git(root, ["status", "--porcelain=v1", "-z"]),
  ]);
  return { head: head.trim(), status };
}
export function boundaryExit(strict: boolean, violations: readonly Violation[]): number {
  return strict && violations.length ? 1 : 0;
}
export function regularPath(root: string, name: string): string {
  safePath(name);
  // A directory checked for a previous file may have been replaced by a symlink.
  const full = NodePath.join(root, name);
  const start = full.length - name.length;
  for (
    let end = full.indexOf(NodePath.sep, start);
    end >= 0;
    end = full.indexOf(NodePath.sep, end + 1)
  ) {
    const stat = NodeFS.lstatSync(full.slice(0, end));
    if (stat.isSymbolicLink()) throw new Error(`Symlink source is unsupported: ${name}`);
    if (!stat.isDirectory()) throw new Error(`Source ancestor must be a directory: ${name}`);
  }
  const stat = NodeFS.lstatSync(full);
  if (stat.isSymbolicLink()) throw new Error(`Symlink source is unsupported: ${name}`);
  if (!stat.isFile()) throw new Error(`Source must be a regular file: ${name}`);
  return full;
}

type ScanFile = { name: string; snapshot?: string };
type ScanResult = { name: string; refs: ImportReference[] } | { name: string; error: unknown };
function scanFile(root: string, { name, snapshot }: ScanFile): ImportReference[] {
  const text = snapshot ?? NodeFS.readFileSync(regularPath(root, name), "utf8");
  return imports(name, text);
}

function runWorker(
  root: string,
  nextChunk: () => ScanFile[] | null,
  results: Map<string, ScanResult>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new NodeWorkerThreads.Worker(new URL(import.meta.url), {
      workerData: { boundaryScan: true, root },
    });
    let failure: unknown;
    let finished = false;
    function dispatch() {
      const chunk = nextChunk();
      finished = chunk === null;
      worker.postMessage(chunk, []);
    }
    worker.on("message", (batch: ScanResult[]) => {
      for (const result of batch) results.set(result.name, result);
      dispatch();
    });
    worker.on("error", (error) => {
      failure ??= error;
    });
    worker.on("messageerror", (error) => {
      failure ??= error;
      void worker.terminate();
    });
    worker.once("exit", (code) => {
      if (failure !== undefined) reject(failure);
      else if (code !== 0 || !finished)
        reject(new Error(`Boundary worker exited without results (code ${code})`));
      else resolve();
    });
    dispatch();
  });
}
async function scanImports(root: string, files: ScanFile[]) {
  const chunkSize = 32;
  const workerCount = Math.min(
    8,
    NodeOS.availableParallelism() - 1,
    Math.ceil(files.length / chunkSize),
  );
  if (files.length < 128 || workerCount <= 1)
    return new Map(files.map((file) => [file.name, scanFile(root, file)] as const));

  const results = new Map<string, ScanResult>();
  let offset = 0;
  function nextChunk() {
    if (offset >= files.length) return null;
    const chunk = files.slice(offset, offset + chunkSize);
    offset += chunk.length;
    return chunk;
  }
  // Join every worker, even on failure. Replay file errors in the original tree order.
  const workers = await Promise.allSettled(
    Array.from({ length: workerCount }, () => runWorker(root, nextChunk, results)),
  );
  for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
  const refs = new Map<string, ImportReference[]>();
  for (const { name } of files) {
    const result = results.get(name);
    if (!result) throw new Error(`Missing import scan result: ${name}`);
    if ("error" in result) throw result.error;
    refs.set(name, result.refs);
  }
  return refs;
}
function writeLine(value: string): void {
  process.stdout.write(`${value}\n`);
}
function validateCliArgs(args: string[]): boolean {
  if (args.includes("--help")) {
    if (args.length !== 1) throw new Error("--help cannot be combined with options");
    writeLine(
      "Usage: node scripts/jones/check-boundary.ts [--strict] [--json]\nChecks the working tree against pinned source ancestry. Default is advisory (exit 0); strict violations exit 1; invalid inputs/incomplete reads exit 2. No revision or inventory overrides.",
    );
    return false;
  }
  if (
    new Set(args).size !== args.length ||
    args.some((arg) => !["--strict", "--json"].includes(arg))
  )
    throw new Error("Unknown or duplicate option");
  return true;
}

const requiredValueEvalFlags = new Set(["-e", "--eval", "--input-type"]);
const optionalValueEvalFlags = new Set(["-p", "--print"]);
const booleanEvalFlags = new Set(["-c", "--check", "-i", "--interactive"]);
function childExecArgv(execArgv: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index]!;
    if (arg === "--") break;
    const eq = arg.indexOf("=");
    const rawFlag = eq >= 0 ? arg.slice(0, eq) : arg;
    // Node treats underscores and hyphens identically in long CLI options (e.g. --input_type).
    const flag = rawFlag.startsWith("--") ? rawFlag.replaceAll("_", "-") : rawFlag;
    if (requiredValueEvalFlags.has(flag)) {
      if (eq < 0) index += 1;
      continue;
    }
    if (optionalValueEvalFlags.has(flag)) {
      if (eq < 0 && execArgv[index + 1] !== undefined && !execArgv[index + 1]!.startsWith("-"))
        index += 1;
      continue;
    }
    if (booleanEvalFlags.has(flag)) continue;
    if (/^-[epci]{2,}$/.test(arg)) {
      if (arg.includes("e")) index += 1;
      else if (
        arg.includes("p") &&
        execArgv[index + 1] !== undefined &&
        !execArgv[index + 1]!.startsWith("-")
      )
        index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

// Keep the synchronous programmatic API without maintaining a second Git/scan pipeline.
export function runCli(args: string[]): number {
  if (!validateCliArgs(args)) return 0;
  const child = NodeChildProcess.spawnSync(
    process.execPath,
    [...childExecArgv(process.execArgv), NodeURL.fileURLToPath(import.meta.url), ...args],
    {
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    },
  );
  if (child.error) throw child.error;
  if (child.status !== 0 && child.status !== 1)
    throw new Error(child.stderr.trim() || "Boundary check incomplete");
  process.stdout.write(child.stdout);
  return child.status;
}

async function discoverSources(root: string, inventory: Inventory) {
  let resolutionCases: ResolutionCase[] = [];
  try {
    resolutionCases = parseResolutionCases(
      JSON.parse(
        NodeFS.readFileSync(regularPath(root, "scripts/jones/boundary/resolutions.json"), "utf8"),
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const fragmentRoot = NodePath.join(root, "scripts/jones/boundary/fragments");
  let fragmentFiles: string[];
  try {
    fragmentFiles = NodeFS.readdirSync(fragmentRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    fragmentFiles = [];
  }
  const fragments = fragmentFiles
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      safePath(name);
      const full = regularPath(root, `scripts/jones/boundary/fragments/${name}`);
      if (!NodeFS.lstatSync(full).isFile())
        throw new Error(`Fragment must be a regular file: ${name}`);
      return parseFragment(JSON.parse(NodeFS.readFileSync(full, "utf8")));
    });
  const registry = parseRegistry(
    JSON.parse(
      NodeFS.readFileSync(regularPath(root, "scripts/jones/boundary/features.json"), "utf8"),
    ),
    JSON.parse(
      NodeFS.readFileSync(regularPath(root, "scripts/jones/boundary/checks.json"), "utf8"),
    ),
  );
  const [upstream, trackedVerbose, others, removed] = await Promise.all([
    git(root, ["ls-tree", "-r", "--name-only", "-z", inventory.upstream.commit]),
    git(root, ["ls-files", "-v", "-z", "--cached"]),
    git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
    git(root, ["ls-files", "-z", "--deleted"]),
    git(root, ["merge-base", "--is-ancestor", inventory.upstream.commit, inventory.baseline]),
    git(root, ["merge-base", "--is-ancestor", inventory.baseline, "HEAD"]),
  ]);
  const upstreamPaths = new Set(upstream.split("\0").filter(Boolean));
  const untracked = new Set(others.split("\0").filter(Boolean));
  const deleted = new Set(removed.split("\0").filter(Boolean));
  const trackedPaths: string[] = [];
  const statCheckRequired = new Set<string>();
  for (const entry of trackedVerbose.split("\0")) {
    if (!entry) continue;
    if (entry.length < 3 || entry[1] !== " ")
      throw new Error(`Unexpected git ls-files -v entry: ${entry}`);
    const name = entry.slice(2);
    trackedPaths.push(name);
    // Sparse-checkout skip-worktree ('S') and assume-unchanged ('h') entries are omitted by
    // `git ls-files --deleted`, so check their physical presence directly.
    if (entry[0] !== "H") statCheckRequired.add(name);
  }
  // Git lists untracked paths first. Preserve the old source-first insertion order for reports.
  const files = new Set([...untracked, ...trackedPaths]);
  const { scanKind } = sourceRules(inventory, fragments, upstreamPaths);
  const requiredSnapshots = new Set(
    resolutionCases.flatMap((entry) => [entry.from, ...entry.anchors.map((anchor) => anchor.path)]),
  );
  const tree = new Map<string, string>();
  const scanFiles: ScanFile[] = [];
  const presenceOnly: string[] = [];
  for (const name of files) {
    const snapshot =
      requiredSnapshots.has(name) ||
      workspaceManifestPattern.test(name) ||
      /^apps\/mobile\/modules\/[^/]+\/package\.json$/.test(name);
    if (!isSource(name) && !snapshot) {
      safePath(name);
      if (
        untracked.has(name) || statCheckRequired.has(name)
          ? NodeFS.lstatSync(NodePath.join(root, name), { throwIfNoEntry: false })
          : !deleted.has(name)
      )
        presenceOnly.push(name);
      continue;
    }
    let file;
    try {
      file = regularPath(root, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // Bound imports must be parsed from the same bytes used to verify their hashes.
    const text = snapshot ? NodeFS.readFileSync(file, "utf8") : "";
    tree.set(name, text);
    if (scanKind(name)) scanFiles.push({ name, ...(snapshot ? { snapshot: text } : {}) });
    else if (!snapshot) NodeFS.accessSync(file, NodeFS.constants.R_OK);
  }
  for (const name of presenceOnly) tree.set(name, "");
  const references = await scanImports(root, scanFiles);
  return { fragments, tree, upstreamPaths, untracked, resolutionCases, registry, references };
}

async function scanWorkingTree(root: string) {
  const starting = await sourceIdentity(root);
  const inventory = parseInventory(
    JSON.parse(
      NodeFS.readFileSync(regularPath(root, "scripts/jones/boundary/inventory.json"), "utf8"),
    ),
  );
  const [diff, sources] = await Promise.allSettled([
    git(root, ["diff", "--name-only", "-z", inventory.upstream.commit, "--"]),
    discoverSources(root, inventory),
  ]);
  if (diff.status === "rejected") throw diff.reason;
  if (sources.status === "rejected") throw sources.reason;
  const { fragments, tree, upstreamPaths, untracked, resolutionCases, registry, references } =
    sources.value;
  const changed = new Set([...diff.value.split("\0").filter(Boolean), ...untracked]);
  const result = checkBoundary(
    inventory,
    fragments,
    tree,
    upstreamPaths,
    [...changed],
    resolutionCases,
    registry,
    references,
  );
  const ending = await sourceIdentity(root);
  if (ending.head !== starting.head || ending.status !== starting.status)
    throw new Error("Source identity/status changed during boundary scan; rerun on a stable tree");
  return {
    upstream: inventory.upstream,
    baseline: inventory.baseline,
    head: starting.head,
    surface: "working-tree",
    ...result,
  };
}
export async function runCliAsync(args: string[]): Promise<number> {
  if (!validateCliArgs(args)) return 0;
  const report = await scanWorkingTree(NodeURL.fileURLToPath(new URL("../../", import.meta.url)));
  if (args.includes("--json")) writeLine(JSON.stringify(report, null, 2));
  else {
    writeLine(
      `Classified ${Object.keys(report.classified).length} changed paths; scanned ${report.scannedFiles} source files; ${report.violations.length} violations; ${report.acceptedUnsupported.length} source-bound unsupported import dispositions. ${args.includes("--strict") ? "Strict" : "Advisory"} mode.`,
    );
    for (const violation of report.violations)
      writeLine(`${violation.code}: ${violation.path}: ${violation.detail}`);
    for (const disposition of report.acceptedUnsupported)
      writeLine(
        `accepted-unsupported: ${disposition.path}: ${disposition.expression}: ${disposition.reason}`,
      );
    writeLine(report.coverage);
  }
  return boundaryExit(args.includes("--strict"), report.violations);
}
if (!NodeWorkerThreads.isMainThread && NodeWorkerThreads.workerData?.boundaryScan === true) {
  const { root } = NodeWorkerThreads.workerData;
  const port = NodeWorkerThreads.parentPort!;
  port.on("message", (files: ScanFile[] | null) => {
    if (!files) return port.close();
    const batch: ScanResult[] = files.map((file) => {
      try {
        return { name: file.name, refs: scanFile(root, file) };
      } catch (error) {
        return { name: file.name, error };
      }
    });
    port.postMessage(batch, []);
  });
} else if (
  NodeWorkerThreads.isMainThread &&
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  try {
    process.exitCode = await runCliAsync(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `Boundary check incomplete: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
