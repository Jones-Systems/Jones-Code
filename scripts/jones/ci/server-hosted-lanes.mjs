import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync } from "vite-plus";

export function hostedServer(env) {
  return (
    env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.RUNNER_OS === "Linux" &&
    env.ImageOS === "ubuntu24" &&
    env.GITHUB_JOB === "test_server" &&
    env.GITHUB_EVENT_NAME === "pull_request"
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

function classifier(root) {
  const memo = new Map();
  function pure(file) {
    if (memo.has(file)) return memo.get(file);
    memo.set(file, false);
    const path = NodePath.relative(root, file);
    if (!path.startsWith("src/") || !path.endsWith(".ts") || statefulPath.test(path)) return false;
    try {
      if (NodeFS.realpathSync(file) !== file) return false;
      const source = NodeFS.readFileSync(file, "utf8");
      if (sideEffects.test(source)) return false;
      const { module, errors } = parseSync(file, source);
      if (errors.length || module.dynamicImports.length || module.importMetas.length) return false;
      const imports = [
        ...module.staticImports.map((entry) => entry.moduleRequest.value),
        ...module.staticExports.flatMap((entry) =>
          entry.entries.flatMap(({ moduleRequest }) =>
            moduleRequest ? [moduleRequest.value] : [],
          ),
        ),
      ];
      const safe = imports.every(
        (name) =>
          purePackages.test(name) ||
          (/^\.{1,2}\//.test(name) && pure(NodePath.resolve(NodePath.dirname(file), name))),
      );
      memo.set(file, safe);
      return safe;
    } catch {
      return false;
    }
  }
  return pure;
}

export function serverLanes(files, root, env) {
  const hosted = hostedServer(env);
  const classify = hosted && classifier(root);
  const pure = [];
  const stateful = [];
  for (const file of files) {
    (classify && classify(NodePath.resolve(root, file)) ? pure : stateful).push(file);
  }
  if (
    !files.length ||
    pure.length + stateful.length !== files.length ||
    new Set([...pure, ...stateful]).size !== files.length
  )
    throw new Error("Expected a nonempty shard without duplicate files");
  return [
    { name: "pure", workers: 4, files: pure },
    { name: "stateful", workers: hosted ? 2 : 1, files: stateful },
  ].filter((lane) => lane.files.length);
}
