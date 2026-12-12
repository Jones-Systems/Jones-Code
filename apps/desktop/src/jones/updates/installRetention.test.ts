// oxlint-disable effecttsgo/node-builtin-import -- Serial disposable Python/Node protocol fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";
import { describe, it } from "vite-plus/test";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

// Keep subprocess groups inside the desktop test budget. Cases stay serial within a
// group. Groups run concurrently in separate temporary roots. Pair the R1 rollback
// cases with the short DBR T1/T2 case and leave unmatched cases to the final group.
const namedGroups = [
  { group: "database admission", pattern: "^DBR T[134]:" },
  { group: "database retirement and rollback retention", pattern: "^(?:DBR T1/T2|R1):" },
  { group: "interrupted database retirement", pattern: "^DBR T5n?:" },
  { group: "database recovery closure", pattern: "^DBR T[6-8]:" },
  { group: "database retirement CLI", pattern: "^DBR T2/T9:" },
];

describe("install and runtime retention protocol", { concurrent: true }, () => {
  it.each([
    ...namedGroups.map(({ group, pattern }) => ({
      group,
      filter: `--test-name-pattern=${pattern}`,
    })),
    {
      group: "remaining install and runtime retention",
      filter: `--test-skip-pattern=${namedGroups.map(({ pattern }) => pattern).join("|")}`,
    },
  ])("preserves recovery closure and refuses destructive drift ($group)", async ({ filter }) => {
    await execFile(
      NodeProcess.execPath,
      [
        "--test",
        "--test-concurrency=1",
        filter,
        NodeURL.fileURLToPath(
          new URL(
            "../../../../../scripts/jones/updates/install-retention.node-test.mjs",
            import.meta.url,
          ),
        ),
      ],
      { encoding: "utf8", timeout: 45000 },
    );
  });
});
