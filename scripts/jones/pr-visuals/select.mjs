import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

export const DEFAULT_REGISTRY_PATH = NodeURL.fileURLToPath(
  new URL("./registry.json", import.meta.url),
);
export const VALID_THEMES = Object.freeze(["dark", "light"]);
export const SCENE_FILE_DIRECTORY = "apps/web/src/jones/prVisuals/scenes";

const DEFAULT_UI_EXCLUDE_GLOBS = Object.freeze([
  "**/*.test.*",
  "**/*.browser.test.*",
  "**/*.spec.*",
  "**/*.stories.*",
]);
const SCENARIO_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;

export class PrVisualSelectionError extends Error {
  constructor(message, details = {}, options) {
    super(message, options);
    this.name = "PrVisualSelectionError";
    this.code = details.code ?? "invalid_selection";
    this.unknownScenarios = details.unknownScenarios ?? [];
  }
}

function fail(message, details, options) {
  throw new PrVisualSelectionError(message, details, options);
}

function isNonEmptyStringArray(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.length > 0)
  );
}

function validateThemes(themes, label) {
  if (!isNonEmptyStringArray(themes)) {
    fail(`${label} must be a non-empty list of themes (${VALID_THEMES.join(", ")}).`, {
      code: "invalid_themes",
    });
  }
  const invalid = themes.filter((theme) => !VALID_THEMES.includes(theme));
  if (invalid.length > 0) {
    fail(`${label} contains unsupported themes: ${invalid.join(", ")}.`, {
      code: "invalid_themes",
    });
  }
  return VALID_THEMES.filter((theme) => themes.includes(theme));
}

/**
 * Synchronous on purpose: the CLI, tests and workflow steps all read a
 * small committed file and want the validated registry immediately.
 */
export function loadRegistry(registryPath = DEFAULT_REGISTRY_PATH) {
  let raw;
  try {
    raw = JSON.parse(NodeFS.readFileSync(registryPath, "utf8"));
  } catch (error) {
    throw new PrVisualSelectionError(
      `Could not read the PR visuals registry at ${registryPath}.`,
      { code: "registry_unreadable" },
      { cause: error },
    );
  }
  return validateRegistry(raw);
}

export function validateRegistry(registry) {
  if (registry === null || typeof registry !== "object") {
    fail("The PR visuals registry must be a JSON object.", { code: "registry_invalid" });
  }
  if (!Array.isArray(registry.scenarios) || registry.scenarios.length === 0) {
    fail("The PR visuals registry needs at least one scenario.", { code: "registry_invalid" });
  }
  const seen = new Set();
  for (const scenario of registry.scenarios) {
    if (typeof scenario?.id !== "string" || !SCENARIO_ID_PATTERN.test(scenario.id)) {
      fail(`Registry scenario id ${JSON.stringify(scenario?.id)} is not a camelCase identifier.`, {
        code: "registry_invalid",
      });
    }
    if (seen.has(scenario.id)) {
      fail(`Registry scenario id ${scenario.id} is declared twice.`, { code: "registry_invalid" });
    }
    seen.add(scenario.id);
    if (typeof scenario.title !== "string" || scenario.title.length === 0) {
      fail(`Registry scenario ${scenario.id} needs a title.`, { code: "registry_invalid" });
    }
    validateThemes(scenario.defaultThemes, `Registry scenario ${scenario.id} defaultThemes`);
    if (!isNonEmptyStringArray(scenario.covers)) {
      fail(`Registry scenario ${scenario.id} needs at least one covers glob.`, {
        code: "registry_invalid",
      });
    }
  }
  if (!isNonEmptyStringArray(registry.uiPathGlobs)) {
    fail("The PR visuals registry needs uiPathGlobs.", { code: "registry_invalid" });
  }
  if (!Number.isInteger(registry.maxAutoScenarios) || registry.maxAutoScenarios < 1) {
    fail("maxAutoScenarios must be a positive integer.", { code: "registry_invalid" });
  }
  if (!seen.has(registry.smokeScenarioId)) {
    fail(
      `smokeScenarioId ${JSON.stringify(registry.smokeScenarioId)} is not a registered scenario.`,
      {
        code: "registry_invalid",
      },
    );
  }
  if (registry.uiExcludeGlobs !== undefined && !Array.isArray(registry.uiExcludeGlobs)) {
    fail("uiExcludeGlobs must be a list when present.", { code: "registry_invalid" });
  }
  return registry;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findClosingBrace(glob, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < glob.length; index += 1) {
    if (glob[index] === "{") depth += 1;
    else if (glob[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "{") depth += 1;
    if (char === "}") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function globToSource(glob) {
  let source = "";
  let index = 0;
  while (index < glob.length) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        if (glob[index + 2] === "/") {
          source += "(?:[^/]+/)*";
          index += 3;
        } else {
          source += ".*";
          index += 2;
        }
      } else {
        source += "[^/]*";
        index += 1;
      }
    } else if (char === "?") {
      source += "[^/]";
      index += 1;
    } else if (char === "{") {
      const close = findClosingBrace(glob, index);
      if (close === -1) {
        source += "\\{";
        index += 1;
      } else {
        const alternatives = splitTopLevel(glob.slice(index + 1, close));
        source += `(?:${alternatives.map(globToSource).join("|")})`;
        index = close + 1;
      }
    } else {
      source += escapeRegExp(char);
      index += 1;
    }
  }
  return source;
}

const globCache = new Map();

export function normalizeRepoPath(filePath) {
  return String(filePath).trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Anchored glob match over repo-relative POSIX paths. `*` and `?` stay inside
 * one path segment, `**` crosses segments, and `{a,b}` alternates.
 */
export function matchGlob(filePath, glob) {
  let pattern = globCache.get(glob);
  if (pattern === undefined) {
    pattern = new RegExp(`^${globToSource(glob)}$`);
    globCache.set(glob, pattern);
  }
  return pattern.test(normalizeRepoPath(filePath));
}

function matchesAny(filePath, globs) {
  return globs.some((glob) => matchGlob(filePath, glob));
}

function sceneFilePath(scenarioId) {
  return `${SCENE_FILE_DIRECTORY}/${scenarioId}.ts`;
}

function themesFor(scenario, requestedThemes) {
  return requestedThemes ?? [...scenario.defaultThemes];
}

function unionThemes(scenarioDetails) {
  const present = new Set(scenarioDetails.flatMap((detail) => detail.themes));
  return VALID_THEMES.filter((theme) => present.has(theme));
}

function emptyPlan(overrides) {
  return {
    shouldRun: false,
    selectionReason: "no-visual-change",
    scenarios: [],
    scenarioDetails: [],
    themes: [],
    uiFiles: [],
    unmappedUiFiles: [],
    droppedScenarios: [],
    notices: [],
    ...overrides,
  };
}

/**
 * Decides which registered scenarios a change needs. The result depends only
 * on its inputs, so CI, agents and tests see the same plan for the same diff.
 */
export function planVisuals({ changedFiles = [], registry, explicitScenarios, themes } = {}) {
  if (registry === undefined || registry === null) {
    fail("planVisuals needs a registry. Call loadRegistry() first.", { code: "registry_missing" });
  }
  const scenarioById = new Map(registry.scenarios.map((scenario) => [scenario.id, scenario]));
  const requestedThemes =
    themes === undefined || themes === null ? undefined : validateThemes(themes, "themes");

  const normalizedFiles = [
    ...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean)),
  ].toSorted();
  const excludeGlobs = registry.uiExcludeGlobs ?? DEFAULT_UI_EXCLUDE_GLOBS;
  const visualFiles = normalizedFiles.filter((file) => !matchesAny(file, excludeGlobs));
  const uiFiles = visualFiles.filter((file) => matchesAny(file, registry.uiPathGlobs));

  if (
    explicitScenarios !== undefined &&
    explicitScenarios !== null &&
    explicitScenarios.length > 0
  ) {
    const requested = [
      ...new Set(explicitScenarios.map((id) => String(id).trim()).filter(Boolean)),
    ];
    const unknown = requested.filter((id) => !scenarioById.has(id));
    if (unknown.length > 0) {
      fail(
        `Unknown PR visual scenario: ${unknown.join(", ")}. Known scenarios: ${[...scenarioById.keys()].join(", ")}.`,
        { code: "unknown_scenario", unknownScenarios: unknown },
      );
    }
    const scenarioDetails = requested.map((id) => {
      const scenario = scenarioById.get(id);
      return {
        id,
        title: scenario.title,
        themes: themesFor(scenario, requestedThemes),
        reason: "explicit",
        matchedFiles: [],
      };
    });
    return emptyPlan({
      shouldRun: true,
      selectionReason: "explicit",
      scenarios: requested,
      scenarioDetails,
      themes: unionThemes(scenarioDetails),
      uiFiles,
      unmappedUiFiles: [],
    });
  }

  const candidates = [];
  registry.scenarios.forEach((scenario, registryIndex) => {
    const sceneFile = sceneFilePath(scenario.id);
    const sceneFileChanged = normalizedFiles.includes(sceneFile);
    const matchedFiles = visualFiles.filter((file) => matchesAny(file, scenario.covers));
    if (!sceneFileChanged && matchedFiles.length === 0) return;
    candidates.push({
      scenario,
      registryIndex,
      sceneFileChanged,
      matchedFiles: sceneFileChanged ? [sceneFile, ...matchedFiles] : matchedFiles,
    });
  });
  candidates.sort(
    (left, right) =>
      Number(right.sceneFileChanged) - Number(left.sceneFileChanged) ||
      right.matchedFiles.length - left.matchedFiles.length ||
      left.registryIndex - right.registryIndex,
  );

  const selected = candidates.slice(0, registry.maxAutoScenarios);
  const dropped = candidates.slice(registry.maxAutoScenarios).map((entry) => entry.scenario.id);
  const coveredFiles = new Set(candidates.flatMap((entry) => entry.matchedFiles));
  const unmappedUiFiles = uiFiles.filter((file) => !coveredFiles.has(file));
  const notices = [];

  if (selected.length > 0) {
    const scenarioDetails = selected.map((entry) => ({
      id: entry.scenario.id,
      title: entry.scenario.title,
      themes: themesFor(entry.scenario, requestedThemes),
      reason: entry.sceneFileChanged ? "scene-file" : "covers",
      matchedFiles: entry.matchedFiles,
    }));
    if (dropped.length > 0) {
      notices.push(
        `${dropped.length} more matching scenario(s) exceed maxAutoScenarios (${registry.maxAutoScenarios}): ${dropped.join(", ")}. Pass --scenarios to capture them.`,
      );
    }
    if (unmappedUiFiles.length > 0) {
      notices.push(
        `UI files not covered by any registered scenario: ${unmappedUiFiles.join(", ")}. Extend a scenario's covers globs in scripts/jones/pr-visuals/registry.json or add a scene.`,
      );
    }
    return emptyPlan({
      shouldRun: true,
      selectionReason: "auto",
      scenarios: selected.map((entry) => entry.scenario.id),
      scenarioDetails,
      themes: unionThemes(scenarioDetails),
      uiFiles,
      unmappedUiFiles,
      droppedScenarios: dropped,
      notices,
    });
  }

  if (uiFiles.length > 0) {
    const smoke = scenarioById.get(registry.smokeScenarioId);
    const scenarioDetails = [
      {
        id: smoke.id,
        title: smoke.title,
        themes: themesFor(smoke, requestedThemes),
        reason: "smoke",
        matchedFiles: [],
      },
    ];
    notices.push(
      `${uiFiles.length} UI file(s) changed but no registered scenario covers them, so only the smoke scenario ${smoke.id} ran: ${uiFiles.join(", ")}. Add a scene under ${SCENE_FILE_DIRECTORY} or extend covers in scripts/jones/pr-visuals/registry.json.`,
    );
    return emptyPlan({
      shouldRun: true,
      selectionReason: "smoke-fallback",
      scenarios: [smoke.id],
      scenarioDetails,
      themes: unionThemes(scenarioDetails),
      uiFiles,
      unmappedUiFiles: uiFiles,
      notices,
    });
  }

  return emptyPlan({ uiFiles: [], unmappedUiFiles: [] });
}
