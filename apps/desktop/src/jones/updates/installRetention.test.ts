// oxlint-disable effecttsgo/node-builtin-import -- Serial disposable Python/Node protocol fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";
import { describe, it } from "vite-plus/test";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

// Keep subprocess groups inside the desktop test budget. Cases stay serial within a
// group while five balanced groups run concurrently in one Vitest wave (matching
// Vitest's default maxConcurrency of 5) in separate temporary roots.
const namedGroups = [
  {
    group: "cleanup safety interruptions and database retirement CLI",
    pattern: "^(?:B9: cleanup never sticks|DBR T2/T9:)",
  },
  {
    group: "cleanup safety invariants and database admission",
    pattern: "^(?:B9:(?! cleanup never sticks)|DBR T[134678]:)",
  },
  {
    group: "database retirement and rollback retention",
    pattern: "^(?:DBR T1/T2:|DBR T5n?:|R1:)",
  },
  {
    group: "stopped, stale, and undone cleanup",
    pattern: "^B[1-8]:",
  },
];

// A busy CI machine shares its cores between groups, so the case gets the same limit as its subprocess.
const GROUP_TIMEOUT_MS = 45_000;

describe("install and runtime retention protocol", { concurrent: true }, () => {
  it.each([
    {
      group: "remaining install, warm, manual, and newest-copy retention",
      filter: `--test-skip-pattern=${namedGroups.map(({ pattern }) => pattern).join("|")}`,
    },
    ...namedGroups.map(({ group, pattern }) => ({
      group,
      filter: `--test-name-pattern=${pattern}`,
    })),
  ])(
    "preserves recovery closure and refuses destructive drift ($group)",
    async ({ filter }) => {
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
        { encoding: "utf8", timeout: GROUP_TIMEOUT_MS },
      );
    },
    GROUP_TIMEOUT_MS,
  );
});
