import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { requiredCases, verifyBrowserCases } from "./browser-gates.mjs";

function report() {
  const modules = new Map();
  for (const [name, title] of requiredCases) {
    if (!modules.has(name)) modules.set(name, { name, assertionResults: [] });
    modules.get(name).assertionResults.push({ title, status: "passed" });
  }
  return { testResults: [...modules.values()] };
}

NodeTest.test("browser gates accept four passing cases with their expected files", () => {
  const results = report();
  results.testResults[0].assertionResults.push({
    title: "unrelated platform skip",
    status: "pending",
  });
  verifyBrowserCases(results);
});

for (const [description, alter, expected] of [
  ["missing", (modules) => modules[0].assertionResults.pop(), /found no matching case/],
  [
    "pending",
    (modules) => {
      modules[0].assertionResults[0].status = "pending";
    },
    /\(pending\)/,
  ],
  [
    "duplicate",
    (modules) => modules[0].assertionResults.push(modules[0].assertionResults[0]),
    /\(passed\), /,
  ],
  [
    "wrong-file",
    (modules) =>
      modules.push({
        name: "apps/server/src/other.test.ts",
        assertionResults: [modules[0].assertionResults.pop()],
      }),
    /other\.test\.ts \(passed\)/,
  ],
]) {
  NodeTest.test(`browser gates reject a ${description} required case`, () => {
    const results = report();
    alter(results.testResults);
    NodeAssert.throws(() => verifyBrowserCases(results), expected);
  });
}
