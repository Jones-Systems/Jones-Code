import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeZlib from "node:zlib";
import { createServerInputs, serverInputDefaults, serverInputs } from "./server-result-inputs.mjs";
import {
  buildManifest,
  canonicalRepository,
  sha256,
  valueLimit,
} from "./server-result-manifest.mjs";

const toolchain = {
  node: "v26.13.1",
  platform: "linux",
  arch: "x64",
  vitePlus: "1.9.0",
  vitest: "4.1.0",
};
const startup = "apps/server/src/jones/serverTestStartup/";

// A repository small enough to read in full, with every shared file the digest names.
const base = {
  "pnpm-lock.yaml": "lockfileVersion: 9\n",
  "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
  "package.json": '{"name":"root"}\n',
  "vite.config.ts": "export default {};\n",
  "apps/server/package.json": '{"name":"t3"}\n',
  "apps/server/vite.config.ts": "export default { test: {} };\n",
  "scripts/lib/sharded-tests.ts": "export const shard = 1;\n",
  "scripts/jones/ci/server-hosted-lanes.mjs": "export const lanes = 1;\n",
  "scripts/jones/ci/server-hosted-parallel.vitest.mjs": "export default {};\n",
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

NodeTest.test("every shared setup, configuration and lock file invalidates every test", (t) => {
  const shared = [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "vite.config.ts",
    "apps/server/package.json",
    "apps/server/vite.config.ts",
    "scripts/lib/sharded-tests.ts",
    "scripts/jones/ci/server-hosted-lanes.mjs",
    "scripts/jones/ci/server-hosted-parallel.vitest.mjs",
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
    { node: "v26.14.0" },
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
      "apps/server/integration/transferBudgetV2.integration.test.ts": "export {};\n",
      "apps/server/src/jones/hostService/systemServiceControl.test.ts": "export {};\n",
    });
    for (const test of [
      "integration/transferBudgetV2.integration.test.ts",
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
  "an import that does not resolve yet is recorded, so adding it changes the digest",
  (t) => {
    const root = repository(t, {
      "apps/server/src/feature.ts": 'import "./later.ts";\nexport const feature = () => 1;\n',
    });
    const before = digest(root);
    write(root, "apps/server/src/later.ts", "export const later = 1;\n");
    NodeAssert.notEqual(digest(root), before);
  },
);

NodeTest.test(
  "most real server tests are reusable and the manifest is far below the Worker limit",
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
    const manifest = buildManifest({
      producer: { repository: canonicalRepository, commit: "a".repeat(40), run: "1", attempt: "1" },
      runtime: {
        node: inputs.toolchain.node,
        platform: inputs.toolchain.platform,
        arch: inputs.toolchain.arch,
      },
      shardCount: 8,
      entries,
    });
    const gzip = NodeZlib.gzipSync(manifest.bytes).length;
    const summary = {
      planned: files.length,
      eligible: entries.size,
      excluded: excluded.size,
      reasons,
      manifestBytes: manifest.bytes.length,
      manifestGzipBytes: gzip,
      workerValueLimitBytes: valueLimit,
      inputDigestMs: elapsedMs,
    };
    t.diagnostic(JSON.stringify(summary));
    console.log("server-result-manifest-size " + JSON.stringify(summary));

    NodeAssert.ok(files.length > 1000, "the planned server tests were discovered");
    NodeAssert.equal(entries.size + excluded.size, files.length);
    NodeAssert.ok(entries.size / files.length >= 0.9, "most server tests have analyzable inputs");
    for (const fresh of [
      "integration/transferBudgetV2.integration.test.ts",
      "src/jones/hostService/systemServiceControl.test.ts",
    ])
      NodeAssert.equal(excluded.get(fresh), "always-fresh", fresh);
    NodeAssert.ok(
      manifest.bytes.length < valueLimit / 4,
      `${manifest.bytes.length} bytes is far below the inline limit`,
    );
    NodeAssert.ok(gzip < manifest.bytes.length);

    // A second analysis of the same tree produces the same digests.
    const again = serverInputs(root);
    for (const file of [...entries.keys()].filter((_, index) => index % 60 === 0))
      NodeAssert.equal(again.inspect(file).inputDigest, entries.get(file).inputDigest, file);
  },
);
