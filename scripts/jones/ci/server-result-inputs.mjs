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

export const inputSchema = "jones.server-result-inputs/v1";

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
  /\bimport\.meta\.(?:dirname|filename|url)\b|\b__dirname\b|\b__filename\b|\bprocess\.cwd\s*\(|\bfileURLToPath\b/;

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
    ],
    // The global setup, setup files and the environment they receive run in every test.
    globalRoots: [
      "packages/shared/src/testing/longTempDir.ts",
      "packages/shared/src/testing/providerEnv.ts",
      "packages/shared/src/testing/gitEnv.ts",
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

// Node tries active conditions in declaration order. A selected but absent file
// cannot be rescued by a later condition or a declaration-only target.
function runtimeTarget(value, mode) {
  if (typeof value === "string" || value === null) return value;
  if (Array.isArray(value)) return runtimeTarget(value[0], mode);
  for (const [condition, target] of Object.entries(value ?? {})) {
    if (condition !== mode && condition !== "node" && condition !== "default") continue;
    const selected = runtimeTarget(target, mode);
    if (selected !== undefined) return selected;
  }
}

function packageTarget(manifest, subpath, mode) {
  const table = manifest.exports;
  if (table === undefined)
    return subpath === "."
      ? ((mode === "import" ? manifest.module : undefined) ?? manifest.main ?? "./index.js")
      : subpath;
  if (!table || !Object.keys(table).some((key) => key.startsWith(".")))
    return subpath === "." ? runtimeTarget(table, mode) : undefined;
  if (Object.hasOwn(table, subpath)) return runtimeTarget(table[subpath], mode);
  const patterns = Object.keys(table)
    .filter((key) => key.includes("*"))
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
  for (const pattern of patterns) {
    const [head, tail] = pattern.split("*");
    if (subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= pattern.length) {
      const filled = subpath.slice(head.length, subpath.length - tail.length);
      return runtimeTarget(table[pattern], mode)?.replaceAll("*", filled);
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

function* requireTargets(program, source) {
  for (const node of syntaxNodes(program)) {
    if (node.type === "CallExpression") {
      const callee = node.callee;
      const direct = callee?.type === "Identifier" && callee.name === "require";
      const resolve =
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.object?.type === "Identifier" &&
        callee.object.name === "require" &&
        callee.property?.name === "resolve";
      if (direct || resolve) {
        const [first] = node.arguments;
        if (literal(first) !== undefined) yield { target: literal(first) };
        else yield { expression: first ? source.slice(first.start, first.end) : "" };
      }
    }
  }
}

export function createServerInputs(options) {
  const root = NodeFS.realpathSync(options.root);
  const server = NodePath.join(root, options.serverDir ?? "apps/server");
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

  const canonicalPaths = new Map();
  function canonical(file) {
    if (canonicalPaths.has(file)) return canonicalPaths.get(file);
    let result = null;
    // Most literals name nothing: one stat avoids resolving every component.
    if (NodeFS.statSync(file, { throwIfNoEntry: false })) {
      try {
        const real = NodeFS.realpathSync(file);
        if (inside(real)) result = real;
      } catch {
        result = null;
      }
    }
    canonicalPaths.set(file, result);
    return result;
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
        if (!target || (manifest.exports !== undefined && !target.startsWith("./"))) return null;
        const file = canonical(NodePath.resolve(real, target));
        if (
          !file ||
          !file.startsWith(real + NodePath.sep) ||
          !NodeFS.statSync(file).isFile() ||
          /\.d\.[cm]?ts$/.test(file)
        )
          return null;
        return { files: [NodePath.join(real, "package.json"), file] };
      }
      if (dir === root || dir === NodePath.dirname(dir)) return null;
    }
  }

  function resolveImports(specifier, from, mode) {
    const entry = nearestPackage(from);
    const imports = entry?.manifest.imports;
    if (!imports || !Object.hasOwn(imports, specifier)) return null;
    const target = runtimeTarget(imports[specifier], mode);
    if (!target || target.startsWith("#")) return null;
    const manifest = NodePath.join(entry.dir, "package.json");
    const resolved = resolveSpecifier(target, manifest, mode);
    return resolved ? { files: [manifest, ...(resolved.files ?? [])] } : null;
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

  function treeDigest(dir) {
    if (trees.has(dir)) return trees.get(dir);
    const entries = [];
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
        const path = NodePath.join(current, entry.name);
        if (entry.isDirectory()) {
          entries.push([relative(path), "directory"]);
          walk(path);
        } else if (entry.isFile()) {
          // Data in a named directory is hashed, not executed: its imports are not followed.
          const info = rawFile(path);
          bytes += info.size;
          if (info.problem) problem = info.problem;
          entries.push([relative(path), info.hash]);
        } else problem = "unbounded-tree:" + relative(dir);
        if (entries.length > maxTreeFiles || bytes > maxTreeBytes)
          problem = "tree-too-large:" + relative(dir);
      }
    };
    try {
      walk(dir);
    } catch {
      problem = "unreadable-tree:" + relative(dir);
    }
    const result = { problem, hash: sha256(JSON.stringify(entries)) };
    trees.set(dir, result);
    return result;
  }

  // A path assembled from separate segments may have no path-like literal at all.
  // Directory enumeration through an unknown variable (including aliases of fs
  // functions) is unsafe even when none of the filenames appear in the source.
  function pathInputs(file, source, program, found, info) {
    const dir = NodePath.dirname(file);
    const name = (node) => node?.name ?? node?.property?.name ?? literal(node?.property);
    const pathAliases = new Map();
    const scanApi = /^(?:readdir|opendir|glob|readDirectory)(?:Sync)?$/;
    const text = (node) => source.slice(node.start, node.end).replace(/\s/g, "");
    const fail = (reason) => {
      info.problem ??= reason + ":" + relative(file);
    };
    for (const statement of program.body) {
      if (
        statement.type !== "ImportDeclaration" ||
        !/^(?:node:)?path(?:\/posix)?$/.test(statement.source.value)
      )
        continue;
      for (const specifier of statement.specifiers)
        if (specifier.imported) pathAliases.set(specifier.local.name, specifier.imported.name);
    }
    for (const node of syntaxNodes(program)) {
      if (
        node.type === "ImportSpecifier" &&
        scanApi.test(node.imported.name) &&
        node.local.name !== node.imported.name
      )
        fail("directory-scan");
      if (
        (node.type === "VariableDeclarator" && scanApi.test(name(node.init))) ||
        (node.type === "Property" && scanApi.test(name(node.key)) && !node.shorthand)
      )
        fail("directory-scan");
      if (node.type !== "CallExpression") continue;
      const method = pathAliases.get(node.callee.name) ?? name(node.callee);
      const [first, ...rest] = node.arguments;
      if (scanApi.test(method)) {
        // Global setup walks exactly these two persistence trees. Bind both
        // the walker and its caller so a changed scan needs a new review.
        if (
          relative(file) === "apps/server/src/jones/persistence/migrationTemplateStore.ts" &&
          info.hash === "001adfdcaebacad90eafe78bf82c7151f94766c96fcb1fc13753569c0d9c6291" &&
          rawFile(
            NodePath.join(
              server,
              "src/jones/serverTestStartup/migrationTemplateStore.globalSetup.ts",
            ),
          ).hash === "08a3c4919e9aef1a83f21489d87c256a9c1d239f79b4d0c370c773b3d3c83caa"
        ) {
          info.globalScan = true;
          for (const path of ["src/persistence", "src/jones/persistence"])
            found.add(NodePath.join(server, path));
          continue;
        }
        if (
          first?.type === "NewExpression" &&
          name(first.callee) === "URL" &&
          first.arguments.length === 2 &&
          text(first.arguments[1]) === "import.meta.url" &&
          /^\.{1,2}\/[\w./-]*$/.test(literal(first.arguments[0]) ?? "")
        ) {
          const target = canonical(NodePath.resolve(dir, literal(first.arguments[0])));
          if (target) {
            found.add(target);
            continue;
          }
        }
        fail("directory-scan");
      }
      if (!first || (method !== "join" && method !== "resolve")) continue;
      // A one-argument resolve around join does not add any segments.
      if (
        !rest.length &&
        method === "resolve" &&
        first.type === "CallExpression" &&
        name(first.callee) === "join"
      )
        continue;
      const anchor = text(first);
      let base;
      if (["import.meta.dirname", "__dirname", "import.meta.url"].includes(anchor)) base = dir;
      else if (/^(?:repo(?:sitory)?_?root)$/i.test(anchor)) base = root;
      else if (anchor === "process.cwd()") base = server;
      else if (pathAnchor.test(anchor)) {
        fail("complex-path");
        continue;
      } else continue;
      const segments = rest.map(literal);
      if (segments.some((segment) => typeof segment !== "string")) {
        fail("dynamic-path");
        continue;
      }
      const path = NodePath[method](base, ...segments);
      if (!inside(path)) {
        fail("outside-path");
        continue;
      }
      // A pure climb only establishes a base directory, e.g. SERVER_ROOT.
      if (path === dir || dir.startsWith(path + NodePath.sep)) continue;
      const target = canonical(path);
      if (target) found.add(target);
      else if (!NodeFS.existsSync(path)) info.trees.push([relative(path), "absent"]);
      else fail("invalid-path");
    }
  }

  // Path-like string literals that name an existing file or directory.
  function literalInputs(file, source, typeOffsets) {
    const found = new Set();
    const dir = NodePath.dirname(file);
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
      const plain = /(["'`])([\w@+.-]+(?:\/[\w@+.-]+)*)\1/g;
      for (const match of source.matchAll(plain)) {
        if (typeOffsets.has(match.index)) continue;
        const text = match[2];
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
        raw.set(file, { hash: sha256(bytes), size: bytes.length });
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
      specifiers.push([item.source.value, typeOnly]);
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
    if (/\brequire(?:\.resolve)?\s*\(/.test(source)) {
      for (const { target, expression } of requireTargets(parsed.program, source)) {
        if (target !== undefined) specifiers.push([target, false, "require"]);
        else if (!vettedComputedImport(relative(file), expression))
          info.problem ??= "dynamic-require:" + relative(file);
      }
    }
    const deps = new Set();
    for (const [specifier, typeOnly, mode = "import"] of specifiers) {
      const resolved = resolveSpecifier(specifier, file, mode);
      if (!resolved) {
        if (!typeOnly) info.problem ??= "unresolved-import:" + relative(file) + ":" + specifier;
      } else if (resolved.files) {
        for (const target of resolved.files) {
          // Erased imports still contribute their source bytes but cannot execute helpers.
          if (typeOnly) {
            const raw = rawFile(target);
            if (raw.problem) info.problem ??= raw.problem;
            info.trees.push([relative(target), raw.hash]);
          } else deps.add(target);
        }
      }
    }
    const found = literalInputs(file, source, typeOffsets);
    if (
      /\b(?:readdir|glob|opendir|readDirectory)(?:Sync)?\b/.test(source) ||
      (/\b(?:join|resolve)\b/.test(source) &&
        (pathAnchor.test(source) || /repo(?:sitory)?_?root/i.test(source)))
    )
      pathInputs(file, source, parsed.program, found, info);
    for (const target of found) {
      let stat;
      try {
        stat = NodeFS.statSync(target);
      } catch {
        info.problem ??= "unreadable-path:" + relative(file);
        continue;
      }
      if (stat.isDirectory()) {
        const tree = treeDigest(target);
        if (tree.problem) info.problem ??= tree.problem + ":from:" + relative(file);
        info.trees.push([relative(target), tree.hash]);
      } else if (stat.isFile()) {
        deps.add(target);
      }
    }
    info.deps = [...deps].sort();
    info.trees.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return info;
  }

  function closure(roots, globalSetup = false) {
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
      if (info.problem || (info.globalScan && !globalSetup)) {
        problem = info.problem ?? "directory-scan:" + relative(file);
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
    const global = closure(
      roots.filter((item) => item !== undefined),
      true,
    );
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
    const real = canonical(absolute);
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
