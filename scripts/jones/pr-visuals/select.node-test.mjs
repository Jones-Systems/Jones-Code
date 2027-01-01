import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  PrVisualSelectionError,
  loadRegistry,
  matchGlob,
  planVisuals,
  validateRegistry,
} from "./select.mjs";

const registry = loadRegistry();
const SCENE_DIRECTORY = "apps/web/src/jones/prVisuals/scenes";

NodeTest.test("the committed registry declares the supported scenes and titles", () => {
  NodeAssert.deepEqual(
    registry.scenarios.map((scenario) => scenario.id),
    [
      "pullRequestVersion",
      "threadDetailsSideChat",
      "chatThreadLinks",
      "sidebarWorkspace",
      "rightPanelAndDiff",
      "commandPalette",
      "settingsAppearance",
      "settingsStorage",
      "workstreamCreate",
      "linkedRequests",
      "dispatcherMains",
      "sidebarAllWorkstreams",
      "sidebarProfileIcons",
      "composerWorkstreamPicker",
      "installChange",
    ],
  );
  NodeAssert.deepEqual(
    registry.scenarios.map((scenario) => scenario.title),
    [
      "Running version in the chat pull request preview",
      "Thread Details & Side Chat",
      "Chat Thread & Link Chips",
      "Sidebar & Workspace Hierarchy",
      "Right Panel & Diff View",
      "Command Palette",
      "Environment permissions and appearance",
      "Old database copies in Maintenance settings",
      "New Workstream form",
      "Requests from linked computers",
      "Watched mains in the Dispatcher card",
      "All Workstreams by profile",
      "Sidebar profile icons",
      "Composer Workstream picker",
      "Check a change on the Install page",
    ],
  );
  for (const scenario of registry.scenarios) {
    NodeAssert.deepEqual(scenario.defaultThemes, ["dark", "light"]);
  }
  NodeAssert.equal(registry.smokeScenarioId, "chatThreadLinks");
  NodeAssert.equal(registry.maxAutoScenarios, 3);
  NodeAssert.deepEqual(registry.uiPathGlobs, [
    "apps/web/src/**/*.tsx",
    "apps/web/src/**/*.css",
    "apps/web/index.html",
  ]);
});

NodeTest.test("loadRegistry reports an unreadable registry with its cause", () => {
  NodeAssert.throws(
    () => loadRegistry("/nonexistent-pr-visuals-registry/registry.json"),
    (error) => {
      NodeAssert.ok(error instanceof PrVisualSelectionError);
      NodeAssert.equal(error.code, "registry_unreadable");
      NodeAssert.ok(error.cause instanceof Error);
      return true;
    },
  );
});

NodeTest.test("validateRegistry rejects malformed registries", () => {
  const withSmoke = structuredClone(registry);
  withSmoke.smokeScenarioId = "missingScenario";
  NodeAssert.throws(() => validateRegistry(withSmoke), /smokeScenarioId/);

  const duplicated = structuredClone(registry);
  duplicated.scenarios.push(structuredClone(duplicated.scenarios[0]));
  NodeAssert.throws(() => validateRegistry(duplicated), /declared twice/);

  const noCovers = structuredClone(registry);
  noCovers.scenarios[0].covers = [];
  NodeAssert.throws(() => validateRegistry(noCovers), /covers glob/);

  const noCap = structuredClone(registry);
  noCap.maxAutoScenarios = 0;
  NodeAssert.throws(() => validateRegistry(noCap), /maxAutoScenarios/);

  const badTheme = structuredClone(registry);
  badTheme.scenarios[1].defaultThemes = ["sepia"];
  NodeAssert.throws(() => validateRegistry(badTheme), /unsupported themes/);
});

NodeTest.test("matchGlob anchors patterns and keeps * inside one path segment", () => {
  NodeAssert.equal(matchGlob("apps/web/src/a/b/c.tsx", "apps/web/src/**/*.tsx"), true);
  NodeAssert.equal(matchGlob("apps/web/src/c.tsx", "apps/web/src/**/*.tsx"), true);
  NodeAssert.equal(matchGlob("apps/web/src/c.ts", "apps/web/src/**/*.tsx"), false);
  NodeAssert.equal(
    matchGlob("apps/web/src/components/Sidebar.tsx", "apps/web/src/components/Sidebar*"),
    true,
  );
  NodeAssert.equal(
    matchGlob("apps/web/src/components/SidebarX/Item.tsx", "apps/web/src/components/Sidebar*"),
    false,
  );
  NodeAssert.equal(
    matchGlob("apps/web/src/components/sidebar/Item.tsx", "apps/web/src/components/Sidebar*"),
    false,
  );
  NodeAssert.equal(
    matchGlob("apps/web/src/components/sidebar/Item.tsx", "apps/web/src/components/sidebar/**"),
    true,
  );
  NodeAssert.equal(matchGlob("apps/web/index.html", "apps/web/index.html"), true);
  NodeAssert.equal(matchGlob("apps/web/indexXhtml", "apps/web/index.html"), false);
  NodeAssert.equal(matchGlob("prefix/apps/web/index.html", "apps/web/index.html"), false);
});

NodeTest.test("matchGlob supports ?, braces and the test-file exclusion globs", () => {
  NodeAssert.equal(matchGlob("src/a1.ts", "src/a?.ts"), true);
  NodeAssert.equal(matchGlob("src/a12.ts", "src/a?.ts"), false);
  NodeAssert.equal(matchGlob("src/x.css", "src/*.{css,scss}"), true);
  NodeAssert.equal(matchGlob("src/x.ts", "src/*.{css,scss}"), false);
  NodeAssert.equal(matchGlob("dir/b.test.tsx", "**/*.test.*"), true);
  NodeAssert.equal(matchGlob("b.test.tsx", "**/*.test.*"), true);
  NodeAssert.equal(matchGlob("dir/b.browser.test.tsx", "**/*.browser.test.*"), true);
  NodeAssert.equal(matchGlob("dir/b.stories.tsx", "**/*.stories.*"), true);
  NodeAssert.equal(matchGlob("dir/b.tsx", "**/*.test.*"), false);
});

NodeTest.test("matchGlob normalizes leading ./ and Windows separators", () => {
  NodeAssert.equal(matchGlob("./apps/web/index.html", "apps/web/index.html"), true);
  NodeAssert.equal(matchGlob("apps\\web\\index.html", "apps/web/index.html"), true);
});

NodeTest.test("explicit scenarios are returned as asked, without a diff", () => {
  const plan = planVisuals({
    changedFiles: [],
    registry,
    explicitScenarios: ["sidebarWorkspace", "chatThreadLinks", "sidebarWorkspace"],
    themes: ["light"],
  });
  NodeAssert.equal(plan.shouldRun, true);
  NodeAssert.equal(plan.selectionReason, "explicit");
  NodeAssert.deepEqual(plan.scenarios, ["sidebarWorkspace", "chatThreadLinks"]);
  NodeAssert.deepEqual(plan.themes, ["light"]);
  NodeAssert.deepEqual(
    plan.scenarioDetails.map((detail) => [detail.id, detail.reason, detail.themes]),
    [
      ["sidebarWorkspace", "explicit", ["light"]],
      ["chatThreadLinks", "explicit", ["light"]],
    ],
  );
});

NodeTest.test("explicit scenarios use each scene's default themes when none are given", () => {
  const plan = planVisuals({ registry, explicitScenarios: ["rightPanelAndDiff"] });
  NodeAssert.deepEqual(plan.themes, ["dark", "light"]);
  NodeAssert.deepEqual(plan.scenarioDetails[0].themes, ["dark", "light"]);
});

NodeTest.test("an unknown explicit scenario id is an error that names it", () => {
  NodeAssert.throws(
    () =>
      planVisuals({
        registry,
        explicitScenarios: ["nopeScenario", "chatThreadLinks", "alsoNope"],
      }),
    (error) => {
      NodeAssert.ok(error instanceof PrVisualSelectionError);
      NodeAssert.equal(error.code, "unknown_scenario");
      NodeAssert.deepEqual(error.unknownScenarios, ["nopeScenario", "alsoNope"]);
      NodeAssert.match(error.message, /Known scenarios:.*\bthreadDetailsSideChat\b/);
      return true;
    },
  );
});

NodeTest.test("an empty explicit list falls back to automatic selection", () => {
  const plan = planVisuals({
    changedFiles: ["apps/web/src/components/Sidebar.tsx"],
    registry,
    explicitScenarios: [],
  });
  NodeAssert.equal(plan.selectionReason, "auto");
  NodeAssert.deepEqual(plan.scenarios, ["sidebarWorkspace"]);
});

NodeTest.test("a changed scene file selects its scene even when no UI file changed", () => {
  const plan = planVisuals({
    changedFiles: [`${SCENE_DIRECTORY}/sidebarWorkspace.ts`],
    registry,
  });
  NodeAssert.equal(plan.shouldRun, true);
  NodeAssert.equal(plan.selectionReason, "auto");
  NodeAssert.deepEqual(plan.scenarios, ["sidebarWorkspace"]);
  NodeAssert.equal(plan.scenarioDetails[0].reason, "scene-file");
  NodeAssert.deepEqual(plan.scenarioDetails[0].matchedFiles, [
    `${SCENE_DIRECTORY}/sidebarWorkspace.ts`,
  ]);
  NodeAssert.deepEqual(plan.uiFiles, []);
});

NodeTest.test("covers globs select every scene that claims a changed file", () => {
  const file = "apps/web/src/components/chat/ThreadDetailsPanel.tsx";
  const plan = planVisuals({ changedFiles: [file], registry });
  NodeAssert.deepEqual(plan.scenarios, ["threadDetailsSideChat", "chatThreadLinks"]);
  NodeAssert.deepEqual(
    plan.scenarioDetails.map((detail) => [detail.reason, detail.matchedFiles]),
    [
      ["covers", [file]],
      ["covers", [file]],
    ],
  );
  NodeAssert.deepEqual(plan.unmappedUiFiles, []);
  NodeAssert.deepEqual(plan.notices, []);
});

NodeTest.test("a CommandPalette component change automatically selects commandPalette", () => {
  const file = "apps/web/src/components/CommandPalette.tsx";
  const plan = planVisuals({ changedFiles: [file], registry });
  NodeAssert.equal(plan.shouldRun, true);
  NodeAssert.equal(plan.selectionReason, "auto");
  NodeAssert.deepEqual(plan.scenarios, ["commandPalette"]);
  NodeAssert.deepEqual(plan.scenarioDetails[0].matchedFiles, [file]);
  NodeAssert.deepEqual(plan.themes, ["dark", "light"]);
});

NodeTest.test("a covered non-UI file such as a hook still triggers its scenes", () => {
  const plan = planVisuals({
    changedFiles: ["apps/web/src/components/chat/useSideChat.ts"],
    registry,
  });
  NodeAssert.equal(plan.shouldRun, true);
  NodeAssert.deepEqual(plan.scenarios, ["threadDetailsSideChat", "chatThreadLinks"]);
  NodeAssert.deepEqual(plan.uiFiles, []);
});

NodeTest.test("maxAutoScenarios caps the plan and reports what it dropped", () => {
  const plan = planVisuals({
    changedFiles: [
      "apps/web/src/components/chat/ThreadDetailsPanel.tsx",
      "apps/web/src/components/Sidebar.tsx",
      "apps/web/src/components/DiffPanel.tsx",
    ],
    registry,
  });
  NodeAssert.deepEqual(plan.scenarios, [
    "threadDetailsSideChat",
    "chatThreadLinks",
    "sidebarWorkspace",
  ]);
  NodeAssert.deepEqual(plan.droppedScenarios, ["rightPanelAndDiff"]);
  NodeAssert.equal(plan.notices.length, 1);
  NodeAssert.match(plan.notices[0], /exceed maxAutoScenarios \(3\): rightPanelAndDiff/);
});

NodeTest.test("a changed scene file outranks other matches when the cap applies", () => {
  const plan = planVisuals({
    changedFiles: [
      `${SCENE_DIRECTORY}/rightPanelAndDiff.ts`,
      "apps/web/src/components/chat/ThreadDetailsPanel.tsx",
      "apps/web/src/jones/threadLinks/chipLayout.ts",
      "apps/web/src/components/Sidebar.tsx",
    ],
    registry,
  });
  NodeAssert.deepEqual(plan.scenarios, [
    "rightPanelAndDiff",
    "chatThreadLinks",
    "threadDetailsSideChat",
  ]);
  NodeAssert.deepEqual(plan.droppedScenarios, ["sidebarWorkspace"]);
  NodeAssert.equal(plan.scenarioDetails[0].reason, "scene-file");
});

NodeTest.test("the cap follows the registry value", () => {
  const tight = structuredClone(registry);
  tight.maxAutoScenarios = 1;
  const plan = planVisuals({
    changedFiles: ["apps/web/src/components/Sidebar.tsx", "apps/web/src/components/DiffPanel.tsx"],
    registry: tight,
  });
  NodeAssert.deepEqual(plan.scenarios, ["sidebarWorkspace"]);
  NodeAssert.deepEqual(plan.droppedScenarios, ["rightPanelAndDiff"]);
});

NodeTest.test("UI files that no scene covers fall back to the smoke scenario with a notice", () => {
  const plan = planVisuals({
    changedFiles: ["apps/web/src/styles/theme.css", "apps/web/src/components/SettingsPanel.tsx"],
    registry,
  });
  NodeAssert.equal(plan.shouldRun, true);
  NodeAssert.equal(plan.selectionReason, "smoke-fallback");
  NodeAssert.deepEqual(plan.scenarios, ["chatThreadLinks"]);
  NodeAssert.equal(plan.scenarioDetails[0].reason, "smoke");
  NodeAssert.deepEqual(plan.unmappedUiFiles, [
    "apps/web/src/components/SettingsPanel.tsx",
    "apps/web/src/styles/theme.css",
  ]);
  NodeAssert.equal(plan.notices.length, 1);
  NodeAssert.match(plan.notices[0], /SettingsPanel\.tsx/);
  NodeAssert.match(plan.notices[0], /smoke scenario chatThreadLinks/);
});

NodeTest.test("the page shell counts as a UI file", () => {
  const plan = planVisuals({ changedFiles: ["apps/web/index.html"], registry });
  NodeAssert.equal(plan.selectionReason, "smoke-fallback");
  NodeAssert.deepEqual(plan.unmappedUiFiles, ["apps/web/index.html"]);
});

NodeTest.test(
  "a mixed change reports its uncovered UI files without dropping the matched scene",
  () => {
    const plan = planVisuals({
      changedFiles: [
        "apps/web/src/components/Sidebar.tsx",
        "apps/web/src/components/SettingsPanel.tsx",
      ],
      registry,
    });
    NodeAssert.equal(plan.selectionReason, "auto");
    NodeAssert.deepEqual(plan.scenarios, ["sidebarWorkspace"]);
    NodeAssert.deepEqual(plan.unmappedUiFiles, ["apps/web/src/components/SettingsPanel.tsx"]);
    NodeAssert.match(plan.notices[0], /not covered by any registered scenario/);
  },
);

NodeTest.test("changes with no UI or visual files do not run", () => {
  const plan = planVisuals({
    changedFiles: ["README.md", "apps/server/src/index.ts", "scripts/jones/pr-visuals/cli.mjs"],
    registry,
  });
  NodeAssert.equal(plan.shouldRun, false);
  NodeAssert.equal(plan.selectionReason, "no-visual-change");
  NodeAssert.deepEqual(plan.scenarios, []);
  NodeAssert.deepEqual(plan.scenarioDetails, []);
  NodeAssert.deepEqual(plan.themes, []);
  NodeAssert.deepEqual(plan.unmappedUiFiles, []);
});

NodeTest.test("test and story files never trigger a capture", () => {
  const plan = planVisuals({
    changedFiles: [
      "apps/web/src/components/chat/ThreadDetailsPanel.browser.test.tsx",
      "apps/web/src/components/Foo.test.tsx",
      "apps/web/src/components/Foo.stories.tsx",
      "apps/web/src/components/chat/Bar.spec.tsx",
    ],
    registry,
  });
  NodeAssert.equal(plan.shouldRun, false);
  NodeAssert.deepEqual(plan.uiFiles, []);
});

NodeTest.test("an empty change list does not run", () => {
  NodeAssert.equal(planVisuals({ changedFiles: [], registry }).shouldRun, false);
  NodeAssert.equal(planVisuals({ registry }).shouldRun, false);
});

NodeTest.test("a themes override applies to every selected scene and is validated", () => {
  const plan = planVisuals({
    changedFiles: ["apps/web/src/components/Sidebar.tsx"],
    registry,
    themes: ["light"],
  });
  NodeAssert.deepEqual(plan.themes, ["light"]);
  NodeAssert.deepEqual(plan.scenarioDetails[0].themes, ["light"]);
  NodeAssert.throws(
    () => planVisuals({ registry, themes: ["sepia"] }),
    /unsupported themes: sepia/,
  );
  NodeAssert.throws(() => planVisuals({ registry, themes: [] }), /non-empty list of themes/);
});

NodeTest.test("the plan does not depend on the order or paths' spelling of the inputs", () => {
  const files = [
    "apps/web/src/components/DiffPanel.tsx",
    "apps/web/src/components/chat/ThreadDetailsPanel.tsx",
    "apps/web/src/components/Sidebar.tsx",
  ];
  const first = planVisuals({ changedFiles: files, registry });
  const second = planVisuals({
    changedFiles: [...files].reverse().map((file) => `./${file}`),
    registry,
  });
  NodeAssert.deepEqual(second, first);
});

NodeTest.test("planVisuals needs a registry", () => {
  NodeAssert.throws(() => planVisuals({ changedFiles: [] }), /needs a registry/);
});
