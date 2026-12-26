// Differential check of linux-changes.cjs against the static import graph: every
// tracked file a test suite transitively imports must select that suite. The
// dependency-free scanner misses computed specifiers; a missed edge only weakens
// the oracle, so the first test pins edges it must keep finding.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const require = NodeModule.createRequire(import.meta.url);
const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const CLASSIFIER = NodePath.join(ROOT, "scripts/jones/ci/linux-changes.cjs");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { changedPaths, select } = require("./linux-changes.cjs");

const packages = readWorkspace();
const packageByName = new Map(packages.map((pkg) => [pkg.name, pkg]));

// Vendored repositories are inert to the classifier and absent from CI's
// sparse checkouts. Their paths still resolve, so an import into one is seen.
const VENDORED = /^\.repos\//;
const SOURCE = /\.[cm]?[jt]sx?$/;
const TSCONFIG = /(^|\/)tsconfig[^/]*\.json$/;
const CONFIG = /(^|\/)(tsconfig[^/]*\.json|vite(?:st)?\.config\.[cm]?[jt]s)$/;
const WEB_REHEARSAL_COMMAND = "apps/web/src/jones/installStatus/fleetRehearsalCommand.ts";
const WEB_REHEARSAL_TEST =
  "apps/web/src/jones/installStatus/InstallStatusPanel.rehearsal.browser.test.tsx";
const WEB_REHEARSAL_CONFIGS = new Set([
  "apps/web/vite.config.ts",
  "apps/web/vite.install-preview.config.ts",
  "apps/web/vite.visuals.config.ts",
]);

// The jobs that run each workspace's tests. Everything else with a test script
// runs in the Test job's package batch, which consumes `test_packages`.
const OWN_JOB = {
  t3: "test_server",
  "@jones/server-swap-cli": "test_swap_cli",
  "@t3tools/web": "test_web",
  "@t3tools/desktop": "test_desktop",
  "@t3tools/mobile": "test_mobile",
  "@t3tools/client-runtime": "test_client_runtime",
};
const JOBS = [
  "typecheck",
  "build",
  "test_swap_cli",
  "test_web",
  "test_server",
  "test_desktop",
  "test_mobile",
  "test_client_runtime",
  "rust",
  "release_smoke",
];

function git(args) {
  return NodeChildProcess.execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

// decide() names every path that runs the full graph on stderr; thousands of
// single-path selections would bury the test report.
function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = original;
  }
}

const REGEX_AFTER = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "instanceof",
  "yield",
  "await",
]);

const SLASH = 0x2f;
const STAR = 0x2a;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;
const BACKTICK = 0x60;
const DOLLAR = 0x24;
const OPEN = 0x7b;
const CLOSE = 0x7d;
const SINGLE = 0x27;
const DOUBLE = 0x22;
const BRACKET_OPEN = 0x5b;
const BRACKET_CLOSE = 0x5d;
const PAREN_CLOSE = 0x29;
// Identifier characters; anything past ASCII counts, which only widens a word.
const isWord = (code) =>
  code > 127 ||
  (code >= 97 && code <= 122) ||
  (code >= 65 && code <= 90) ||
  (code >= 48 && code <= 57) ||
  code === 95 ||
  code === DOLLAR;

// 1 marks characters of code tokens; strings, templates, comments and regular
// expressions stay 0. Unterminated strings and regexes end at the line, so JSX
// text such as "don't" cannot hide the rest of a file.
function codeMask(text) {
  const mask = new Uint8Array(text.length);
  const templates = [];
  const n = text.length;
  let i = 0;
  // What the last token allows a following slash to be: "regex" or "divide".
  let slash = "regex";
  const scanTemplate = () => {
    while (i < n) {
      const code = text.charCodeAt(i);
      if (code === BACKTICK) break;
      if (code === BACKSLASH) i += 2;
      else if (code === DOLLAR && text.charCodeAt(i + 1) === OPEN) {
        templates.push(0);
        i += 2;
        return;
      } else i++;
    }
    i++;
  };
  while (i < n) {
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    if (code === SLASH && next === SLASH) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? n : end;
    } else if (code === SLASH && next === STAR) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
    } else if (code === SINGLE || code === DOUBLE) {
      i++;
      while (i < n) {
        const inner = text.charCodeAt(i);
        if (inner === code || inner === NEWLINE) break;
        i += inner === BACKSLASH ? 2 : 1;
      }
      i++;
      slash = "divide";
    } else if (code === BACKTICK) {
      i++;
      scanTemplate();
      slash = "divide";
    } else if (code === CLOSE && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      i++;
      scanTemplate();
      slash = "divide";
    } else if (code === SLASH && slash === "regex") {
      let inClass = false;
      i++;
      while (i < n) {
        const inner = text.charCodeAt(i);
        if (inner === NEWLINE) break;
        if (inner === BACKSLASH) i++;
        else if (inner === BRACKET_OPEN) inClass = true;
        else if (inner === BRACKET_CLOSE) inClass = false;
        else if (inner === SLASH && !inClass) break;
        i++;
      }
      i++;
      slash = "divide";
    } else if (isWord(code)) {
      const start = i;
      while (i < n && isWord(text.charCodeAt(i))) mask[i++] = 1;
      slash = i - start <= 10 && REGEX_AFTER.has(text.slice(start, i)) ? "regex" : "divide";
    } else if (code <= 32) {
      i++;
    } else {
      if (templates.length > 0 && code === OPEN) templates[templates.length - 1]++;
      if (templates.length > 0 && code === CLOSE) templates[templates.length - 1]--;
      mask[i++] = 1;
      slash = code === PAREN_CLOSE || code === BRACKET_CLOSE || code === CLOSE ? "divide" : "regex";
    }
  }
  return mask;
}

const LITERAL = String.raw`(['"\x60])([^'"\x60\n$]+)\1`;
const SPECIFIERS = [
  new RegExp(String.raw`\b(?:import|export)\b[^'"\x60;]{0,4000}?\bfrom\s*${LITERAL}`, "g"),
  new RegExp(String.raw`\bimport\s*${LITERAL}`, "g"),
  new RegExp(String.raw`\bimport\s*\(\s*(?:\/\*[^]*?\*\/\s*)?${LITERAL}`, "g"),
  new RegExp(String.raw`\brequire(?:\.resolve)?\s*\(\s*${LITERAL}`, "g"),
  new RegExp(
    String.raw`\b(?:vi|vitest|jest)\.(?:mock|doMock|unmock|importActual|importMock)\s*(?:<[^]{0,4000}?>\s*)?\(\s*${LITERAL}`,
    "g",
  ),
  new RegExp(String.raw`\bimport\.meta\.resolve\s*\(\s*${LITERAL}`, "g"),
];
const URL_REFERENCE = new RegExp(
  String.raw`\bnew\s+URL\s*\(\s*(['"\x60])(\.{1,2}\/[^'"\x60\n$]*|\.{1,2})\1\s*,\s*import\.meta\.url`,
  "g",
);

function sourceReferences(text) {
  const mask = codeMask(text);
  const found = [];
  for (const pattern of SPECIFIERS) {
    for (const match of text.matchAll(pattern)) {
      if (mask[match.index] === 1) found.push({ specifier: match[2], url: false });
    }
  }
  for (const match of text.matchAll(URL_REFERENCE)) {
    if (mask[match.index] === 1) found.push({ specifier: match[2], url: true });
  }
  return found;
}

function tsconfigReferences(text) {
  const stripped = text.replace(/\/\*[^]*?\*\/|(^|[^:"])\/\/[^\n]*/g, "$1");
  const found = [];
  const extendsValue = stripped.match(/"extends"\s*:\s*(\[[^\]]*\]|"[^"]*")/);
  for (const match of extendsValue?.[1].matchAll(/"([^"]+)"/g) ?? []) found.push(match[1]);
  for (const match of stripped.matchAll(/"path"\s*:\s*"([^"]+)"/g)) found.push(match[1]);
  return found.map((specifier) => ({ specifier, url: false }));
}

function rustReferences(file, text) {
  const found = [];
  if (NodePath.posix.basename(file) === "Cargo.toml") {
    for (const match of text.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) {
      found.push({ specifier: `./${match[1]}`, url: true });
    }
    return found;
  }
  const mask = codeMask(text);
  for (const match of text.matchAll(/\binclude_(?:str|bytes)!\s*\(\s*"([^"]+)"/g)) {
    if (mask[match.index] === 1) found.push({ specifier: `./${match[1]}`, url: true });
  }
  for (const match of text.matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)) {
    found.push({ specifier: `./${match[1]}`, url: true });
  }
  return found;
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".d.ts"];
const PLATFORMS = ["", ".ios", ".android", ".native", ".web"];
const JS_TO_TS = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
// Directory URLs that declare an import alias rather than read the directory.
// The `~/` resolver below models what imports through the alias reach.
const ALIAS_DIRECTORIES = new Set(["apps/web/src"]);

function createResolver(tracked) {
  const files = new Set(tracked);
  const directories = new Map();
  for (const file of tracked) {
    for (let dir = NodePath.posix.dirname(file); dir !== "."; dir = NodePath.posix.dirname(dir)) {
      if (!directories.has(dir)) directories.set(dir, []);
      directories.get(dir).push(file);
    }
  }
  const asFile = (target) => {
    if (files.has(target)) return [target];
    const extension = NodePath.posix.extname(target);
    for (const replacement of JS_TO_TS[extension] ?? []) {
      const candidate = target.slice(0, -extension.length) + replacement;
      if (files.has(candidate)) return [candidate];
    }
    for (const base of [target, `${target}/index`]) {
      for (const platform of PLATFORMS) {
        for (const ext of EXTENSIONS) {
          if (files.has(`${base}${platform}${ext}`)) return [`${base}${platform}${ext}`];
        }
      }
    }
    return null;
  };
  // A URL reference to a directory reads what is under it.
  const resolvePath = (target, url) => {
    const normal = NodePath.posix.normalize(target).replace(/\/$/, "");
    if (normal === ".." || normal.startsWith("../")) return null;
    const file = asFile(normal);
    if (file) return file;
    if (url && directories.has(normal)) {
      return ALIAS_DIRECTORIES.has(normal) ? [] : directories.get(normal);
    }
    return null;
  };
  const exportLeaves = (value) =>
    typeof value === "string"
      ? [value]
      : value && typeof value === "object"
        ? Object.values(value).flatMap(exportLeaves)
        : [];
  const manifests = new Map();
  const workspaceCache = new Map();
  const workspaceTargets = (pkg, subpath) => {
    const key = `${pkg.name}\0${subpath ?? ""}`;
    if (!workspaceCache.has(key)) workspaceCache.set(key, exportTargets(pkg, subpath));
    return workspaceCache.get(key);
  };
  const exportTargets = (pkg, subpath) => {
    if (!manifests.has(pkg.name)) {
      manifests.set(
        pkg.name,
        JSON.parse(NodeFS.readFileSync(NodePath.join(ROOT, pkg.dir, "package.json"), "utf8")),
      );
    }
    const { exports, main } = manifests.get(pkg.name);
    const key = subpath ? `./${subpath}` : ".";
    let targets = [];
    if (typeof exports === "string") {
      if (!subpath) targets = [exports];
    } else if (exports && Object.keys(exports).some((entry) => entry.startsWith("."))) {
      if (exports[key] !== undefined) targets = exportLeaves(exports[key]);
      for (const [pattern, value] of Object.entries(exports)) {
        const star = pattern.indexOf("*");
        if (targets.length > 0 || star === -1) continue;
        const [prefix, suffix] = [pattern.slice(0, star), pattern.slice(star + 1)];
        if (key.length < prefix.length + suffix.length) continue;
        if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
        const middle = key.slice(prefix.length, key.length - suffix.length);
        targets.push(...exportLeaves(value).map((leaf) => leaf.replaceAll("*", middle)));
      }
    } else if (exports && !subpath) {
      targets = exportLeaves(exports);
    }
    if (targets.length === 0) targets = [subpath ? `./${subpath}` : (main ?? "./index")];
    const resolved = targets.flatMap(
      (target) => resolvePath(NodePath.posix.join(pkg.dir, target), false) ?? [],
    );
    // An unresolvable workspace import is taken to read the whole package.
    return resolved.length > 0 ? resolved : (directories.get(pkg.dir) ?? []);
  };
  const unresolved = [];
  const resolve = (from, { specifier, url }) => {
    const bare = specifier.replace(/[?#].*$/, "");
    if (bare === "." || bare === ".." || bare.startsWith("./") || bare.startsWith("../")) {
      const target = resolvePath(NodePath.posix.join(NodePath.posix.dirname(from), bare), url);
      if (target === null) unresolved.push({ from, specifier });
      return target ?? [];
    }
    // apps/web's tsconfig and the root Vite config both map `~` to apps/web/src.
    if (bare.startsWith("~/")) {
      const target = resolvePath(`apps/web/src/${bare.slice(2)}`, url);
      if (target === null) unresolved.push({ from, specifier });
      return target ?? [];
    }
    const match = bare.match(/^((?:@[^/]+\/)?[^/]+)(?:\/(.+))?$/);
    const pkg = match && packageByName.get(match[1]);
    return pkg ? workspaceTargets(pkg, match[2]) : [];
  };
  return { resolve, unresolved };
}

function ownerOf(file) {
  let owner;
  for (const pkg of packages) {
    if (file.startsWith(`${pkg.dir}/`) && (!owner || pkg.dir.length > owner.dir.length)) {
      owner = pkg;
    }
  }
  return owner;
}

function buildGraph() {
  const tracked = git(["ls-files", "-z"]).split("\0").filter(Boolean);
  NodeAssert.ok(tracked.length > 1000, "git ls-files returned too few tracked paths");
  const { resolve, unresolved } = createResolver(tracked);
  const edges = new Map();
  let relativeReferences = 0;
  for (const file of tracked) {
    if (VENDORED.test(file)) continue;
    let references;
    if (SOURCE.test(file)) {
      references = sourceReferences(NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8"));
    } else if (TSCONFIG.test(file)) {
      references = tsconfigReferences(NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8"));
    } else if (/\.rs$|(^|\/)Cargo\.toml$/.test(file)) {
      references = rustReferences(file, NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8"));
    } else continue;
    const targets = new Set();
    for (const reference of references) {
      if (/^\.{1,2}(\/|$)|^~\//.test(reference.specifier)) relativeReferences++;
      for (const target of resolve(file, reference)) if (target !== file) targets.add(target);
    }
    if (targets.size > 0) edges.set(file, targets);
  }

  // Each test suite starts from every file its workspace owns, including its
  // configs, and follows imports wherever they lead.
  const suites = packages
    .filter((pkg) => pkg.hasTest)
    .map((pkg) => ({ name: pkg.name, job: OWN_JOB[pkg.name] ?? "test_packages" }));
  const webRehearsal = { name: WEB_REHEARSAL_TEST, job: "test_web_install_rehearsal" };
  suites.push(webRehearsal);
  const crates = tracked
    .filter((file) => !VENDORED.test(file) && NodePath.posix.basename(file) === "Cargo.toml")
    .map((file) => NodePath.posix.dirname(file));
  suites.push(...crates.map((dir) => ({ name: `crate:${dir}`, job: "rust", crate: dir })));
  const owned = new Map(suites.map((suite) => [suite.name, []]));
  for (const file of tracked) {
    if (VENDORED.test(file)) continue;
    if (file === WEB_REHEARSAL_TEST || file === WEB_REHEARSAL_COMMAND) {
      owned.get(webRehearsal.name).push(file);
      continue;
    }
    const crate = crates.find((dir) => file.startsWith(`${dir}/`));
    if (crate) owned.get(`crate:${crate}`).push(file);
    const owner = ownerOf(file);
    if (owner && owned.has(owner.name)) owned.get(owner.name).push(file);
  }

  const closure = (suite, roots) => {
    const via = new Map(roots.map((file) => [file, null]));
    const queue = [...roots];
    while (queue.length > 0) {
      const file = queue.pop();
      for (const target of edges.get(file) ?? []) {
        // Vite registers this command, but only the rehearsal invokes it and
        // loads the fleet modules. The rehearsal's own closure covers its reads.
        if (
          suite.job === "test_web" &&
          WEB_REHEARSAL_CONFIGS.has(file) &&
          (target === WEB_REHEARSAL_COMMAND || target === WEB_REHEARSAL_TEST)
        )
          continue;
        if (via.has(target)) continue;
        via.set(target, file);
        queue.push(target);
      }
    }
    return via;
  };
  // The reverse dependency map: every reached file to the suites that reach it.
  const suitesOf = new Map();
  const reach = new Map();
  for (const suite of suites) {
    const via = closure(suite, owned.get(suite.name));
    reach.set(suite.name, via);
    for (const file of via.keys()) {
      if (!suitesOf.has(file)) suitesOf.set(file, []);
      suitesOf.get(file).push(suite);
    }
  }
  const configReach = new Map(
    suites.map((suite) => [
      suite.name,
      closure(
        suite,
        owned.get(suite.name).filter((file) => CONFIG.test(file)),
      ),
    ]),
  );
  return {
    tracked,
    edges,
    suites,
    crates,
    reach,
    configReach,
    suitesOf,
    unresolved,
    relativeReferences,
  };
}

const graph = buildGraph();

const selections = new Map();
function selectFiles(files) {
  return quietly(() => select(files, packages));
}
function selectOne(file) {
  if (!selections.has(file)) selections.set(file, selectFiles([file]));
  return selections.get(file);
}
function selects(selection, suite) {
  if (suite.job === "test_web_install_rehearsal")
    return selection.test_web_install_rehearsal || selection.test_web;
  return suite.job === "test_packages"
    ? JSON.parse(selection.test_packages).includes(suite.name)
    : selection[suite.job] === true;
}

// The importer chain from the suite's own files to `file`, for the report.
function chain(suite, file) {
  const via = graph.reach.get(suite.name);
  const steps = [file];
  for (let step = via.get(file); step; step = via.get(step)) steps.push(step);
  return steps.reverse().join(" -> ");
}

function missedSelections(batches) {
  const misses = [];
  for (const batch of batches) {
    const selection = batch.length === 1 ? selectOne(batch[0]) : selectFiles(batch);
    const required = new Map();
    for (const file of batch) {
      for (const suite of graph.suitesOf.get(file) ?? []) required.set(suite.name, [suite, file]);
    }
    for (const [suite, file] of required.values()) {
      if (!selects(selection, suite)) misses.push({ suite, file });
    }
  }
  return misses;
}

function report(misses, limit = 60) {
  const lines = misses
    .slice(0, limit)
    .map(({ suite, file }) => `${suite.job} ${suite.name}: ${chain(suite, file)}`);
  if (misses.length > limit) lines.push(`... and ${misses.length - limit} more`);
  return lines.join("\n");
}

const FULL = selectFiles(null);

function isFull(selection) {
  return JSON.stringify(selection) === JSON.stringify(FULL);
}

// A deterministic generator, so a failing batch reproduces from the seed.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function assertMonotone(batch, selection) {
  for (const file of batch) {
    const single = selectOne(file);
    for (const job of JOBS) {
      if (single[job]) NodeAssert.equal(selection[job], true, `${job} lost in batch with ${file}`);
    }
    if (single.test_web_install_rehearsal)
      NodeAssert.ok(selection.test_web_install_rehearsal || selection.test_web, file);
    const packagesSelected = new Set(JSON.parse(selection.test_packages));
    for (const name of JSON.parse(single.test_packages)) {
      NodeAssert.ok(packagesSelected.has(name), `${name} lost in batch with ${file}`);
    }
  }
}

NodeTest.test("the import scanner keeps finding the edges the selection depends on", () => {
  const has = (from, to) => graph.edges.get(from)?.has(to) === true;
  // Static, re-export, alias, dynamic-URL and package-export forms.
  NodeAssert.ok(has("apps/server/vite.config.ts", "vite.config.ts"));
  NodeAssert.ok(has("apps/server/vite.config.ts", "scripts/jones/tsrs/task-cache.ts"));
  NodeAssert.ok(has("vite.config.ts", "infra/task-cache/src/remoteCache.ts"));
  NodeAssert.ok(
    has(
      "apps/web/src/jones/installStatus/fleetRehearsalCommand.ts",
      "apps/server/src/jones/updates/installCloseoutCli.ts",
    ),
  );
  NodeAssert.ok(
    has("apps/mobile/app.config.test.ts", "apps/web/public/.well-known/assetlinks.json"),
  );
  NodeAssert.ok(
    [...(graph.edges.get("apps/web/src/main.tsx") ?? [])].some((target) =>
      target.startsWith("apps/web/src/"),
    ),
  );
  NodeAssert.ok(
    [...graph.edges.values()].some((targets) =>
      targets.has("packages/contracts/src/baseSchemas.ts"),
    ),
  );
  // Import text inside strings, templates and comments is not an import.
  NodeAssert.ok(
    ![
      ...(graph.edges.get("oxlint-plugin-t3code/rules/no-rpc-permission-bypass.test.ts") ?? []),
    ].some((target) => target.startsWith("packages/client-runtime/")),
  );
  const masked = sourceReferences(
    [
      "// import a from './comment';",
      "const s = 'import b from \"./string\"';",
      "const t = `require('./template')`;",
      "const r = /import c from '.\\/regex'/;",
      "import d from './real';",
      "export * from './reexport';",
      "await import(/* @vite-ignore */ './dynamic');",
      "vi.mock('./mocked');",
      "vi.importActual<{ omit: Omit<Shape, 'type'> }>('./typed');",
      "new URL('../asset.json', import.meta.url);",
    ].join("\n"),
  ).map(({ specifier }) => specifier);
  NodeAssert.deepEqual(masked.sort(), [
    "../asset.json",
    "./dynamic",
    "./mocked",
    "./real",
    "./reexport",
    "./typed",
  ]);
  // Resolution stays near complete, so an empty graph cannot pass vacuously.
  const resolvedShare = 1 - graph.unresolved.length / graph.relativeReferences;
  NodeAssert.ok(
    resolvedShare > 0.97,
    `only ${(resolvedShare * 100).toFixed(1)}% of relative references resolve:\n` +
      graph.unresolved
        .slice(0, 20)
        .map(({ from, specifier }) => `${from}: ${specifier}`)
        .join("\n"),
  );
  NodeAssert.ok(graph.suites.some((suite) => suite.job === "rust"));
  for (const job of [
    "test_server",
    "test_web",
    "test_desktop",
    "test_mobile",
    "test_client_runtime",
  ])
    NodeAssert.ok(
      graph.suites.some((suite) => suite.job === job),
      job,
    );
});

NodeTest.test("every tracked file a suite transitively imports selects that suite", () => {
  const misses = missedSelections(graph.tracked.map((file) => [file]));
  NodeAssert.equal(
    misses.length,
    0,
    `linux-changes.cjs skips importing suites:\n${report(misses)}`,
  );
});

NodeTest.test("hosted server scheduling changes require full Linux qualification", () => {
  for (const file of [
    "server-hosted-lanes.mjs",
    "server-hosted-parallel.vitest.mjs",
    "server-hosted-run.mjs",
  ]) {
    NodeAssert.ok(isFull(selectOne("scripts/jones/ci/" + file)), file);
  }
});

NodeTest.test("root manifests, lockfile, tsconfigs and Vite configs select the full graph", () => {
  const rootConfigs = graph.tracked.filter((file) =>
    /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json|vite\.config\.[cm]?[jt]s|\.pnpmfile\.cjs)$/.test(
      file,
    ),
  );
  for (const file of ["package.json", "pnpm-lock.yaml", "tsconfig.base.json", "vite.config.ts"]) {
    NodeAssert.ok(rootConfigs.includes(file), file);
  }
  const manifests = packages.map((pkg) => `${pkg.dir}/package.json`);
  for (const file of [...rootConfigs, ...manifests]) {
    NodeAssert.ok(isFull(selectOne(file)), `${file} must select every job`);
  }
});

NodeTest.test("a file shared by several suites' configs selects every one of them", () => {
  const sharedBy = new Map();
  for (const suite of graph.suites) {
    for (const file of graph.configReach.get(suite.name).keys()) {
      if (!sharedBy.has(file)) sharedBy.set(file, []);
      sharedBy.get(file).push(suite);
    }
  }
  const shared = [...sharedBy].filter(([, suites]) => suites.length > 1);
  // The task cache helper is imported by nearly every workspace Vite config.
  const taskCache = sharedBy.get("scripts/jones/tsrs/task-cache.ts") ?? [];
  NodeAssert.ok(taskCache.length > 30, `task-cache.ts reached by ${taskCache.length} configs`);
  const misses = [];
  for (const [file, suites] of shared) {
    const selection = selectOne(file);
    for (const suite of suites) if (!selects(selection, suite)) misses.push({ suite, file });
  }
  NodeAssert.equal(misses.length, 0, `shared config misses:\n${report(misses)}`);
});

NodeTest.test("multi-file batches select the union of their files' suites", () => {
  const next = random(0x6a6f6e65);
  const candidates = graph.tracked.filter((file) => !VENDORED.test(file));
  const batches = [];
  for (let index = 0; index < 300; index++) {
    const size = 2 + Math.floor(next() * 11);
    batches.push(
      Array.from({ length: size }, () => candidates[Math.floor(next() * candidates.length)]),
    );
  }
  // Pairs that each select a narrow, different suite.
  batches.push(
    ["apps/web/src/main.tsx", "apps/desktop/src/main.ts"],
    ["apps/mobile/src/app.tsx", "packages/client-runtime/src/index.ts", "docs/README.md"],
    ["native/resource-monitor/src/main.rs", "packages/provider-pi/src/index.ts"],
  );
  const misses = missedSelections(batches);
  NodeAssert.equal(misses.length, 0, `batch misses:\n${report(misses)}`);
  for (const batch of batches) assertMonotone(batch, selectFiles(batch));
});

NodeTest.test("recent history's changed-path sets select every suite their files reach", () => {
  // Merge commits are compared with their first parent: one set per merged PR.
  // A shallow CI checkout yields its single commit as a whole-tree set.
  const log = git([
    "log",
    "-n",
    "100",
    "--first-parent",
    "--diff-merges=first-parent",
    "--root",
    "--no-renames",
    "--name-only",
    "--format=%x00%H",
    "HEAD",
  ]);
  const batches = log
    .split("\0")
    .map((entry) => entry.trim().split("\n").slice(1).filter(Boolean))
    .filter((files) => files.length > 0);
  NodeAssert.ok(batches.length > 0, "no historical changed-path sets");
  const misses = missedSelections(batches);
  NodeAssert.equal(misses.length, 0, `historical misses:\n${report(misses)}`);
  for (const batch of batches) assertMonotone(batch, selectFiles(batch));
});

NodeTest.test("missing, unreadable or empty change evidence never silently skips jobs", () => {
  for (const job of JOBS) NodeAssert.equal(FULL[job], true, job);
  NodeAssert.equal(FULL.test_web_install_rehearsal, false);
  const batch = packages.filter((pkg) => pkg.hasTest && !OWN_JOB[pkg.name]).map((pkg) => pkg.name);
  NodeAssert.deepEqual(JSON.parse(FULL.test_packages).sort(), batch.sort());

  // An exact PR diff that lists no paths is not evidence that nothing changed.
  const event = {
    repository: { full_name: "Jones-Systems/Jones-Code", default_branch: "main" },
    pull_request: {
      number: 7,
      base: { sha: "a".repeat(40), ref: "main" },
      head: { sha: "b".repeat(40) },
    },
  };
  const empty = changedPaths("pull_request", event, (command, args, options) => {
    if (command === "gh") return JSON.stringify(event.pull_request);
    if (args[0] === "cat-file") {
      return options.input
        .trimEnd()
        .split("\n")
        .map((sha) => `${sha} commit\n`)
        .join("");
    }
    return "";
  });
  NodeAssert.equal(empty.files, null, empty.reason);
  NodeAssert.ok(isFull(selectFiles(empty.files)));

  // The CLI itself falls back to every job when the event cannot be read.
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linux-changes-diff-"));
  try {
    const malformed = NodePath.join(scratch, "malformed.json");
    NodeFS.writeFileSync(malformed, "{");
    for (const eventPath of [NodePath.join(scratch, "missing.json"), malformed]) {
      const output = NodePath.join(scratch, "output.txt");
      NodeFS.writeFileSync(output, "");
      const result = NodeChildProcess.spawnSync(process.execPath, [CLASSIFIER], {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_OUTPUT: output,
        },
      });
      NodeAssert.equal(result.status, 0, result.stderr);
      const outputs = Object.fromEntries(
        NodeFS.readFileSync(output, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => line.split(/=(.*)/s).slice(0, 2)),
      );
      for (const job of JOBS) NodeAssert.equal(outputs[job], "true", `${eventPath}: ${job}`);
      NodeAssert.equal(outputs.test_packages, FULL.test_packages);
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
});
