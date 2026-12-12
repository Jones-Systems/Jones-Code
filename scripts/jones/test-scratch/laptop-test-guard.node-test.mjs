import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { shouldBlockLaptopTests } from "../laptop-test-guard.ts";

const macBook = {
  platform: "darwin",
  env: {},
  argv: ["node", "/bin/vitest.mjs", "run"],
  marker: () => false,
  product: () => '    "product-name" = <"MacBook Pro">',
};
const unavailable = () => {
  throw new Error("probe failed");
};

NodeTest.test("only detected MacBooks or marked Macs block local test runs", () => {
  const blocked = (changes) => shouldBlockLaptopTests("vite", { ...macBook, ...changes });
  NodeAssert.equal(blocked({}), true);
  NodeAssert.equal(blocked({ product: () => '"product-name"=<"MacBookAir10,1">' }), true);
  NodeAssert.equal(blocked({ product: () => '"product-name" = <"Mac mini">' }), false);
  NodeAssert.equal(blocked({ product: () => "MacBook" }), false);
  NodeAssert.equal(blocked({ product: unavailable }), false);
  NodeAssert.equal(blocked({ marker: () => true, product: unavailable }), true);
  NodeAssert.equal(blocked({ platform: "linux", marker: () => true }), false);
  NodeAssert.equal(blocked({ env: { CI: "" } }), false);
  NodeAssert.equal(blocked({ env: { GITHUB_ACTIONS: "true" } }), false);
  NodeAssert.equal(blocked({ argv: ["node", "vp", "test"] }), true);
  NodeAssert.equal(blocked({ argv: ["node", "vite", "build"] }), false);
  NodeAssert.equal(blocked({ argv: ["node", "vp", "dev"] }), false);
  NodeAssert.equal(blocked({ argv: ["node", "api"], env: { VITEST: "true" } }), true);
});

NodeTest.test("the one-file exception cannot open a browser or broaden the run", () => {
  using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "laptop-test-"));
  const unit = NodePath.join(dir.path, "unit.test.ts");
  const browser = NodePath.join(dir.path, "view.browser.test.tsx");
  const server = NodePath.join(dir.path, "server.test.ts");
  NodeFS.writeFileSync(unit, "");
  NodeFS.writeFileSync(browser, "");
  NodeFS.writeFileSync(server, 'import { chromium } from "playwright-core";');
  const env = { JONES_ALLOW_LAPTOP_TESTS: "1" };
  const host = { ...macBook, cwd: dir.path };
  const blocked = (...args) =>
    shouldBlockLaptopTests("vite", { ...host, env, argv: [...macBook.argv, ...args] });
  NodeAssert.equal(blocked(unit), false);
  NodeAssert.equal(blocked("unit.test.ts"), false);
  NodeAssert.equal(blocked(), true);
  NodeAssert.equal(blocked(browser), true);
  NodeAssert.equal(blocked(server), true);
  NodeAssert.equal(blocked(unit, browser), true);
  NodeAssert.equal(blocked(unit, "--browser"), true);
  NodeAssert.equal(blocked("--config", unit), true);
  NodeAssert.equal(blocked(dir.path), true);
  NodeAssert.equal(blocked(NodePath.join(dir.path, "*.test.ts")), true);
  NodeAssert.equal(blocked(NodePath.join(dir.path, "missing.test.ts")), true);
  const argv = ["node", "vp", "test", "run", unit];
  NodeAssert.equal(shouldBlockLaptopTests("vite", { ...host, argv }), true);
  NodeAssert.equal(shouldBlockLaptopTests("vite", { ...host, argv, env }), false);
  for (const entry of ["playwright", "vitest"]) {
    NodeAssert.equal(shouldBlockLaptopTests(entry, { ...host, argv, env }), true);
    NodeAssert.equal(
      shouldBlockLaptopTests(entry, { ...macBook, env: { JONES_ALLOW_LAPTOP_TESTS: "all" } }),
      false,
    );
  }
  NodeFS.writeFileSync(NodePath.join(dir.path, "other-UNIT.test.ts"), "");
  NodeAssert.equal(blocked("unit.test.ts"), true);
});
