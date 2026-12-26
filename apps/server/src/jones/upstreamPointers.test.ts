// oxlint-disable-next-line effecttsgo/node-builtin-import -- static source scan reads the checkout with Node built-ins.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- static source scan resolves checkout paths.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  connectReachabilityHelpUrl,
  EnvironmentConnectReachabilityCause,
} from "@t3tools/contracts/environmentHttp";

const REPOSITORY_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const SCANNED_ROOTS = ["apps/desktop/src", "apps/server/src", "packages/contracts/src"];
/** The page a failed start shows. The rest of the web app is not scanned. */
const BOOT_ERROR_PAGE = "apps/web/src/lib/bootError.ts";
const TROUBLESHOOTING_GUIDE = "docs/user/t3-connect-troubleshooting.md";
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

describe("upstream pointers in runtime source", () => {
  const namesUpstream = new Set(
    [...SCANNED_ROOTS.flatMap(collectRuntimeSources), BOOT_ERROR_PAGE].filter((relativePath) =>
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

  it("does not send a failed start to the upstream npm package", () => {
    const source = NodeFS.readFileSync(NodePath.join(REPOSITORY_ROOT, BOOT_ERROR_PAGE), "utf8");
    assert.notMatch(source, /"npx t3\b/);
  });

  it("links to T3 Connect troubleshooting sections this repository's guide has", () => {
    const guide = NodeFS.readFileSync(
      NodePath.join(REPOSITORY_ROOT, TROUBLESHOOTING_GUIDE),
      "utf8",
    );
    const anchors = new Set(
      [...guide.matchAll(/^## (.+)$/gm)].map(([, heading]) =>
        heading!
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .replaceAll(" ", "-"),
      ),
    );
    const causes = EnvironmentConnectReachabilityCause.literals;
    for (const url of causes.map(connectReachabilityHelpUrl)) {
      const [page, anchor] = url.split("#");
      assert.strictEqual(
        page,
        `https://github.com/Jones-Systems/Jones-Code/blob/main/${TROUBLESHOOTING_GUIDE}`,
      );
      assert.isTrue(anchors.has(anchor!), url);
    }
  });

  it("keeps the allowlist free of files that stopped naming it", () => {
    assert.deepStrictEqual(
      [...ALLOWED.keys()].filter((relativePath) => !namesUpstream.has(relativePath)).toSorted(),
      [],
    );
  });
});
