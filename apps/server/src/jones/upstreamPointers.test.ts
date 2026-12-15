// oxlint-disable-next-line effecttsgo/node-builtin-import -- static source scan reads the checkout with Node built-ins.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- static source scan resolves checkout paths.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

const REPOSITORY_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const SCANNED_ROOTS = ["apps/desktop/src", "apps/server/src"];
const UPSTREAM_REPOSITORY = "pingdotgg/t3code";

/**
 * Runtime source that may still name the upstream repository. Anything else that does
 * is a pointer that can send a Jones user, build or host to upstream T3 Code.
 */
const ALLOWED = new Map<string, string>([
  [
    "apps/server/src/cli/update.ts",
    "The upstream `t3 update` path, which refuses a Jones runtime, names the upstream release repository.",
  ],
  [
    "apps/server/src/provider/ModelManifest.ts",
    "Upstream's remote manifest fetch is kept for import parity; Jones builds never run it (jones/modelManifestSource.ts).",
  ],
]);

/**
 * Upstream's Story test harness: its builders and `*.story.ts` specs are imported only by
 * tests, so its fixture repository names are not runtime pointers.
 */
const STORY_TEST_HARNESS = "apps/server/src/orchestration-v2/story/";

const isRuntimeSource = (relativePath: string) =>
  /\.(?:ts|tsx|mts|cts)$/.test(relativePath) &&
  !/\.(?:test|integration|browser\.test|spec)\.[cm]?tsx?$/.test(relativePath) &&
  !/(?:^|\/)(?:fixtures|testkit|__snapshots__)\//.test(relativePath) &&
  !relativePath.startsWith(STORY_TEST_HARNESS);

const collectRuntimeSources = (directory: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(NodePath.join(REPOSITORY_ROOT, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const relativePath = `${directory}/${entry.name}`;
      if (entry.isDirectory())
        return entry.name === "node_modules" ? [] : collectRuntimeSources(relativePath);
      return isRuntimeSource(relativePath) ? [relativePath] : [];
    },
  );

describe("upstream pointers in desktop and server runtime source", () => {
  const namesUpstream = new Set(
    SCANNED_ROOTS.flatMap(collectRuntimeSources).filter((relativePath) =>
      NodeFS.readFileSync(NodePath.join(REPOSITORY_ROOT, relativePath), "utf8").includes(
        UPSTREAM_REPOSITORY,
      ),
    ),
  );

  it("does not name the upstream repository outside the allowlist", () => {
    assert.deepStrictEqual(
      [...namesUpstream].filter((relativePath) => !ALLOWED.has(relativePath)).toSorted(),
      [],
    );
  });

  it("keeps the allowlist free of files that stopped naming it", () => {
    assert.deepStrictEqual(
      [...ALLOWED.keys()].filter((relativePath) => !namesUpstream.has(relativePath)).toSorted(),
      [],
    );
  });
});
