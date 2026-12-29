// Per-file input digests for the server R2 result cache. A test is reusable only when its file,
// import closure, named paths, shared setup and toolchain are byte-identical; any input it cannot
// resolve statically makes it ineligible. The fresh audit backstops paths computed at run time.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { parseSync } from "vite-plus";
import { alwaysFresh, serverEnvironmentDigest } from "./server-result-manifest.mjs";

export const inputSchema = "jones.server-result-inputs/v2";

const sha256 = (value) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const posix = (path) => path.split(NodePath.sep).join("/");

const maxFileBytes = 4 * 1024 * 1024;
const maxTreeFiles = 400;
const maxTreeBytes = 8 * 1024 * 1024;
const moduleFile = /\.(?:[cm]?[jt]sx?)$/;
const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
// TypeScript sources import their emitted names (./x.js for ./x.ts).
const sourceFor = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

// A source that anchors paths to its own location or the checkout can read files its
// imports never name; its path-like string literals are resolved as inputs too.
const pathAnchor =
  /\bimport\s*\.\s*meta\b|\b__dirname\b|\b__filename\b|\bprocess\.cwd\s*\(|\bfileURLToPath\b|\bGITHUB_WORKSPACE\b/;
const builtinFilesystem = /^(?:node:)?fs(?:\/promises)?$/;
const builtinPath = /^(?:node:)?(?:path(?:\/posix)?|url)$/;
const globPackage = /^(?:glob|globby|fast-glob|tinyglobby)$/;
const isTestCode = (path) =>
  /(?:^|\/)(?:testkit|testFixtures|fixtures|testUtils|testing|[^/]+-testing)\//i.test(path) ||
  /\.(?:test|spec|story|stories|testkit|fixture)\.[^.]+$/.test(path);

const desktopInstallHash = "9ec1b77288fffb18655c82743af7073d4a8654a40f9f9a3b3eda93a4a5bd38ca";
const selfPath = NodeURL.fileURLToPath(import.meta.url);

/** The shared files every server test depends on, relative to the repository root. */
export function serverInputDefaults(root) {
  const setup = "apps/server/src/jones/serverTestStartup/";
  return {
    root,
    serverDir: "apps/server",
    alwaysFresh: [...alwaysFresh],
    // Hash the Vitest configs and their local helpers without scanning unrelated task tooling.
    plainFiles: [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
      "vite.config.ts",
      "tsconfig.base.json",
      "apps/server/tsconfig.json",
      "apps/server/package.json",
      "apps/server/vite.config.ts",
      "scripts/jones/ci/local-vitest-workers.ts",
      "scripts/jones/laptop-test-guard.ts",
      "scripts/lib/cached-tests.ts",
      "scripts/lib/cli-test-files.ts",
      "scripts/lib/public-config.ts",
      "scripts/lib/tagged-source-version.ts",
      "scripts/jones/direct-producers/server-pack-profile.ts",
      "scripts/jones/serverParallelism/buildIdentity.ts",
      "scripts/jones/serverParallelism/seaAssets.ts",
      "scripts/lib/cli-assets.ts",
      "scripts/lib/cli-external-packages.ts",
      "apps/server/src/testUtils/weightedShardSequencer.ts",
      "apps/server/src/testUtils/shardWeights.json",
      "scripts/jones/server-shard-weights/capture.ts",
      "scripts/jones/server-shard-weights/envelope.ts",
      "scripts/lib/sharded-tests.ts",
      "scripts/jones/ci/server-hosted-lanes.mjs",
      "scripts/jones/ci/server-hosted-parallel.vitest.mjs",
      "scripts/jones/ci/server-hosted-pure-leaks.setup.mjs",
    ],
    // The global setup, setup files and the environment they receive run in every test.
    globalRoots: [
      "packages/shared/src/testing/longTempDir.ts",
      "packages/shared/src/testing/providerEnv.ts",
      "packages/shared/src/testing/gitEnv.ts",
      "packages/shared/src/testing/i18n.ts",
      setup + "migrationTemplateStore.globalSetup.ts",
      setup + "compileCache.setup.ts",
      setup + "compileCacheEnv.ts",
      "apps/server/src/testUtils/gitConfig.setup.ts",
      "apps/server/src/testUtils/managedServiceEnv.setup.ts",
      setup + "migrationTemplate.setup.ts",
    ],
    // Computed imports reviewed one by one; any other or edited expression runs fresh. synthesisAudio
    // loads a locked package, WorkflowRuntime a module tests write to scratch, bin its own executable.
    computedImports: {
      "apps/server/src/bin.ts": ["process.execPath"],
      "apps/server/src/speech/synthesisAudio.ts": ["NodeURL.pathToFileURL(entry).href"],
      "apps/server/src/workflows/WorkflowRuntime.ts": ["url"],
    },
    // Changing how digests are built or compared must start a fresh baseline.
    implementationFiles: [
      posix(NodePath.relative(root, selfPath)),
      "scripts/jones/ci/server-result-cases.mjs",
      "scripts/jones/ci/server-result-manifest.mjs",
    ],
  };
}

export function readToolchain(root) {
  const version = (name) => {
    try {
      const manifest = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, "node_modules", name, "package.json"), "utf8"),
      );
      return typeof manifest.version === "string" ? manifest.version : null;
    } catch {
      return null;
    }
  };
  return {
    node: process.version,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Result reuse is only valid on the platform that produced it.
    platform: process.platform,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Result reuse is only valid on the architecture that produced it.
    arch: process.arch,
    vitePlus: version("vite-plus"),
    vitest: version("vitest") ?? version("@voidzero-dev/vite-plus-test"),
  };
}

function packageName(specifier) {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return { name, subpath: "." + specifier.slice(name.length) };
}

const unsupportedTarget = Symbol("unsupported runtime export");
const supportedConditions = new Set(["import", "require", "node", "default", "types"]);

function supportedRuntimeTarget(value) {
  if (typeof value === "string" || value === null) return true;
  if (Array.isArray(value)) return value.every(supportedRuntimeTarget);
  return (
    value &&
    typeof value === "object" &&
    Object.entries(value).every(
      ([key, target]) => supportedConditions.has(key) && supportedRuntimeTarget(target),
    )
  );
}

// undefined means no active condition matched. Unsupported resolution must propagate through
// arrays and nested conditions without falling through to a different file.
function selectRuntimeTarget(value, mode) {
  if (typeof value === "string" || value === null) return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const selected = selectRuntimeTarget(entry, mode);
      if (selected !== undefined) return selected;
    }
    return unsupportedTarget;
  }
  for (const [condition, target] of Object.entries(value)) {
    if (condition !== mode && condition !== "node" && condition !== "default") continue;
    const selected = selectRuntimeTarget(target, mode);
    if (selected !== undefined) return selected;
  }
}

function runtimeTarget(value, mode) {
  const target = supportedRuntimeTarget(value) ? selectRuntimeTarget(value, mode) : undefined;
  return typeof target === "string" && target.includes("%") ? undefined : target;
}

function packageTarget(manifest, subpath, mode) {
  const table = manifest.exports;
  if (table === undefined)
    return subpath === "."
      ? ((mode === "import" ? manifest.module : undefined) ?? manifest.main ?? "./index.js")
      : subpath;
  const keys = Object.keys(table ?? {});
  if (!keys.some((key) => key.startsWith(".")))
    return subpath === "." ? runtimeTarget(table, mode) : undefined;
  if (keys.some((key) => !key.startsWith("."))) return undefined;
  if (Object.hasOwn(table, subpath)) return runtimeTarget(table[subpath], mode);
  const patterns = Object.keys(table)
    .filter((key) => key.includes("*"))
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
  for (const pattern of patterns) {
    const [head, tail] = pattern.split("*");
    if (subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= pattern.length) {
      const filled = subpath.slice(head.length, subpath.length - tail.length);
      const target = runtimeTarget(table[pattern], mode);
      return typeof target === "string" ? target.replaceAll("*", filled) : undefined;
    }
  }
}

// `import(x)` is analyzable when x is a literal, `new URL("./lit", import.meta.url).href`, or a
// name bound exactly once to a literal in the same file. Anything else is computed at run time.
function dynamicTarget(raw, source) {
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  const literal = /^(["'`])([^"'`\\\n$]+)\1$/.exec(text);
  if (literal) return literal[2];
  const url = /^new\s+URL\(\s*(["'`])([^"'`\\\n$]+)\1\s*,\s*import\.meta\.url\s*\)\.href$/.exec(
    text,
  );
  if (url) return /^\.{1,2}\//.test(url[2]) ? url[2] : "./" + url[2];
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const declaration = new RegExp(
      "\\b(?:const|let|var)\\s+" + text.replaceAll("$", "\\$") + "\\s*(?::[^=;]+)?=\\s*([^;\\n]+)",
      "g",
    );
    const bound = [...source.matchAll(declaration)];
    const value =
      bound.length === 1 ? /^(["'])([^"'\\\n$]+)\1\s*;?$/.exec(bound[0][1].trim()) : null;
    if (value) return value[2];
  }
  return undefined;
}

function* syntaxNodes(program) {
  const stack = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    if (!node || typeof node !== "object") continue;
    if (node.type) yield node;
    for (const value of Object.values(node))
      if (value && typeof value === "object") stack.push(value);
  }
}

function literal(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis[0].value.cooked;
}

function moduleMethods(program) {
  const modules = new Set();
  const methods = new Map();
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      !/^(?:node:)?module$/.test(statement.source.value)
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier")
        methods.set(specifier.local.name, specifier.imported.name);
      else modules.add(specifier.local.name);
    }
  }
  return (node) =>
    node?.type === "Identifier"
      ? methods.get(node.name)
      : !node?.computed && modules.has(node?.object?.name)
        ? node.property?.name
        : undefined;
}

function ownModuleUrl(node) {
  return (
    node?.type === "MemberExpression" &&
    node.object?.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.object.property.name === "meta" &&
    (node.computed ? literal(node.property) : node.property.name) === "url"
  );
}

function* requireTargets(program, source) {
  const api = moduleMethods(program);
  const nodes = [...syntaxNodes(program)];
  const isCreateRequire = (node) =>
    node?.type === "CallExpression" &&
    api(node.callee) === "createRequire" &&
    node.arguments.length === 1 &&
    ownModuleUrl(node.arguments[0]);
  const requires = new Set(["require"]);
  for (const node of nodes)
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      isCreateRequire(node.init)
    )
      requires.add(node.id.name);

  const isRequire = (node) =>
    (node?.type === "Identifier" && requires.has(node.name)) || isCreateRequire(node);
  for (const node of nodes) {
    if (node.type !== "CallExpression") continue;
    const callee = node.callee;
    const resolve =
      callee?.type === "MemberExpression" &&
      (callee.computed ? literal(callee.property) : callee.property?.name) === "resolve" &&
      isRequire(callee.object);
    if (isRequire(callee) || resolve) {
      const [first] = node.arguments;
      if (literal(first) !== undefined) yield { target: literal(first) };
      else yield { expression: first ? source.slice(first.start, first.end) : "" };
    }
  }
}

export function createServerInputs(options) {
  const root = NodeFS.realpathSync(options.root);
  const server = NodePath.join(root, options.serverDir ?? "apps/server");
  const gitDir = NodePath.join(root, ".git");
  const gitMetadata = (path) => path === gitDir || path.startsWith(gitDir + NodePath.sep);
  const mcpSupport = NodePath.join(server, "testkit/McpToolkitSupport.ts");
  const alwaysFresh = new Set(options.alwaysFresh ?? []);
  const toolchain = options.toolchain ?? readToolchain(root);
  // A computed import is vetted per file and exact expression, so a new or edited one fails closed.
  const vettedComputedImport = (path, expression) =>
    (options.computedImports?.[path] ?? []).includes(
      expression
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\s+/g, " ")
        .trim(),
    );
  const relativePaths = new Map();
  const relative = (file) => {
    let value = relativePaths.get(file);
    if (value === undefined) {
      value = posix(NodePath.relative(root, file));
      relativePaths.set(file, value);
    }
    return value;
  };
  const inside = (file) => file === root || file.startsWith(root + NodePath.sep);

  const files = new Map();
  const raw = new Map();
  const trees = new Map();
  const packages = new Map();
  let lockedPackages;

  function readFile(file) {
    const stat = NodeFS.lstatSync(file);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > maxFileBytes) throw new Error("larger than " + maxFileBytes + " bytes");
    return NodeFS.readFileSync(file);
  }

  const invalidPath = (error) =>
    error?.code === "ERR_INVALID_ARG_VALUE" || error?.code === "ENAMETOOLONG";
  const canonicalPaths = new Map();
  function canonical(file) {
    if (canonicalPaths.has(file)) return canonicalPaths.get(file);
    let result = null;
    // Most literals name nothing: one stat avoids resolving every component.
    if (NodeFS.statSync(file, { throwIfNoEntry: false })) {
      try {
        const real = NodeFS.realpathSync(file);
        if (inside(real)) result = real;
      } catch (error) {
        if (invalidPath(error)) throw error;
        result = null;
      }
    }
    canonicalPaths.set(file, result);
    return result;
  }

  const cwdPaths = new Map();
  function existsRelativeToCwd(path) {
    if (!cwdPaths.has(path)) {
      const exists = [server, root].some((base) => {
        const candidate = NodePath.resolve(base, path);
        return inside(candidate) && NodeFS.existsSync(candidate) && canonical(candidate) !== null;
      });
      cwdPaths.set(path, exists);
    }
    return cwdPaths.get(path);
  }

  function candidates(base) {
    const list = [base, ...extensions.map((extension) => base + extension)];
    const extension = NodePath.extname(base);
    for (const replacement of sourceFor[extension] ?? [])
      list.push(base.slice(0, -extension.length) + replacement);
    list.push(...extensions.map((item) => NodePath.join(base, "index" + item)));
    return list;
  }

  function resolveFile(base) {
    for (const candidate of candidates(base)) {
      try {
        if (NodeFS.statSync(candidate).isFile()) return canonical(candidate) ?? undefined;
      } catch {
        continue;
      }
    }
    return undefined;
  }

  function packageManifest(dir) {
    if (!packages.has(dir)) {
      try {
        packages.set(
          dir,
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8")),
        );
      } catch {
        packages.set(dir, null);
      }
    }
    return packages.get(dir);
  }

  // What a resolution reads from a workspace manifest: every field except the export entries it
  // does not use, so adding an export for one module does not invalidate the tests of the rest.
  const bindings = new Map();
  function manifestBindings(dir, subpath) {
    const path = relative(NodePath.join(dir, "package.json"));
    const key = path + "#exports:" + subpath;
    if (!bindings.has(key)) {
      const { exports: table, ...fields } = packageManifest(dir);
      // An exact entry wins over every pattern. Anything else can depend on the whole table.
      const exact =
        table &&
        typeof table === "object" &&
        !Array.isArray(table) &&
        Object.hasOwn(table, subpath);
      bindings.set(key, [
        [path + "#fields", sha256(JSON.stringify(fields))],
        [key, sha256(JSON.stringify(exact ? [table[subpath]] : { table }))],
      ]);
    }
    return bindings.get(key);
  }

  function nearestPackage(file) {
    for (let dir = NodePath.dirname(file); inside(dir); dir = NodePath.dirname(dir)) {
      const manifest = packageManifest(dir);
      if (manifest) return { dir, manifest };
      if (dir === root) break;
    }
    return null;
  }

  // Third-party packages are covered by the lockfile and toolchain digests. Workspace
  // packages are repository source, so their entry files join the closure.
  function resolvePackage(specifier, from, mode) {
    const { name, subpath } = packageName(specifier);
    for (let dir = NodePath.dirname(from); ; dir = NodePath.dirname(dir)) {
      const owner = packageManifest(dir);
      const link =
        owner?.name === name && owner.exports ? dir : NodePath.join(dir, "node_modules", name);
      if (NodeFS.existsSync(link)) {
        const real = NodeFS.realpathSync(link);
        const manifest = packageManifest(real);
        if (!manifest) return null;
        if (real.split(NodePath.sep).includes("node_modules")) {
          lockedPackages ??= new Set(
            Array.from(
              NodeFS.readFileSync(NodePath.join(root, "pnpm-lock.yaml"), "utf8").matchAll(
                /^  '?([^\s']+@[^\s':]+)'?:/gm,
              ),
              (match) => match[1],
            ),
          );
          return lockedPackages.has(manifest.name + "@" + manifest.version)
            ? { external: true }
            : null;
        }
        if (!inside(real)) return null;
        const target = packageTarget(manifest, subpath, mode);
        if (
          typeof target !== "string" ||
          (manifest.exports !== undefined && (!target.startsWith("./") || target.includes("%")))
        )
          return null;
        const file = canonical(NodePath.resolve(real, target));
        if (
          !file ||
          !file.startsWith(real + NodePath.sep) ||
          !NodeFS.statSync(file).isFile() ||
          /\.d\.[cm]?ts$/.test(file)
        )
          return null;
        return { files: [file], bindings: manifestBindings(real, subpath) };
      }
      if (dir === root || dir === NodePath.dirname(dir)) return null;
    }
  }

  function resolveImports(specifier, from, mode) {
    const entry = nearestPackage(from);
    const imports = entry?.manifest.imports;
    if (!imports || !Object.hasOwn(imports, specifier)) return null;
    const target = runtimeTarget(imports[specifier], mode);
    if (typeof target !== "string" || target.startsWith("#")) return null;
    const manifest = NodePath.join(entry.dir, "package.json");
    const resolved = resolveSpecifier(target, manifest, mode);
    return resolved
      ? { files: [manifest, ...(resolved.files ?? [])], bindings: resolved.bindings }
      : null;
  }

  function resolveSpecifier(specifier, from, mode) {
    if (NodeModule.isBuiltin(specifier)) return { external: true };
    if (/^\.{1,2}(?:\/|$)/.test(specifier)) {
      const file = resolveFile(NodePath.resolve(NodePath.dirname(from), specifier));
      return file ? { files: [file] } : null;
    }
    if (specifier.startsWith("#")) return resolveImports(specifier, from, mode);
    if (NodePath.isAbsolute(specifier) || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
    return resolvePackage(specifier, from, mode);
  }

  function treeDigest(dir, migrationSources = false) {
    const key = migrationSources ? "migration:" + dir : dir;
    if (trees.has(key)) return trees.get(key);
    const entries = [];
    let count = 0;
    let bytes = 0;
    let problem;
    const walk = (current) => {
      for (const entry of NodeFS.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : 1,
      )) {
        if (problem) return;
        if (entry.name === "node_modules" || entry.name === ".git") {
          problem = "unbounded-tree:" + relative(dir);
          return;
        }
        // Bound traversal even when the source predicate omits an entry.
        if (++count > maxTreeFiles) {
          problem = "tree-too-large:" + relative(dir);
          return;
        }
        const path = NodePath.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!migrationSources) entries.push([relative(path), "directory"]);
          walk(path);
        } else if (entry.isFile()) {
          // Match digestSources only for the pinned setup. An ordinary fixture
          // scan of the very same directory still needs every file.
          if (migrationSources && (!path.endsWith(".ts") || path.endsWith(".test.ts"))) continue;
          // Data in a named directory is hashed, not executed: its imports are not followed.
          const info = rawFile(path);
          bytes += info.size;
          if (info.problem) problem = info.problem;
          entries.push([relative(path), info.hash, info.mode]);
        } else problem = "unbounded-tree:" + relative(dir);
        if (bytes > maxTreeBytes) problem = "tree-too-large:" + relative(dir);
      }
    };
    try {
      walk(dir);
    } catch {
      problem = "unreadable-tree:" + relative(dir);
    }
    const result = { problem, hash: sha256(JSON.stringify(entries)) };
    trees.set(key, result);
    return result;
  }

  function recordTree(info, file, target, migrationSources = false) {
    const tree = treeDigest(target, migrationSources);
    if (tree.problem) info.problem ??= tree.problem + ":from:" + relative(file);
    const name = relative(target);
    info.trees.push([migrationSources ? "migration:" + name : name, tree.hash]);
  }

  function pathInputs(file, source, program, found, info, importedFiles) {
    const dir = NodePath.dirname(file);
    const fileName = relative(file);
    const testCode = isTestCode(fileName);
    // These Effect paths select one of two hashed worker entrypoints. The
    // reviewed `.pipe(Effect.orDie)` only unwraps the conversion error.
    const workerPipeHash = {
      "src/vcs/worktreeRemoval.ts":
        "4582623380efb137e034cd70e3596adaf12db3d55a01e582980cb841a0493962",
      "src/provider/ProviderOrchestrationAdapterInfrastructure.ts":
        "d41fb7f53c3b05ef75368a6de2ed445e9baa1de5b3e9531c7f2010d81a03648c",
    }[posix(NodePath.relative(server, file))];
    const vettedWorkerPipe = info.hash === workerPipeHash;
    const scanApi = /^(?:readdir|opendir|glob|readDirectory)(?:Sync)?$/;
    const fail = (reason) => {
      info.problem ??= reason + ":" + fileName;
    };
    const parents = new Map();
    const scopes = new Map();
    const nodes = [];
    const functionNode = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
    const blockScope =
      /^(?:BlockStatement|CatchClause|ForStatement|ForInStatement|ForOfStatement|SwitchStatement)$/;
    const visit = (node, parent, outer) => {
      if (!node?.type) return;
      const functionScope = functionNode.test(node.type);
      const scope =
        functionScope || blockScope.test(node.type)
          ? { bindings: new Map(), outer, functionScope }
          : outer;
      nodes.push(node);
      parents.set(node, parent);
      scopes.set(node, scope);
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) for (const item of child) visit(item, node, scope);
        else if (child && typeof child === "object") visit(child, node, scope);
      }
    };
    visit(program, undefined, { bindings: new Map(), outer: undefined, functionScope: true });

    const anchors = new Map();
    const binding = (node) => {
      for (let scope = scopes.get(node); scope; scope = scope.outer)
        if (scope.bindings.has(node.name)) return scope.bindings.get(node.name);
      return node.name;
    };
    const bindPattern = (node, scope) => {
      if (!node) return;
      if (node.type === "Identifier") scope.bindings.set(node.name, node);
      else if (node.type === "RestElement") bindPattern(node.argument, scope);
      else if (node.type === "AssignmentPattern") bindPattern(node.left, scope);
      else if (node.type === "ArrayPattern")
        node.elements.forEach((item) => bindPattern(item, scope));
      else if (node.type === "ObjectPattern")
        node.properties.forEach((entry) => bindPattern(entry.value ?? entry.argument, scope));
    };
    for (const node of nodes) {
      const scope = scopes.get(node);
      if (node.type === "VariableDeclarator") {
        let owner = scope;
        if (parents.get(node)?.kind === "var") while (!owner.functionScope) owner = owner.outer;
        bindPattern(node.id, owner);
      }
      if (/^(?:Function|Class)Declaration$/.test(node.type))
        bindPattern(node.id, scopes.get(parents.get(node)));
      if (node.type === "FunctionExpression") bindPattern(node.id, scope);
      if (node.type.startsWith("Import") && node.local) bindPattern(node.local, scope);
      if (node.type === "CatchClause") bindPattern(node.param, scope);
      node.params?.forEach((param) => bindPattern(param, scope));
    }

    const variables = nodes.filter((node) =>
      ["VariableDeclarator", "AssignmentExpression", "AssignmentPattern"].includes(node.type),
    );
    const constantStrings = new Map();
    for (const node of variables) {
      if (node.id?.type === "Identifier" && parents.get(node)?.kind === "const") {
        const value = literal(node.init);
        if (value !== undefined) constantStrings.set(binding(node.id), value);
      }
    }
    const knownString = (node) =>
      node?.type === "Identifier" ? constantStrings.get(binding(node)) : literal(node);
    const property = (node) =>
      node?.computed
        ? knownString(node.property ?? node.key)
        : (node?.property?.name ?? node?.key?.name ?? literal(node?.key));
    const method = (node) => (node?.type === "Identifier" ? node.name : property(node));

    const pathAliases = new Map();
    const filesystemAliases = new Map();
    const scanAliases = new Map();
    const pathNamespaces = new Set();
    const filesystemNamespaces = new Set();
    const imports = new Map();
    const boundScanProperties = new Set();
    const testConfigNamespaces = new Set();
    const mcpImports = new Map();
    const effectPath = new Set();
    const effectFileSystem = new Set();
    const nativeModule = moduleMethods(program);
    for (const statement of program.body) {
      if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.importKind === "type") continue;
        const key = binding(specifier.local);
        const imported = specifier.imported?.name;
        const from = statement.source.value;
        if (importedFiles.get(from)?.includes(mcpSupport)) {
          if (specifier.type === "ImportNamespaceSpecifier") mcpImports.set(key, "namespace");
          else if ((imported ?? literal(specifier.imported)) === "makeMcpTestBaseLayer")
            mcpImports.set(key, "factory");
        }
        if (
          testCode &&
          /^\.{1,2}\//.test(from) &&
          /\/config(?:\.[cm]?[jt]s)?$/.test(from) &&
          specifier.type === "ImportNamespaceSpecifier" &&
          resolveFile(NodePath.resolve(dir, from)) === NodePath.join(server, "src/config.ts")
        )
          testConfigNamespaces.add(key);
        const glob = globPackage.test(from);
        if (importedFiles.has(from)) imports.set(key, importedFiles.get(from));
        if (builtinPath.test(from)) {
          if (imported && imported !== "posix" && imported !== "default")
            pathAliases.set(key, imported);
          else pathNamespaces.add(key);
        }
        if (builtinFilesystem.test(from) || glob) {
          if (imported && imported !== "promises" && imported !== "default")
            filesystemAliases.set(key, imported);
          else filesystemNamespaces.add(key);
        }
        if (from === "effect/Path" || (from === "effect" && imported === "Path"))
          effectPath.add(key);
        if (from === "effect/FileSystem" || (from === "effect" && imported === "FileSystem"))
          effectFileSystem.add(key);
        if (scanApi.test(imported) || (glob && specifier.type === "ImportDefaultSpecifier"))
          scanAliases.set(key, imported ?? "glob");
      }
    }
    const namespace = (node, known) => {
      if (node?.type === "Identifier") return known.has(binding(node));
      if (node?.type === "ParenthesizedExpression" || node?.type === "AwaitExpression")
        return namespace(node.expression ?? node.argument, known);
      const specifier =
        node?.type === "ImportExpression"
          ? literal(node.source)
          : node?.type === "CallExpression" && node.callee.name === "require"
            ? literal(node.arguments[0])
            : undefined;
      if (specifier !== undefined)
        return known === pathNamespaces
          ? builtinPath.test(specifier)
          : builtinFilesystem.test(specifier) || globPackage.test(specifier);
      if (node?.type === "YieldExpression" && node.argument?.type === "MemberExpression") {
        const service = node.argument;
        const receiver = binding(service.object);
        return (
          (known === filesystemNamespaces &&
            method(service) === "FileSystem" &&
            effectFileSystem.has(receiver)) ||
          (known === pathNamespaces && method(service) === "Path" && effectPath.has(receiver))
        );
      }
      if (node?.type === "MemberExpression" && ["posix", "promises"].includes(method(node)))
        return namespace(node.object, known);
      return false;
    };
    let changed;
    function bindNamespace(pattern, known, aliases) {
      if (pattern.type === "Identifier" && !known.has(binding(pattern))) {
        known.add(binding(pattern));
        changed = true;
      }
      if (pattern.type !== "ObjectPattern") return;
      for (const entry of pattern.properties) {
        const name = property(entry);
        if (entry.computed && name === undefined) fail("directory-scan");
        if (name === (known === pathNamespaces ? "posix" : "promises")) {
          bindNamespace(entry.value, known, aliases);
        } else if (name !== undefined && entry.value?.type === "Identifier") {
          const key = binding(entry.value);
          aliases.set(key, name);
          if (scanApi.test(name)) {
            scanAliases.set(key, name);
            boundScanProperties.add(entry);
          }
        }
      }
    }
    do {
      changed = false;
      for (const node of variables) {
        const pattern = node.id ?? node.left;
        const input = node.init ?? node.right;
        if (namespace(input, filesystemNamespaces))
          bindNamespace(pattern, filesystemNamespaces, filesystemAliases);
        if (namespace(input, pathNamespaces)) bindNamespace(pattern, pathNamespaces, pathAliases);
      }
    } while (changed);
    const verifiedMethod = (node, aliases, namespaces) =>
      node?.type === "Identifier"
        ? aliases.get(binding(node))
        : namespace(node?.object, namespaces)
          ? method(node)
          : undefined;
    const pathOperation = (node) => verifiedMethod(node, pathAliases, pathNamespaces);
    const fileOperation = (node) => verifiedMethod(node, filesystemAliases, filesystemNamespaces);
    const realPath = /^(?:realPath|realpath(?:Sync)?)$/;
    const scanName = (callee) =>
      (callee.type === "Identifier" && scanAliases.get(binding(callee))) || method(callee);
    const hasDirectoryScan = nodes.some(
      (node) => node.type === "CallExpression" && scanApi.test(scanName(node.callee)),
    );

    const importMeta = (node) =>
      node?.type === "MetaProperty" && node.meta.name === "import" && node.property.name === "meta";
    const importMetaResolve = (node) =>
      importMeta(node?.object) &&
      /^\s*\.\s*resolve\b/.test(source.slice(node.object.end, node.end));
    const ownModuleSuffixTest = (node) =>
      method(node.callee) === "endsWith" &&
      ownModuleUrl(node.callee.object) &&
      node.arguments.length === 1 &&
      literal(node.arguments[0]) === ".ts";
    const workerPathPipe = (node) =>
      vettedWorkerPipe &&
      method(node.callee) === "pipe" &&
      pathOperation(node.callee.object?.callee) === "fromFileUrl";
    const workingDirectory = (node) =>
      node?.type === "CallExpression" &&
      method(node.callee) === "cwd" &&
      node.callee.object?.name === "process";
    const testConfig = (node) => {
      const receiver =
        node?.type === "MemberExpression" && !node.computed && node.property.name === "ServerConfig"
          ? node.object
          : node;
      return receiver?.type === "Identifier" && testConfigNamespaces.has(binding(receiver));
    };
    // Only a closed set of properties proves the pinned factory will use its default cwd.
    function omitsBaseDir(options) {
      if (options.type === "ParenthesizedExpression") return omitsBaseDir(options.expression);
      if (options.type === "ConditionalExpression")
        return omitsBaseDir(options.consequent) && omitsBaseDir(options.alternate);
      return (
        options.type === "ObjectExpression" &&
        options.properties.every((entry) =>
          entry.type === "SpreadElement"
            ? omitsBaseDir(entry.argument)
            : entry.type === "Property" &&
              !entry.computed &&
              !["baseDir", "__proto__"].includes(property(entry)),
        )
      );
    }
    // Aliases, opaque spreads, escaped namespaces and even explicit scratch
    // overrides must run fresh. The caller might supply a checkout directory.
    function safeMcpUse(node, parent, kind) {
      if (
        parent.type === "ImportSpecifier" ||
        parent.type === "ImportNamespaceSpecifier" ||
        parent.type === "TSQualifiedName"
      )
        return true;
      let callee = node;
      if (kind === "namespace") {
        if (parent.type !== "MemberExpression" || parent.object !== node || parent.computed)
          return false;
        if (parent.property.name !== "makeMcpTestBaseLayer") return true;
        callee = parent;
      }
      const call = parents.get(callee);
      if (call?.type !== "CallExpression" || call.callee !== callee) return false;
      if (!call.arguments.length) return true;
      return call.arguments.length === 1 && omitsBaseDir(call.arguments[0]);
    }
    const pathMethod =
      /^(?:join|resolve|dirname|relative|basename|extname|normalize|isAbsolute|parse|fileURLToPath|pathToFileURL|fromFileUrl|toFileUrl)$/;
    const wrappers =
      /^(?:AwaitExpression|YieldExpression|ChainExpression|ParenthesizedExpression|TSAsExpression|TSSatisfiesExpression|TSNonNullExpression|TSTypeAssertion)$/;

    // A prefix asks config.ts to allocate its own directory. A local override
    // of that allocator can redirect even a prefix into the checkout.
    const overridesTempDirectory =
      testCode &&
      nodes.some(
        (node) => node.type === "Property" && property(node) === "makeTempDirectoryScoped",
      );
    function prefixOptions(node) {
      if (node?.type !== "ObjectExpression" || node.properties.length !== 1) return false;
      const [entry] = node.properties;
      return (
        entry.type === "Property" &&
        !entry.computed &&
        entry.kind === "init" &&
        property(entry) === "prefix"
      );
    }

    // These callers allocate their explicit bases under NodeServices.layer.
    // A FileSystem service in any other caller could return a checkout directory.
    const vettedScratchBase =
      {
        "src/desktopUpdate/DesktopAppUpdate.test.ts":
          "64b145be6fa21e971d7c560f8c67ca6037e37710517fd199592f706f62dfe5f4",
        "src/environmentTheme.test.ts":
          "12825401d0868dec406f4888a22146dd180656fdf30a4c473b9999774add8d3b",
        "src/jones/orchestration/DelegatedNoticeDisposition.integration.test.ts":
          "4704c97bcf6e3466835cb4df10b1e6368b9feb3ca36eb072629b776433727b24",
        "src/jones/settings/AgentSettingsService.test.ts":
          "86bfd6718bcf2d3f9576382cf3ac29ef30125b56e29cf32aed4a56753a9c3d76",
        "src/jones/startRefusal/integration.testkit.ts":
          "bf3cc16c73ac8ecdcc6c05ba574de75fa081d98a847c64479f625602b9022c31",
        "src/jones/updates/desktopInstall.test.ts": desktopInstallHash,
        "src/jones/updates/launcherHandoff.test.ts":
          "3a6c6d05d61398b3feee0b9534b76516afeadb2345efef315caebe1f9ee949ce",
      }[posix(NodePath.relative(server, file))] === info.hash;

    function pathChildren(node) {
      if (wrappers.test(node.type)) return [node.argument ?? node.expression];
      switch (node.type) {
        case "TemplateLiteral":
          return node.expressions;
        case "BinaryExpression":
        case "LogicalExpression":
          return [node.left, node.right];
        case "ConditionalExpression":
          return [node.consequent, node.alternate];
        case "ArrayExpression":
          return node.elements;
        case "ObjectExpression":
          return node.properties;
        case "Property":
        case "SpreadElement":
          return [node.value ?? node.argument];
        default:
          return [];
      }
    }

    // undefined is a runtime value, null is an unresolved checkout-derived value.
    function anchor(node, includeRuntimeCwd = true) {
      if (!node) return undefined;
      if (importMeta(node)) return null;
      if (node.type === "Identifier") {
        if (node.name === "__dirname") return dir;
        if (node.name === "__filename") return file;
        return anchors.get(binding(node));
      }
      if (wrappers.test(node.type))
        return anchor(node.argument ?? node.expression, includeRuntimeCwd);
      if (node.type === "MemberExpression") {
        const key = property(node);
        if (importMeta(node.object)) {
          if (key === "dirname") return dir;
          if (key === "filename") return file;
          if (key === "url") return NodeURL.pathToFileURL(file);
          if (key === "main") return undefined;
        }
        if (
          key === "GITHUB_WORKSPACE" &&
          node.object?.type === "MemberExpression" &&
          property(node.object) === "env" &&
          node.object.object?.name === "process"
        )
          return null;
        const base = anchor(node.object, includeRuntimeCwd);
        if (base instanceof URL && key === "href") return base;
        return base === undefined ? undefined : null;
      }
      if (node.type === "NewExpression" && method(node.callee) === "URL") {
        const [first, second] = node.arguments;
        const base = anchor(second, includeRuntimeCwd);
        if (base === undefined) return second ? undefined : anchor(first, includeRuntimeCwd);
        const target = literal(first);
        return base instanceof URL && target !== undefined
          ? (URL.parse(target, base) ?? null)
          : null;
      }
      if (node.type === "CallExpression") {
        const name = pathOperation(node.callee);
        if (workingDirectory(node)) return includeRuntimeCwd ? server : undefined;
        if (importMetaResolve(node.callee) || ownModuleSuffixTest(node) || workerPathPipe(node))
          return undefined;
        if (realPath.test(fileOperation(node.callee))) {
          const base = anchor(node.arguments[0], includeRuntimeCwd);
          return typeof base === "string" ? (canonical(base) ?? null) : base;
        }
        if (!pathMethod.test(name))
          return anchor(node.callee.object, includeRuntimeCwd) === undefined ? undefined : null;
        const [first, ...rest] = node.arguments;
        const base = anchor(first, includeRuntimeCwd);
        if (base === undefined)
          return rest.some((arg) => anchor(arg, includeRuntimeCwd) !== undefined)
            ? null
            : undefined;
        if (name === "fileURLToPath" || name === "fromFileUrl") {
          if (!(base instanceof URL) || base.protocol !== "file:") return null;
          try {
            return NodeURL.fileURLToPath(base);
          } catch {
            return null;
          }
        }
        if (typeof base !== "string") return null;
        if (name === "pathToFileURL" || name === "toFileUrl") return NodeURL.pathToFileURL(base);
        if (name === "dirname" || name === "normalize") return NodePath[name](base);
        if (name === "join" || name === "resolve") {
          const segments = rest.map(literal);
          return segments.some((segment) => segment === undefined)
            ? null
            : NodePath[name](base, ...segments);
        }
        return null;
      }
      return pathChildren(node).some((child) => anchor(child, includeRuntimeCwd) !== undefined)
        ? null
        : undefined;
    }

    const relativeBindings = new Set();
    const relativePath = (path) => typeof path === "string" && !NodePath.isAbsolute(path);
    function implicitCheckout(node) {
      if (!node) return false;
      if (node.type === "Identifier" && relativeBindings.has(binding(node))) return true;
      if (workingDirectory(node)) return true;
      if (node.type === "CallExpression") {
        const name = pathOperation(node.callee);
        const first = node.arguments[0];
        if (name === "resolve" || name === "join")
          return !first || relativePath(knownString(first)) || implicitCheckout(first);
        return implicitCheckout(node.callee.object);
      }
      if (node.type === "MemberExpression") return implicitCheckout(node.object);
      const path = knownString(node);
      if (testCode && path && relativePath(path) && existsRelativeToCwd(path)) return true;
      return pathChildren(node).some(implicitCheckout);
    }

    function importTargets(node) {
      if (node?.type === "Identifier") return imports.get(binding(node));
      if (node?.type === "MemberExpression") return importTargets(node.object);
      return undefined;
    }

    // Follow local aliases even if a closure is written before its declarations.
    // A mutable or destructured checkout path stays tainted with an unknown value.
    do {
      changed = false;
      for (const node of variables) {
        const id = node.id ?? node.left;
        if (id.type !== "Identifier") continue;
        const key = binding(id);
        const initializer = node.init ?? node.right;
        const targets = importTargets(initializer);
        if (targets && !imports.has(key) && parents.get(node)?.kind === "const") {
          imports.set(key, targets);
          changed = true;
        }
        if (
          (imports.size || hasDirectoryScan) &&
          !relativeBindings.has(key) &&
          implicitCheckout(initializer)
        ) {
          relativeBindings.add(key);
          changed = true;
        }
        const value = anchor(
          initializer,
          testCode || hasDirectoryScan || workingDirectory(initializer),
        );
        if (value === undefined) continue;
        if (!anchors.has(key)) {
          anchors.set(key, parents.get(node)?.kind === "const" ? value : null);
          changed = true;
        } else if (node.type === "AssignmentExpression" && anchors.get(key) !== null) {
          anchors.set(key, null);
          changed = true;
        }
      }
    } while (changed);

    function track(value, { navigation = false, scan = false } = {}) {
      let path = value;
      if (value instanceof URL) {
        try {
          path = NodeURL.fileURLToPath(value);
        } catch {
          fail("outside-path");
          return;
        }
      }
      if (path === null) return fail("dynamic-path");
      if (!inside(path)) return fail("outside-path");
      if (gitMetadata(path)) return fail("git-metadata");
      const prefix = path.endsWith(NodePath.sep) ? path : path + NodePath.sep;
      if (navigation && (path === dir || dir.startsWith(prefix))) return;
      const target = canonical(path);
      if (target) {
        if (gitMetadata(target)) return fail("git-metadata");
        if (scan && !NodeFS.statSync(target).isDirectory()) return fail("directory-scan");
        found.add(target);
      } else if (!NodeFS.existsSync(path) && !scan) info.trees.push([relative(path), "absent"]);
      else fail(scan ? "directory-scan" : "invalid-path");
    }

    if (vettedWorkerPipe)
      for (const path of ["../bin.ts", "./bin.mjs"]) track(NodePath.resolve(dir, path));

    // Global setup uses this exact caller/walker pair to scan the two migration input trees.
    const migrationSetup = "src/jones/serverTestStartup/migrationTemplateStore.globalSetup.ts";
    const migrationStore = "src/jones/persistence/migrationTemplateStore.ts";
    const vettedMigrationScan = () =>
      rawFile(NodePath.join(server, migrationStore)).hash ===
        "001adfdcaebacad90eafe78bf82c7151f94766c96fcb1fc13753569c0d9c6291" &&
      rawFile(NodePath.join(server, migrationSetup)).hash ===
        "08a3c4919e9aef1a83f21489d87c256a9c1d239f79b4d0c370c773b3d3c83caa";
    function checkLiteralPath(text) {
      if (text === undefined) return;
      const target = NodePath.resolve(server, text);
      if (gitMetadata(target) || (inside(target) && gitMetadata(canonical(target) ?? target)))
        fail("git-metadata");
    }
    const pathIo =
      /^(?:access|exists|stat|lstat|real[Pp]ath|readFile|readFileString|writeFile|writeFileString|copyFile|rename|open|createReadStream|createWriteStream|readlink|mkdir|rm|remove|unlink|chmod)(?:Sync)?$/;

    // Resource monitor probes four bounded roots. Its OS/arch-dependent paths stay
    // covered only for the reviewed implementation, including absent directories.
    const monitorRoots = [
      "../../../../native/resource-monitor",
      "../../../native/resource-monitor",
      "resource-monitor",
      "../resource-monitor",
    ];
    const vettedMonitor =
      fileName ===
        relative(NodePath.join(server, "src/resourceTelemetry/ResourceMonitorBinary.ts")) &&
      info.hash === "7fd6caf12425af42ff0a868c6f6faa607c2c433284a1ee7621e15dcd3ddc9d71";
    if (vettedMonitor) for (const path of monitorRoots) track(NodePath.resolve(dir, path));

    // The static-client resolver returns one of the two fixed build locations.
    const vettedStaticClient =
      fileName === relative(NodePath.join(server, "src/config.ts")) &&
      info.hash === "1c003f0999a842f28db2bebef5ac173496d485614d117bff52770ba3a538c631";

    // The replay agent selects one of ten reviewed transcripts by scenario ID.
    // Pi loads this extension from a generated copy and compares its own launch folder with an
    // edit's path there. Server tests only read the source as text, which is hashed as an input.
    const vettedPiExtension =
      relative(file) === "packages/provider-pi/src/server/mcpExtension.ts" &&
      info.hash === "c34c8518833cda865c4b44d9936ad8afc1ec9200bc59f79841964da85706c77f";
    const vettedReplayAgent =
      fileName === relative(NodePath.join(server, "scripts/dev-replay-agent.ts")) &&
      info.hash === "2d44e58dbda9d9cdca1e50e9b6f8d147d8584b74ff16f74a83e27331e1ee2593";
    if (vettedReplayAgent) {
      // This constant is a prefix for the four named fixture scenarios, never a directory scan.
      found.delete(canonical(NodePath.join(server, "testkit/fixtures")));
      for (const name of [
        "showcase",
        "command_output",
        "bench_heavy",
        "bench_stream",
        "v2_subagents",
        "v2_background_shell",
      ])
        track(NodePath.join(dir, "dev-replay", name + "_transcript.ndjson"));
      for (const name of [
        "todo_list",
        "tool_call_read_only_on_request",
        "acp_elicitation",
        "multi_turn",
      ])
        track(NodePath.join(server, "testkit/fixtures", name, "registry_transcript.ndjson"));
    }

    // These workers use their own URL to resolve locked packages or entrypoints.
    // Track the source, bundled and single-executable paths the reviewed calls select.
    const vettedWorkers = {
      "src/speech/native.ts": [
        "9f852934e9f97a23d35a9406658760e6fcc0e16c344bd5dbe1967b982d1c2869",
        ["run", "stringify"],
      ],
      "src/speech/localSynthesisWorker.ts": [
        "23ad665e0719536154000ffe0fed8529d6def3bed7082d29d174c75d7c08eb62",
        ["run", "stringify"],
      ],
      "src/provider/DocumentText.ts": [
        "c28288e80d15edf023c086e13460d7e804f843aa79fbfe0e08af279baec75fa4",
        ["execFile"],
        ["../bin.ts", "./bin.mjs"],
      ],
      "src/peer/PeerNameLookup.ts": [
        "6a9b3b7d1a1cfff7fb458d0458b9cccafc9a65d81ebaa4639a216095700e7ec0",
        ["spawn"],
        ["../bin.ts", "./bin.mjs"],
      ],
      "src/process/windowsShellOpen.ts": [
        "04964624d67d216a363080fe726c20e13abee9980f23bcc305442586c64359c7",
        ["makeWindowsFolderOpener"],
        ["../bin.ts", "./bin.mjs"],
      ],
      "src/jones/provider/claudeHistoryWorkerLaunch.ts": [
        "9421bfb71e3a7356a19b0b411bd9bcd3c3b5a053ad03cf9b64e1adf89449d1af",
        ["make"],
        [
          "../../claude-history-worker.ts",
          "./claude-history-worker.mjs",
          "../../cli/claudeHistory.ts",
        ],
      ],
      "src/provider/ProviderInstanceRegistryHydration.ts": [
        "9030470c3129253d9552de1b24df9f477726ac1f5667d84fa444bf21e3feedc8",
        ["updateProviderInstance"],
        ["../../scripts/dev-replay-agent.ts"],
      ],
    };
    const worker = vettedWorkers[posix(NodePath.relative(server, file))];
    const vettedWorker = worker?.[0] === info.hash;
    if (vettedWorker && worker[2]) for (const path of worker[2]) track(NodePath.resolve(dir, path));

    const sourceText = (node) => source.slice(node.start, node.end);
    const stringGuard = (node) => {
      const parent = parents.get(node);
      if (parent?.type === "UnaryExpression" && parent.operator === "typeof") return true;
      // A glob pattern may be returned as tool metadata under a string type guard.
      const object = parent?.type === "Property" && parents.get(parent);
      const conditional = object?.type === "ObjectExpression" && parents.get(object);
      const test =
        conditional?.type === "ConditionalExpression" &&
        conditional.consequent === object &&
        conditional.test;
      return (
        test?.type === "BinaryExpression" &&
        test.operator === "===" &&
        test.left.type === "UnaryExpression" &&
        test.left.operator === "typeof" &&
        literal(test.right) === "string" &&
        sourceText(test.left.argument) === sourceText(node)
      );
    };

    for (const node of nodes) {
      const parent = parents.get(node);
      if (mcpImports.size && node.type === "Identifier") {
        const kind = mcpImports.get(binding(node));
        if (kind && !safeMcpUse(node, parent, kind)) fail("unverified-mcp-base");
      }
      if (
        builtinFilesystem.test(node.source?.value) &&
        (node.type === "ExportAllDeclaration" ||
          (node.type === "ExportNamedDeclaration" &&
            node.specifiers.some((item) => scanApi.test(item.local?.name ?? literal(item.local)))))
      )
        fail("directory-scan");
      if (
        node.type === "Property" &&
        parent?.type === "ObjectPattern" &&
        scanApi.test(property(node)) &&
        !boundScanProperties.has(node)
      ) {
        const source = parents.get(parent)?.init;
        // Plain data objects also use a `glob` field. Calls still match the scan API.
        if (
          property(node) !== "glob" ||
          !node.shorthand ||
          namespace(source, filesystemNamespaces) ||
          method(source) === "promises"
        )
          fail("directory-scan");
      }
      if (
        node.type === "MemberExpression" ||
        (node.type === "Identifier" && scanAliases.has(binding(node)))
      ) {
        const scan =
          scanApi.test(method(node)) ||
          (node.type === "Identifier" && scanAliases.has(binding(node)));
        const computedScan =
          node.computed &&
          property(node) === undefined &&
          (namespace(node.object, filesystemNamespaces) || namespace(node.object, pathNamespaces));
        const directCall = parent?.type === "CallExpression" && parent.callee === node;
        const bindingDeclaration =
          parent?.type === "ImportSpecifier" || boundScanProperties.has(parent);
        if (computedScan || (scan && !directCall && !bindingDeclaration && !stringGuard(node)))
          fail("directory-scan");
      }
      const escapingValue =
        node.type === "ReturnStatement" || node.type === "ArrowFunctionExpression"
          ? (node.argument ?? node.body)
          : node.type === "PropertyDefinition"
            ? node.value
            : node.type === "ExportSpecifier"
              ? node.local
              : node.type === "ExportDefaultDeclaration"
                ? node.declaration
                : node.type === "VariableDeclarator" &&
                    (node.id.type !== "Identifier" ||
                      parents.get(parent)?.type === "ExportNamedDeclaration")
                  ? node.init
                  : node.type === "AssignmentExpression" && node.left.type !== "Identifier"
                    ? node.right
                    : node.type === "ForOfStatement"
                      ? node.right
                      : undefined;
      const vettedEscape =
        (vettedMonitor && ["ForOfStatement", "ReturnStatement"].includes(node.type)) ||
        (vettedPiExtension && node.type === "ReturnStatement") ||
        (vettedStaticClient &&
          node.type === "ReturnStatement" &&
          ["bundledClient", "monorepoClient"].includes(escapingValue?.name));
      if (
        anchor(escapingValue, testCode && escapingValue?.type !== "ObjectExpression") !==
          undefined &&
        !vettedEscape
      )
        info.problem ??=
          "anchored-path-escape:" + fileName + ":" + source.slice(0, node.start).split("\n").length;
      if (node.type !== "CallExpression" && node.type !== "NewExpression") continue;
      const name = scanName(node.callee);
      const pathMethodName = pathOperation(node.callee);
      const fileMethodName = fileOperation(node.callee);
      const first = node.arguments[0];
      const value = anchor(first);
      if (name === "chdir" && node.callee.object?.name === "process")
        fail("dynamic-working-directory");
      if (importMetaResolve(node.callee) || ownModuleSuffixTest(node) || workerPathPipe(node))
        continue;
      if (nativeModule(node.callee) === "createRequire" && ownModuleUrl(first)) continue;
      if (
        nativeModule(node.callee) === "findPackageJSON" &&
        ownModuleUrl(node.arguments[1]) &&
        literal(first) !== undefined &&
        resolvePackage(literal(first), file, "import")?.external
      )
        continue;
      if (scanApi.test(name)) {
        // This fault diagnostic enumerates Git metadata generated by the reviewed
        // fixture factory inside its own fresh mkdtemp root. No checkout entries
        // can reach it. The factory, caller inputs, and Git environment are hashed.
        const privateReplayScan =
          fileName === "packages/provider-testing/src/replayWorkspace.ts" &&
          info.hash === "831f397f86e5d1105c449e2f6eb1f8802e10b39d0618d501728049a7da055574" &&
          fileMethodName === "readDirectory" &&
          first?.name === "admin";
        if (
          (testCode && !privateReplayScan) ||
          /^glob/.test(name ?? "") ||
          !first ||
          first.type === "SpreadElement"
        ) {
          fail("directory-scan");
        } else if (value !== undefined) track(value, { scan: true });
        else {
          const path = knownString(first);
          // Relative literals are implicit cwd lookups, even in production modules.
          if (path !== undefined && (!NodePath.isAbsolute(path) || inside(path)))
            track(NodePath.resolve(server, path), { scan: true });
          else if (implicitCheckout(first)) fail("dynamic-path");
          else if (path === undefined) info.unpinnedScan = true;
        }
        continue;
      }
      if (pathMethod.test(pathMethodName) || (node.type === "NewExpression" && name === "URL")) {
        if (pathMethodName === "join" || pathMethodName === "resolve") {
          const parts = node.arguments.map(knownString);
          if (!parts.includes(undefined))
            checkLiteralPath(
              pathMethodName === "join"
                ? NodePath.join(...parts)
                : NodePath.resolve(server, ...parts),
            );
          else if (parts.includes(".git") && implicitCheckout(node)) fail("git-metadata");
        }
        const composed = anchor(node);
        if (composed === null && /^(?:join|resolve)$/.test(pathMethodName) && !vettedMonitor)
          fail("dynamic-path");
        if (composed !== undefined && composed !== null) track(composed, { navigation: true });
        continue;
      }
      if (
        fileName === relative(NodePath.join(server, migrationSetup)) &&
        name === "digestSources" &&
        vettedMigrationScan()
      ) {
        for (const path of ["src/persistence", "src/jones/persistence"])
          recordTree(info, file, NodePath.join(server, path), true);
        continue;
      }
      // On the Node versions used in CI, isEntrypoint compares import.meta.main.
      // Bind both files so changes to this entrypoint cannot silently widen the exception.
      if (
        name === "isEntrypoint" &&
        fileName === relative(NodePath.join(server, "src/bin.ts")) &&
        info.hash === "cde3d1eeb5c06180f65c5fb48b54decbb896133a8b0c88f06cf35044f712051f" &&
        rawFile(NodePath.join(server, "src/entrypoint.ts")).hash ===
          "badd0b2da2986b17668675a7473a126984ef03613e24c59172ecde8c1f664a46"
      )
        continue;

      const vettedCliCwd =
        name === "expandHomePath" &&
        fileName === relative(NodePath.join(server, "src/cli/config.ts")) &&
        info.hash === "9216fb16923ee1387a705737183186ec17565c06c778f904c762c7aed027fe7b" &&
        rawFile(NodePath.join(server, "src/os-jank.ts")).hash ===
          "aa593f216d61f7073a936a6eeaec934e6d450fe78cfdd7c5185ae2e2d7252143";
      const vettedCleanupLoader =
        name === "loadCleanupTagger" &&
        fileName === relative(NodePath.join(server, "src/speech/cleanup/CleanupTagger.ts")) &&
        info.hash === "7dcb0ba263178ff33395456121bb6d6d07c66411dd3a48164328800699450a04" &&
        rawFile(NodePath.join(dir, "runtime.ts")).hash ===
          "94759ec16c5e1e2c75dfffa29ea7a4a4dd1e2e296f03f09a76f1e342470061dd";
      // The ACP terminal's default cwd goes to the child process. The executable
      // resolver scans PATH independently of that option.
      const vettedTerminalCwd =
        name === "makeAcpClientTerminals" &&
        fileName === "packages/provider-acp/src/server/adapter.ts" &&
        info.hash === "e6db189bd05630193d9cb5bb177cf7b51aaec1903749606f64dc83fff4e6a74f" &&
        rawFile(NodePath.join(dir, "clientTerminals.ts")).hash ===
          "00ca0f494721f441af774979def5ec3ece7f48a00d86b8c5db637bf8c975cf37";
      // The standalone pairing client builds a descriptor with automatic
      // project discovery disabled. `make` only constructs the config value.
      const vettedPairCwd =
        name === "make" &&
        fileName === relative(NodePath.join(server, "src/cli/pair.ts")) &&
        info.hash === "b37f1eebf497422bef547304aaa91eee240a658bbc707ee07d4af27bb4e642f7" &&
        rawFile(NodePath.join(server, "src/config.ts")).hash ===
          "1c003f0999a842f28db2bebef5ac173496d485614d117bff52770ba3a538c631";
      // The verified test config uses this ambient cwd only as a setting.
      const vettedTestConfig =
        testCode &&
        name === "layerTest" &&
        node.arguments.length === 2 &&
        testConfig(node.callee.object) &&
        ((workingDirectory(first) &&
          first.arguments.length === 0 &&
          binding(first.callee.object) === "process") ||
          (file === mcpSupport &&
            info.hash === "db9b46aa14960b174f5e6e9469ec790f5d871bde59577883647c99d311bfdd7f" &&
            sourceText(first) === "options?.baseDir ?? process.cwd()")) &&
        anchor(node.arguments[1]) === undefined &&
        ((!overridesTempDirectory && prefixOptions(node.arguments[1])) ||
          (vettedScratchBase && node.arguments[1].type === "Identifier")) &&
        rawFile(NodePath.join(server, "src/config.ts")).hash ===
          "1c003f0999a842f28db2bebef5ac173496d485614d117bff52770ba3a538c631";
      if (
        vettedPiExtension ||
        vettedCliCwd ||
        vettedCleanupLoader ||
        vettedTerminalCwd ||
        vettedPairCwd ||
        vettedTestConfig ||
        (vettedMonitor &&
          [
            "flatMap",
            "ResourceMonitorBinaryNotExecutable",
            "ResourceMonitorBinaryNotFound",
          ].includes(name))
      )
        continue;

      if (pathIo.test(fileMethodName)) {
        if (vettedReplayAgent && fileMethodName === "readFileSync") continue;
        const paths = /^(?:copyFile|rename)/.test(fileMethodName)
          ? node.arguments.slice(0, 2)
          : [first];
        for (const path of paths) {
          const input = anchor(path);
          if (input !== undefined) track(input, { navigation: realPath.test(fileMethodName) });
          checkLiteralPath(knownString(path));
        }
        // An ambient cwd in a production runtime descriptor is not a module-relative
        // path. An explicit cwd lookup in I/O, path construction, tests or a local
        // path binding is still checked above or tracked as an anchor.
      } else if (
        (anchor(node.callee.object, testCode || hasDirectoryScan) !== undefined ||
          node.arguments.some((arg) => anchor(arg, testCode || hasDirectoryScan) !== undefined)) &&
        !(vettedWorker && worker[1].includes(name))
      ) {
        // The callee could enumerate siblings, traverse upward or pass the path on.
        info.problem ??=
          "anchored-path-escape:" + fileName + ":" + source.slice(0, node.start).split("\n").length;
      }

      const imported = importTargets(node.callee);
      if (!imported) continue;
      const codexProvider = NodePath.join(server, "src/provider/CodexProvider.ts");
      // The verified app-server launcher uses `cwd` only as a child-process option.
      // Check all other inputs and any explicit path supplied to that option.
      const vettedCodexCwd =
        !testCode &&
        name === "withCodexAppServerClient" &&
        imported.includes(codexProvider) &&
        rawFile(codexProvider).hash ===
          "fac95231b9da8f13759433abf68ffae78922321448f6602721b99a83f59cda74";
      const checkoutArgument = (arg) =>
        vettedCodexCwd && arg.type === "ObjectExpression"
          ? arg.properties.some(
              (entry) =>
                !(property(entry) === "cwd" && workingDirectory(entry.value)) &&
                implicitCheckout(entry),
            )
          : implicitCheckout(arg);
      if (node.arguments.some(checkoutArgument)) {
        info.checkoutCalls ??= new Map();
        for (const dependency of imported)
          if (!info.checkoutCalls.has(dependency))
            info.checkoutCalls.set(dependency, source.slice(0, node.start).split("\n").length);
      }
    }
  }

  // Path-like string literals that name an existing file or directory.
  function literalInputs(file, source, typeOffsets, info, program) {
    const found = new Set();
    const dir = NodePath.dirname(file);
    const serverPath = posix(NodePath.relative(server, file));
    // Only these exact files use the Git metadata names below for temporary
    // repositories or synthetic checkout records. Any edit needs a new review.
    const gitFixture =
      {
        "src/git/GitManager.test.ts":
          "e8f8ad8ddf58f95be015d88bca675384dca655023c9d411e0cccdcdca9a2260b",
        "src/jones/ordinaryCheckout/CheckoutCommit.testkit.ts":
          "90403572c766e243cb65f3d6ff48f9eff47b8ad0972d153dfee2773750b0531b",
        "src/jones/ordinaryCheckout/LaunchPreparation.testkit.ts":
          "102a55868e490564a345ba1cc92026cbe5a35d4f59d1218eaf129e2853245f31",
        "src/mcp/toolkits/project/handlers.test.ts":
          "f1445cb8dc477fabac26ff2359c1f6aa78b83d4008e57ac09208614f9124bc6c",
        "src/workspace/WorkspaceEntries.test.ts":
          "1c62d638757b56121d0bcfddcaa2e57d9791b712ddf8cb2359f0290e459cb5b7",
        "src/workspace/WorkspaceSearchIndex.test.ts":
          "4f444efb720fac0dbc07be20371975fc639035fd8300da90bdc25a577b62c2de",
      }[serverPath] === info.hash;
    // Look at decoded literal segments independently of how a reader combines
    // them. Comments and synthetic absolute paths outside the checkout are not
    // checkout metadata. A leading slash may continue a path from another segment.
    if (!gitFixture && /\.git|\\[ux]/.test(source)) {
      for (const node of syntaxNodes(program)) {
        const text = node.type === "TemplateElement" ? node.value.cooked : literal(node);
        if (!text?.includes(".git") || text === ".git") continue;
        if (
          text.startsWith("/.git/") ||
          [root, server, dir].some((base) => gitMetadata(NodePath.resolve(base, text)))
        ) {
          info.problem ??= "git-metadata:" + relative(file);
          return found;
        }
      }
    }
    // A literal that climbs to an ancestor only navigates; the files below it are named separately.
    const navigates = (target) => dir === target || dir.startsWith(target + NodePath.sep);
    const relativeLiteral = /(["'`])(\.{1,2}\/[^"'`\\\n$]*)\1/g;
    for (const match of source.matchAll(relativeLiteral)) {
      if (typeOffsets.has(match.index)) continue;
      const text = match[2];
      const target = canonical(NodePath.resolve(dir, text));
      if (target && !navigates(target)) found.add(target);
    }
    if (pathAnchor.test(source)) {
      // createRequire(import.meta.url) for Electron's original-fs and the test's
      // config cwd are unrelated to these receipt identifiers. Any edit restores
      // full literal scanning. Explicit anchored reads are always checked separately.
      const workflowIdentifiers =
        {
          "src/jones/cloud/qualifiedRuntime.ts":
            "9800658cd83d4ea135a524d99acdc5e77e4d84ad457b831095c66842862c6a9e",
          "src/jones/updates/desktopInstall.test.ts": desktopInstallHash,
        }[serverPath] === info.hash;
      const plain = /(["'`])([\w@+.-]+(?:\/[\w@+.-]+)*)\1/g;
      for (const match of source.matchAll(plain)) {
        if (typeOffsets.has(match.index)) continue;
        const text = match[2];
        if (gitFixture && text.startsWith(".git/")) continue;
        if (
          workflowIdentifiers &&
          /^\.github\/workflows\/artifact-(?:desktop-mac|cli-linux|cli-mac)\.yml$/.test(text)
        )
          continue;
        if (text.length > 200 || (!text.includes("/") && !/\.\w{1,8}$/.test(text))) continue;
        for (const base of [dir, root]) {
          if (base === root && !text.includes("/")) continue;
          const target = canonical(NodePath.resolve(base, text));
          if (target && !navigates(target)) found.add(target);
        }
      }
    }
    return found;
  }

  function rawFile(file) {
    if (!raw.has(file)) {
      try {
        const bytes = readFile(file);
        raw.set(file, {
          hash: sha256(bytes),
          size: bytes.length,
          mode: NodeFS.lstatSync(file).mode & 0o111,
        });
      } catch (error) {
        raw.set(file, {
          hash: "",
          size: 0,
          problem: "unreadable:" + relative(file) + ":" + error.message,
        });
      }
    }
    return raw.get(file);
  }

  function scan(file) {
    const known = files.get(file);
    if (known) return known;
    const info = { hash: "", size: 0, deps: [], trees: [], problem: undefined };
    files.set(file, info);
    try {
      return scanFile(file, info);
    } catch (error) {
      // Cache the failure with this file. A partially scanned module must never
      // become reusable on the next traversal through a different importer.
      if (!invalidPath(error)) throw error;
      info.problem = "invalid-path:" + relative(file);
      return info;
    }
  }

  function scanFile(file, info) {
    let bytes;
    try {
      bytes = readFile(file);
    } catch (error) {
      info.problem = "unreadable:" + relative(file) + ":" + error.message;
      return info;
    }
    info.size = bytes.length;
    info.hash = sha256(bytes);
    if (!moduleFile.test(file)) return info;
    const source = bytes.toString("utf8");
    let parsed;
    try {
      parsed = parseSync(file, source);
      if (parsed.errors.length > 0) {
        info.problem = "parse-error:" + relative(file);
        return info;
      }
    } catch {
      info.problem = "parse-error:" + relative(file);
      return info;
    }
    const { module } = parsed;
    const specifiers = [];
    const typeOffsets = new Set();
    for (const item of parsed.program.body) {
      if (
        item.type !== "ImportDeclaration" &&
        item.type !== "ExportNamedDeclaration" &&
        item.type !== "ExportAllDeclaration"
      )
        continue;
      if (!item.source) continue;
      // Verbatim module syntax preserves empty imports and exports left by inline type modifiers.
      const typeOnly =
        (item.type === "ImportDeclaration" ? item.importKind : item.exportKind) === "type";
      if (typeOnly) typeOffsets.add(item.source.start);
      specifiers.push([item.source.value, typeOnly, "import", item.type]);
    }
    for (const item of module.dynamicImports) {
      const expression = source.slice(item.moduleRequest.start, item.moduleRequest.end);
      const target = dynamicTarget(expression, source);
      if (target) specifiers.push([target, false]);
      else if (!vettedComputedImport(relative(file), expression))
        info.problem ??= "dynamic-import:" + relative(file);
    }
    for (const item of module.importMetas) {
      const use = source.slice(item.end, item.end + 200);
      const resolve = /^\s*\.\s*resolve\s*\(\s*(["'])([^"'\\\n]+)\1\s*\)/.exec(use);
      if (resolve) specifiers.push([resolve[2], false]);
      else if (/^\s*\.\s*(?:glob|globEager|resolve)\b/.test(use))
        info.problem ??= "import-meta-lookup:" + relative(file);
    }
    if (/\b(?:require|createRequire)\b/.test(source)) {
      for (const { target, expression } of requireTargets(parsed.program, source)) {
        if (target !== undefined) specifiers.push([target, false, "require"]);
        else if (!vettedComputedImport(relative(file), expression))
          info.problem ??= "dynamic-require:" + relative(file);
      }
    }
    const deps = new Set();
    const importedFiles = new Map();
    for (const [specifier, typeOnly, mode = "import", declaration] of specifiers) {
      const resolved = resolveSpecifier(specifier, file, mode);
      if (!resolved) {
        if (!typeOnly) info.problem ??= "unresolved-import:" + relative(file) + ":" + specifier;
      } else if (resolved.files) {
        info.trees.push(...(resolved.bindings ?? []));
        for (const target of resolved.files) {
          // Only a static import in test code goes through the caller checks in pathInputs.
          if (
            target === mcpSupport &&
            !typeOnly &&
            (declaration !== "ImportDeclaration" || !isTestCode(relative(file)))
          )
            info.problem ??= "unverified-mcp-base:" + relative(file);
          // Erased imports still contribute their source bytes but cannot execute helpers.
          if (typeOnly) {
            const raw = rawFile(target);
            if (raw.problem) info.problem ??= raw.problem;
            info.trees.push([relative(target), raw.hash]);
          } else deps.add(target);
        }
        if (!typeOnly && mode === "import") importedFiles.set(specifier, resolved.files);
      }
    }
    // `rawAsset` reads one source file next to itself, named by a literal at each call. Its text is
    // data here: hash the named file for the caller. Any other use of the reader fails closed.
    const rawAssetFile = NodePath.join(server, "src/rawAsset.ts");
    const vettedRawAsset =
      file === rawAssetFile &&
      info.hash === "487a72b4a04aed9d6ae45376b5ee08a3b529c57f392caa90744dd90c71332aab";
    if ([...importedFiles.values()].some((targets) => targets.includes(rawAssetFile))) {
      const calls = [...source.matchAll(/\brawAsset\("([\w./-]+\.raw\.(?:html|c?js|mjs))"\)/g)];
      const imported = /^import \{ rawAsset \} from "[./]+rawAsset\.ts";$/m.test(source);
      if (!imported || source.match(/\brawAsset\b(?!\.ts)/g).length !== calls.length + 1)
        info.problem ??= "dynamic-raw-asset:" + relative(file);
      for (const [, name] of calls) {
        const target = canonical(NodePath.join(server, "src", name));
        const asset = target && rawFile(target);
        if (!asset || asset.problem) info.problem ??= "unresolved-raw-asset:" + relative(file);
        else info.trees.push([relative(target), asset.hash]);
      }
    }
    info.runtimeDeps = [...deps];
    const found = literalInputs(file, source, typeOffsets, info, parsed.program);
    if (vettedRawAsset) found.clear();
    else if (
      (importedFiles.size &&
        (isTestCode(relative(file)) || /\b(?:join|resolve|cwd)\b/.test(source))) ||
      /\b(?:readdir|glob|opendir|readDirectory)(?:Sync)?\b/.test(source) ||
      pathAnchor.test(source) ||
      /["'](?:(?:node:)?(?:fs(?:\/promises)?|path(?:\/posix)?|url)|glob|globby|fast-glob|tinyglobby)["']|\bchdir\b/.test(
        source,
      )
    )
      pathInputs(file, source, parsed.program, found, info, importedFiles);
    for (const target of found) {
      if (gitMetadata(target)) {
        info.problem ??= "git-metadata:" + relative(file);
        continue;
      }
      let stat;
      try {
        stat = NodeFS.statSync(target);
      } catch {
        info.problem ??= "unreadable-path:" + relative(file);
        continue;
      }
      if (stat.isDirectory()) {
        recordTree(info, file, target);
      } else if (stat.isFile()) {
        deps.add(target);
      }
    }
    info.deps = [...deps].sort();
    info.trees.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return info;
  }

  function closure(roots) {
    const seen = new Set();
    const via = new Map();
    const stack = [...roots];
    const entries = [];
    const trees = new Map();
    let problem;
    let problemFile;
    while (stack.length > 0) {
      const file = stack.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const info = scan(file);
      if (info.problem) {
        problem = info.problem;
        problemFile = file;
        break;
      }
      entries.push([relative(file), info.hash]);
      for (const [path, hash] of info.trees) trees.set(path, hash);
      for (const dep of info.deps)
        if (!seen.has(dep)) {
          if (!via.has(dep)) via.set(dep, file);
          stack.push(dep);
        }
    }
    if (!problem) {
      // A relative argument matters only when its imported module can reach an
      // unpinned directory scan. Resolve this after the full graph is known so
      // cycles and re-exports cannot hide a scan.
      for (const file of seen) {
        for (const [dependency, line] of files.get(file).checkoutCalls ?? []) {
          if (reachesUnpinnedScan(dependency)) {
            problem = `anchored-path-escape:${relative(file)}:${line}`;
            problemFile = file;
            break;
          }
        }
        if (problem) break;
      }
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return {
      entries,
      trees: [...trees].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      problem,
      // Import chain from a root to the file that made the closure ineligible.
      chain: () => {
        const path = [];
        for (let file = problemFile; file; file = via.get(file)) path.unshift(relative(file));
        return path;
      },
    };
  }

  const scanReachability = new Map();
  function reachesUnpinnedScan(start) {
    if (scanReachability.has(start)) return scanReachability.get(start);
    const seen = new Set();
    const pending = [start];
    let reaches = false;
    while (pending.length > 0) {
      const file = pending.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const info = files.get(file);
      if (info.unpinnedScan || scanReachability.get(file) === true) {
        reaches = true;
        break;
      }
      if (scanReachability.get(file) !== false)
        for (const dep of info.runtimeDeps ?? []) pending.push(dep);
    }
    scanReachability.set(start, reaches);
    return reaches;
  }

  let shared;
  function sharedInputs() {
    if (shared) return shared;
    const plain = [];
    let problem;
    for (const name of [...options.plainFiles, ...(options.implementationFiles ?? [])]) {
      const info = rawFile(NodePath.join(root, name));
      if (info.problem) problem ??= info.problem;
      plain.push([name, info.hash]);
    }
    const roots = options.globalRoots.map((name) => resolveFile(NodePath.join(root, name)));
    if (roots.some((item) => item === undefined)) problem ??= "missing-global-root";
    const global = closure(roots.filter((item) => item !== undefined));
    shared = {
      problem: problem ?? global.problem,
      chain: global.problem ? global.chain() : [],
      digest: sha256(
        JSON.stringify([
          inputSchema,
          toolchain,
          plain,
          global.entries,
          global.trees,
          options.environmentDigest ?? serverEnvironmentDigest(options.env ?? process.env),
        ]),
      ),
      files: plain.length + global.entries.length,
    };
    return shared;
  }

  /** Eligibility and input digest for one server-relative test path. */
  function inspect(test) {
    if (alwaysFresh.has(test)) return { eligible: false, reason: "always-fresh" };
    const common = sharedInputs();
    if (common.problem)
      return { eligible: false, reason: "shared-inputs:" + common.problem, chain: common.chain };
    const absolute = NodePath.join(server, test);
    let real;
    try {
      real = canonical(absolute);
    } catch (error) {
      if (!invalidPath(error)) throw error;
      return { eligible: false, reason: "invalid-path:" + test };
    }
    if (!real || real !== absolute) return { eligible: false, reason: "not-canonical:" + test };
    const result = closure([real]);
    if (result.problem) return { eligible: false, reason: result.problem, chain: result.chain() };
    return {
      eligible: true,
      inputDigest: sha256(
        JSON.stringify([common.digest, relative(real), result.entries, result.trees]),
      ),
      inputs: result.entries.length,
      paths: () => [...result.entries, ...result.trees].map(([path]) => path),
    };
  }

  // Every scanned file that makes the tests reaching it ineligible, for review of new exceptions.
  const problems = () =>
    [...files.values()]
      .map((info) => info.problem)
      .filter((item) => item !== undefined)
      .sort();

  return { inspect, shared: sharedInputs, problems, toolchain };
}

export function serverInputs(root, overrides = {}) {
  const defaults = serverInputDefaults(root);
  return createServerInputs({
    ...defaults,
    alwaysFresh: overrides.alwaysFresh ?? defaults.alwaysFresh,
    toolchain: overrides.toolchain,
    ...overrides.options,
  });
}
