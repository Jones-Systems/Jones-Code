import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const driver = NodeURL.fileURLToPath(
  new URL(
    "../../../apps/server/integration/jones-e2e/workspaceLifecycleDev.node-test.mjs",
    import.meta.url,
  ),
);

for (const [name, flag, schema] of [
  [
    "workspace lifecycle synthetic native binding fixtures",
    "--test-native-bindings",
    "jones.workspace-lifecycle-dev.native-binding-fixtures/v1",
  ],
  [
    "workspace lifecycle synthetic source export fixtures",
    "--test-source-exports",
    "jones.workspace-lifecycle-dev.source-export-fixtures/v1",
  ],
]) {
  NodeTest.test(name, () => {
    const result = NodeChildProcess.spawnSync(process.execPath, [driver, flag], {
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    NodeAssert.equal(result.status, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(result.stdout);
    NodeAssert.equal(receipt.schema, schema);
    NodeAssert.equal(receipt.outcome, "passed");
    NodeAssert.equal(receipt.execution, "synthetic-only");
  });
}
