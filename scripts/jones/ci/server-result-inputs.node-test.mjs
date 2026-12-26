import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeZlib from "node:zlib";
import { createServerInputs, serverInputDefaults, serverInputs } from "./server-result-inputs.mjs";
import {
  buildManifest,
  canonicalRepository,
  encodeEnvelope,
  manifestKey,
  manifestSchema,
  sha256,
  valueLimit,
} from "./server-result-manifest.mjs";

const toolchain = {
  node: "v26.15.1",
  platform: "linux",
  arch: "x64",
  vitePlus: "1.9.0",
  vitest: "4.1.0",
};
const startup = "apps/server/src/jones/serverTestStartup/";
const configHelpers = [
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
];

// A repository small enough to read in full, with every shared file the digest names.
const base = {
  ...Object.fromEntries(configHelpers.map((file) => [file, "{}\n"])),
  "pnpm-lock.yaml": "lockfileVersion: 9\n",
  "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
  "package.json": '{"name":"root"}\n',
  "tsconfig.base.json": "{}",
  "apps/server/tsconfig.json": '{"extends":"../../tsconfig.base.json"}',
  "packages/shared/src/testing/longTempDir.ts": 'import "../HostProcess.ts";',
  "packages/shared/src/HostProcess.ts": "export {};",
  "packages/shared/src/testing/gitEnv.ts": 'import "./gitRepositoryEnv.ts";',
  "packages/shared/src/testing/gitRepositoryEnv.ts": "export {};",
  "packages/shared/src/testing/providerEnv.ts": "export {};",
  "packages/shared/src/testing/i18n.ts": "export {};",
  "vite.config.ts": "export default {};\n",
  "apps/server/package.json": '{"name":"t3"}\n',
  "apps/server/vite.config.ts": "export default { test: {} };\n",
  "scripts/lib/sharded-tests.ts": "export const shard = 1;\n",
  "scripts/jones/ci/server-hosted-lanes.mjs": "export const lanes = 1;\n",
  "scripts/jones/ci/server-hosted-parallel.vitest.mjs": "export default {};\n",
  "scripts/jones/ci/server-hosted-pure-leaks.setup.mjs": "export {};\n",
  [startup + "migrationTemplateStore.globalSetup.ts"]:
    'import { store } from "./migrationTemplateStore.ts";\nexport default () => store;\n',
  [startup + "migrationTemplateStore.ts"]: "export const store = 1;\n",
  [startup + "compileCache.setup.ts"]: "export const cache = 1;\n",
  [startup + "compileCacheEnv.ts"]: "export const env = 1;\n",
  [startup + "migrationTemplate.setup.ts"]: "export const template = 1;\n",
  "apps/server/src/testUtils/gitConfig.setup.ts": "export const git = 1;\n",
  "apps/server/src/testUtils/managedServiceEnv.setup.ts": "export const managed = 1;\n",
  "apps/server/src/feature.ts":
    'import { helper } from "./helper.ts";\nexport const feature = () => helper();\n',
  "apps/server/src/helper.ts": "export const helper = () => 1;\n",
  "apps/server/src/feature.test.ts": 'import { feature } from "./feature.ts";\nfeature();\n',
  "apps/server/src/other.test.ts": 'import { other } from "./other.ts";\nother();\n',
  "apps/server/src/other.ts": "export const other = () => 2;\n",
};

function repository(t, extra = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-inputs-")),
  );
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({ ...base, ...extra })) write(root, file, content);
  return root;
}
function write(root, file, content) {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, file), content);
}
const inspector = (root, overrides = {}) =>
  createServerInputs({
    ...serverInputDefaults(root),
    implementationFiles: [],
    toolchain,
    ...overrides,
  });
function digest(root, test = "src/feature.test.ts", overrides) {
  const result = inspector(root, overrides).inspect(test);
  NodeAssert.ok(result.eligible, JSON.stringify(result));
  NodeAssert.match(result.inputDigest, /^[a-f0-9]{64}$/);
  return result.inputDigest;
}
const append = (root, file) => NodeFS.appendFileSync(NodePath.join(root, file), "\n// changed\n");

NodeTest.test("a test's input digest is stable and names its transitive imports", (t) => {
  const root = repository(t);
  const result = inspector(root).inspect("src/feature.test.ts");
  NodeAssert.ok(result.eligible);
  NodeAssert.equal(result.inputDigest, digest(root));
  NodeAssert.equal(result.inputs, 3);
  NodeAssert.notEqual(digest(root, "src/other.test.ts"), result.inputDigest);
});

NodeTest.test("the digest changes with the test, a transitive import or nothing else", (t) => {
  const root = repository(t);
  const before = { feature: digest(root), other: digest(root, "src/other.test.ts") };
  append(root, "apps/server/src/feature.test.ts");
  NodeAssert.notEqual(digest(root), before.feature);
  NodeAssert.equal(digest(root, "src/other.test.ts"), before.other);

  const next = repository(t);
  append(next, "apps/server/src/helper.ts");
  NodeAssert.notEqual(digest(next), before.feature);
  NodeAssert.equal(digest(next, "src/other.test.ts"), before.other);

  // A file nothing imports does not matter.
  const unrelated = repository(t, { "apps/server/src/unused.ts": "export const unused = 1;\n" });
  NodeAssert.equal(digest(unrelated), before.feature);
  append(unrelated, "apps/server/src/unused.ts");
  NodeAssert.equal(digest(unrelated), before.feature);
});

const claudeAdapter = "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts";
const claudeLaunch = "apps/server/src/jones/provider/claudeHistoryWorkerLaunch.ts";
const claudeEntry = "apps/server/src/claude-history-worker.ts";
const claudeWorker = "apps/server/src/claudeHistoryWorker.ts";
const claudeCommand = "apps/server/src/cli/claudeHistory.ts";

function lockedPackages(packages) {
  return {
    "pnpm-lock.yaml": packages.map((name) => "  '" + name + "@1.0.0': {}").join("\n"),
    ...Object.fromEntries(
      packages.map((name) => [
        "node_modules/" + name + "/package.json",
        JSON.stringify({ name, version: "1.0.0" }),
      ]),
    ),
  };
}

function claudeRepository(t) {
  // Exercise the exact pinned launch and its worker imports with a small editable caller.
  const source = (file) =>
    NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "../../..", file), "utf8");
  return repository(t, {
    ...lockedPackages([
      "effect",
      "@anthropic-ai/claude-agent-sdk",
      "@t3tools/provider-core",
      "@t3tools/shared",
    ]),
    "apps/server/src/feature.ts": 'import "./orchestration-v2/Adapters/ClaudeAdapter.ts";',
    [claudeAdapter]: 'import "../../jones/provider/claudeHistoryWorkerLaunch.ts";',
    [claudeLaunch]: source(claudeLaunch),
    [claudeEntry]: source(claudeEntry),
    [claudeWorker]: source(claudeWorker),
    [claudeCommand]: source(claudeCommand),
  });
}

NodeTest.test(
  "Claude adapter edits change importing tests' digests without losing eligibility",
  (t) => {
    const root = claudeRepository(t);
    const before = digest(root);
    const unrelated = digest(root, "src/other.test.ts");
    append(root, claudeAdapter);
    NodeAssert.notEqual(digest(root), before);
    NodeAssert.equal(digest(root, "src/other.test.ts"), unrelated);

    // The adapter itself has no permission to pass a checkout path to another process.
    write(
      root,
      claudeAdapter,
      'ChildProcess.make("node", [new URL("./other.ts", import.meta.url)]);',
    );
    const result = inspector(root).inspect("src/feature.test.ts");
    NodeAssert.equal(result.reason, "anchored-path-escape:" + claudeAdapter + ":1");
  },
);

NodeTest.test("only the reviewed Claude history launch can pass the worker path", (t) => {
  const root = claudeRepository(t);
  const launch = NodeFS.readFileSync(NodePath.join(root, claudeLaunch), "utf8");
  for (const edit of [
    launch.replace('ELECTRON_RUN_AS_NODE: "1"', 'ELECTRON_RUN_AS_NODE: "0"'),
    launch.replace("--experimental-strip-types", "--no-warnings"),
  ]) {
    write(root, claudeLaunch, edit);
    const result = inspector(root).inspect("src/feature.test.ts");
    NodeAssert.equal(result.eligible, false);
    NodeAssert.ok(
      result.reason.startsWith("anchored-path-escape:" + claudeLaunch + ":"),
      result.reason,
    );
  }
});

NodeTest.test(
  "Claude history entrypoints and worker imports invalidate the importing test",
  (t) => {
    const root = claudeRepository(t);
    for (const file of [claudeEntry, claudeWorker, claudeCommand]) {
      const before = digest(root);
      append(root, file);
      NodeAssert.notEqual(digest(root), before, file);
    }
    const withoutBundle = digest(root);
    write(root, "apps/server/src/jones/provider/claude-history-worker.mjs", "export {};");
    NodeAssert.notEqual(digest(root), withoutBundle);
    write(root, claudeWorker, "await import(process.argv[2]);");
    NodeAssert.equal(
      inspector(root).inspect("src/feature.test.ts").reason,
      "dynamic-import:" + claudeWorker,
    );
  },
);

NodeTest.test("every shared setup, configuration and lock file invalidates every test", (t) => {
  const shared = [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "vite.config.ts",
    "tsconfig.base.json",
    "apps/server/tsconfig.json",
    "packages/shared/src/testing/longTempDir.ts",
    "packages/shared/src/HostProcess.ts",
    "packages/shared/src/testing/gitEnv.ts",
    "packages/shared/src/testing/gitRepositoryEnv.ts",
    "packages/shared/src/testing/providerEnv.ts",
    "packages/shared/src/testing/i18n.ts",
    "apps/server/package.json",
    "apps/server/vite.config.ts",
    ...configHelpers,
    "scripts/lib/sharded-tests.ts",
    "scripts/jones/ci/server-hosted-lanes.mjs",
    "scripts/jones/ci/server-hosted-parallel.vitest.mjs",
    "scripts/jones/ci/server-hosted-pure-leaks.setup.mjs",
    startup + "migrationTemplateStore.globalSetup.ts",
    startup + "migrationTemplateStore.ts",
    startup + "compileCache.setup.ts",
    startup + "compileCacheEnv.ts",
    startup + "migrationTemplate.setup.ts",
    "apps/server/src/testUtils/gitConfig.setup.ts",
    "apps/server/src/testUtils/managedServiceEnv.setup.ts",
  ];
  const root = repository(t);
  const before = [digest(root), digest(root, "src/other.test.ts")];
  for (const file of shared) {
    const changed = repository(t);
    append(changed, file);
    NodeAssert.notEqual(digest(changed), before[0], file);
    NodeAssert.notEqual(digest(changed, "src/other.test.ts"), before[1], file);
  }
});

NodeTest.test("the toolchain and the digest implementation are inputs", (t) => {
  const root = repository(t);
  const before = digest(root);
  for (const change of [
    { node: "v26.15.2" },
    { platform: "darwin" },
    { arch: "arm64" },
    { vitePlus: "1.10.0" },
    { vitest: "4.2.0" },
  ])
    NodeAssert.notEqual(
      digest(root, "src/feature.test.ts", { toolchain: { ...toolchain, ...change } }),
      before,
    );
  const implementation = repository(t, {
    "scripts/jones/ci/digest-implementation.mjs": "export const v = 1;\n",
  });
  const options = { implementationFiles: ["scripts/jones/ci/digest-implementation.mjs"] };
  const first = digest(implementation, "src/feature.test.ts", options);
  NodeAssert.notEqual(first, before);
  append(implementation, "scripts/jones/ci/digest-implementation.mjs");
  NodeAssert.notEqual(digest(implementation, "src/feature.test.ts", options), first);
});

NodeTest.test("files and directories a test names by path are inputs", (t) => {
  const reader = `import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
export const data = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "fixtures/data.json"), "utf8");
export const tree = NodeFS.readdirSync(new URL("./fixtures/tree", import.meta.url));
`;
  const root = repository(t, {
    "apps/server/src/fixtures/data.json": '{"a":1}\n',
    "apps/server/src/fixtures/tree/one.txt": "one\n",
    "apps/server/src/fixtures/tree/nested/two.txt": "two\n",
    "apps/server/src/reader.ts": reader,
    "apps/server/src/reader.test.ts": 'import { data } from "./reader.ts";\ndata;\n',
  });
  const before = digest(root, "src/reader.test.ts");
  append(root, "apps/server/src/fixtures/data.json");
  const afterData = digest(root, "src/reader.test.ts");
  NodeAssert.notEqual(afterData, before);
  append(root, "apps/server/src/fixtures/tree/nested/two.txt");
  const afterTree = digest(root, "src/reader.test.ts");
  NodeAssert.notEqual(afterTree, afterData);
  write(root, "apps/server/src/fixtures/tree/three.txt", "three\n");
  NodeAssert.notEqual(digest(root, "src/reader.test.ts"), afterTree);
  // The unrelated test never reads those fixtures.
  NodeAssert.equal(digest(root, "src/other.test.ts"), digest(repository(t), "src/other.test.ts"));
});

function configFixture(packages = []) {
  return {
    ...lockedPackages(["effect", "@t3tools/shared", ...packages]),
    "apps/server/src/config.ts": NodeFS.readFileSync(
      new URL("../../../apps/server/src/config.ts", import.meta.url),
    ),
    "apps/server/src/attachmentStore.ts": "export {};",
    "apps/server/src/noCopyOnWrite.ts": "export {};",
    "apps/server/src/jones/serverParallelism/config.ts": "export {};",
    "apps/server/src/jones/updates/configComposition.ts": "export {};",
  };
}

NodeTest.test(
  "only the pinned Git fixtures ignore the checkout index and explicit metadata reads run fresh",
  (t) => {
    const file = "apps/server/src/git/GitManager.test.ts";
    const source = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../../..", file),
      "utf8",
    );
    const root = repository(t, {
      [file]: source,
      ...Object.fromEntries(
        Array.from(source.matchAll(/from "(\.[^"]+)"/g), ([, name]) => {
          const path = NodePath.join(NodePath.dirname(file), name);
          NodeAssert.ok(path.startsWith("apps/server/"));
          return [path, "export {};"];
        }),
      ),
      ...configFixture([
        "@t3tools/contracts",
        "@effect/platform-node",
        "@effect/vitest",
        "vite-plus",
        "@t3tools/provider-core",
        "@t3tools/source-control-core",
      ]),
      ".git/index": "checkout",
      ".git/hooks/pre-commit": "hook",
      ".github/workflows/example.yml": "workflow",
      "apps/server/src/feature.test.ts": `
      const here = import.meta.url;
      const fixtures = [".git/index", ".git/hooks", "../../../.git", "../../../.git/index",
        ".github/workflows/example.yml"];`,
    });
    NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^git-metadata:/);
    write(
      root,
      "apps/server/src/feature.test.ts",
      `
      import "./git/GitManager.test.ts";
      const here = import.meta.url;
      const workflow = ".github/workflows/example.yml";`,
    );
    const before = digest(root);
    append(root, ".git/index");
    append(root, ".git/hooks/pre-commit");
    NodeAssert.equal(digest(root), before);
    append(root, ".github/workflows/example.yml");
    NodeAssert.notEqual(digest(root), before);
    append(root, file);
    NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^git-metadata:/);
    for (const target of [
      'new URL("../../../.git/index", import.meta.url)',
      '"../../.git/index"',
    ]) {
      write(
        root,
        "apps/server/src/feature.test.ts",
        'import * as fs from "node:fs"; fs.readFileSync(' + target + ");",
      );
      NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^git-metadata:/);
    }
  },
);

NodeTest.test("composed and symlinked checkout metadata reads run fresh", (t) => {
  const root = repository(t, { ".git/HEAD": "ref: refs/heads/main\n" });
  NodeFS.symlinkSync("../../.git", NodePath.join(root, "apps/server/metadata"), "dir");
  const prelude = `
    import * as fs from "node:fs";
    import * as path from "node:path";
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    const root = "../..";
  `;
  for (const target of [
    'path.resolve("../..", ".git/HEAD")',
    'path.join("../..", ".git/HEAD")',
    'path.join(path.resolve(root), ".git", "HEAD")',
    'path.join(root, ".git", "HEAD")',
    '"metadata/HEAD"',
    'path.resolve("metadata", "HEAD")',
    'path.join("metadata", "HEAD")',
  ]) {
    write(root, "apps/server/src/feature.ts", prelude + `fs.readFileSync(${target});`);
    const result = inspector(root).inspect("src/feature.test.ts");
    NodeAssert.equal(result.eligible, false, target);
    NodeAssert.match(result.reason, /^git-metadata:/, target);
  }
  write(
    root,
    "apps/server/src/feature.ts",
    prelude + 'const head = path.join(root, ".git", "HEAD"); fs.readFileSync(head);',
  );
  NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^git-metadata:/);
  write(
    root,
    "apps/server/src/feature.ts",
    prelude + 'const head = path.join(root, ".git", "HEAD"); export const fixture = head;',
  );
  NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^git-metadata:/);
  write(
    root,
    "apps/server/src/feature.ts",
    prelude + 'export const fixture = path.join(temp, ".git", "HEAD");',
  );
  digest(root);
});

NodeTest.test("unreviewed Git metadata literals run fresh independently of the reader", (t) => {
  const root = repository(t, {
    ...lockedPackages(["effect"]),
    ".git/HEAD": "ref: refs/heads/main\n",
    ".git/refs/heads/main": "commit",
  });
  for (const read of [
    `import * as Effect from "effect/Effect";
      import * as FileSystem from "effect/FileSystem";
      import * as Path from "effect/Path";
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        Effect.flatMap(Path.Path, (path) => fs.readFileString(path.resolve("../..", ".git/HEAD"))));`,
    'fs.readFileSync(path.normalize(path.resolve("../..", ".git/HEAD")));',
    'const read = fs.readFileSync; read(path.resolve("../..", ".git/HEAD"));',
    'fs.readFileSync("../../" + ".git/HEAD");',
    'fs.readFileSync("../../" + "\\x2egit/HEAD");',
    "fs.readFileSync(`${root}/.git/HEAD`);",
    "fs.readFileSync(`../../.git/refs/heads/${branch}`);",
    'fs.readFileSync(path.join("../..", ".git/refs", branch));',
  ]) {
    write(
      root,
      "apps/server/src/feature.ts",
      `
      import * as fs from "node:fs";
      import * as path from "node:path";
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      const root = "../..";
      const branch = "main";
      ${read}`,
    );
    const result = inspector(root).inspect("src/feature.test.ts");
    NodeAssert.equal(result.eligible, false, read);
    NodeAssert.match(result.reason, /^git-metadata:/, read);
  }
});

NodeTest.test("invalid and overlong path probes make only their owner run fresh", (t) => {
  for (const path of ["bad\\0path", "x".repeat(300), "./" + "x".repeat(300)]) {
    const root = repository(t, {
      "apps/server/src/feature.ts": `
        import * as fs from "node:fs";
        import * as assert from "node:assert";
        assert.throws(() => fs.readFileSync("${path}"));`,
    });
    const inputs = inspector(root);
    NodeAssert.match(inputs.inspect(path.replace("\\0", "\0")).reason, /^invalid-path:/);
    for (let i = 0; i < 2; i++) {
      const result = inputs.inspect("src/feature.test.ts");
      NodeAssert.equal(result.eligible, false);
      NodeAssert.match(result.reason, /^invalid-path:apps\/server\/src\/feature\.ts$/);
    }
    NodeAssert.ok(inputs.inspect("src/other.test.ts").eligible);
  }
});

NodeTest.test("only the pinned migration scan limits shared inputs to non-test TypeScript", (t) => {
  const setup = startup + "migrationTemplateStore.globalSetup.ts";
  const store = "apps/server/src/jones/persistence/migrationTemplateStore.ts";
  const production = (file) =>
    NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "../../..", file), "utf8");
  const persistence = "apps/server/src/persistence/";
  const root = repository(t, {
    [setup]: production(setup),
    [store]: production(store),
    [persistence + "Migrations.test.ts"]: "export {};",
    [persistence + "nested/seed.sql"]: "seed",
    [persistence + "nested/schema.ts"]: "export {};",
    "apps/server/src/reader.ts":
      'import * as fs from "node:fs"; fs.readdirSync(new URL("./persistence",import.meta.url));',
    "apps/server/src/reader.test.ts": 'import "./reader.ts";',
  });
  const initial = digest(root);
  const direct = digest(root, "src/persistence/Migrations.test.ts");
  const reader = digest(root, "src/reader.test.ts");
  append(root, persistence + "Migrations.test.ts");
  NodeAssert.equal(digest(root), initial);
  NodeAssert.notEqual(digest(root, "src/persistence/Migrations.test.ts"), direct);
  NodeAssert.notEqual(digest(root, "src/reader.test.ts"), reader);
  append(root, persistence + "nested/seed.sql");
  NodeAssert.equal(digest(root), initial);
  append(root, persistence + "nested/schema.ts");
  const changed = digest(root);
  NodeAssert.notEqual(changed, initial);
  write(root, "apps/server/src/jones/persistence/new.ts", "export {};");
  NodeAssert.notEqual(digest(root), changed);
  append(root, store);
  NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^shared-inputs:/);
  write(root, store, production(store));
  for (let i = 0; i < 400; i++) write(root, persistence + i + ".test.ts", "");
  NodeAssert.match(inspector(root).shared().problem, /^tree-too-large:/);
});

NodeTest.test(
  "a changed qualified runtime still tracks checkout reads alongside createRequire",
  (t) => {
    const workflow = ".github/workflows/artifact-desktop-mac.yml";
    const root = repository(t, {
      [workflow]: "before",
      "apps/server/src/feature.test.ts": 'import "./jones/cloud/qualifiedRuntime.ts";',
      "apps/server/src/jones/cloud/qualifiedRuntime.ts": `
      import * as NodeModule from "node:module";
      import * as fs from "node:fs";
      const load = NodeModule.createRequire(import.meta.url);
      fs.readFileSync(new URL("../../../../../${workflow}", import.meta.url));`,
    });
    const before = digest(root);
    append(root, workflow);
    NodeAssert.notEqual(digest(root), before);
  },
);

NodeTest.test("the MCP cwd exception cannot escape through callers or forwarded options", (t) => {
  const from = '"../testkit/McpToolkitSupport.ts"';
  const namespace = "import * as M from " + from + "; ";
  const named = "import {makeMcpTestBaseLayer as make} from " + from + "; ";
  const root = repository(t, {
    "apps/server/testkit/McpToolkitSupport.ts": "export const makeMcpTestBaseLayer = () => {};",
  });
  for (const caller of [
    namespace + 'M.makeMcpTestBaseLayer({name:"fixture"})',
    named + "make()",
    named + "make({...(settings ? {settings} : {})})",
  ]) {
    write(root, "apps/server/src/feature.test.ts", caller);
    digest(root);
  }
  for (const caller of [
    namespace + "M.makeMcpTestBaseLayer({baseDir:process.cwd()})",
    named + 'make({"baseDir":"../../apps"})',
    named + "make({[key]:dir})",
    named + "make({...options})",
    named + "make({...(flag ? {baseDir:dir} : {})})",
    named + "make({__proto__:options})",
    named + "make(options)",
    named + "export {make}",
    namespace + "const fn=M.makeMcpTestBaseLayer; fn(options)",
    namespace + "const other=M; other.makeMcpTestBaseLayer(options)",
    namespace + "M[name](options)",
    "export * from " + from,
    "const M = await import(" + from + "); M.makeMcpTestBaseLayer(options)",
    "require(" + from + ").makeMcpTestBaseLayer(options)",
  ]) {
    write(root, "apps/server/src/feature.test.ts", caller);
    const result = inspector(root).inspect("src/feature.test.ts");
    NodeAssert.equal(result.eligible, false, caller);
    NodeAssert.match(result.reason, /^(?:anchored-path-escape|unverified-mcp-base):/, caller);
  }
});

NodeTest.test("unreviewed ServerConfig receivers and Bun imports run fresh", (t) => {
  const root = repository(t, {
    "apps/server/src/config.ts": "export const ServerConfig = {};",
    "apps/server/src/feature.test.ts":
      'import * as C from "./config.ts"; C.ServerConfig.layerTest(process.cwd(),{prefix:"test"});',
    "apps/server/src/conversations/open.ts": 'import "bun:sqlite";',
    "apps/server/src/open.test.ts": 'import "./conversations/open.ts";',
  });
  NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^anchored-path-escape:/);
  NodeAssert.match(inspector(root).inspect("src/open.test.ts").reason, /^unresolved-import:/);
  write(
    root,
    "apps/server/src/config.ts",
    NodeFS.readFileSync(new URL("../../../apps/server/src/config.ts", import.meta.url)),
  );
  for (const call of [
    'C.Other.layerTest(process.cwd(),{prefix:"test"})',
    "C.ServerConfig.layerTest(process.cwd(),import.meta.dirname)",
    'function use(process) { C.ServerConfig.layerTest(process.cwd(),{prefix:"test"}) }',
    'C.ServerConfig.layerTest(options?.baseDir ?? process.cwd(),{prefix:"test"})',
  ]) {
    write(root, "apps/server/src/feature.test.ts", 'import * as C from "./config.ts"; ' + call);
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^anchored-path-escape:/,
      call,
    );
  }
});

NodeTest.test("layerTest never treats a checkout or unproven base directory as scratch", (t) => {
  const root = repository(t, {
    ...configFixture(),
    "apps/server/testkit/fixtures/example/data.txt": "fixture",
  });
  for (const receiver of ["C", "C.ServerConfig"]) {
    const caller = (base) => `
      import * as C from "./config.ts";
      import * as path from "node:path";
      import * as FileSystem from "effect/FileSystem";
      const relative = "testkit/fixtures/example";
      function* use(options, other) {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ directory: relative });
        const fake = yield* other.makeTempDirectoryScoped();
        const temp = yield* fs.makeTempDirectoryScoped({ prefix: "scratch-" });
        const real = yield* fs.realPath(temp);
        ${receiver}.layerTest(process.cwd(), ${base});
      }`;
    write(root, "apps/server/src/feature.test.ts", caller('{ prefix: "scratch-" }'));
    digest(root);
    for (const base of [
      '"testkit/fixtures/example"',
      'path.resolve("testkit/fixtures/example")',
      'path.join("testkit", "fixtures", "example")',
      "relative",
      "options.baseDir",
      'options.baseDir ?? { prefix: "scratch-" }',
      "directory",
      "fake",
      "temp",
      "real",
      '{prefix: "scratch-", ...options}',
    ]) {
      write(root, "apps/server/src/feature.test.ts", caller(base));
      const result = inspector(root).inspect("src/feature.test.ts");
      NodeAssert.equal(result.eligible, false, base);
      NodeAssert.match(
        result.reason,
        /^anchored-path-escape:apps\/server\/src\/feature\.test\.ts:/,
        base,
      );
    }
  }
});

NodeTest.test(
  "an injected filesystem can redirect a scoped test directory into the checkout",
  (t) => {
    const root = repository(t, {
      ...configFixture(),
      "apps/server/testkit/fixtures/example/data.txt": "fixture",
    });
    for (const argument of ["base", '{ prefix: "scratch-" }']) {
      // Use the exact path of a reviewed caller, with changed source.
      write(
        root,
        "apps/server/src/environmentTheme.test.ts",
        `
      import * as C from "./config.ts";
      import * as FileSystem from "effect/FileSystem";
      import * as Effect from "effect/Effect";
      const fake = FileSystem.makeNoop({
        makeTempDirectoryScoped: () => Effect.succeed("testkit/fixtures/example")
      });
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped();
        return C.ServerConfig.layerTest(process.cwd(), ${argument});
      }).pipe(Effect.provideService(FileSystem.FileSystem, fake));`,
      );
      NodeAssert.match(
        inspector(root).inspect("src/environmentTheme.test.ts").reason,
        /^anchored-path-escape:/,
      );
    }
  },
);

NodeTest.test("static, literal dynamic, re-exported and resolved imports are all followed", (t) => {
  const files = {
    "apps/server/src/graph.test.ts": [
      'import type { Shape } from "./types.ts";',
      'export * from "./reexport.ts";',
      'const lazy = await import("./lazy.ts");',
      'const url = new URL("./asset.txt", import.meta.url);',
      'import.meta.resolve("./resolved.ts");',
      "lazy; url;",
    ].join("\n"),
    "apps/server/src/types.ts": "export interface Shape { a: 1 }\n",
    "apps/server/src/reexport.ts": "export const reexport = 1;\n",
    "apps/server/src/lazy.ts": "export const lazy = 1;\n",
    "apps/server/src/asset.txt": "asset\n",
    "apps/server/src/resolved.ts": "export const resolved = 1;\n",
  };
  for (const file of ["types.ts", "reexport.ts", "lazy.ts", "asset.txt", "resolved.ts"]) {
    const root = repository(t, files);
    const before = digest(root, "src/graph.test.ts");
    append(root, "apps/server/src/" + file);
    NodeAssert.notEqual(digest(root, "src/graph.test.ts"), before, file);
  }
});

NodeTest.test("only declaration-level type imports and exports stop runtime traversal", (t) => {
  const inline = "src/inline-types.test.ts";
  const erased = "src/erased-types.test.ts";
  const inlineExport = "src/inline-type-export.test.ts";
  const erasedExport = "src/erased-type-export.test.ts";
  const root = repository(t, {
    ["apps/server/" + inline]: 'import { type T } from "./type-source.ts";',
    ["apps/server/" + erased]:
      'import /* declaration modifier */ type { T } from "./type-source.ts";\nimport.meta.url;',
    ["apps/server/" + inlineExport]: 'export { type T } from "./type-source.ts";',
    ["apps/server/" + erasedExport]: 'export type { T } from "./type-source.ts";\nimport.meta.url;',
    "apps/server/src/type-source.ts": 'import "./side-effect.ts";\nexport type T = string;',
    "apps/server/src/side-effect.ts": "export {};",
  });
  const tests = [inline, erased, inlineExport, erasedExport];
  const before = tests.map((file) => digest(root, file));
  append(root, "apps/server/src/side-effect.ts");
  NodeAssert.notEqual(digest(root, inline), before[0]);
  NodeAssert.equal(digest(root, erased), before[1]);
  NodeAssert.notEqual(digest(root, inlineExport), before[2]);
  NodeAssert.equal(digest(root, erasedExport), before[3]);
});

NodeTest.test("unresolvable dynamic inputs make a test ineligible instead of guessed", (t) => {
  const cases = [
    ["dynamic-import", "const name = process.argv[2];\nawait import(name);\n"],
    ["dynamic-import", "await import(`./generated/${process.argv[2]}.ts`);\n"],
    ["dynamic-require", "const name = process.argv[2];\nrequire(name);\n"],
    ["dynamic-import", 'await import(globalThis.moduleName ?? "./x.ts");\n'],
    ["import-meta-lookup", 'const modules = import.meta.glob("./cases/*.ts");\nmodules;\n'],
  ];
  for (const [kind, source] of cases) {
    const root = repository(t, { "apps/server/src/helper.ts": source });
    const result = inspector(root).inspect("src/feature.test.ts");
    NodeAssert.equal(result.eligible, false, source);
    NodeAssert.ok(result.reason.startsWith(kind + ":"), `${kind}: ${result.reason}`);
    NodeAssert.ok(Array.isArray(result.chain) && result.chain.length > 0);
    // The test that does not reach it is unaffected.
    NodeAssert.ok(inspector(root).inspect("src/other.test.ts").eligible);
  }
  // The same expression in the test itself.
  const direct = repository(t, {
    "apps/server/src/feature.test.ts": "await import(process.env.X);\n",
  });
  NodeAssert.equal(inspector(direct).inspect("src/feature.test.ts").eligible, false);
});

NodeTest.test(
  "a vetted computed import is accepted only for the exact reviewed expression",
  (t) => {
    const source =
      'import * as NodeURL from "node:url";\nexport const load = (entry) => import(NodeURL.pathToFileURL(entry).href);\n';
    const reviewed = { "apps/server/src/helper.ts": ["NodeURL.pathToFileURL(entry).href"] };
    const root = repository(t, { "apps/server/src/helper.ts": source });
    NodeAssert.equal(inspector(root).inspect("src/feature.test.ts").eligible, false);
    const options = { computedImports: reviewed };
    NodeAssert.equal(inspector(root, options).inspect("src/feature.test.ts").eligible, true);
    const edited = repository(t, {
      "apps/server/src/helper.ts": source.replace(
        "pathToFileURL(entry)",
        "pathToFileURL(entry + process.env.X)",
      ),
    });
    NodeAssert.equal(inspector(edited, options).inspect("src/feature.test.ts").eligible, false);
  },
);

NodeTest.test("a problem in shared setup makes every test ineligible", (t) => {
  const root = repository(t, {
    [startup + "migrationTemplateStore.ts"]:
      "export const store = await import(process.env.STORE);\n",
  });
  for (const test of ["src/feature.test.ts", "src/other.test.ts"]) {
    const result = inspector(root).inspect(test);
    NodeAssert.equal(result.eligible, false);
    NodeAssert.match(result.reason, /^shared-inputs:/);
  }
  const missing = repository(t);
  NodeFS.rmSync(NodePath.join(missing, startup, "compileCache.setup.ts"));
  NodeAssert.equal(inspector(missing).inspect("src/feature.test.ts").eligible, false);
});

NodeTest.test(
  "tests that must run fresh are never eligible, and unknown or odd paths are refused",
  (t) => {
    const root = repository(t, {
      "apps/server/benchmarks/transferBudgetV2.integration.test.ts": "export {};\n",
      "apps/server/src/jones/hostService/systemServiceControl.test.ts": "export {};\n",
    });
    for (const test of [
      "benchmarks/transferBudgetV2.integration.test.ts",
      "src/jones/hostService/systemServiceControl.test.ts",
    ])
      NodeAssert.deepEqual(inspector(root).inspect(test), {
        eligible: false,
        reason: "always-fresh",
      });
    NodeAssert.equal(inspector(root).inspect("src/does-not-exist.test.ts").eligible, false);
    NodeAssert.equal(inspector(root).inspect("../outside.test.ts").eligible, false);
  },
);

NodeTest.test(
  "shared setup clears the current launcher context without loading the launcher",
  () => {
    const root = NodePath.resolve(import.meta.dirname, "../../../apps/server/src");
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
    import assert from "node:assert/strict";
    import {SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_UNIT_ENV} from "./cloud/serviceProtocol.ts";
    const keys = ["T3CODE_HOME", SERVICE_UNIT_ENV, SERVICE_LAUNCHER_CONTEXT_ENV];
    for (const key of keys) process.env[key] = "synthetic";
    await import("./testUtils/managedServiceEnv.setup.ts");
    for (const key of keys) assert.equal(process.env[key], undefined);
  `,
      ],
      { cwd: root, env: {} },
    );
  },
);

NodeTest.test("all setup entries in the merged server config are shared roots", async () => {
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  const server = NodePath.join(root, "apps/server");
  const { createVitest } = await import("vite-plus/test/node");
  const context = await createVitest("test", { root: server, watch: false });
  try {
    const config = context.projects[0].config;
    const defaults = serverInputDefaults(root);
    for (const key of ["setupFiles", "globalSetup"]) {
      NodeAssert.ok(config[key].length > 0, key);
      for (const path of config[key]) {
        const file = NodePath.relative(root, NodePath.resolve(server, path));
        NodeAssert.ok(defaults.globalRoots.includes(file), file);
      }
    }
  } finally {
    await context.close();
  }
});

NodeTest.test("only stable test environment inputs affect reuse", (t) => {
  const root = repository(t);
  const key = (env) => digest(root, undefined, { env });
  const main = {
    CI: "true",
    ImageVersion: "20261201.1",
    RUNNER_TEMP: "/main",
    JONES_CHECKOUT_TEST_SCRATCH: "/main/jones-checkout-scratch",
  };
  const pr = {
    ...main,
    RUNNER_TEMP: "/pr",
    JONES_CHECKOUT_TEST_SCRATCH: "/pr/jones-checkout-scratch",
    GH_TOKEN: "synthetic",
    T3_TASK_CACHE_READ_TOKEN: "synthetic",
    GITHUB_RUN_ID: "90",
    GITHUB_SHA: "different",
    GITHUB_EVENT_NAME: "pull_request",
    TEST_COMMAND: "--shard 2/8",
    JONES_RESULT_CACHE_SHARD: "2/8",
  };
  NodeAssert.equal(key(main), key(pr));
  for (const change of [
    { JONES_CHECKOUT_TEST_SCRATCH: undefined },
    { JONES_CHECKOUT_TEST_SCRATCH: "/tmp/invalid" },
    { CI: "false" },
    { ImageVersion: "20261208.1" },
    { ImageVersion: undefined },
    { TZ: "UTC" },
    { NODE_OPTIONS: "--no-warnings" },
  ])
    NodeAssert.notEqual(key(pr), key({ ...pr, ...change }));
});

const pathSource = `import * as fs from "node:fs"; import * as path from "node:path";
import {join, resolve} from "node:path"; import {fileURLToPath} from "node:url";\n`;

NodeTest.test(
  "a literal rawAsset file is an input; any other use of the reader runs fresh",
  (t) => {
    const reader = NodeFS.readFileSync(
      new URL("../../../apps/server/src/rawAsset.ts", import.meta.url),
      "utf8",
    );
    const files = {
      "apps/server/src/rawAsset.ts": reader,
      "apps/server/src/worker.raw.mjs": "before",
    };
    const load = 'import { rawAsset } from "./rawAsset.ts";\n';
    const helper = "apps/server/src/helper.ts";
    const root = repository(t, { ...files, [helper]: load + 'rawAsset("worker.raw.mjs");' });
    const before = digest(root);
    append(root, "apps/server/src/worker.raw.mjs");
    NodeAssert.notEqual(digest(root), before);
    for (const [source, problem] of [
      [load + "rawAsset(name);", "dynamic-raw-asset:"],
      [load + "export const read = rawAsset;", "dynamic-raw-asset:"],
      ['import * as raw from "./rawAsset.ts";\nraw.rawAsset(name);', "dynamic-raw-asset:"],
      [load + 'rawAsset("missing.raw.mjs");', "unresolved-raw-asset:"],
    ]) {
      const result = inspector(repository(t, { ...files, [helper]: source })).inspect(
        "src/feature.test.ts",
      );
      NodeAssert.deepEqual([result.eligible, result.reason], [false, problem + helper], source);
    }
  },
);

NodeTest.test("anchored path bindings and literal segments cover files and trees", (t) => {
  for (const expression of [
    'join(import.meta.dirname, "fixtures", "vectors", "one")',
    'path.resolve(__dirname, "fixtures", "vectors")',
    'const repoRoot = path.resolve(import.meta.dirname, "../../.."); path.resolve(repoRoot, "apps", "server", "src", "fixtures", "vectors")',
    'const url = import.meta.url; const dir = fileURLToPath(new URL(".", url)); fs.readFileSync(path.join(dir, "fixtures", "vectors", "one"))',
    'const dir = path.join(__dirname, "fixtures", "vectors"); const input = dir; fs.readdirSync(input)',
  ]) {
    const root = repository(t, {
      "apps/server/src/helper.ts": pathSource + expression,
      "apps/server/src/fixtures/vectors/one": "before",
    });
    const before = digest(root);
    append(root, "apps/server/src/fixtures/vectors/one");
    NodeAssert.notEqual(before, digest(root), expression);
  }
});

NodeTest.test("unresolved anchor-derived paths run fresh", (t) => {
  for (const expression of [
    'join(import.meta.dirname, "fixtures", variable)',
    "path.resolve(__dirname, ...segments)",
    'import {join as fixture} from "node:path"; fixture(import.meta.dirname, name)',
    "const repoRoot = import.meta.dirname; resolve(repoRoot, name)",
    "const base = __dirname; fs.readFileSync(base + name)",
    "const base = fileURLToPath(import.meta.url); fs.readFileSync(path.resolve(base, name))",
    "join(process.cwd(), name)",
  ]) {
    const root = repository(t, { "apps/server/src/helper.ts": pathSource + expression });
    NodeAssert.equal(inspector(root).inspect("src/feature.test.ts").eligible, false, expression);
  }
});

NodeTest.test("scan APIs passed as values run fresh", (t) => {
  for (const expression of [
    "const scan = fs.readdir; scan(root)",
    "const {readdirSync: scan} = fs; scan(root)",
    'import {readdir as list} from "node:fs/promises"; promisify(list)',
    "promisify(fs.readdir)",
    "paths.map(fs.readdirSync)",
    "const scans = [fs.promises.opendir, fs.opendirSync, fs.glob, fs.globSync]",
    'const read = fs["readdir"]; read(root)',
    'const {readdir: read} = await import("node:fs/promises"); paths.map(read)',
    'export {readdir as read} from "node:fs/promises";',
    'import * as fs from "node:fs"; const read = fs[process.argv[2]]; read(root)',
    'import * as fs from "node:fs"; const key = "readdirSync"; const { [key]: list } = fs; paths.map(list)',
    'import * as fs from "node:fs"; const io = fs; const { [key]: list } = io; list(root)',
    'import * as fs from "node:fs"; const { [key]: list } = fs.promises; list(root)',
    'import * as path from "node:path"; const { [key]: lookup } = path; lookup(root)',
    'import * as glob from "tinyglobby"; const { [key]: list } = glob; list(root)',
  ]) {
    const root = repository(t, {
      "apps/server/src/helper.ts": expression,
      "node_modules/tinyglobby/package.json": '{"name":"tinyglobby","version":"1.0.0"}',
      "pnpm-lock.yaml": "lockfileVersion: 9\npackages:\n  tinyglobby@1.0.0: {}\n",
    });
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^directory-scan:/,
      expression,
    );
  }
});

NodeTest.test("runtime production scans and in-memory mock declarations stay eligible", (t) => {
  const root = repository(t, {
    "apps/server/src/helper.ts": `
      import * as fs from "node:fs";
      import * as path from "node:path";
      import "./testkit/mock.ts";
      const key = "readdirSync";
      const { [key]: read } = fs;
      export const list = (repoRoot) => read(path.resolve(repoRoot, process.argv[2]));
    `,
    "apps/server/src/testkit/mock.ts": `
      const mock = {readDirectory: () => ["one"]};
      const {glob} = {glob: "*.json"};
      mock; glob;
    `,
  });
  NodeAssert.ok(inspector(root).inspect("src/feature.test.ts").eligible);
});

NodeTest.test("a constant computed filesystem alias is a scan in test code", (t) => {
  const root = repository(t, {
    "apps/server/src/feature.test.ts": `import * as fs from "node:fs";
      const key = "readdirSync";
      const { [key]: list } = fs;
      list(runtimeDirectory);`,
  });
  NodeAssert.equal(
    inspector(root).inspect("src/feature.test.ts").reason,
    "directory-scan:apps/server/src/feature.test.ts",
  );
});

NodeTest.test("a production scan through a relative literal binding hashes its cwd tree", (t) => {
  const root = repository(t, {
    "apps/server/src/helper.ts":
      'import * as fs from "node:fs"; const input = "vectors"; fs.readdirSync(input);',
    "apps/server/vectors/one": "before",
  });
  const before = digest(root);
  write(root, "apps/server/vectors/two", "new");
  NodeAssert.notEqual(digest(root), before);
});

NodeTest.test("direct scans in tests, stories and test helpers still run fresh", (t) => {
  for (const file of [
    "feature.test.ts",
    "feature.spec.ts",
    "example.story.ts",
    "testkit/mock.ts",
    "testFixtures/script.mjs",
    "fixtures/input.ts",
  ]) {
    const source = 'import { opendir } from "node:fs/promises"; opendir(runtimeDirectory);';
    const root = repository(t, {
      "apps/server/src/feature.test.ts":
        file === "feature.test.ts" ? source : `import "./${file}";`,
      ["apps/server/src/" + file]: source,
    });
    NodeAssert.equal(
      inspector(root).inspect("src/feature.test.ts").reason,
      "directory-scan:apps/server/src/" + file,
    );
  }
  const root = repository(t, { "apps/server/src/helper.ts": 'globSync("**/*")' });
  NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^directory-scan:/);
});

NodeTest.test("checkout paths passed into a production scan helper run fresh", (t) => {
  for (const invocation of ["list(input)", "list({directory: input})"]) {
    const root = repository(t, {
      "apps/server/src/feature.test.ts": `
        import {list} from "./helper.ts";
        import {fileURLToPath} from "node:url";
        const fixtures = new URL("./fixtures/", import.meta.url);
        const input = fileURLToPath(fixtures);
        ${invocation};
      `,
      "apps/server/src/helper.ts":
        'import * as fs from "node:fs"; export function list(root) { return fs.readdirSync(root?.directory ?? root); }',
      "apps/server/src/fixtures/one": "before",
    });
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^anchored-path-escape:/,
    );
    write(root, "apps/server/src/fixtures/two", "new");
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^anchored-path-escape:/,
    );
  }
});

NodeTest.test("checkout anchors cannot escape through unknown calls or receivers", (t) => {
  for (const invocation of [
    "helper(import.meta)",
    "const root = import.meta.dirname; helper(root.trim())",
    "[import.meta.dirname].map((d) => helper(d))",
    "export class P { static root = import.meta.dirname }; helper(P.root)",
  ]) {
    const root = repository(t, {
      "apps/server/src/feature.test.ts": `import { helper } from "./helper.ts"; ${invocation};`,
      "apps/server/src/helper.ts":
        'import * as fs from "node:fs"; export const helper = (root) => fs.readdirSync(root?.dirname ?? root);',
    });
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^anchored-path-escape:/,
      invocation,
    );
  }
});

NodeTest.test("checkout-relative arguments into a transitive production scan run fresh", (t) => {
  for (const invocation of [
    'list(".")',
    'list("src")',
    'list("src/fixtures")',
    'list("root-only")',
    'const scan = list; scan("src")',
    'list({directory: "src"})',
    'list(path.resolve("fixtures"))',
    'const root = path.join(".", name); list(root)',
    "list(input ?? process.cwd())",
  ]) {
    const root = repository(t, {
      "apps/server/src/feature.test.ts": `import { list } from "./feature.ts";
        import * as path from "node:path"; ${invocation};`,
      "apps/server/src/feature.ts": 'export { list } from "./helper.ts";',
      "apps/server/src/helper.ts":
        'import * as fs from "node:fs"; export const list = (root) => fs.readdirSync(root?.directory ?? root);',
      "apps/server/src/fixtures/one": "before",
      "root-only/one": "before",
    });
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^anchored-path-escape:/,
      invocation,
    );
  }

  const root = repository(t, {
    "apps/server/src/feature.test.ts": `import { count } from "./feature.ts";
      import { list } from "./helper.ts"; count("src"); list(runtimeDirectory);`,
    "apps/server/src/feature.ts": "export const count = (text) => text.length;",
    "apps/server/src/helper.ts":
      'import * as fs from "node:fs"; export const list = (root) => fs.readdirSync(root);',
  });
  digest(root);
});

NodeTest.test("implicit checkout paths in production scans run fresh", (t) => {
  for (const expression of [
    "const dir = input ?? process.cwd(); list(dir)",
    "let dir; dir = input || process.cwd(); list(dir)",
    "const dir = input ? input : process.cwd(); list(dir)",
    'list(path.resolve("fixtures"))',
  ]) {
    const root = repository(t, {
      "apps/server/src/helper.ts": `import * as path from "node:path";
        import { readdirSync as list } from "node:fs"; ${expression};`,
    });
    NodeAssert.equal(inspector(root).inspect("src/feature.test.ts").eligible, false, expression);
  }
  const root = repository(t, {
    "apps/server/src/feature.ts": `import * as path from "node:path";
      import { list } from "./helper.ts";
      export const feature = () => list(path.resolve("fixtures"));`,
    "apps/server/src/helper.ts":
      'import * as fs from "node:fs"; export const list = (root) => fs.readdirSync(root);',
  });
  NodeAssert.match(
    inspector(root).inspect("src/feature.test.ts").reason,
    /^anchored-path-escape:apps\/server\/src\/feature\.ts:/,
  );
});

NodeTest.test("checkout paths cannot escape through exported bindings or functions", (t) => {
  for (const producer of [
    "export const fixture = import.meta.dirname;",
    "const path = import.meta.dirname; export const fixture = () => path;",
  ]) {
    const root = repository(t, {
      "apps/server/src/helper.ts": producer,
    });
    NodeAssert.match(
      inspector(root).inspect("src/feature.test.ts").reason,
      /^anchored-path-escape:/,
    );
  }
});

NodeTest.test("workspace imports require a runtime export and bind its package.json", (t) => {
  const root = repository(t, {
    "apps/server/src/helper.ts": 'import "@t3tools/shared/testing/symlinks";',
    "packages/shared/src/testing/symlinks.ts": "export {};",
  });
  const modules = NodePath.join(root, "apps/server/node_modules/@t3tools");
  NodeFS.mkdirSync(modules, { recursive: true });
  NodeFS.symlinkSync(
    NodePath.join(root, "packages/shared"),
    NodePath.join(modules, "shared"),
    "dir",
  );
  const target = "./src/testing/symlinks.ts";
  const manifest = (conditions) =>
    write(
      root,
      "packages/shared/package.json",
      JSON.stringify({
        name: "@t3tools/shared",
        exports: { "./testing/symlinks": { types: target, ...conditions } },
      }),
    );
  manifest({ import: target });
  const before = digest(root);
  manifest({ node: { import: target } });
  NodeAssert.notEqual(before, digest(root));
  for (const conditions of [{}, { require: target }, { import: "./missing.ts", default: target }]) {
    manifest(conditions);
    NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^unresolved-import:/);
  }
});

NodeTest.test("a workspace manifest counts only by what the test resolves through it", (t) => {
  const root = repository(t, {
    "apps/server/src/helper.ts": 'import "@t3tools/shared/a"; import "@t3tools/shared/b";',
    "packages/shared/src/a.ts": "export {};",
    "packages/shared/src/b.ts": "export {};",
    "packages/shared/src/c.ts": "export {};",
  });
  const modules = NodePath.join(root, "apps/server/node_modules/@t3tools");
  NodeFS.mkdirSync(modules, { recursive: true });
  NodeFS.symlinkSync(
    NodePath.join(root, "packages/shared"),
    NodePath.join(modules, "shared"),
    "dir",
  );
  const used = { "./a": "./src/a.ts", "./b": "./src/b.ts" };
  const withManifest = (exports, fields = {}) => {
    write(
      root,
      "packages/shared/package.json",
      JSON.stringify({ name: "@t3tools/shared", type: "module", ...fields, exports }),
    );
    return digest(root);
  };
  const before = withManifest(used);
  // Another module's export resolves nothing this test imports.
  NodeAssert.equal(withManifest({ ...used, "./c": "./src/c.ts" }), before);
  NodeAssert.equal(withManifest({ "./*": "./src/*.ts", ...used }), before);
  // Swapped targets leave the same two files in the closure.
  NodeAssert.notEqual(withManifest({ "./a": "./src/b.ts", "./b": "./src/a.ts" }), before);
  // The same target through another condition, or another way to match it, can load differently.
  NodeAssert.notEqual(withManifest({ ...used, "./a": { default: "./src/a.ts" } }), before);
  NodeAssert.notEqual(withManifest({ "./*": "./src/*.ts" }), before);
  // Every field outside the export map still counts.
  NodeAssert.notEqual(withManifest(used, { type: "commonjs" }), before);
  NodeAssert.notEqual(withManifest(used, { sideEffects: false }), before);

  // A test that reads the manifest itself depends on all of it.
  write(
    root,
    "apps/server/src/feature.test.ts",
    'import * as NodeFS from "node:fs";\nimport "./feature.ts";\n' +
      'NodeFS.readFileSync(new URL("../../../packages/shared/package.json", import.meta.url));\n',
  );
  const reading = withManifest(used);
  NodeAssert.notEqual(withManifest({ ...used, "./c": "./src/c.ts" }), reading);
});

NodeTest.test("workspace require and ESM import hash their own conditional exports", (t) => {
  const specifier = "@t3tools/shared";
  const requireTest = "src/require.test.cjs";
  const importTest = "src/import.test.ts";
  const dynamicTest = "src/dynamic.test.ts";
  const root = repository(t, {
    ["apps/server/" + requireTest]: `require("${specifier}");`,
    ["apps/server/" + importTest]: `import "${specifier}";`,
    ["apps/server/" + dynamicTest]: `await import("${specifier}");`,
    "packages/shared/import.mjs": "export {};",
    "packages/shared/require.cjs": "module.exports = {};",
    "packages/shared/index.d.ts": "export {};",
  });
  const modules = NodePath.join(root, "apps/server/node_modules/@t3tools");
  NodeFS.mkdirSync(modules, { recursive: true });
  NodeFS.symlinkSync(
    NodePath.join(root, "packages/shared"),
    NodePath.join(modules, "shared"),
    "dir",
  );
  const manifest = (requireTarget) =>
    write(
      root,
      "packages/shared/package.json",
      JSON.stringify({
        name: specifier,
        exports: { import: "./import.mjs", require: requireTarget, default: "./import.mjs" },
      }),
    );
  manifest("./require.cjs");
  const [requireBefore, importBefore, dynamicBefore] = [requireTest, importTest, dynamicTest].map(
    (file) => digest(root, file),
  );
  append(root, "packages/shared/require.cjs");
  const requireAfter = digest(root, requireTest);
  NodeAssert.notEqual(requireAfter, requireBefore);
  NodeAssert.equal(digest(root, importTest), importBefore);
  NodeAssert.equal(digest(root, dynamicTest), dynamicBefore);
  append(root, "packages/shared/import.mjs");
  NodeAssert.equal(digest(root, requireTest), requireAfter);
  NodeAssert.notEqual(digest(root, importTest), importBefore);
  NodeAssert.notEqual(digest(root, dynamicTest), dynamicBefore);
  for (const target of ["./missing.cjs", "./index.d.ts"]) {
    manifest(target);
    NodeAssert.match(inspector(root).inspect(requireTest).reason, /^unresolved-import:/);
  }
});

NodeTest.test("conditional export arrays skip unmatched branches in Node's order", (t) => {
  const root = repository(t, {
    "apps/server/src/feature.test.ts": 'require("@t3tools/shared");',
    "packages/shared/esm.mjs": "export {};",
    "packages/shared/live.cjs": "module.exports = {};",
    "packages/shared/fallback.cjs": "module.exports = {};",
  });
  const modules = NodePath.join(root, "apps/server/node_modules/@t3tools");
  NodeFS.mkdirSync(modules, { recursive: true });
  NodeFS.symlinkSync(
    NodePath.join(root, "packages/shared"),
    NodePath.join(modules, "shared"),
    "dir",
  );
  const manifest = (conditions) =>
    write(
      root,
      "packages/shared/package.json",
      JSON.stringify({ name: "@t3tools/shared", exports: conditions }),
    );
  manifest({ require: [{ import: "./esm.mjs" }, "./live.cjs"], default: "./fallback.cjs" });
  const nodeRequire = NodeModule.createRequire(
    NodePath.join(root, "apps/server/src/feature.test.ts"),
  );
  NodeAssert.equal(
    nodeRequire.resolve("@t3tools/shared"),
    NodePath.join(root, "packages/shared/live.cjs"),
  );
  const before = digest(root);
  append(root, "packages/shared/fallback.cjs");
  append(root, "packages/shared/esm.mjs");
  NodeAssert.equal(digest(root), before);
  append(root, "packages/shared/live.cjs");
  NodeAssert.notEqual(digest(root), before);

  for (const conditions of [
    { require: [{ import: "./esm.mjs" }], default: "./fallback.cjs" },
    { require: [{ development: "./esm.mjs" }, "./live.cjs"], default: "./fallback.cjs" },
    { development: "./live.cjs", default: "./fallback.cjs" },
    { import: { development: "./esm.mjs" }, require: "./live.cjs" },
    { ".": "./live.cjs", default: "./fallback.cjs" },
    { require: ["./missing.cjs", "./live.cjs"], default: "./fallback.cjs" },
  ]) {
    manifest(conditions);
    NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^unresolved-import:/);
  }
});

NodeTest.test("percent-encoded workspace exports and imports run fresh", (t) => {
  const target = { require: ["./live%2Ecjs"] };
  const root = repository(t, {
    "apps/server/src/feature.test.ts": 'require("@t3tools/shared");',
    "apps/server/src/alias.test.ts": 'require("#encoded");',
    "apps/server/package.json": JSON.stringify({ name: "t3", imports: { "#encoded": target } }),
    "apps/server/live.cjs": "module.exports = 1;",
    "apps/server/live%2Ecjs": "module.exports = 2;",
    "packages/shared/package.json": JSON.stringify({ name: "@t3tools/shared", exports: target }),
    "packages/shared/live.cjs": "module.exports = 1;",
    "packages/shared/live%2Ecjs": "module.exports = 2;",
  });
  const scope = NodePath.join(root, "apps/server/node_modules/@t3tools");
  NodeFS.mkdirSync(scope, { recursive: true });
  NodeFS.symlinkSync(NodePath.join(root, "packages/shared"), NodePath.join(scope, "shared"), "dir");
  for (const [test, specifier, decoded] of [
    ["feature.test.ts", "@t3tools/shared", "packages/shared/live.cjs"],
    ["alias.test.ts", "#encoded", "apps/server/live.cjs"],
  ]) {
    const nodeRequire = NodeModule.createRequire(NodePath.join(root, "apps/server/src", test));
    NodeAssert.equal(nodeRequire.resolve(specifier), NodePath.join(root, decoded));
    NodeAssert.match(inspector(root).inspect(`src/${test}`).reason, /^unresolved-import:/);
  }
});

NodeTest.test("unresolved runtime imports always run fresh", (t) => {
  for (const specifier of [
    "./later.ts",
    "#absent",
    "missing-package",
    "node:missing",
    "fs/missing",
  ]) {
    const root = repository(t, { "apps/server/src/feature.ts": `import "${specifier}";` });
    NodeAssert.match(inspector(root).inspect("src/feature.test.ts").reason, /^unresolved-import:/);
  }
  const root = repository(t, {
    "apps/server/src/feature.ts": 'import type { T } from "./later.ts";',
  });
  NodeAssert.ok(inspector(root).inspect("src/feature.test.ts").eligible);
});

NodeTest.test(
  "real server tests have bounded inputs or run fresh and the manifest fits the Worker",
  { timeout: 300_000 },
  async (t) => {
    const root = NodePath.resolve(import.meta.dirname, "../../..");
    const server = NodePath.join(root, "apps/server");
    const { shardedTestFiles } = await import("../../lib/sharded-tests.ts");
    const files = (await shardedTestFiles(server, "1/1"))
      .map((file) => NodePath.relative(server, file))
      .sort();
    const inputs = serverInputs(root);
    NodeAssert.equal(inputs.shared().problem, undefined, "the shared setup closure is analyzable");

    const started = performance.now();
    const entries = new Map();
    const excluded = new Map();
    for (const file of files) {
      const result = inputs.inspect(file);
      if (result.eligible)
        entries.set(file, {
          inputDigest: result.inputDigest,
          caseDigest: sha256(file),
          passed: 12,
          skipped: 1,
          failed: 0,
        });
      else excluded.set(file, result.reason.split(":").slice(0, 2).join(":"));
    }
    const elapsedMs = Math.round(performance.now() - started);
    const reasons = {};
    for (const reason of excluded.values()) reasons[reason] = (reasons[reason] ?? 0) + 1;
    const producer = {
      repository: canonicalRepository,
      commit: "a".repeat(40),
      run: "1",
      attempt: "1",
    };
    const manifest = buildManifest({
      producer,
      runtime: {
        node: inputs.toolchain.node,
        platform: inputs.toolchain.platform,
        arch: inputs.toolchain.arch,
      },
      shardCount: 8,
      entries,
    });
    const gzip = NodeZlib.gzipSync(manifest.bytes).length;
    const cborBytes = encodeEnvelope({
      key: manifestKey(producer),
      secondary_key: Buffer.from(manifestSchema),
      value: manifest.bytes,
    }).length;
    const summary = {
      planned: files.length,
      eligible: entries.size,
      excluded: excluded.size,
      reasons,
      manifestBytes: manifest.bytes.length,
      manifestGzipBytes: gzip,
      manifestCborBytes: cborBytes,
      workerValueLimitBytes: valueLimit,
      inputDigestMs: elapsedMs,
    };
    t.diagnostic(JSON.stringify(summary));
    console.log("server-result-manifest-size " + JSON.stringify(summary));

    NodeAssert.ok(files.length > 1000, "the planned server tests were discovered");
    NodeAssert.equal(entries.size + excluded.size, files.length);
    NodeAssert.ok(
      entries.size > excluded.size,
      "most of the planned server suite remains reusable",
    );
    for (const file of [
      "src/git/GitManager.test.ts",
      "src/jones/provider/UnsentStartRecovery.integration.test.ts",
      "src/peer/RemoteDelegation.test.ts",
      "src/jones/updates/desktopInstall.test.ts",
    ]) {
      const result = inputs.inspect(file);
      NodeAssert.ok(result.eligible, JSON.stringify(result));
      NodeAssert.ok(!result.paths().some((path) => path.startsWith(".git/")), file);
      NodeAssert.ok(
        !result.paths().some((path) => path.startsWith(".github/workflows/artifact-")),
        file,
      );
    }
    NodeAssert.ok(
      inputs
        .inspect("src/peer/RemoteDelegation.test.ts")
        .paths()
        .includes("apps/server/src/jones/cloud/qualifiedRuntime.ts"),
    );
    for (const [file, reason] of [
      ["src/jones/composition/BootWorkers.test.ts", "directory-scan"],
      ["src/jones/simulation/launchIntentSim.dst.test.ts", "directory-scan"],
      ["src/jones/accountRouting/policy.diff.test.ts", "dynamic-path"],
    ])
      NodeAssert.equal(excluded.get(file), reason + ":apps/server/" + file, file);
    for (const [file, fixtures] of [
      ["src/provider/CodexCliAuth.test.ts", ["testFixtures/codexLoginMockPeer.mjs"]],
      [
        "src/provider/ProviderInstanceRegistry.test.ts",
        ["testFixtures", "testing/ProviderInstanceRegistryLive.fixture.mjs"],
      ],
    ]) {
      const result = inputs.inspect(file);
      NodeAssert.ok(result.eligible, JSON.stringify(result));
      for (const fixture of fixtures)
        NodeAssert.ok(result.paths().includes("apps/server/src/provider/" + fixture), fixture);
    }
    const claude = inputs.inspect("src/jones/provider/claudeLaunchOptions.test.ts");
    NodeAssert.ok(claude.eligible, JSON.stringify(claude));
    const paths = new Set(claude.paths());
    for (const path of [
      claudeAdapter,
      claudeLaunch,
      claudeEntry,
      claudeWorker,
      claudeCommand,
      "packages/provider-core/src/server/snapshotProbe.ts",
      "packages/shared/src/HostProcess.ts",
    ])
      NodeAssert.ok(paths.has(path), path);
    for (const fresh of [
      "benchmarks/transferBudgetV2.integration.test.ts",
      "src/jones/hostService/systemServiceControl.test.ts",
    ])
      NodeAssert.equal(excluded.get(fresh), "always-fresh", fresh);
    NodeAssert.ok(cborBytes < valueLimit / 4, `${cborBytes} bytes is far below the inline limit`);
    NodeAssert.ok(gzip < manifest.bytes.length);

    // A second analysis of the same tree produces the same digests.
    const again = serverInputs(root);
    for (const file of [...entries.keys()].filter((_, index) => index % 60 === 0))
      NodeAssert.equal(again.inspect(file).inputDigest, entries.get(file).inputDigest, file);
  },
);
