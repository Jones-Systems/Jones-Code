import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync } from "vite-plus";

// Pull requests and canonical main pushes share one lane layout, so the evidence a main shard
// publishes comes from the same execution a pull request shard audits. Any other event, ref or
// repository stays on the ordinary serial shard.
export function hostedServer(env) {
  return (
    env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.RUNNER_OS === "Linux" &&
    env.ImageOS === "ubuntu24" &&
    env.GITHUB_JOB === "test_server" &&
    (env.GITHUB_EVENT_NAME === "pull_request" ||
      (env.GITHUB_EVENT_NAME === "push" &&
        env.GITHUB_REF === "refs/heads/main" &&
        env.GITHUB_REPOSITORY === "Jones-Systems/Jones-Code"))
  );
}

// Only follow explicit, local TS imports. Unknown packages, cycles, dynamic
// dependencies and unreadable files stay with the integration tests.
const purePackages =
  /^(?:@effect\/vitest|vite-plus\/test|vitest|@t3tools\/contracts|node:(?:assert\/strict|path|url|util)|effect\/(?:Array|Brand|Cause|Data|DateTime|Duration|Effect|Either|Equal|Exit|Function|HashMap|HashSet|Match|Option|Order|Predicate|Record|Result|Schema|String|Struct|Types))$/;
const statefulPath =
  /(?:sqlite|database|migration|git|worktree|playwright|chromium|persistence|orchestration|socket|integration|testkit|fixture|serverTestStartup)/i;
const sideEffects =
  /\b(?:process|globalThis|global|window|document|Bun|Deno|require|eval|Function|fetch|WebSocket|XMLHttpRequest|vi|vitest\s*\.|setTimeout|setInterval|setImmediate|Worker|SharedArrayBuffer|Atomics)\b|\.(?:prototype|defineProperty|setPrototypeOf|listen|connect|spawn|execFile|mock|spyOn)\b/;
// Decoding the voice binding initializes Effect's worker-global current-fiber slot.
const requiresIsolation = new Set(["src/voiceReview/config.test.ts"]);

// Hosted 3-worker isolated lane (isolate: true). Qualifies only when path, AST,
// package allowlist, testkit/fixture and 1-hop checks pass; contention-sensitive,
// heavy process/git/browser/network/timing-budget and unknown files fail closed to
// the separate stateful lane so they never overlap with isolated or pure tests.
const contentionPath =
  /(?:\.(?:integration|dst|memory)\.test\.|\.story\.ts$|(?:^|\/)(?:git|vcs|worktree|handoff|terminal|preview|workflows|process|serverCompute|hostService|daemon)\/|(?:GitManager|GitVcs|Worktree|HandoffGit|Bootstrap|SpawnWorker|serviceLauncher|storageCleanup|processRunner|TaskFolders|budget|benchmark|latency|performance|timing|watchdog|playwright|chromium|browser|pty|Probe))/i;
const contentionLocalImport =
  /(?:TaskFolders\.testkit|ThreadHandoff\.testkit|GitManager|GitVcsDriver|GitWorkflowService|VcsProcess|ProcessRunner|processRunner|ProcessLauncher|externalLauncher|SpawnWorker|serviceLauncher|ServerBrowser|terminal\/Manager|bootstrap-race|acp-mock-agent)/i;
const isolatedPackages =
  /^(?:@effect\/vitest(?:\/.+)?|vite-plus\/test|vitest|effect(?:\/(?!process(?:\/|$)|unstable\/process(?:\/|$)).+)?|@effect\/platform-node\/(?:NodeServices|NodeCrypto|NodePath|NodeFileSystem|NodeHttpPlatform|NodeStream)|@t3tools\/(?:contracts|shared|provider-core|provider-testing|provider-acp|provider-acp-registry|provider-opencode|provider-cursor|provider-kiro|provider-fx|provider-muse|provider-pi|source-control-core|source-control-testing|source-control-github|source-control-bitbucket|source-control-tanstack-source|secret-provider-core)(?:\/.+)?|effect-codex-app-server(?:\/.+)?|effect-acp(?:\/.+)?|@anthropic-ai\/claude-agent-sdk(?:\/.+)?|@modelcontextprotocol\/sdk(?:\/.+)?|@handy-computer\/models(?:\/.+)?|node:(?:assert|assert\/strict|async_hooks|buffer|console|crypto|events|fs|fs\/promises|os|path|process|readline|sqlite|stream|timers|timers\/promises|url|util|zlib))$/;
const contentionSource =
  /\b(?:spawnSync|execFile|execFileSync|execSync|createServer)\s*\(|\b(?:NodeChildProcess|child_process)\s*\.\s*(?:spawn|fork|exec)\s*\(|\bnew\s+Worker\b|\b(?:chromium|playwright|NodeHttpServer|NodeWS|NodeSocket|NodeChildProcess(?:Spawner|Proxy)?|ChildProcessSpawner)\b|ChildProcess\.make\b|acp-mock-agent|bootstrap-race|performance\.now\s*\(|\bhrtime\b/;
const directDepHazardPackages =
  /^(?:(?:node:)?(?:child_process|worker_threads|cluster)|playwright(?:-core)?|puppeteer|(?:@lydell\/)?node-pty)$/;

function staticSpecifiers(module) {
  return [
    ...module.staticImports.map((entry) => entry.moduleRequest.value),
    ...module.staticExports.flatMap((entry) =>
      entry.entries.flatMap(({ moduleRequest }) => (moduleRequest ? [moduleRequest.value] : [])),
    ),
  ];
}

function insideRoot(root, file) {
  const rel = NodePath.relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

function classifier(root) {
  const pureMemo = new Map();
  const helperMemo = new Map();
  const depHazardMemo = new Map();

  function pure(file) {
    if (pureMemo.has(file)) return pureMemo.get(file);
    pureMemo.set(file, false);
    const path = NodePath.relative(root, file);
    if (
      !path.startsWith("src/") ||
      !path.endsWith(".ts") ||
      statefulPath.test(path) ||
      requiresIsolation.has(path)
    )
      return false;
    try {
      if (NodeFS.realpathSync(file) !== file) return false;
      const source = NodeFS.readFileSync(file, "utf8");
      if (sideEffects.test(source)) return false;
      const { module, errors } = parseSync(file, source);
      if (errors.length || module.dynamicImports.length || module.importMetas.length) return false;
      const safe = staticSpecifiers(module).every(
        (name) =>
          purePackages.test(name) ||
          (/^\.{1,2}\//.test(name) && pure(NodePath.resolve(NodePath.dirname(file), name))),
      );
      pureMemo.set(file, safe);
      return safe;
    } catch {
      return false;
    }
  }

  function directDepHasHazard(file) {
    if (depHazardMemo.has(file)) return depHazardMemo.get(file);
    depHazardMemo.set(file, true);
    if (!insideRoot(root, file)) return true;
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) {
      depHazardMemo.set(file, false);
      return false;
    }
    try {
      if (NodeFS.realpathSync(file) !== file) return true;
      const source = NodeFS.readFileSync(file, "utf8");
      const { module, errors } = parseSync(file, source);
      if (errors.length) return true;
      const hazard = staticSpecifiers(module).some((name) => directDepHazardPackages.test(name));
      depHazardMemo.set(file, hazard);
      return hazard;
    } catch {
      return true;
    }
  }

  function helperHasHazard(file) {
    if (helperMemo.has(file)) return helperMemo.get(file);
    helperMemo.set(file, true);
    if (!insideRoot(root, file)) return true;
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) {
      helperMemo.set(file, false);
      return false;
    }
    try {
      if (NodeFS.realpathSync(file) !== file) return true;
      const source = NodeFS.readFileSync(file, "utf8");
      if (contentionSource.test(source)) return true;
      const { module, errors } = parseSync(file, source);
      if (errors.length || module.dynamicImports.length) return true;
      for (const name of staticSpecifiers(module)) {
        if (/^\.{1,2}\//.test(name)) {
          const resolved = NodePath.resolve(NodePath.dirname(file), name);
          if (!insideRoot(root, resolved) || contentionLocalImport.test(name)) return true;
          if (/(?:testkit|fixture)/i.test(name) && helperHasHazard(resolved)) return true;
        } else if (!isolatedPackages.test(name)) {
          return true;
        }
      }
      helperMemo.set(file, false);
      return false;
    } catch {
      return true;
    }
  }

  function isolated(file) {
    const path = NodePath.relative(root, file);
    if (!path.startsWith("src/") || !path.endsWith(".ts") || contentionPath.test(path))
      return false;
    try {
      if (NodeFS.realpathSync(file) !== file) return false;
      const source = NodeFS.readFileSync(file, "utf8");
      if (contentionSource.test(source)) return false;
      const { module, errors } = parseSync(file, source);
      if (errors.length || module.dynamicImports.length) return false;
      for (const name of staticSpecifiers(module)) {
        if (/^\.{1,2}\//.test(name)) {
          const resolved = NodePath.resolve(NodePath.dirname(file), name);
          if (!insideRoot(root, resolved) || contentionLocalImport.test(name)) return false;
          if (/(?:testkit|fixture)/i.test(name)) {
            if (helperHasHazard(resolved)) return false;
          } else if (directDepHasHazard(resolved)) {
            return false;
          }
        } else if (!isolatedPackages.test(name)) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  return { pure, isolated };
}

export function serverLanes(files, root, env) {
  const hosted = hostedServer(env);
  const classify = hosted ? classifier(root) : null;
  const pure = [];
  const isolated = [];
  const stateful = [];
  for (const file of files) {
    if (!classify) {
      stateful.push(file);
      continue;
    }
    const resolved = NodePath.resolve(root, file);
    if (classify.pure(resolved)) pure.push(file);
    else if (classify.isolated(resolved)) isolated.push(file);
    else stateful.push(file);
  }
  if (
    !files.length ||
    pure.length + isolated.length + stateful.length !== files.length ||
    new Set([...pure, ...isolated, ...stateful]).size !== files.length
  )
    throw new Error("Expected a nonempty shard without duplicate files");
  return [
    { name: "pure", workers: 4, files: pure },
    { name: "isolated", workers: 3, files: isolated },
    // Stateful runs alone after pure/isolated finish (groupOrder barrier). Using 3 workers
    // on 4-vCPU hosted ubuntu-24.04 runners increases concurrency +50% while reserving 1 vCPU
    // for Vitest's coordinator and git/node/browser child processes.
    { name: "stateful", workers: hosted ? 3 : 1, files: stateful },
  ].filter((lane) => lane.files.length);
}
