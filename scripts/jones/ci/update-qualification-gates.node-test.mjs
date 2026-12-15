import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  ENTRY_POINTS,
  PREVIEW_ENTRY,
  ROOT,
  SHARED_JONES_INFRASTRUCTURE,
  importSpecifiers,
  jonesClosure,
  macosUpdatePaths,
  matchesMacosPath,
  matchesPathspec,
  matchesPullRequestPath,
  previewPathspecs,
  pullRequestPaths,
  resolveImport,
} from "./update-qualification-gates.mjs";

const pullRequest = pullRequestPaths();
const macos = macosUpdatePaths();
const preview = previewPathspecs();

/** What a pull request that changes only `files` starts in the update qualification workflow. */
function selects(files) {
  const triggered = files.some((file) => matchesPullRequestPath(file, pullRequest));
  return {
    workflow: triggered,
    macos: triggered && files.some((file) => matchesMacosPath(file, macos)),
    preview: triggered && files.some((file) => matchesPathspec(file, preview)),
  };
}

const uncovered = (files, matches) =>
  files.filter((file) => !SHARED_JONES_INFRASTRUCTURE.has(file) && !matches(file));

NodeTest.test("the workflow's path gates parse and keep the macOS gate in step", () => {
  NodeAssert.ok(pullRequest.length > 40, "pull_request paths");
  NodeAssert.ok(preview.length > 5, "Preview pathspecs");
  NodeAssert.deepEqual(macos, pullRequest);
});

NodeTest.test(
  "an install status panel-only change selects update qualification and Preview",
  () => {
    NodeAssert.deepEqual(selects(["apps/web/src/jones/installStatus/InstallStatusPanel.tsx"]), {
      workflow: true,
      macos: true,
      preview: true,
    });
  },
);

NodeTest.test("each listed install and update area selects update qualification", () => {
  const files = [
    ".github/workflows/jones-update-qualification.yml",
    "apps/web/src/jones/installStatus/presentation.ts",
    "apps/web/src/jones/updates/jonesUpdates.ts",
    "packages/client-runtime/src/jones/installPlan/runner.ts",
    "packages/client-runtime/src/jones/fleetUpdates/campaignController.ts",
    "packages/shared/src/jones/installPlanStore.ts",
    "packages/shared/src/jones/privateJournal.ts",
    "apps/server/src/jones/fleetUpdates/service.ts",
    "apps/server/src/jones/updates/installDoctorCli.ts",
    "apps/server/src/jones/cloud/qualifiedDarwinRuntime.ts",
    "packages/contracts/src/jones/installPlan.ts",
    "packages/contracts/src/jones/jonesOperations.ts",
    "packages/contracts/src/jones/fleetUpdates/campaign.ts",
    "apps/desktop/src/jones/updates/jonesNativeHelperSource.ts",
    "apps/desktop/src/jones/installPlan/coordinator.ts",
    "scripts/jones/updates/stage-laptop-manual-install.ts",
    "scripts/jones/updates/rehearse-install.ts",
    "scripts/jones/updates/rehearse-install.test.ts",
    "apps/web/src/jones/installStatus/fleetRehearsalCommand.ts",
    "apps/web/src/jones/installStatus/InstallStatusPanel.rehearsal.browser.test.tsx",
    "apps/server/integration/jones-e2e/installRehearsal/fleet.ts",
    "apps/server/integration/jones-e2e/installRehearsal/fleetRehearsal.integration.test.ts",
  ];
  for (const file of files) {
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(ROOT, file)), `${file} exists`);
    NodeAssert.deepEqual(selects([file]).workflow && selects([file]).macos, true, file);
  }
  for (const file of files.slice(0, 5))
    NodeAssert.equal(selects([file]).preview, true, `${file} selects Preview`);
});

NodeTest.test("an unrelated change selects nothing", () => {
  NodeAssert.deepEqual(selects(["apps/web/src/components/ChatView.tsx", "docs/user/updating.md"]), {
    workflow: false,
    macos: false,
    preview: false,
  });
});

NodeTest.test(
  "every Jones-owned module the install and update entry points import selects qualification",
  () => {
    for (const entry of ENTRY_POINTS)
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(ROOT, entry)), `${entry} exists`);
    const closure = jonesClosure(ENTRY_POINTS);
    // Guard against a resolver that silently stops at the entry points.
    NodeAssert.ok(closure.length > 100, `closure has ${closure.length} modules`);
    NodeAssert.ok(closure.includes("packages/client-runtime/src/jones/installPlan/runner.ts"));
    NodeAssert.ok(closure.includes("packages/shared/src/jones/privateJournal.ts"));
    NodeAssert.deepEqual(
      uncovered(closure, (file) => matchesPullRequestPath(file, pullRequest)),
      [],
      "Add these paths to on.pull_request.paths and update_paths in the workflow",
    );
    NodeAssert.deepEqual(
      uncovered(closure, (file) => matchesMacosPath(file, macos)),
      [],
    );
  },
);

NodeTest.test(
  "every Jones-owned module the renderer Preview fixture imports selects Preview",
  () => {
    const closure = jonesClosure([PREVIEW_ENTRY]);
    NodeAssert.ok(closure.includes("apps/web/src/jones/installStatus/InstallStatusPanel.tsx"));
    NodeAssert.deepEqual(
      uncovered(closure, (file) => matchesPathspec(file, preview)),
      [],
      "Add these paths to preview_paths in the workflow",
    );
  },
);

NodeTest.test(
  "each shared infrastructure exemption is reached, explained and outside the gates",
  () => {
    const closure = new Set(jonesClosure(ENTRY_POINTS));
    for (const [file, reason] of SHARED_JONES_INFRASTRUCTURE) {
      NodeAssert.ok(closure.has(file), `${file} is still imported by an install entry point`);
      NodeAssert.ok(reason.trim().length > 20, `${file} has a reason`);
      NodeAssert.equal(
        matchesPullRequestPath(file, pullRequest),
        false,
        `${file} is not exempt-only`,
      );
    }
  },
);

NodeTest.test("the gate matchers follow GitHub, Bash and Git semantics", () => {
  NodeAssert.equal(matchesPullRequestPath("a/b/c.ts", ["a/*"]), false);
  NodeAssert.equal(matchesPullRequestPath("a/b/c.ts", ["a/**"]), true);
  NodeAssert.equal(matchesPullRequestPath("a/bc.ts", ["a/b*"]), true);
  NodeAssert.equal(matchesMacosPath("a/b/c.ts", ["a/*"]), true);
  NodeAssert.equal(matchesPathspec("a/b/c.ts", ["a/b/"]), true);
  NodeAssert.equal(matchesPathspec("a/bc/d.ts", ["a/b"]), false);
  NodeAssert.equal(matchesPathspec("a/b/c.ts", ["a/b*"]), true);
});

NodeTest.test("the import reader resolves relative, aliased and workspace specifiers", () => {
  NodeAssert.deepEqual(
    importSpecifiers(`import type { A } from "./a";
export { b } from "../b.ts";
// import { c } from "./commented";
const d = await import("~/d");
import "@t3tools/shared/jones/privateJournal";`).toSorted(),
    ["../b.ts", "./a", "@t3tools/shared/jones/privateJournal", "~/d"],
  );
  NodeAssert.equal(
    resolveImport("apps/web/src/jones/installStatus/x.ts", "~/jones/installStatus/panelUi"),
    "apps/web/src/jones/installStatus/panelUi.ts",
  );
  NodeAssert.equal(
    resolveImport("apps/web/src/x.ts", "@t3tools/shared/jones/privateJournal"),
    "packages/shared/src/jones/privateJournal.ts",
  );
  NodeAssert.equal(resolveImport("apps/web/src/x.ts", "effect/Schema"), undefined);
});
