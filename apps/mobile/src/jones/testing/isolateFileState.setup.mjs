import * as NodePath from "node:path";
import { afterAll, vi } from "vite-plus/test";

const MOBILE_APP_ROOT = `${NodePath.resolve(import.meta.dirname, "../../..").replaceAll("\\", "/")}/`;
const CLIENT_RUNTIME_ROOT = `${NodePath.resolve(import.meta.dirname, "../../../../../packages/client-runtime").replaceAll("\\", "/")}/`;
const SKIP_EVALUATED_MODULE_PATTERNS = [
  /\/vitest\/dist\//,
  /vitest-virtual-\w+\/dist/,
  /@vitest\/dist/,
];

function isSkippedModuleId(id) {
  return SKIP_EVALUATED_MODULE_PATTERNS.some((pattern) => pattern.test(id));
}

function isResettableWorkspaceModule(id) {
  const normalized = id.replaceAll("\\", "/");
  if (normalized.includes("/node_modules/")) return false;
  return normalized.startsWith(MOBILE_APP_ROOT) || normalized.startsWith(CLIENT_RUNTIME_ROOT);
}

function stripFsPrefixAndQuery(value) {
  return value
    .replace(/^\/@fs\//, "/")
    .replace(/[?#].*$/, "")
    .replaceAll("\\", "/");
}

function addMockNodeSeeds(seeds, evaluatedModules, rawId) {
  if (typeof rawId !== "string" || !rawId) return;
  seeds.add(rawId);
  const byId = evaluatedModules.getModuleById?.(rawId);
  if (byId?.id) seeds.add(byId.id);
  const byUrl = evaluatedModules.getModuleByUrl?.(rawId);
  if (byUrl?.id) seeds.add(byUrl.id);
  const byFile = evaluatedModules.getModulesByFile?.(stripFsPrefixAndQuery(rawId));
  if (byFile) {
    for (const node of byFile) {
      if (node?.id) seeds.add(node.id);
    }
  }
}

function collectSeedIds(mocker, evaluatedModules, idToModuleMap) {
  const seeds = new Set();
  if (mocker?.mockedIds) {
    for (const id of mocker.mockedIds) addMockNodeSeeds(seeds, evaluatedModules, id);
  }
  if (mocker?.registry?.registryById) {
    for (const id of mocker.registry.registryById.keys()) {
      addMockNodeSeeds(seeds, evaluatedModules, id);
    }
  }
  if (mocker?.registry?.registryByUrl) {
    for (const url of mocker.registry.registryByUrl.keys()) {
      addMockNodeSeeds(seeds, evaluatedModules, url);
    }
  }
  for (const id of idToModuleMap.keys()) {
    if (id.startsWith("mock:") || isResettableWorkspaceModule(id)) {
      seeds.add(id);
    }
  }
  return seeds;
}

function resetWorkerFileState() {
  if (vi.isFakeTimers()) {
    vi.useRealTimers();
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();

  if (typeof document !== "undefined") {
    document.body?.replaceChildren();
    document.head?.replaceChildren();
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.clear();
      window.sessionStorage?.clear();
    } catch {
      // jsdom opaque origins deny Web Storage access.
    }
  }

  // Mirror Vitest's per-file mock and mobile-module reset so `isolate: false`
  // can reuse worker processes, jsdom, and shared workspace/node_modules caches
  // without leaking `vi.mock()` registrations or mobile module state across files.
  const mocker = globalThis.__vitest_mocker__;
  const evaluatedModules = globalThis.__vitest_worker__?.evaluatedModules;
  const idToModuleMap = evaluatedModules?.idToModuleMap;

  if (idToModuleMap instanceof Map) {
    const tainted = collectSeedIds(mocker, evaluatedModules, idToModuleMap);
    const queue = Array.from(tainted);
    while (queue.length > 0) {
      const current = queue.pop();
      const node = idToModuleMap.get(current);
      if (!node?.importers) continue;
      for (const importer of node.importers) {
        if (!tainted.has(importer)) {
          tainted.add(importer);
          queue.push(importer);
        }
      }
    }

    if (typeof mocker?.reset === "function") {
      mocker.reset();
    }

    for (const id of tainted) {
      if (isSkippedModuleId(id)) continue;
      const node = idToModuleMap.get(id);
      if (!node) continue;
      node.promise = undefined;
      node.exports = undefined;
      node.evaluated = false;
      node.importers?.clear?.();
    }
    return;
  }

  if (typeof mocker?.reset === "function") {
    mocker.reset();
  }
  vi.resetModules();
}

afterAll(() => {
  resetWorkerFileState();
});
