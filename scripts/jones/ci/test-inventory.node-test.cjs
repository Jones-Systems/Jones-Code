const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  MANIFEST,
  globToRegExp,
  inventoryProblems,
  manifestProblems,
  referencedPaths,
  standaloneTests,
} = require("./test-inventory.cjs");

const entry = (glob, kind = "ci", runner = ".github/workflows/ci.yml") =>
  kind === "manual" ? { glob, kind, reason: "Run by hand." } : { glob, kind, runner };

// A small repository: texts maps each tracked path to its content.
function problemsFor(texts, entries) {
  const files = {
    ...texts,
    [MANIFEST]: JSON.stringify({ schema: "jones.standalone-tests/v1", entries }),
  };
  return inventoryProblems({
    files: Object.keys(files),
    readText: (file) => files[file] ?? "",
  });
}

const base = {
  ".github/workflows/ci.yml": "      - run: node --test tools/*.node-test.mjs\n",
  "tools/a.node-test.mjs": "",
};

test("the repository's standalone tests are all classified, run and named by real paths", () => {
  assert.deepEqual(inventoryProblems(), []);
});

test("globs keep * inside a segment and let ** cross directories", () => {
  const matches = (glob, file) => globToRegExp(glob).test(file);
  assert.ok(matches("scripts/jones/ci/*.node-test.*", "scripts/jones/ci/a.node-test.cjs"));
  assert.ok(!matches("scripts/jones/ci/*.node-test.*", "scripts/jones/ci/sub/a.node-test.cjs"));
  assert.ok(matches("apps/**/a.test.mjs", "apps/a.test.mjs"));
  assert.ok(matches("apps/**/a.test.mjs", "apps/x/y/a.test.mjs"));
  assert.ok(!matches("a.node-test.mjs", "aXnode-test.mjs"));
});

test("discovery finds node, source and Python tests and only node:test .test.cjs/.mjs files", () => {
  const texts = {
    "a.node-test.mjs": "",
    "b.source-test.mjs": "",
    "c.test.py": "",
    "d.test.mjs": 'import { test } from "node:test";',
    "e.test.cjs": 'const { test } = require("node:test");',
    "f.test.mjs": 'await import("node:test");',
    "g.test.mjs": 'import { it } from "vite-plus/test";',
    "h.test.ts": 'import { test } from "node:test";',
    "i.test.mjs": '// mentions "node:test" only in prose',
    "j.node-test-support.mjs": "",
  };
  assert.deepEqual(
    standaloneTests(Object.keys(texts), (file) => texts[file]),
    ["a.node-test.mjs", "b.source-test.mjs", "c.test.py", "d.test.mjs", "e.test.cjs", "f.test.mjs"],
  );
});

test("a manifest must use the schema, valid globs and a reason only for manual entries", () => {
  const problems = (entries) => manifestProblems({ schema: "jones.standalone-tests/v1", entries });
  assert.deepEqual(problems([entry("a/*.node-test.mjs"), entry("b.test.py", "manual")]), []);
  assert.match(manifestProblems({ entries: [] })[0], /expected \{ "schema"/);
  assert.match(problems([])[0], /non-empty array/);
  assert.match(problems([entry("/abs.node-test.mjs")])[0], /repository-relative/);
  assert.match(problems([entry("../up.node-test.mjs")])[0], /repository-relative/);
  assert.match(problems([entry("a{b,c}.node-test.mjs")])[0], /repository-relative/);
  assert.match(problems([entry("a.node-test.mjs"), entry("a.node-test.mjs")])[0], /duplicate glob/);
  assert.match(problems([{ glob: "a.node-test.mjs", kind: "weekly" }])[0], /kind must be/);
  assert.match(problems([{ glob: "a.node-test.mjs", kind: "ci" }])[0], /runner is required/);
  assert.match(problems([{ glob: "a.test.py", kind: "manual" }])[0], /needs a reason/);
  assert.match(
    problems([{ ...entry("a.test.py", "manual"), runner: "x.yml" }])[0],
    /manual entry has no runner/,
  );
  assert.match(
    problems([{ ...entry("a.node-test.mjs"), reason: "why" }])[0],
    /only a manual entry carries a reason/,
  );
});

test("a test with no entry, two entries, or a stale entry fails", () => {
  assert.deepEqual(problemsFor(base, [entry("tools/*.node-test.mjs")]), []);
  assert.match(
    problemsFor({ ...base, "tools/b.source-test.mjs": "" }, [
      entry("tools/*.node-test.mjs"),
    ]).join(),
    /tools\/b\.source-test\.mjs: no entry/,
  );
  assert.match(
    problemsFor(base, [
      entry("tools/*.node-test.mjs"),
      entry("tools/a.node-test.mjs", "manual"),
    ]).join(),
    /tools\/a\.node-test\.mjs: matches 2 entries/,
  );
  assert.match(
    problemsFor(base, [entry("tools/*.node-test.mjs"), entry("old/*.node-test.mjs")]).join(),
    /old\/\*\.node-test\.mjs: matches no standalone test/,
  );
});

test("a ci or advisory runner must name the glob or every test, in either path spelling", () => {
  const runner = (text, runnerPath = ".github/workflows/ci.yml") => ({
    ...base,
    [runnerPath]: text,
  });
  const entries = (runnerPath) => [entry("tools/*.node-test.mjs", "ci", runnerPath)];
  assert.deepEqual(problemsFor(runner("run: node --test tools/*.node-test.mjs"), entries()), []);
  assert.deepEqual(problemsFor(runner("run: node --test tools/a.node-test.mjs"), entries()), []);
  assert.deepEqual(
    problemsFor(
      runner('{"scripts":{"test":"node --test *.node-test.mjs"}}', "tools/package.json"),
      entries("tools/package.json"),
    ),
    [],
  );
  assert.deepEqual(
    problemsFor(
      runner(
        'spawnSync(process.execPath, ["--test", "tools/a.node-test.mjs"])',
        "tools/wrapper.test.ts",
      ),
      entries("tools/wrapper.test.ts"),
    ),
    [],
  );
  assert.match(
    problemsFor(
      {
        ...runner('{"scripts":{"test":"node --test a.node-test.mjs"}}', "tools/package.json"),
        "tools/c.node-test.mjs": "",
      },
      entries("tools/package.json"),
    ).join(),
    /tools\/package\.json neither runs this glob nor runs every test/,
  );
  assert.match(
    problemsFor(runner("run: echo nothing"), entries()).join(),
    /neither runs this glob nor runs every test/,
  );
  assert.match(
    problemsFor(base, [entry("tools/*.node-test.mjs", "ci", "missing.yml")]).join(),
    /runner missing\.yml is not a tracked file/,
  );
});

test("only the workspace test script's standalone runner arguments establish coverage", () => {
  const runner = "scripts/package.json";
  const file = "scripts/a.node-test.mjs";
  const check = (scripts) =>
    problemsFor({ [runner]: JSON.stringify({ scripts }), [file]: "" }, [entry(file, "ci", runner)]);
  for (const scripts of [
    { test: "echo ./a.node-test.mjs" },
    { test: "echo nothing", smoke: "node --test ./a.node-test.mjs" },
    { test: 'node --test --test-name-pattern "./a.node-test.mjs"' },
    { test: "node --test --test-name-pattern=./a.node-test.mjs" },
    { test: "vp test run ./a.node-test.mjs" },
    { test: "node --test ./scripts/a.node-test.mjs" },
  ]) {
    assert.ok(
      check(scripts).some((problem) => problem.includes("neither runs")),
      scripts.test,
    );
  }
  assert.deepEqual(
    check({
      test: "vp test run --config ../vite.config.ts --dir . && node --test --test-concurrency=1 ./a.node-test.mjs",
    }),
    [],
  );
});

for (const option of [
  "--conditions",
  "'--'conditions",
  String.raw`\--conditions`,
  "--condi\\\ntions",
  "$'--conditions'",
  String.raw`$'\x2d-conditions'`,
  "--env-file",
  "--unknown-option",
]) {
  test(`a Node test command does not credit a filename consumed by ${option}`, () => {
    const runner = "tools/package.json";
    const a = "tools/a.node-test.mjs";
    const b = "tools/b.node-test.mjs";
    const problems = problemsFor(
      {
        [runner]: JSON.stringify({
          scripts: { test: `node --test ${option} ./a.node-test.mjs ./b.node-test.mjs` },
        }),
        [a]: "",
        [b]: "",
      },
      [entry(a, "ci", runner), entry(b, "ci", runner)],
    );
    const uncovered = option === "--unknown-option" ? [a, b] : [a];
    assert.deepEqual(
      problems,
      uncovered.map(
        (file) => `${file}: ${runner} neither runs this glob nor runs every test it matches`,
      ),
    );
  });
}

test("the server-swap CLI test script may run an explicit file list", () => {
  const runner = "apps/server-swap-cli/package.json";
  const testImport = 'const { test } = require("node:test");';
  const files = {
    [runner]: JSON.stringify({
      scripts: { test: "node --test --test-concurrency=1 core.test.cjs cli.test.cjs" },
    }),
    "apps/server-swap-cli/core.test.cjs": testImport,
    "apps/server-swap-cli/cli.test.cjs": testImport,
  };
  assert.deepEqual(
    problemsFor(files, [entry("apps/server-swap-cli/*.test.cjs", "ci", runner)]),
    [],
  );
});

test("the root UI evidence inventory is bound to the advisory script", () => {
  const glob = "apps/desktop/scripts/ui-evidence/*.test.mjs";
  const command = `node --test --test-concurrency=1 ${glob}`;
  const check = (scripts) =>
    problemsFor(
      {
        "package.json": JSON.stringify({ scripts }),
        "apps/desktop/scripts/ui-evidence/a.test.mjs": 'import { test } from "node:test";',
      },
      [entry(glob, "advisory", "package.json")],
    );
  assert.match(check({ test: command, "test:ui-evidence": "echo nothing" }).join(), /neither runs/);
  assert.deepEqual(check({ test: "vp run -r test", "test:ui-evidence": command }), []);
});

test("a glob named only in a workflow comment is not a runner", () => {
  const workflow = "      # node --test tools/*.node-test.mjs\n      - run: echo nothing\n";
  const texts = { ...base, ".github/workflows/ci.yml": workflow };
  assert.match(
    problemsFor(texts, [entry("tools/*.node-test.mjs")]).join(),
    /ci\.yml neither runs this glob nor runs every test/,
  );
});

test("workflow registration comes from a test runner's arguments, not a path mention", () => {
  const check = (workflow, glob = "tools/*.node-test.mjs") =>
    problemsFor({ ...base, ".github/workflows/ci.yml": workflow, "tools/check.test.py": "" }, [
      entry(glob),
      glob.endsWith(".py")
        ? entry("tools/*.node-test.mjs", "manual")
        : entry("tools/check.test.py", "manual"),
    ]);
  assert.match(check("      - run: echo tools/a.node-test.mjs").join(), /neither runs/);
  assert.match(
    check("      - name: tools/a.node-test.mjs\n        run: true").join(),
    /neither runs/,
  );
  for (const command of [
    "node --test --test-name-pattern tools/a.node-test.mjs",
    "vp test run -t 'tools/a.node-test.mjs'",
    'vitest run --grep "tools/a.node-test.mjs"',
  ]) {
    assert.match(check(`      - run: ${command}`).join(), /neither runs/, command);
    assert.deepEqual(check(`      - run: ${command} ./tools/a.node-test.mjs`), [], command);
  }
  for (const header of ["|", "| # Standalone smoke", "|- # Strip the final newline"]) {
    assert.deepEqual(
      check(
        `      - run: ${header}\n          node --test --test-concurrency=1 \\\n            tools/a.node-test.mjs`,
      ),
      [],
      header,
    );
  }
  assert.deepEqual(check("      - run: python3 -B tools/check.test.py", "tools/check.test.py"), []);
});

test("folded workflow blocks preserve shell command boundaries", () => {
  const check = (lines) =>
    problemsFor({ ...base, ".github/workflows/ci.yml": ["      - run: >", ...lines].join("\n") }, [
      entry("tools/*.node-test.mjs"),
    ]);
  assert.deepEqual(
    check(["          # Standalone smoke", "", "          node --test tools/a.node-test.mjs"]),
    [],
  );
  assert.deepEqual(
    check(["          # Standalone smoke", "            node --test tools/a.node-test.mjs"]),
    [],
  );
  assert.deepEqual(check(["          node --test", "          tools/a.node-test.mjs"]), []);
  assert.match(
    check(["          echo ignored \\", "", "          node --test tools/a.node-test.mjs"]).join(),
    /neither runs/,
  );
});

test("escaped quotes keep the entire workflow test-name pattern out of file selection", () => {
  const command = String.raw`node --test --test-name-pattern "matches \"quoted tool tools/a.node-test.mjs example\" text" tools/b.node-test.mjs`;
  assert.deepEqual(
    problemsFor(
      {
        ...base,
        ".github/workflows/ci.yml": `      - run: ${command}`,
        "tools/b.node-test.mjs": "",
      },
      [entry("tools/a.node-test.mjs"), entry("tools/b.node-test.mjs")],
    ),
    [
      "tools/a.node-test.mjs: .github/workflows/ci.yml neither runs this glob nor runs every test it matches",
    ],
  );
});

test("a literal workflow block preserves indentation after a continued Node test switch", () => {
  const workflow = [
    "      - run: |",
    "          node --test\\",
    "            tools/a.node-test.mjs \\",
    "            tools/b.node-test.mjs",
  ].join("\n");
  assert.deepEqual(
    problemsFor({ ...base, ".github/workflows/ci.yml": workflow, "tools/b.node-test.mjs": "" }, [
      entry("tools/*.node-test.mjs"),
    ]),
    [],
  );
});

test("a tracked package.json deleted in the working tree names nothing", () => {
  const texts = { ...base, "tools/package.json": "" };
  assert.deepEqual(problemsFor(texts, [entry("tools/*.node-test.mjs")]), []);
});

test("references find literal tests, test globs and directories, and skip patterns and prose", () => {
  const text = [
    "run: node --test apps/a/b.test.ts apps/c/ scripts/*.node-test.mjs './x/y.spec.tsx'",
    "regex: '^apps/server/enrollment/|^scripts/gone.test.ts$'",
    'cmd: vp test run $DIR/z.test.ts "${{ matrix }}/w.test.ts" https://example.com/p/q.test.ts',
    "list: apps/d/{one,two}.test.ts bare.test.ts --reporter=json docs/guide.md",
  ].join("\n");
  assert.deepEqual(
    referencedPaths(text).map(({ resolved, type }) => `${type}:${resolved}`),
    [
      "file:apps/a/b.test.ts",
      "directory:apps/c/",
      "glob:scripts/*.node-test.mjs",
      "file:x/y.spec.tsx",
    ],
  );
  assert.deepEqual(
    referencedPaths("node --test core.test.cjs ../vite.config.ts", {
      base: "apps/pkg",
      bare: true,
    }).map(({ resolved }) => resolved),
    ["apps/pkg/core.test.cjs"],
  );
});

test("a workflow or package script naming a missing test, directory or glob fails", () => {
  const workflow = [
    "      # apps/server/prose.test.ts is only mentioned in this comment",
    "      - run: |",
    "          node --test tools/*.node-test.mjs tools/gone/*.test.mjs",
    "          vp test run apps/x/dir/ apps/x/missing.test.ts apps/x/present.test.ts",
  ].join("\n");
  const problems = problemsFor(
    {
      ...base,
      ".github/workflows/ci.yml": workflow,
      "apps/x/present.test.ts": "",
      "package.json": JSON.stringify({ scripts: { t: "node --test tools/nope.node-test.mjs" } }),
      "tools/package.json": JSON.stringify({
        scripts: { t: "node --test a.node-test.mjs b.node-test.mjs" },
      }),
    },
    [entry("tools/*.node-test.mjs")],
  );
  assert.deepEqual(problems, [
    ".github/workflows/ci.yml: tools/gone/*.test.mjs names no tracked test",
    ".github/workflows/ci.yml: apps/x/dir/ names no tracked directory",
    ".github/workflows/ci.yml: apps/x/missing.test.ts names no tracked file",
    "package.json scripts: tools/nope.node-test.mjs names no tracked file",
    "tools/package.json scripts: b.node-test.mjs names no tracked file",
  ]);
});
