// Per-file input digests for the server R2 result cache. A test is reusable only when its file,
// import closure, named paths, shared setup and toolchain are byte-identical; any input it cannot
// resolve statically makes it ineligible. The fresh audit backstops paths computed at run time.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { parseSync } from "vite-plus";
import { alwaysFresh } from "./server-result-manifest.mjs";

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
const builtins = new Set(NodeModule.builtinModules);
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
    // Configuration is hashed by content only: its import closure is mostly build tooling.
    plainFiles: [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
      "vite.config.ts",
      "apps/server/package.json",
      "apps/server/vite.config.ts",
      "scripts/lib/sharded-tests.ts",
      "scripts/jones/ci/server-hosted-lanes.mjs",
      "scripts/jones/ci/server-hosted-parallel.vitest.mjs",
    ],
    // The global setup, setup files and the environment they receive run in every test.
    globalRoots: [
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
      "scripts/jones/ci/server-result-cache.mjs",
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

function* exportTargets(value) {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* exportTargets(item);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) yield* exportTargets(item);
}

// Every target an export entry names under any condition. Over-inclusion is safe here:
// it only widens the files whose bytes must match.
function packageTargets(manifest, subpath) {
  const exportsField = manifest.exports;
  if (exportsField === undefined || exportsField === null) {
    if (subpath !== ".") return [subpath];
    return [manifest.module, manifest.main, "./index"].filter((item) => typeof item === "string");
  }
  const table =
    typeof exportsField === "string" ||
    Array.isArray(exportsField) ||
    Object.keys(exportsField).every((key) => !key.startsWith("."))
      ? { ".": exportsField }
      : exportsField;
  if (Object.hasOwn(table, subpath)) return [...exportTargets(table[subpath])];
  for (const [pattern, target] of Object.entries(table)) {
    const star = pattern.indexOf("*");
    if (star < 0) continue;
    const head = pattern.slice(0, star);
    const tail = pattern.slice(star + 1);
    if (
      subpath.startsWith(head) &&
      subpath.endsWith(tail) &&
      subpath.length >= pattern.length - 1
    ) {
      const filled = subpath.slice(head.length, subpath.length - tail.length);
      return [...exportTargets(target)].map((item) => item.replaceAll("*", filled));
    }
  }
  return [];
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

// Literal targets of require(...) and require.resolve(...) calls in real code. A computed target
// has an undefined `target` and carries its source text. Text inside template strings is never a call.
function* requireTargets(program, source) {
  const stack = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    if (!node || typeof node !== "object") continue;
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
        if (first?.type === "Literal" && typeof first.value === "string")
          yield { target: first.value };
        else if (first?.type === "TemplateLiteral" && first.expressions.length === 0)
          yield { target: first.quasis[0].value.cooked };
        else yield { expression: first ? source.slice(first.start, first.end) : "" };
      }
    }
    for (const [key, value] of Object.entries(node))
      if (key !== "start" && key !== "end" && value && typeof value === "object") stack.push(value);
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
  function resolvePackage(specifier, from) {
    const { name, subpath } = packageName(specifier);
    for (let dir = NodePath.dirname(from); ; dir = NodePath.dirname(dir)) {
      const link = NodePath.join(dir, "node_modules", name);
      if (NodeFS.existsSync(link)) {
        const real = NodeFS.realpathSync(link);
        if (!inside(real) || real.split(NodePath.sep).includes("node_modules"))
          return { external: true };
        const manifest = packageManifest(real);
        if (!manifest) return null;
        const targets = packageTargets(manifest, subpath);
        const resolved = targets
          .map((target) => resolveFile(NodePath.resolve(real, target)))
          .filter((item) => item !== undefined);
        // Declaration-only or generated targets may be absent; at least one real file is required.
        return resolved.length > 0 ? { files: resolved } : null;
      }
      if (dir === NodePath.dirname(dir)) return null;
    }
  }

  function resolveImports(specifier, from) {
    const entry = nearestPackage(from);
    const imports = entry?.manifest.imports;
    if (!imports || !Object.hasOwn(imports, specifier)) return null;
    const resolved = [...exportTargets(imports[specifier])].map((target) =>
      target.startsWith(".") ? resolveFile(NodePath.resolve(entry.dir, target)) : undefined,
    );
    const found = resolved.filter((item) => item !== undefined);
    return found.length > 0 ? { files: found } : { external: true };
  }

  function resolveSpecifier(specifier, from) {
    const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
    if (specifier.startsWith("node:") || builtins.has(bare.split("/")[0]) || builtins.has(bare))
      return { external: true };
    if (/^\.{1,2}(?:\/|$)/.test(specifier)) {
      const file = resolveFile(NodePath.resolve(NodePath.dirname(from), specifier));
      return file ? { files: [file] } : null;
    }
    if (specifier.startsWith("#")) return resolveImports(specifier, from);
    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
    return resolvePackage(specifier, from);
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
        if (problem || entry.name === "node_modules" || entry.name === ".git") continue;
        const path = NodePath.join(current, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) {
          // Data in a named directory is hashed, not executed: its imports are not followed.
          const info = rawFile(path);
          bytes += info.size;
          if (info.problem) problem = info.problem;
          entries.push([relative(path), info.hash]);
        } else if (entry.isSymbolicLink()) {
          entries.push([relative(path), "link:" + NodeFS.readlinkSync(path)]);
        }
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

  // Path-like string literals that name an existing file or directory.
  function literalInputs(file, source) {
    const found = new Set();
    const dir = NodePath.dirname(file);
    // A literal that climbs to an ancestor only navigates; the files below it are named separately.
    const navigates = (target) => dir === target || dir.startsWith(target + NodePath.sep);
    const relativeLiteral = /(["'`])(\.{1,2}\/[^"'`\\\n$]*)\1/g;
    for (const [, , text] of source.matchAll(relativeLiteral)) {
      const target = canonical(NodePath.resolve(dir, text));
      if (target && !navigates(target)) found.add(target);
    }
    if (pathAnchor.test(source)) {
      const plain = /(["'`])([\w@+.-]+(?:\/[\w@+.-]+)*)\1/g;
      for (const [, , text] of source.matchAll(plain)) {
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
    const info = { hash: "", size: 0, deps: [], trees: [], missing: [], problem: undefined };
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
    for (const item of module.staticImports)
      specifiers.push([
        item.moduleRequest.value,
        item.entries.length > 0 && item.entries.every((entry) => entry.isType),
      ]);
    for (const item of module.staticExports)
      for (const entry of item.entries)
        if (entry.moduleRequest)
          specifiers.push([entry.moduleRequest.value, entry.isType === true]);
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
        if (target !== undefined) specifiers.push([target, false]);
        else if (!vettedComputedImport(relative(file), expression))
          info.problem ??= "dynamic-require:" + relative(file);
      }
    }
    const deps = new Set();
    for (const [specifier, typeOnly] of specifiers) {
      const resolved = resolveSpecifier(specifier, file);
      if (!resolved) {
        // A target absent here was absent for the run that produced the result too. Record
        // it so that creating the file, or installing the package, changes the digest.
        if (!typeOnly) info.missing.push(relative(NodePath.dirname(file)) + "\0" + specifier);
      } else if (resolved.files) {
        for (const target of resolved.files) deps.add(target);
      }
    }
    for (const target of literalInputs(file, source)) {
      let stat;
      try {
        stat = NodeFS.statSync(target);
      } catch {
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
    info.missing.sort();
    info.trees.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return info;
  }

  function closure(roots) {
    const seen = new Set();
    const via = new Map();
    const stack = [...roots];
    const entries = [];
    const trees = new Map();
    const missing = new Set();
    let problem;
    let problemFile;
    while (stack.length > 0) {
      const file = stack.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const info = scan(file);
      if (info.problem && (problem === undefined || info.problem < problem)) {
        problem = info.problem;
        problemFile = file;
      }
      entries.push([relative(file), info.hash]);
      for (const [path, hash] of info.trees) trees.set(path, hash);
      for (const item of info.missing) missing.add(item);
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
      missing: [...missing].sort(),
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
          global.missing,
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
        JSON.stringify([
          common.digest,
          relative(real),
          result.entries,
          result.trees,
          result.missing,
        ]),
      ),
      inputs: result.entries.length,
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
