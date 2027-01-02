// oxlint-disable effecttsgo/node-builtin-import -- a plain worker thread that compiles source files on disk, with no Effect runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

export const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
export const requireFromMobile = NodeModule.createRequire(
  NodePath.join(mobileRoot, "package.json"),
);
const babel: {
  transformFileSync: (file: string, options: Record<string, unknown>) => unknown;
} = requireFromMobile("@babel/core");

// Use Metro's iOS release flags; experiments.reactCompiler enables supportsReactCompiler.
const metroCaller = {
  name: "metro",
  bundler: "metro",
  platform: "ios",
  isDev: false,
  isServer: false,
  isNodeModule: false,
  supportsStaticESM: true,
  supportsReactCompiler: true,
};

type CompilerLoc = { readonly start?: { readonly line?: number } } | null;

interface CompilerEvent {
  readonly kind: string;
  readonly detail?: {
    readonly options?: {
      readonly category?: string;
      readonly reason?: string;
      readonly loc?: CompilerLoc;
      readonly details?: readonly { readonly loc?: CompilerLoc }[];
    };
  };
}

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function walkAst(
  value: unknown,
  visit: (node: AstNode, ancestors: readonly AstNode[]) => void,
  ancestors: readonly AstNode[] = [],
) {
  if (typeof value !== "object" || value === null) return;
  const node = isAstNode(value) ? value : null;
  if (node) visit(node, ancestors);
  const childAncestors = node ? [...ancestors, node] : ancestors;
  for (const child of Object.values(value)) walkAst(child, visit, childAncestors);
}

// For each call to a requested `callee`, whether it runs only on the cache-miss
// branch of an `if ($[n] !== dep)` block rather than on every render.
function collectCachedCallsFromAst(
  ast: unknown,
  callees: readonly string[],
): Record<string, boolean[]> {
  const results: Record<string, boolean[]> = Object.fromEntries(
    callees.map((callee) => [callee, [] as boolean[]]),
  );
  const wanted = new Set(callees);
  walkAst(ast, (node, ancestors) => {
    if (node.type !== "CallExpression" || !isAstNode(node.callee)) return;
    if (node.callee.type !== "Identifier" || typeof node.callee.name !== "string") return;
    if (!wanted.has(node.callee.name)) return;
    results[node.callee.name]!.push(
      ancestors.some(
        (ancestor, index) =>
          ancestor.type === "IfStatement" &&
          ancestors[index + 1] === ancestor.consequent &&
          JSON.stringify(ancestor.test).includes('"name":"$"'),
      ),
    );
  });
  return results;
}

let events: CompilerEvent[] = [];

// babel.config.js is the file Metro loads; the logger rides on the preset's
// own react-compiler option so the plugin runs with Metro's exact settings.
// Babel caches presets by options identity, so every file shares these objects.
const babelConfig = requireFromMobile("./babel.config.js")({ cache: () => {} });
const presets = babelConfig.presets.map(([name, options]: [string, object]) =>
  name === "babel-preset-expo"
    ? [
        requireFromMobile.resolve(name),
        {
          ...options,
          "react-compiler": {
            logger: { logEvent: (_: string, event: CompilerEvent) => events.push(event) },
          },
        },
      ]
    : [name, options],
);

export function compileLikeMetro(file: string, output: Record<string, unknown> = {}) {
  return babel.transformFileSync(NodePath.join(mobileRoot, file), {
    babelrc: false,
    configFile: false,
    cwd: mobileRoot,
    plugins: babelConfig.plugins,
    presets,
    caller: metroCaller,
    code: false,
    ...output,
  });
}

export interface CompilerFileCheckResult {
  readonly bailouts: readonly string[];
  readonly cachedCalls?: Readonly<Record<string, readonly boolean[]>>;
}

export function compilerFileCheck(
  file: string,
  cachedCallCallees?: readonly string[],
): CompilerFileCheckResult {
  events = [];
  const needAst = cachedCallCallees !== undefined && cachedCallCallees.length > 0;
  const result = compileLikeMetro(file, needAst ? { ast: true } : undefined);
  const bailouts = events
    .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
    .map(
      (event) =>
        `line ${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: ${event.detail?.options?.category ?? event.kind} ${event.detail?.options?.reason ?? ""}`,
    );
  if (!needAst) return { bailouts };
  const ast =
    typeof result === "object" && result !== null && "ast" in result ? result.ast : undefined;
  return {
    bailouts,
    cachedCalls:
      ast !== undefined
        ? collectCachedCallsFromAst(ast, cachedCallCallees)
        : Object.fromEntries(cachedCallCallees.map((callee) => [callee, [] as boolean[]])),
  };
}

export function compilerBailouts(file: string): readonly string[] {
  return compilerFileCheck(file).bailouts;
}

export interface CompilerWorkerData {
  readonly kind: "react-compiler-coverage";
  readonly files: readonly string[];
  readonly cachedCallChecks?: Readonly<Record<string, readonly string[]>>;
  readonly nextIndex: Int32Array<SharedArrayBuffer>;
}

export type CompilerWorkerMessage =
  | {
      readonly file: string;
      readonly bailouts: readonly string[];
      readonly cachedCalls?: Readonly<Record<string, readonly boolean[]>>;
    }
  | { readonly file: string; readonly error: unknown };

// The test imports this module too, and may itself run in a Vitest worker thread.
const { parentPort } = NodeWorkerThreads;
const workerData: CompilerWorkerData | null = NodeWorkerThreads.workerData;
if (parentPort && workerData?.kind === "react-compiler-coverage") {
  const { files, cachedCallChecks, nextIndex } = workerData;
  const send = (message: CompilerWorkerMessage) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads MessagePort has no targetOrigin.
    parentPort.postMessage(message);
  };
  for (;;) {
    const file = files[Atomics.add(nextIndex, 0, 1)];
    if (file === undefined) break;
    try {
      const checked = compilerFileCheck(file, cachedCallChecks?.[file]);
      send({
        file,
        bailouts: checked.bailouts,
        ...(checked.cachedCalls ? { cachedCalls: checked.cachedCalls } : {}),
      });
    } catch (error) {
      send({ file, error });
    }
  }
}
