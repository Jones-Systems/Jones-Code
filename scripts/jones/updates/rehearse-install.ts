// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off globalConsole:off - A standalone CLI over child test runs and test-owned trace files.
/**
 * The install rehearsal ladder as one command: L0 static gates, L1 headless fleet, L2 macOS lab
 * and L3 Install status UI each run serially in a child process, joined into one trace.
 * Usage: `pnpm run install:rehearse --help`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

export type Mode = "fast" | "mac" | "ui" | "all";
export type LayerId = "L0" | "L1" | "L2" | "L3";
export type Status = "pass" | "fail" | "unavailable" | "skipped";

export interface ScenarioResult {
  readonly id: string;
  readonly status: Status;
  readonly elapsedMs: number;
  readonly issue?: string;
  /** A failing scenario's first sticking point: the step and what it saw. */
  readonly firstFailure?: { readonly phase: string; readonly detail: string };
  /** A known gap pinned as an expected failure; it passes while the gap remains. */
  readonly knownGap?: string;
}

export interface LayerResult {
  readonly layer: LayerId;
  readonly name: string;
  readonly status: Status;
  readonly elapsedMs: number;
  readonly reason?: string;
  readonly scenarios: ReadonlyArray<ScenarioResult>;
}

export interface InstallRehearsalTrace {
  readonly schema: "jones.install-rehearsal/v1";
  readonly ok: boolean;
  readonly mode: Mode;
  /** The one scenario `--scenario` selected; a selected run compares only what it ran. */
  readonly scenario?: string;
  readonly host: { readonly platform: string; readonly arch: string; readonly freeGiB: number };
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly layers: ReadonlyArray<LayerResult>;
}

export interface TraceDifference {
  readonly key: string;
  readonly baseline: string;
  readonly current: string;
}

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const VP = NodePath.join(ROOT, "node_modules", ".bin", "vp");
const MAC_LAB = "scripts/jones/updates/rehearse-macos-lab.ts";
const UI_TEST = "src/jones/installStatus/InstallStatusPanel.rehearsal.browser.test.tsx";
/** Heavy layers expect this much free space on the checkout's volume. */
export const HEAVY_FREE_GIB = 40;

/** L3 journey IDs and the test names that select them. */
export const UI_JOURNEYS: ReadonlyArray<{
  readonly id: string;
  readonly issue: string;
  readonly title: string;
  readonly knownGap?: string;
}> = [
  { id: "ui-happy-fleet-rollout", issue: "#1376", title: "rolls out the fleet from button clicks" },
  { id: "ui-held-vps-skipped", issue: "#1353", title: "skips a held VPS visibly" },
  {
    id: "ui-prepare-refusal-retry",
    issue: "#1273",
    title: "releases a refused follower prepare",
  },
  {
    id: "ui-manual-install-refresh",
    issue: "#1383",
    title: "refreshes to the verified manual install",
  },
  {
    id: "ui-legacy-and-ahead-followers",
    issue: "#1383",
    title: "installs a legacy follower without a policy",
  },
  {
    id: "ui-ahead-follower-in-plan",
    issue: "#1383",
    title: "renders an ahead follower in a plan as waiting",
    knownGap:
      'An ahead follower in an open plan reads "Didn\'t update · Download request did not start" with Retry download.',
  },
];

const L0_CHECKS: ReadonlyArray<{
  readonly id: string;
  readonly cwd: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}> = [
  {
    id: "update-qualification-gates",
    cwd: ".",
    command: process.execPath,
    args: ["--test", "scripts/jones/ci/update-qualification-gates.node-test.mjs"],
  },
  {
    id: "preview-qualification-controls",
    cwd: ".",
    command: process.execPath,
    args: [
      "--test",
      "--test-concurrency=1",
      "scripts/jones/updates/install-preview-qualification.node-test.mjs",
    ],
  },
  {
    id: "desktop-main-process-bundle",
    cwd: "apps/desktop",
    command: VP,
    args: ["test", "run", "scripts/main-process-bundle.test.mjs"],
  },
  {
    id: "jones-boundary-strict",
    cwd: ".",
    command: process.execPath,
    args: ["scripts/jones/check-boundary.ts", "--strict"],
  },
];

export const layersFor = (mode: Mode): ReadonlyArray<LayerId> =>
  mode === "fast"
    ? ["L0", "L1"]
    : mode === "mac"
      ? ["L0", "L1", "L2"]
      : mode === "ui"
        ? ["L0", "L1", "L3"]
        : ["L0", "L1", "L2", "L3"];

/** The layers' host requirements are about the physical machine this CLI runs on. */
// oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CLI selects layers for the actual host.
const HOST = { platform: process.platform, arch: process.arch } as const;
const macHost = () => HOST.platform === "darwin" && HOST.arch === "arm64";

/** The default runs everything on a roomy Apple Silicon Mac and the fast ladder elsewhere. */
export function defaultMode(input: { readonly macHost: boolean; readonly freeGiB: number }): {
  readonly mode: Mode;
  readonly reason: string;
} {
  if (!input.macHost) return { mode: "fast", reason: "not Apple Silicon macOS" };
  if (input.freeGiB < HEAVY_FREE_GIB)
    return { mode: "fast", reason: `${input.freeGiB} GiB free, under ${HEAVY_FREE_GIB} GiB` };
  return { mode: "all", reason: "Apple Silicon macOS with room for every layer" };
}

async function freeGiB(path: string) {
  const stats = await NodeFSP.statfs(path);
  return Math.floor((stats.bavail * stats.bsize) / 1024 ** 3);
}

interface ChildResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
}

/** Runs one child; its output stays in memory unless the caller streams it. */
function run(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Record<string, string>;
    readonly stream?: boolean;
  },
): Promise<ChildResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: NodePath.resolve(ROOT, options.cwd),
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk;
      if (options.stream) process.stderr.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk;
      if (options.stream) process.stderr.write(chunk);
    });
    child.once("error", (error) =>
      resolve({ code: 127, stdout, stderr: `${stderr}${error.message}`, elapsedMs: 0 }),
    );
    child.once("exit", (code) =>
      resolve({ code: code ?? 1, stdout, stderr, elapsedMs: Date.now() - started }),
    );
  });
}

/** The child's failing lines when it names them, otherwise its last lines. */
export function tail(text: string) {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const failing = lines.filter(
    (line) =>
      /\b(fail(ed|ure)?|error|not ok|violations?)\b|^[a-z-]+: \S/i.test(line) &&
      !/^accepted-unsupported:|\b0 (violations|failed)\b/.test(line),
  );
  return (failing.length > 0 ? failing : lines).slice(-3).join(" | ").slice(0, 400);
}

const layerStatus = (scenarios: ReadonlyArray<ScenarioResult>): Status =>
  scenarios.some((s) => s.status === "fail") ? "fail" : scenarios.length === 0 ? "skipped" : "pass";

async function runL0(scenario: string | undefined, stream: boolean): Promise<LayerResult> {
  const started = Date.now();
  const scenarios: ScenarioResult[] = [];
  for (const check of L0_CHECKS.filter((c) => scenario === undefined || c.id === scenario)) {
    const result = await run(check.command, check.args, { cwd: check.cwd, stream });
    scenarios.push({
      id: check.id,
      status: result.code === 0 ? "pass" : "fail",
      elapsedMs: result.elapsedMs,
      ...(result.code === 0
        ? {}
        : {
            firstFailure: {
              phase: check.id,
              detail: tail(`${result.stdout}\n${result.stderr}`),
            },
          }),
    });
  }
  return {
    layer: "L0",
    name: "Static gates",
    status: layerStatus(scenarios),
    elapsedMs: Date.now() - started,
    scenarios,
  };
}

interface FleetRun {
  readonly ok: boolean;
  readonly scenarios: ReadonlyArray<{
    readonly scenario: string;
    readonly issue: string;
    readonly ok: boolean;
    readonly elapsedMs: number;
    readonly firstFailure?: { readonly phase: string; readonly detail: string };
  }>;
}

async function runL1(scenario: string | undefined, stream: boolean): Promise<LayerResult> {
  const result = await run(
    process.execPath,
    [
      "scripts/jones/updates/rehearse-fleet.ts",
      "--json",
      ...(scenario === undefined ? [] : ["--scenario", scenario]),
    ],
    { cwd: ".", stream: false },
  );
  if (stream) process.stderr.write(result.stderr);
  let fleet: FleetRun | undefined;
  try {
    fleet = (JSON.parse(result.stdout) as { run: FleetRun }).run;
  } catch {}
  if (fleet === undefined)
    return {
      layer: "L1",
      name: "Headless fleet",
      status: "fail",
      elapsedMs: result.elapsedMs,
      reason: `No fleet trace (exit ${result.code}): ${tail(result.stderr)}`,
      scenarios: [],
    };
  const scenarios = fleet.scenarios.map((s): ScenarioResult => ({
    id: s.scenario,
    issue: s.issue,
    status: s.ok ? "pass" : "fail",
    elapsedMs: s.elapsedMs,
    ...(s.firstFailure === undefined
      ? {}
      : { firstFailure: { phase: s.firstFailure.phase, detail: s.firstFailure.detail } }),
  }));
  return {
    layer: "L1",
    name: "Headless fleet",
    status: result.code === 0 && fleet.ok ? layerStatus(scenarios) : "fail",
    elapsedMs: result.elapsedMs,
    scenarios,
  };
}

interface MacLabReport {
  readonly ok: boolean;
  readonly scenarios: ReadonlyArray<{
    readonly id: string;
    readonly ok: boolean;
    readonly elapsedMs: number;
    readonly error?: string;
  }>;
}

async function runL2(scenario: string | undefined, stream: boolean): Promise<LayerResult> {
  const unavailable = (reason: string): LayerResult => ({
    layer: "L2",
    name: "macOS lab",
    status: "unavailable",
    elapsedMs: 0,
    reason,
    scenarios: [],
  });
  if (!macHost())
    return unavailable(`needs Apple Silicon macOS, not ${HOST.platform}/${HOST.arch}`);
  if (!NodeFS.existsSync(NodePath.join(ROOT, MAC_LAB)))
    return unavailable(`${MAC_LAB} is not in this checkout`);
  const result = await run(
    process.execPath,
    [MAC_LAB, "--json", ...(scenario === undefined ? [] : ["--scenario", scenario])],
    { cwd: ".", stream: false },
  );
  if (stream) process.stderr.write(result.stderr);
  let report: MacLabReport | undefined;
  try {
    report = JSON.parse(result.stdout) as MacLabReport;
  } catch {}
  if (report === undefined)
    return {
      layer: "L2",
      name: "macOS lab",
      status: "fail",
      elapsedMs: result.elapsedMs,
      reason: `No lab report (exit ${result.code}): ${tail(result.stderr)}`,
      scenarios: [],
    };
  const scenarios = report.scenarios.map((s): ScenarioResult => ({
    id: s.id,
    status: s.ok ? "pass" : "fail",
    elapsedMs: s.elapsedMs,
    ...(s.error === undefined ? {} : { firstFailure: { phase: s.id, detail: s.error } }),
  }));
  return {
    layer: "L2",
    name: "macOS lab",
    status: result.code === 0 && report.ok ? layerStatus(scenarios) : "fail",
    elapsedMs: result.elapsedMs,
    scenarios,
  };
}

interface VitestJson {
  readonly testResults: ReadonlyArray<{
    readonly assertionResults: ReadonlyArray<{
      readonly title: string;
      readonly status: string;
      readonly duration?: number | null;
      readonly failureMessages?: ReadonlyArray<string>;
    }>;
  }>;
}

async function runL3(scenario: string | undefined, stream: boolean): Promise<LayerResult> {
  const journeys = UI_JOURNEYS.filter((j) => scenario === undefined || j.id === scenario);
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-ui-rehearsal-"));
  try {
    const report = NodePath.join(scratch, "vitest.json");
    const result = await run(
      VP,
      [
        "test",
        "run",
        "--project",
        "browser",
        UI_TEST,
        "--maxWorkers=1",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${report}`,
        ...(scenario === undefined ? [] : ["--testNamePattern", journeys[0]!.title]),
      ],
      { cwd: "apps/web", stream },
    );
    const parsed = await NodeFSP.readFile(report, "utf8")
      .then((text) => JSON.parse(text) as VitestJson)
      .catch(() => undefined);
    if (parsed === undefined)
      return {
        layer: "L3",
        name: "Install status UI",
        status: "fail",
        elapsedMs: result.elapsedMs,
        reason: `No Vitest report (exit ${result.code}): ${tail(result.stderr)}`,
        scenarios: [],
      };
    const assertions = parsed.testResults.flatMap((file) => file.assertionResults);
    const scenarios = journeys.map((journey): ScenarioResult => {
      const found = assertions.find((a) => a.title.includes(journey.title));
      const passed = found?.status === "passed";
      return {
        id: journey.id,
        issue: journey.issue,
        status: found === undefined ? "fail" : passed ? "pass" : "fail",
        elapsedMs: Math.round(found?.duration ?? 0),
        ...(journey.knownGap === undefined ? {} : { knownGap: journey.knownGap }),
        ...(passed
          ? {}
          : {
              firstFailure: {
                phase: journey.id,
                detail:
                  found === undefined
                    ? "The journey did not run."
                    : (found.failureMessages?.[0] ?? found.status).split("\n")[0]!.slice(0, 400),
              },
            }),
      };
    });
    return {
      layer: "L3",
      name: "Install status UI",
      status: result.code === 0 ? layerStatus(scenarios) : "fail",
      elapsedMs: result.elapsedMs,
      scenarios,
    };
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

/**
 * A scenario ID names one layer. L0 checks and UI journeys are listed here; the macOS lab's IDs
 * are read from its source when it is present; anything else is the fleet's to accept or refuse.
 */
export function layerForScenario(id: string, macLabSource?: string): LayerId {
  if (UI_JOURNEYS.some((journey) => journey.id === id)) return "L3";
  if (L0_CHECKS.some((check) => check.id === id)) return "L0";
  if (macLabSource?.includes(JSON.stringify(id))) return "L2";
  return "L1";
}

/** Behavioral differences only: statuses and first sticking points, never elapsed times. */
export function compareTraces(
  baseline: InstallRehearsalTrace,
  current: InstallRehearsalTrace,
): ReadonlyArray<TraceDifference> {
  const flatten = (trace: InstallRehearsalTrace) =>
    new Map(
      trace.layers.flatMap((layer) => [
        [`${layer.layer}`, layer.status] as const,
        ...layer.scenarios.map(
          (s) =>
            [
              `${layer.layer}/${s.id}`,
              s.firstFailure === undefined ? s.status : `${s.status}@${s.firstFailure.phase}`,
            ] as const,
        ),
      ]),
    );
  const before = flatten(baseline);
  const after = flatten(current);
  // Only layers both runs executed are comparable; a skipped or unavailable layer is not a change.
  const ran = (map: Map<string, string>, key: string) => {
    const layer = map.get(key.split("/")[0]!);
    return layer !== undefined && layer !== "skipped" && layer !== "unavailable";
  };
  const selected = baseline.scenario !== undefined || current.scenario !== undefined;
  const keys = [...new Set([...before.keys(), ...after.keys()])].filter(
    (key) =>
      ran(before, key) &&
      ran(after, key) &&
      (!selected || (key.includes("/") && before.has(key) && after.has(key))),
  );
  return keys
    .filter((key) => before.get(key) !== after.get(key))
    .map((key) => ({
      key,
      baseline: before.get(key) ?? "absent",
      current: after.get(key) ?? "absent",
    }));
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function formatTrace(
  trace: InstallRehearsalTrace,
  differences?: ReadonlyArray<TraceDifference>,
) {
  const lines = [
    `Install rehearsal (${trace.mode}): ${trace.ok ? "PASS" : "FAIL"} in ${seconds(trace.elapsedMs)} on ${trace.host.platform}/${trace.host.arch}, ${trace.host.freeGiB} GiB free`,
  ];
  for (const layer of trace.layers) {
    lines.push(
      `${layer.layer} ${layer.name}: ${layer.status.toUpperCase()} ${seconds(layer.elapsedMs)}${layer.reason === undefined ? "" : ` (${layer.reason})`}`,
    );
    for (const s of layer.scenarios)
      lines.push(
        `  ${s.status.toUpperCase().padEnd(4)} ${s.id}${s.issue === undefined ? "" : ` ${s.issue}`} ${seconds(s.elapsedMs)}${s.knownGap === undefined ? "" : " (known gap pinned)"}`,
      );
  }
  const sticking = trace.layers.flatMap((layer) =>
    layer.scenarios.flatMap((s) =>
      s.firstFailure !== undefined
        ? [`${layer.layer} ${s.id} at ${s.firstFailure.phase}: ${s.firstFailure.detail}`]
        : s.knownGap !== undefined
          ? [`${layer.layer} ${s.id} (known gap): ${s.knownGap}`]
          : [],
    ),
  );
  const missing = trace.layers.filter((l) => l.status === "fail" && l.scenarios.length === 0);
  lines.push(
    sticking.length + missing.length === 0
      ? "Sticking points: none."
      : [
          "Sticking points:",
          ...missing.map((l) => `  ${l.layer} ${l.name}: ${l.reason ?? "failed"}`),
          ...sticking.map((line) => `  ${line}`),
        ].join("\n"),
  );
  if (differences !== undefined)
    lines.push(
      differences.length === 0
        ? "No behavioral differences from the baseline."
        : [
            `${differences.length} behavioral difference(s) from the baseline:`,
            ...differences.map((d) => `  ${d.key}: ${d.baseline} -> ${d.current}`),
          ].join("\n"),
    );
  return lines.join("\n");
}

const USAGE = `Usage: pnpm run install:rehearse [--fast | --mac | --ui | --all] [--scenario <id>] [--json] [--compare <baseline.json>] [--out <file>]

  --fast  L0 static gates + L1 headless fleet (the default off Apple Silicon macOS or under ${HEAVY_FREE_GIB} GiB free)
  --mac   adds the L2 macOS lab (${MAC_LAB}; reported unavailable when absent or off Apple Silicon macOS)
  --ui    adds the L3 Install status journeys in real Chromium
  --all   L0 + L1 + L2 + L3 (the default on Apple Silicon macOS with ${HEAVY_FREE_GIB} GiB free)
  --scenario <id>  runs one scenario in the layer that owns it (UI journeys: ${UI_JOURNEYS.map((j) => j.id).join(", ")})
  --compare <baseline.json>  exits 3 when a status or first sticking point differs from a saved trace
`;

export async function main(argv: ReadonlyArray<string>): Promise<number> {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      fast: { type: "boolean", default: false },
      mac: { type: "boolean", default: false },
      ui: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      scenario: { type: "string" },
      json: { type: "boolean", default: false },
      compare: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const chosen = (["fast", "mac", "ui", "all"] as const).filter((mode) => values[mode]);
  if (chosen.length > 1) {
    process.stderr.write(`Choose one of --fast, --mac, --ui or --all.\n\n${USAGE}`);
    return 2;
  }
  const free = await freeGiB(ROOT);
  const fallback = defaultMode({ macHost: macHost(), freeGiB: free });
  const mode: Mode = chosen[0] ?? fallback.mode;
  const log = (line: string) => process.stderr.write(`${line}\n`);
  log(chosen.length === 0 ? `Mode ${mode} (default: ${fallback.reason}).` : `Mode ${mode}.`);
  if ((mode === "all" || mode === "mac") && free < HEAVY_FREE_GIB)
    log(
      `Warning: ${free} GiB free on this volume, under the ${HEAVY_FREE_GIB} GiB the heavy layers expect. --fast needs far less.`,
    );
  const baseline =
    values.compare === undefined
      ? undefined
      : (JSON.parse(await NodeFSP.readFile(values.compare, "utf8")) as InstallRehearsalTrace);

  const scenario = values.scenario;
  const macLabSource = await NodeFSP.readFile(NodePath.join(ROOT, MAC_LAB), "utf8").catch(
    () => undefined,
  );
  const owner = scenario === undefined ? undefined : layerForScenario(scenario, macLabSource);
  const wanted = layersFor(mode);
  if (owner !== undefined && !wanted.includes(owner)) {
    process.stderr.write(
      `--scenario ${scenario} belongs to ${owner}, which --${mode} does not run.\n\n${USAGE}`,
    );
    return 2;
  }
  const started = Date.now();
  const layers: LayerResult[] = [];
  const stream = !values.json;
  for (const layer of wanted) {
    if (owner !== undefined && owner !== layer) {
      layers.push({
        layer,
        name: {
          L0: "Static gates",
          L1: "Headless fleet",
          L2: "macOS lab",
          L3: "Install status UI",
        }[layer],
        status: "skipped",
        elapsedMs: 0,
        reason: `--scenario ${scenario} belongs to another layer`,
        scenarios: [],
      });
      continue;
    }
    log(`Running ${layer}...`);
    const result =
      layer === "L0"
        ? await runL0(scenario, stream)
        : layer === "L1"
          ? await runL1(scenario, stream)
          : layer === "L2"
            ? await runL2(scenario, stream)
            : await runL3(scenario, stream);
    layers.push(result);
  }
  // The fleet owns every unlisted ID; one it did not run is unknown.
  const unknown = owner === "L1" && !layers.some((l) => l.layer === "L1" && l.scenarios.length > 0);
  const trace: InstallRehearsalTrace = {
    schema: "jones.install-rehearsal/v1",
    ok: !unknown && layers.every((l) => l.status !== "fail"),
    mode,
    ...(scenario === undefined ? {} : { scenario }),
    host: { ...HOST, freeGiB: free },
    startedAt: new Date(started).toISOString(),
    elapsedMs: Date.now() - started,
    layers: unknown
      ? layers.map((l) =>
          l.layer === "L1" ? { ...l, status: "fail", reason: `Unknown scenario ${scenario}.` } : l,
        )
      : layers,
  };
  const differences = baseline === undefined ? undefined : compareTraces(baseline, trace);
  if (values.out !== undefined)
    await NodeFSP.writeFile(values.out, `${JSON.stringify(trace, null, 2)}\n`);
  if (values.json) process.stdout.write(`${JSON.stringify({ trace, differences }, null, 2)}\n`);
  else process.stdout.write(`${formatTrace(trace, differences)}\n`);
  return !trace.ok ? 1 : (differences?.length ?? 0) > 0 ? 3 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
