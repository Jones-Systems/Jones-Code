// oxlint-disable effecttsgo/node-builtin-import -- Synchronous fixtures verify source hashes and literal filesystem paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "vite-plus/test";
import {
  boundaryExit,
  checkBoundary,
  imports,
  parseFragment,
  parseInventory,
  parseRegistry,
  parseResolutionCases,
  regularPath,
  runCli,
  safePath,
} from "./check-boundary.ts";
import type { Fragment, Inventory } from "./check-boundary.ts";

const hook = "apps/web/src/entry.ts";
const implementation = "apps/web/src/jones/usage/view.ts";
function inventory(): Inventory {
  return parseInventory({
    schema: "jones.boundary-inventory/v1",
    upstream: {
      repository: "pingdotgg/t3code",
      tag: "v0.0.46-nightly.20261004.2648",
      commit: "5a96895a85b43c838da6c89cf21068b99c003d5a",
    },
    baseline: "612e95df23c30e9cb08f20475d501f76393e5457",
    paths: { [hook]: "accepted-shared" },
    jonesOwnedPaths: [],
    tombstones: [],
    allowedImports: [],
  });
}
function fragment(): Fragment {
  return parseFragment({
    schema: "jones.boundary-fragment/v1",
    feature: "usage",
    jonesOwnedPaths: ["apps/web/src/jones/usage/"],
    hookPaths: [hook],
    tombstones: [],
    allowedImports: [{ from: hook, to: implementation }],
  });
}
function check(source: string, fragments: Fragment[] = [fragment()], inv = inventory()) {
  return checkBoundary(
    inv,
    fragments,
    new Map([
      [hook, source],
      [implementation, "export const value = 1;"],
    ]),
    new Set([hook]),
    [hook, implementation],
  );
}
describe("Jones boundary", () => {
  it("records an exact main commit without claiming tag provenance", () => {
    const input = inventory();
    input.upstream = {
      repository: "pingdotgg/t3code",
      ref: "refs/heads/main",
      commit: "ede3f2d6ba4943ba0a14aa4af656cfa537a1efe6",
    };
    expect(parseInventory(input).upstream).toEqual(input.upstream);
    expect(() =>
      parseInventory({
        ...input,
        upstream: { ...input.upstream, tag: "v0.0.46-nightly.20261015.3171" },
      }),
    ).toThrow();
    expect(() =>
      parseInventory({
        ...input,
        upstream: { ...input.upstream, ref: "refs/heads/other" },
      }),
    ).toThrow("Invalid inventory provenance");
    expect(() =>
      parseInventory({
        ...input,
        upstream: { ...input.upstream, commit: "ede3f2d" },
      }),
    ).toThrow("Expected full commit SHA");
  });
  it("classifies an explicit feature and verifies its integration edge", () => {
    const result = check('import {value} from "~/jones/usage/view";');
    expect(result.violations).toEqual([]);
    expect(result.classified).toEqual({ [hook]: "hook", [implementation]: "jones-owned" });
  });
  it("resolves app aliases from upstream test directories while enforcing owned edges", () => {
    const testPath = "apps/web/test/renderer.tsx";
    const inv = inventory();
    inv.paths[testPath] = "accepted-shared";
    const owned = fragment();
    owned.hookPaths = [testPath];
    owned.allowedImports = [{ from: testPath, to: implementation }];
    const tree = new Map([
      [testPath, 'import {value} from "~/jones/usage/view";'],
      [implementation, "export const value = 1;"],
    ]);
    const run = () =>
      checkBoundary(inv, [owned], tree, new Set([testPath]), [testPath, implementation]);
    expect(run().violations).toEqual([]);
    owned.allowedImports = [];
    expect(run().violations.map((entry) => entry.code)).toEqual(["unlisted-upstream-import"]);
  });
  it("keeps advisory findings non-gating and strict findings failing", () => {
    const result = checkBoundary(
      inventory(),
      [],
      new Map([["apps/web/src/jones/unknown/view.ts", ""]]),
      new Set([hook]),
      ["apps/web/src/jones/unknown/view.ts"],
    );
    expect(result.violations.map((entry) => entry.code)).toEqual(["unclassified-path"]);
    expect(boundaryExit(false, result.violations)).toBe(0);
    expect(boundaryExit(true, result.violations)).toBe(1);
    expect(boundaryExit(true, [])).toBe(0);
  });
  it.each([
    'import {value} from "./jones/usage/view";',
    'export {value} from "./jones/usage/view";',
    'const value = import("./jones/usage/view");',
    'const value = require("./jones/usage/view");',
    'import value = require("./jones/usage/view");',
  ])("rejects unlisted literal boundary syntax: %s", (source) => {
    const f = fragment();
    f.allowedImports = [];
    expect(check(source, [f]).violations.map((entry) => entry.code)).toEqual([
      "unlisted-upstream-import",
    ]);
  });
  it("rejects computed calls and unresolved internal imports conservatively", () => {
    expect(check("const value = import(destination);").violations[0]?.code).toBe(
      "unresolved-import",
    );
    expect(check('import value from "@t3tools/missing";').violations[0]?.code).toBe(
      "unresolved-import",
    );
    expect(check('import value from "~/jones/usage/missing";').violations[0]?.code).toBe(
      "unresolved-import",
    );
  });
  it("does not mistake comments, strings or a member require call for imports", () => {
    expect(
      imports(
        hook,
        '// import("./jones/usage/view");\nconst text = "require(secret)"; loader.require("x");',
      ),
    ).toEqual([]);
  });
  it.each([
    ["nested", 'class A { run = () => [`${require("./a")}`, 1] }; type B = import("./b").B;'],
    ["escaped", 'const a = \\u0072equire("./a"); const b = () => r\\u{65}quire("./b");'],
  ])("finds %s references", (_, source) => {
    expect(imports(hook, source).map((entry) => entry.specifier)).toEqual(["./a", "./b"]);
  });
  it("finds words at both ends of a long sequence of adjacent subtrees", () => {
    const calls = Array.from({ length: 128 }, (_, index) => `require("./${index}");`);
    const source = `import "./first";${calls.join("0;")}export * from "./last";`;
    expect(imports(hook, source).map((entry) => entry.specifier)).toEqual([
      "./first",
      ...calls.map((_, index) => `./${index}`),
      "./last",
    ]);
    expect(imports(hook, "const value = 1;")).toEqual([]);
    expect(() => imports(hook, "const value = ;")).toThrow("Cannot parse source");
  });
  it("never treats a missing worker result as a file without imports", () => {
    expect(() =>
      checkBoundary(
        inventory(),
        [],
        new Map([[hook, ""]]),
        new Set([hook]),
        [],
        [],
        undefined,
        new Map(),
      ),
    ).toThrow(`Missing import scan result: ${hook}`);
  });
  it("owns a directory entry's files but not its similarly named neighbours", () => {
    const nested = "apps/web/src/jones/usage/deep/view.ts";
    const neighbours = ["apps/web/src/jones/usage-old/view.ts", "apps/web/src/jones/usage.ts"];
    const { violations } = checkBoundary(
      inventory(),
      [{ ...fragment(), allowedImports: [] }],
      new Map([hook, nested, ...neighbours].map((name) => [name, ""])),
      new Set([hook]),
      [nested, ...neighbours],
    );
    expect(violations.map((entry) => entry.path)).toEqual(neighbours);
  });
  it("resolves exact workspace package exports without installed package code", () => {
    const inv = inventory();
    inv.jonesOwnedPaths = ["packages/contracts/src/jones/usage/"];
    inv.allowedImports = [{ from: hook, to: "packages/contracts/src/jones/usage/schema.ts" }];
    const tree = new Map([
      [hook, 'export {value} from "@t3tools/contracts/usage";'],
      [
        "packages/contracts/package.json",
        JSON.stringify({
          name: "@t3tools/contracts",
          exports: {
            "./usage": { types: "./src/jones/usage/schema.ts", import: "./dist/usage.js" },
          },
        }),
      ],
      ["packages/contracts/src/jones/usage/schema.ts", 'import * as S from "effect/Schema";'],
    ]);
    expect(checkBoundary(inv, [], tree, new Set([hook]), [hook]).violations).toEqual([]);
  });
  it("rejects contract runtime imports while allowing erased type imports", () => {
    const contract = "packages/contracts/src/jones/usage/schema.ts";
    const runtime = "apps/server/src/runtime.ts";
    const inv = inventory();
    inv.jonesOwnedPaths = [contract];
    const tree = new Map([
      [contract, 'import { value } from "../../../../../apps/server/src/runtime.ts";'],
      [runtime, "export const value = 1;"],
    ]);
    expect(checkBoundary(inv, [], tree, new Set(), [contract]).violations[0]?.code).toBe(
      "contract-runtime-import",
    );
    tree.set(contract, 'import type { Value } from "../../../../../apps/server/src/runtime.ts";');
    expect(checkBoundary(inv, [], tree, new Set(), [contract]).violations).toEqual([]);
    tree.set(contract, 'import { type Value } from "../../../../../apps/server/src/runtime.ts";');
    expect(checkBoundary(inv, [], tree, new Set(), [contract]).violations).toEqual([]);
    tree.set(contract, 'import fs from "node:fs";');
    expect(checkBoundary(inv, [], tree, new Set(), [contract]).violations[0]?.code).toBe(
      "contract-runtime-import",
    );
  });
  it("rejects resurrection even when it is not a changed source file", () => {
    const inv = inventory();
    inv.tombstones = ["assets/retired.png"];
    const result = checkBoundary(inv, [], new Map([["assets/retired.png", ""]]), new Set(), []);
    expect(result.violations[0]?.code).toBe("tombstone-resurrected");
    inv.paths["assets/retired.png"] = "upstream-deleted";
    expect(
      checkBoundary(inv, [], new Map([["assets/retired.png", ""]]), new Set(), [
        "assets/retired.png",
      ]).violations.map((entry) => entry.code),
    ).toContain("upstream-deleted-resurrected");
  });
  it("rejects broad or overlapping exemptions and ownership of upstream files", () => {
    expect(() => parseFragment({ ...fragment(), jonesOwnedPaths: ["apps/web/src/"] })).toThrow(
      "too broad",
    );
    expect(() => check("", [fragment(), fragment()])).toThrow("Duplicate feature");
    expect(() => check("", [{ ...fragment(), jonesOwnedPaths: [hook] }])).toThrow(
      "overlaps upstream",
    );
    expect(() => check("", [{ ...fragment(), feature: "other" }, fragment()])).toThrow(
      "Overlapping ownership",
    );
    const file = {
      ...fragment(),
      feature: "file",
      jonesOwnedPaths: [implementation],
      hookPaths: [],
    };
    expect(() => check("", [file, fragment()])).toThrow("Overlapping ownership");
    expect(() => check("", [fragment(), file])).toThrow("Overlapping ownership");
  });
  it("rejects malformed provenance, unknown keys and unsafe option/path inputs", () => {
    expect(() => parseInventory({ ...inventory(), baseline: "HEAD" })).toThrow("full commit");
    expect(() => parseInventory({ ...inventory(), extra: true })).toThrow("exactly");
    expect(() => parseFragment({ ...fragment(), hookPaths: ["../outside"] })).toThrow("Unsafe");
    for (const name of [
      "/outside",
      "../outside",
      "a/../b",
      "a/./b",
      "a//b",
      "//outside",
      "C:/outside",
      "C:outside",
      "file:/outside",
      "",
      "-option",
      "a\\b",
      "a\nb",
      "a\0b",
      "a\x7fb",
    ])
      expect(() => safePath(name, true)).toThrow("Unsafe");
    expect(() => runCli(["--upstream", "HEAD;touch outside"])).toThrow("Unknown");
  });
  it.each([
    "apps/marketing/src/pages/[...locale]/download.astro",
    "apps/web/src/routes/[project]/[[...thread]].tsx",
    "apps/web/src/routes/(group)/file #1.ts",
    "apps/web/src/routes/literal*?{name}.ts",
  ])("classifies literal route names without expanding patterns: %s", (name) => {
    const inv = parseInventory({ ...inventory(), paths: { [name]: "accepted-shared" } });
    expect(safePath(name)).toBe(name);
    const other = name.replace(/\[[^\]]*\]|[*?{}#]/g, "expanded");
    const result = checkBoundary(inv, [], new Map([[name, ""]]), new Set([name]), [name, other]);
    expect(result.classified).toEqual({ [name]: "accepted-shared" });
    expect(result.violations).toEqual([
      {
        code: "unclassified-path",
        path: other,
        detail: "Changed path has no explicit classification",
      },
    ]);
  });
  it("keeps exact route imports, hooks, tombstones and resolution targets literal", () => {
    const route = "apps/web/src/routes/[project].ts";
    const f = parseFragment({
      ...fragment(),
      hookPaths: [route],
      allowedImports: [{ from: route, to: implementation }],
    });
    const text = 'import {value} from "../jones/usage/view";';
    const tree = new Map([
      [route, text],
      [implementation, ""],
    ]);
    const run = () => checkBoundary(inventory(), [f], tree, new Set([route]), [route]);
    expect(run().violations).toEqual([]);
    f.allowedImports = [];
    expect(run().violations[0]?.code).toBe("unlisted-upstream-import");
    const inv = parseInventory({ ...inventory(), tombstones: [route] });
    expect(checkBoundary(inv, [], new Map([[route, ""]]), new Set(), []).violations[0]?.code).toBe(
      "tombstone-resurrected",
    );
    const hash = NodeCrypto.createHash("sha256").update("").digest("hex");
    const cases = parseResolutionCases({
      schema: "jones.boundary-resolutions/v1",
      cases: [
        {
          from: route,
          sourceSha256: hash,
          expression: "destination",
          reason: "Literal route fixture",
          anchors: [{ path: route, sha256: hash }],
          targets: [route],
        },
      ],
    });
    expect(cases[0]?.targets).toEqual([route]);
  });
  it.each([
    "apps/web/src/jones/*/",
    "apps/web/src/jones/[name]/",
    "apps/web/src/jones/{a,b}.ts",
    "apps/web/src/jones/a?.ts",
    "apps/web/src/jones/a#b.ts",
  ])("rejects pattern-like ownership declarations: %s", (name) => {
    expect(() => parseFragment({ ...fragment(), jonesOwnedPaths: [name] })).toThrow(
      "Unsafe ownership path",
    );
    expect(() => parseInventory({ ...inventory(), jonesOwnedPaths: [name] })).toThrow(
      "Unsafe ownership path",
    );
  });
  it("reads bracketed paths literally and rejects symlink files and ancestors", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-boundary-path-"));
    try {
      NodeFS.mkdirSync(NodePath.join(root, "[...locale]"));
      NodeFS.writeFileSync(NodePath.join(root, "[...locale]", "route.ts"), "export {};");
      expect(NodeFS.readFileSync(regularPath(root, "[...locale]/route.ts"), "utf8")).toBe(
        "export {};",
      );
      NodeFS.symlinkSync(
        NodePath.join(root, "[...locale]", "route.ts"),
        NodePath.join(root, "[file].ts"),
      );
      NodeFS.symlinkSync(
        NodePath.join(root, "[...locale]"),
        NodePath.join(root, "[directory]"),
        "dir",
      );
      NodeFS.symlinkSync(NodePath.dirname(root), NodePath.join(root, "[escape]"), "dir");
      expect(() => regularPath(root, "[file].ts")).toThrow("Symlink source is unsupported");
      expect(() => regularPath(root, "[directory]/route.ts")).toThrow(
        "Symlink source is unsupported",
      );
      expect(() => regularPath(root, "[escape]/outside.ts")).toThrow(
        "Symlink source is unsupported",
      );
      expect(() => regularPath(root, "[...locale]")).toThrow("Source must be a regular file");
      expect(() => regularPath(root, "[...locale]/../outside.ts")).toThrow(
        "Unsafe repository path",
      );
      expect(() => regularPath(root, "[...locale]/route.ts/")).toThrow("Unsafe repository path");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
  function cliFixture(root: string) {
    // Git hooks can export a worktree and index that would override the fixture's cwd.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, {
        cwd: root,
        env,
        encoding: "utf8",
      }).trim();
    const write = (name: string, text: string) => {
      const full = NodePath.join(root, name);
      NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
      NodeFS.writeFileSync(full, text);
    };
    git("init", "-q", "--template=");
    write(".git/info/exclude", "/scripts/\n/node_modules\n");
    const tree = new Map<string, string>();
    for (let i = 0; i < 128; i++) {
      const name = `apps/web/src/${i.toString().padStart(3, "0")}.ts`;
      tree.set(name, i % 31 === 0 ? `import "./missing-${i}";` : "const n = 1;");
    }
    const source = 'const value = \\u0072equire("./jones/usage/view"); import(destination);';
    tree.set(hook, source);
    for (const [name, text] of tree) write(name, text);
    const upstream = new Set(tree.keys());
    git("add", "apps");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--no-gpg-sign",
      "-qm",
      "fixture",
    );
    const head = git("rev-parse", "HEAD");
    const inv = inventory();
    inv.upstream.commit = inv.baseline = head;
    const owned = { ...fragment(), allowedImports: [], tombstones: ["retired.png"] };
    const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
    const cases = [
      {
        from: hook,
        sourceSha256: hash(source),
        expression: "destination",
        reason: "fixture",
        anchors: [{ path: implementation, sha256: hash("owned bytes") }],
        targets: [],
      },
    ];
    tree.set(implementation, "owned bytes");
    tree.set("retired.png", "");
    write(implementation, "owned bytes");
    write("retired.png", "");
    const metadata = (name: string, value: unknown) =>
      write(`scripts/jones/boundary/${name}.json`, JSON.stringify(value));
    metadata("inventory", inv);
    metadata("fragments/usage", owned);
    metadata("resolutions", { schema: "jones.boundary-resolutions/v1", cases });
    metadata("features", {
      schema: "jones.boundary-features/v1",
      baseline: head,
      scopeReference: "",
      features: [],
    });
    metadata("checks", { schema: "jones.boundary-checks/v1", groups: [] });
    const cli = "scripts/jones/check-boundary.ts";
    write(cli, NodeFS.readFileSync(new URL("./check-boundary.ts", import.meta.url), "utf8"));
    NodeFS.symlinkSync(
      NodePath.resolve(import.meta.dirname, "../node_modules"),
      NodePath.join(root, "node_modules"),
      "dir",
    );
    const run = (preload = "", entry = cli) => {
      // Keep the fixture at two workers even on large CI hosts.
      const setup = `import os from "node:os"; import { syncBuiltinESMExports } from "node:module";
          os.availableParallelism = () => 3; syncBuiltinESMExports(); ${preload}`;
      return NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(setup)}`,
          entry,
          "--strict",
          "--json",
        ],
        { cwd: root, env, encoding: "utf8", timeout: 15_000 },
      );
    };
    const expected = checkBoundary(
      inv,
      [owned],
      tree,
      upstream,
      [implementation, "retired.png"],
      cases,
    );
    return { inv, head, expected, run, write, git };
  }
  function scratchRepository() {
    return NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "jones-boundary-cli-"));
  }
  it("matches synchronous findings in tree order across worker batches", () => {
    using repo = scratchRepository();
    const { inv, head, expected, run } = cliFixture(repo.path);
    const result = run();
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      upstream: inv.upstream,
      baseline: head,
      head,
      surface: "working-tree",
      ...expected,
    });
  });
  it("forwards the synchronous CLI report through JavaScript stdout and inherits Node flags", () => {
    using repo = scratchRepository();
    const { run, write, expected } = cliFixture(repo.path);
    write(
      "scripts/caller.mjs",
      `
      import { runCli } from "./jones/check-boundary.ts";
      const output = [];
      process.stdout.write = (chunk) => { output.push(chunk); return true; };
      process.exitCode = runCli(["--strict", "--json"]);
      process.stderr.write(output.join(""));
    `,
    );
    const result = run(
      `
      import { isMainThread } from "node:worker_threads";
      if (isMainThread && process.argv[1].endsWith("check-boundary.ts")) {
        process.stdout.write("preloaded\\n");
        process.once("worker", () => { throw new Error("Unexpected worker"); });
      }
      os.availableParallelism = () => 2;
      syncBuiltinESMExports();
    `,
      "scripts/caller.mjs",
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    const [marker, ...report] = result.stderr.split("\n");
    expect(marker).toBe("preloaded");
    expect(JSON.parse(report.join("\n")).violations).toEqual(expected.violations);
  });
  it.each(["error", "messageerror"])("joins workers before reporting %s", (event) => {
    using repo = scratchRepository();
    const { run } = cliFixture(repo.path);
    const result = run(`
      process.on("worker", (worker) => {
        worker.once("exit", () => process.stderr.write("joined\\n"));
        worker.once("online", () => worker.emit("${event}", new Error("worker failure")));
      });
    `);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toBe("joined\njoined\nBoundary check incomplete: worker failure\n");
    expect(result.stdout).toBe("");
  });
  it("treats deleted and skip-worktree absent tracked assets as missing while resolving surviving assets", () => {
    using repo = scratchRepository();
    const { run, write, git } = cliFixture(repo.path);
    write(
      "apps/web/src/000.ts",
      'import "./kept.png"; import "./gone.png"; import "./sparse.png";',
    );
    write("apps/web/src/kept.png", "");
    write("apps/web/src/gone.png", "");
    write("apps/web/src/sparse.png", "");
    git("add", "apps/web/src/kept.png", "apps/web/src/gone.png", "apps/web/src/sparse.png");
    git("update-index", "--skip-worktree", "apps/web/src/sparse.png");
    NodeFS.unlinkSync(NodePath.join(repo.path, "apps/web/src/gone.png"));
    NodeFS.unlinkSync(NodePath.join(repo.path, "apps/web/src/sparse.png"));
    const result = run();
    expect(result.status, result.stderr).toBe(1);
    const { violations } = JSON.parse(result.stdout);
    expect(violations).toContainEqual({
      code: "unresolved-import",
      path: "apps/web/src/000.ts",
      detail: "./gone.png",
    });
    expect(violations).toContainEqual({
      code: "unresolved-import",
      path: "apps/web/src/000.ts",
      detail: "./sparse.png",
    });
    expect(violations).not.toContainEqual(expect.objectContaining({ detail: "./kept.png" }));
  });
  it.each([
    ["--input-type=module -e", ["--input-type=module", "-e"]],
    ["--input_type=module -e", ["--input_type=module", "-e"]],
    ["-p -e", ["-p", "-e"]],
    ["--print --eval", ["--print", "--eval"]],
  ])("strips eval flags when runCli is called via %s", (_label, flags) => {
    using repo = scratchRepository();
    const { expected } = cliFixture(repo.path);
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        ...flags,
        `
          if (process.env.WS3_REENTERED === "1") throw new Error("re-entered eval caller");
          process.env.WS3_REENTERED = "1";
          import("./scripts/jones/check-boundary.ts").then(({ runCli }) => {
            const chunks = [];
            const orig = process.stdout.write.bind(process.stdout);
            process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
            process.exitCode = runCli(["--strict", "--json"]);
            process.stdout.write = orig;
            process.stderr.write(chunks.join(""));
          });
        `,
      ],
      { cwd: repo.path, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stderr).violations).toEqual(expected.violations);
  });
  it("keeps --import while stripping -p and -e when runCli is called via -p --import <mod> -e", () => {
    using repo = scratchRepository();
    const { write, expected } = cliFixture(repo.path);
    write(
      "scripts/preload.mjs",
      `
        import { isMainThread } from "node:worker_threads";
        if (isMainThread && process.argv[1]?.endsWith("check-boundary.ts")) {
          process.stdout.write("preloaded\\n");
        }
      `,
    );
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "-p",
        "--import",
        "./scripts/preload.mjs",
        "-e",
        `
          if (process.env.WS3_REENTERED === "1") throw new Error("re-entered eval caller");
          process.env.WS3_REENTERED = "1";
          import("./scripts/jones/check-boundary.ts").then(({ runCli }) => {
            const chunks = [];
            const orig = process.stdout.write.bind(process.stdout);
            process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
            process.exitCode = runCli(["--strict", "--json"]);
            process.stdout.write = orig;
            process.stderr.write(chunks.join(""));
          });
        `,
      ],
      { cwd: repo.path, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(1);
    const [marker, ...report] = result.stderr.split("\n");
    expect(marker).toBe("preloaded");
    expect(JSON.parse(report.join("\n")).violations).toEqual(expected.violations);
  });
  it("rejects a status change between dispatch and worker completion", () => {
    using repo = scratchRepository();
    const { run } = cliFixture(repo.path);
    const mutated = run(
      'import fs from "node:fs"; process.once("worker", () => fs.writeFileSync("changed", ""));',
    );
    expect(mutated.status, mutated.stderr).toBe(2);
    expect(mutated.stderr).toContain("Source identity/status changed");
    expect(mutated.stdout).toBe("");
  });
  it("reports a worker parse error even when the file has no import words", () => {
    using repo = scratchRepository();
    const { run, write } = cliFixture(repo.path);
    write("apps/web/src/000.ts", "const n = ;");
    const broken = run();
    expect(broken.status, broken.stderr).toBe(2);
    expect(broken.stderr).toContain("Cannot parse source apps/web/src/000.ts");
    expect(broken.stdout).toBe("");
  });
  it("reports the earliest invalid file in input order across chunks", () => {
    using repo = scratchRepository();
    const { run, write } = cliFixture(repo.path);
    write("apps/web/src/031.ts", "const first = ;");
    write("apps/web/src/032.ts", "const second = ;" + " ".repeat(256));
    const result = run();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("Cannot parse source apps/web/src/031.ts");
    expect(result.stdout).toBe("");
  });
  it("rechecks ancestors after a directory becomes a symlink between source reads", () => {
    using repo = scratchRepository();
    const { run } = cliFixture(repo.path);
    const result = run(`
      import fs from "node:fs";
      os.availableParallelism = () => 2;
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        const text = read(file, ...args);
        if (String(file).endsWith("000.ts")) {
          fs.renameSync("apps/web/src", "apps/web/original");
          fs.symlinkSync("original", "apps/web/src", "dir");
        }
        return text;
      };
      syncBuiltinESMExports();
    `);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("Symlink source is unsupported: apps/web/src/");
    expect(result.stdout).toBe("");
  });
  it("rejects symlink ancestors in the working tree before dispatch", () => {
    using repo = scratchRepository();
    const { run } = cliFixture(repo.path);
    const src = NodePath.join(repo.path, "apps/web/src");
    NodeFS.renameSync(src, src + "-real");
    NodeFS.symlinkSync(src + "-real", src, "dir");
    const result = run();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("Symlink source is unsupported: apps/web/src/");
    expect(result.stdout).toBe("");
  });
  it("checks imports in unchanged upstream files too", () => {
    const f = fragment();
    f.allowedImports = [];
    expect(
      checkBoundary(
        inventory(),
        [f],
        new Map([
          [hook, 'import "./jones/usage/view";'],
          [implementation, ""],
        ]),
        new Set([hook]),
        [implementation],
      ).violations[0]?.code,
    ).toBe("unlisted-upstream-import");
  });
  it("resolves nested mobile module exports and retains the Jones edge check", () => {
    const from = "apps/mobile/src/view.ts";
    const target = "apps/mobile/modules/local/src/view.ts";
    const inv = inventory();
    inv.jonesOwnedPaths = [target];
    const tree = new Map([
      [from, 'import {value} from "@t3tools/local/view";'],
      [
        "apps/mobile/modules/local/package.json",
        JSON.stringify({ name: "@t3tools/local", exports: { "./view": "./src/view.ts" } }),
      ],
      [target, "export const value = 1;"],
    ]);
    expect(
      checkBoundary(inv, [], tree, new Set([from]), [target]).violations.map((entry) => entry.code),
    ).toEqual(["unlisted-upstream-import"]);
    inv.allowedImports = [{ from, to: target }];
    expect(checkBoundary(inv, [], tree, new Set([from]), [target]).violations).toEqual([]);
  });
  it.each([
    ["./jones/usage/asset.wasm", "?url"],
    ["./jones/usage/asset.wasm", "?raw"],
    ["./jones/usage/asset.wasm", "?inline"],
    ["./jones/usage/asset.wasm", "?url&no-inline"],
    ["./jones/usage/asset.wasm", "?worker&url"],
    ["~/jones/usage/asset.wasm", "?inline"],
  ])("resolves Vite asset queries without exempting Jones targets: %s%s", (path, query) => {
    const target = "apps/web/src/jones/usage/asset.wasm";
    const result = checkBoundary(
      inventory(),
      [fragment()],
      new Map([
        [hook, `import data from "${path}${query}";`],
        [target, ""],
      ]),
      new Set([hook]),
      [target],
    );
    expect(result.violations.map((entry) => entry.code)).toEqual(["unlisted-upstream-import"]);
    expect(check('import data from "./missing.wasm?unknown";').violations[0]?.code).toBe(
      "unresolved-import",
    );
  });
  it("binds explicit unsupported loaders to exact source and anchor bytes", () => {
    const text = "const value = import(destination);";
    const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
    const anchor = "apps/web/package.json";
    const anchorText = '{"name":"@t3tools/web"}';
    const cases = parseResolutionCases({
      schema: "jones.boundary-resolutions/v1",
      cases: [
        {
          from: hook,
          sourceSha256: hash(text),
          expression: "destination",
          reason: "Synthetic fixture uses an explicitly supplied loader URL.",
          anchors: [{ path: anchor, sha256: hash(anchorText) }],
          targets: [],
        },
      ],
    });
    const tree = new Map([
      [hook, text],
      [anchor, anchorText],
    ]);
    const run = () => checkBoundary(inventory(), [], tree, new Set([hook]), [], cases);
    expect(run().violations).toEqual([]);
    expect(run().acceptedUnsupported).toHaveLength(1);
    tree.set(hook, text + " import(otherDestination);");
    expect(run().violations.map((entry) => entry.code)).toContain("stale-resolution-disposition");
    expect(run().violations.filter((entry) => entry.code === "unresolved-import")).toHaveLength(2);
    tree.set(hook, text);
    tree.set(anchor, anchorText + " ");
    expect(run().violations.map((entry) => entry.code)).toContain("stale-resolution-disposition");
    expect(() =>
      parseResolutionCases({
        schema: "jones.boundary-resolutions/v1",
        cases: [{ ...cases[0], extra: true }],
      }),
    ).toThrow("exactly");
  });
  it("still checks known computed targets and forbids contract dispositions", () => {
    const text = "const value = import(destination);";
    const hash = NodeCrypto.createHash("sha256").update(text).digest("hex");
    const cases = parseResolutionCases({
      schema: "jones.boundary-resolutions/v1",
      cases: [
        {
          from: hook,
          sourceSha256: hash,
          expression: "destination",
          reason: "A fixed local target is known from the pinned loader source.",
          anchors: [],
          targets: [implementation],
        },
      ],
    });
    const f = fragment();
    f.allowedImports = [];
    const tree = new Map([
      [hook, text],
      [implementation, ""],
    ]);
    expect(
      checkBoundary(inventory(), [f], tree, new Set([hook]), [], cases).violations[0]?.code,
    ).toBe("unlisted-upstream-import");
    tree.delete(implementation);
    expect(
      checkBoundary(inventory(), [f], tree, new Set([hook]), [], cases).violations[0]?.code,
    ).toBe("unresolved-import");
    const contract = "packages/contracts/src/jones/usage/schema.ts";
    const inv = inventory();
    inv.jonesOwnedPaths = [contract];
    const contractCases = parseResolutionCases({
      schema: "jones.boundary-resolutions/v1",
      cases: [{ ...cases[0], from: contract, targets: [] }],
    });
    const result = checkBoundary(
      inv,
      [],
      new Map([[contract, text]]),
      new Set(),
      [contract],
      contractCases,
    );
    expect(result.violations[0]?.code).toBe("unresolved-import");
    expect(result.acceptedUnsupported).toEqual([]);
  });
  describe("registered tests and hooks", () => {
    const webTest = "apps/web/src/jones/usage/view.test.ts";
    const nodeTest = "scripts/jones/usage.node-test.mjs";
    const webPackage = "apps/web/package.json";
    const mobilePackage = "apps/mobile/package.json";
    const relayTest = "infra/relay/src/relay.test.ts";
    function registry(tests: string[], commands: string[]) {
      return parseRegistry(
        {
          schema: "jones.boundary-features/v1",
          scopeReference: "docs/operations/upstream-sync.md",
          baseline: "612e95df23c30e9cb08f20475d501f76393e5457",
          features: [
            { id: "usage", tests, scope: "Usage." },
            { id: "unscoped", tests: [] },
          ],
        },
        {
          schema: "jones.boundary-checks/v1",
          groups: [{ id: "jones-usage", tests, commands }],
        },
      );
    }
    function run(tests: string[], commands: string[], fragments = [fragment()]) {
      const tree = new Map([
        [hook, 'import {value} from "~/jones/usage/view";'],
        [implementation, "export const value = 1;"],
        [webTest, ""],
        [nodeTest, ""],
        [webPackage, JSON.stringify({ name: "@t3tools/web" })],
        [mobilePackage, JSON.stringify({ name: "@t3tools/mobile" })],
        ["infra/relay/package.json", JSON.stringify({ name: "t3code-relay" })],
        [relayTest, ""],
      ]);
      return checkBoundary(
        inventory(),
        fragments,
        tree,
        new Set([hook]),
        [],
        [],
        registry([...new Set([webTest, ...tests])], commands),
      ).violations;
    }
    it("accepts registered tests and command paths that exist", () => {
      expect(
        run(
          [webTest, nodeTest],
          [
            `vp test run ${webTest} -t 'usage view' --maxWorkers=1`,
            `node --test --test-concurrency=1 ${nodeTest}`,
            "cd apps/web && vp test run --project unit src/jones/usage/view.test.ts",
            "vp run --filter @t3tools/web test src/jones/usage/view.test.ts",
            "vp run --filter=t3code-relay test src/relay.test.ts",
            "vp test run --root apps/web --config vite.config.ts src/jones/usage/view.test.ts",
            "vp test run --root apps/web usage/view.test.ts",
            "node --test scripts/jones/*.node-test.mjs",
            "node scripts/jones/check-boundary.ts --strict",
          ],
        ),
      ).toEqual([]);
    });
    it("lets an unscoped Vitest recipe select a test by its path suffix", () => {
      expect(run([], ["vp test run src/jones/usage/view.test.ts"])).toEqual([]);
    });
    it.each([
      "-t 'does not resolve a scoped --filter recipe to another package'",
      String.raw`-t "matches \"quoted --filter recipe gone.test.ts example\" text"`,
      "-t '--filter'",
      "-t --filter",
      "'-t' '--filter'",
    ])("keeps the test title out of file and workspace selection: %s", (title) => {
      expect(run([], [`vp test run ${title} src/jones/usage/view.test.ts`])).toEqual([]);
    });
    it.each(["cd apps/web/ && vp test run", "vp test run --root apps/web/"])(
      "accepts a trailing slash in a scoped recipe: %s",
      (command) => {
        expect(run([], [`${command} src/jones/usage/view.test.ts`])).toEqual([]);
      },
    );
    it("reports a registered test that is no longer in the tree", () => {
      const gone = "packages/shared/src/gone.test.ts";
      expect(run([webTest, gone], [])).toEqual([
        {
          code: "registered-test-missing",
          path: gone,
          detail: "features.json usage tests",
        },
        {
          code: "registered-test-missing",
          path: gone,
          detail: "checks.json jones-usage tests",
        },
      ]);
    });
    it.each([
      ["single quoted", "cd apps/web '&&'"],
      ["double quoted", '"cd" apps/web "&&"'],
      ["split quoted", "cd apps/web '&''&'"],
      ["backslash escaped", String.raw`cd apps/web \&\&`],
    ])("rejects a %s cd separator", (_label, command) => {
      const violations = run([], [`${command} vp test run ${webTest}`]);
      expect(violations).toEqual([
        {
          code: "invalid-check-command",
          path: "scripts/jones/boundary/checks.json",
          detail: expect.stringContaining("jones-usage command must use an unquoted && after cd"),
        },
      ]);
      expect(boundaryExit(true, violations)).toBe(1);
    });
    it.each([
      ["a root path", "vp test run packages/shared/src/gone.test.ts --maxWorkers=1"],
      ["a path after cd", "cd apps/web && vp test run src/jones/usage/gone.test.ts"],
      ["a package path", "vp run --filter @t3tools/web test src/jones/usage/gone.test.ts"],
      ["a node:test path", "node --test --test-concurrency=1 scripts/jones/gone.node-test.mjs"],
      // node --test takes exact paths, unlike a Vitest filter.
      ["an inexact node:test path", "node --test jones/usage.node-test.mjs"],
    ])("reports a missing test file named in a command: %s", (_label, command) => {
      expect(run([], [command]).map(({ code, detail }) => [code, detail])).toEqual([
        ["registered-test-missing", "checks.json jones-usage command"],
      ]);
    });
    it.each([
      ["cd", "cd apps/mobile && vp test run"],
      ["quoted cd", "'cd' apps/mobile && vp test run"],
      ["--root", "vp test run --root apps/mobile"],
      ["quoted --root", "vp test run '--root' apps/mobile"],
      ["--filter", "vp run --filter @t3tools/mobile test"],
      ["quoted --filter", "vp run '--filter' @t3tools/mobile test"],
      ["quoted --filter with an inline value", "vp run '--filter=@t3tools/mobile' test"],
      ["--filter with a quoted value", 'vp run --filter="@t3tools/mobile" test'],
      ["--filter for infra", "vp run --filter t3code-relay test"],
      ["--filter for an unknown package", "vp run --filter=t3code-realy test"],
    ])("does not resolve a scoped %s recipe to another package", (_label, command) => {
      for (const file of [
        "src/jones/usage/view.test.ts",
        webTest,
        "../web/src/jones/usage/view.test.ts",
      ]) {
        expect(run([], [`${command} ${file}`])).toEqual([
          {
            code: "registered-test-missing",
            path: file,
            detail: "checks.json jones-usage command",
          },
        ]);
      }
    });
    // Cold server transforms run alongside other workspace suites in the hosted Test job.
    const titleCollectionTimeout = 150_000;
    it(
      "resolves the restored title filters against tests collected from their own files",
      async () => {
        const root = NodePath.resolve(import.meta.dirname, "../..");
        const registry = parseRegistry(
          JSON.parse(
            NodeFS.readFileSync(new URL("./boundary/features.json", import.meta.url), "utf8"),
          ),
          JSON.parse(
            NodeFS.readFileSync(new URL("./boundary/checks.json", import.meta.url), "utf8"),
          ),
        );
        const titleRecipes = [
          [
            "jones-delegated-task-workspace",
            "apps/server/src/orchestration-v2/ThreadLaunchService.test.ts",
          ],
          [
            "jones-delegated-task-workspace",
            "apps/server/src/jones/orchestration/ThreadLaunchService.jones.test.ts",
          ],
          [
            "jones-watcher-restart-survival",
            "apps/server/src/jones/orchestration/runtimeLayer.jones.test.ts",
          ],
        ] as const;
        const parameterizedFile = "apps/server/src/jones/mcp/registrationInventory.test.ts";
        const server = NodePath.join(root, "apps/server");
        const selectedFiles = [...titleRecipes.map(([, file]) => file), parameterizedFile];
        // Runtime collection expands parameterized titles without executing test bodies.
        // These files need no Vite transforms for registration. Use native imports
        // in one worker so listing titles doesn't transform the entire server graph.
        const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
          "vp",
          [
            "test",
            "list",
            ...selectedFiles.map((file) => NodePath.relative(server, NodePath.join(root, file))),
            "--maxWorkers=1",
            "--no-file-parallelism",
            "--no-isolate",
            "--no-static-parse",
            "--experimental.viteModuleRunner=false",
            "--json",
          ],
          { cwd: server, timeout: titleCollectionTimeout },
        ).catch((error: NodeChildProcess.ExecException) => {
          if (error.killed && error.signal === "SIGTERM") {
            throw new Error(
              `Vitest title collection timed out after ${titleCollectionTimeout} ms`,
              {
                cause: error,
              },
            );
          }
          throw error;
        });
        const collected = JSON.parse(stdout) as { file: string; name: string }[];
        const matches = (file: string, pattern: RegExp) =>
          collected.some(
            (test) =>
              NodePath.resolve(test.file) === NodePath.join(root, file) &&
              pattern.test(test.name.replaceAll(" > ", " ")),
          );
        for (const [id, file] of titleRecipes) {
          const prefix = `vp test run ${file} -t `;
          const recipes =
            registry.groups
              .find((group) => group.id === id)
              ?.commands.filter((command) => command.startsWith(prefix)) ?? [];
          expect(recipes, `${id} title recipe for ${file}`).toHaveLength(1);
          const pattern = /^(["'])(.*?)\1(?: |$)/.exec(recipes[0]!.slice(prefix.length))?.[2];
          expect(pattern, `quoted title pattern for ${file}`).toBeTruthy();
          expect(matches(file, new RegExp(pattern!)), recipes[0]).toBe(true);
        }
        const generatedTitle = /keeps the layerWorkstreamToolkit registration$/;
        expect(matches(parameterizedFile, /a title absent from every file/)).toBe(false);
        expect(matches(titleRecipes[0][1], generatedTitle)).toBe(false);
        expect(matches(parameterizedFile, generatedTitle)).toBe(true);
      },
      titleCollectionTimeout + 15_000,
    );
    it("reports a missing hook, and accepts it once moved to tombstones", () => {
      const removed = "apps/web/src/components/RemovedNotice.tsx";
      const inv = inventory();
      inv.paths[removed] = "hook";
      const listed = fragment();
      listed.hookPaths = [hook, removed];
      const tree = new Map([
        [hook, 'import {value} from "~/jones/usage/view";'],
        [implementation, "export const value = 1;"],
      ]);
      expect(checkBoundary(inv, [listed], tree, new Set([hook]), []).violations).toEqual([
        {
          code: "hook-path-missing",
          path: removed,
          detail: "Fragment usage lists a hook that is not in the tree",
        },
      ]);
      inv.paths[removed] = "upstream-deleted";
      const retired = fragment();
      retired.tombstones = [removed];
      expect(checkBoundary(inv, [retired], tree, new Set([hook]), [])).toMatchObject({
        violations: [],
      });
    });
    it("rejects malformed registries instead of skipping them", () => {
      expect(() => parseRegistry({ schema: "jones.boundary-features/v1" }, {})).toThrow("exactly");
      expect(() => registry(["../outside.test.ts"], [])).toThrow("Unsafe repository path");
    });
  });

  describe("owned test registration", () => {
    const exact = "packages/client-runtime/src/conversations/model.test.ts";
    const directory = "apps/web/src/jones/usage/";
    const nested = `${directory}nested/view.browser.test.tsx`;
    const shared = `${directory}shared.test.ts`;
    const helper = `${directory}view.testkit.ts`;
    const overriddenByHook = "packages/client-runtime/src/state/view.test.ts";

    it.each([
      { inFeatures: false, inChecks: true, missing: ["features.json"] },
      { inFeatures: true, inChecks: false, missing: ["checks.json"] },
      { inFeatures: false, inChecks: false, missing: ["features.json", "checks.json"] },
      { inFeatures: true, inChecks: true, missing: [] },
    ])(
      "checks effective ownership with inFeatures=$inFeatures and inChecks=$inChecks",
      ({ inFeatures, inChecks, missing }) => {
        const inv = inventory();
        inv.paths[exact] = "jones-owned";
        inv.paths[shared] = "jones-tests-in-upstream";
        inv.paths[overriddenByHook] = "jones-owned";
        const owner = { ...fragment(), hookPaths: [hook, overriddenByHook] };
        const tree = new Map(
          [hook, exact, nested, shared, helper, overriddenByHook].map((file) => [file, ""]),
        );
        const tests = [exact, nested];
        const result = checkBoundary(
          inv,
          [owner],
          tree,
          new Set([hook, overriddenByHook]),
          [],
          [],
          {
            features: [{ id: "fixture", tests: inFeatures ? tests : [] }],
            groups: [{ id: "jones-fixture", tests: inChecks ? tests : [], commands: [] }],
          },
        );
        expect(result.violations).toEqual(
          tests.flatMap((path) =>
            missing.map((name) => ({
              code: "owned-test-unregistered",
              path,
              detail: `Jones-owned test is missing from ${name}`,
            })),
          ),
        );
        expect(boundaryExit(false, result.violations)).toBe(0);
        expect(boundaryExit(true, result.violations)).toBe(missing.length ? 1 : 0);
      },
    );

    it("checks both the registration and the command path for a manual source probe", () => {
      const probe = "apps/server/src/jones/workspaceRetirement/CrossRuntime.source-test.mjs";
      const inv = inventory();
      inv.jonesOwnedPaths = [probe];
      const run = (script: string, tests: string[]) =>
        checkBoundary(inv, [], new Map([[probe, ""]]), new Set(), [], [], {
          features: [{ id: "workspace-retirement-settlement", tests: [probe] }],
          groups: [
            {
              id: "jones-workspace-retirement-cross-runtime-manual",
              tests,
              commands: [`node ${script} "$V3_SOURCE_REPOSITORY" "$QUALIFIED_PYTHON"`],
            },
          ],
        }).violations;
      expect(run(probe, [probe])).toEqual([]);
      expect(run(probe, [])).toEqual([
        {
          code: "owned-test-unregistered",
          path: probe,
          detail: "Jones-owned test is missing from checks.json",
        },
      ]);
      const wrong = probe.replace("CrossRuntime", "Missing");
      expect(run(wrong, [probe])).toEqual([
        {
          code: "registered-test-missing",
          path: wrong,
          detail: "checks.json jones-workspace-retirement-cross-runtime-manual command",
        },
      ]);
    });
  });
});
