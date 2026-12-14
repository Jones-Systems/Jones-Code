import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { buildCompareHtml } from "./compare-html.mjs";
import {
  CAMERA_OVERLAY_PATHS,
  checkLaptopGuard,
  listChangedFiles,
  resolveMergeBaseAndHead,
  runTier1Capture,
} from "./export-tree.mjs";
import {
  ASSET_KINDS,
  MANIFEST_MODES,
  computeFileSha256,
  computeManifestDigest,
  validateManifest,
} from "./manifest.mjs";
import { SCENE_FILE_DIRECTORY, loadRegistry, planVisuals } from "./select.mjs";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const DEFAULT_REPO = "Jones-Systems/Jones-Code";
const WORKFLOW_FILE = "jones-pr-visuals.yml";
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const GH_TIMEOUT_MS = 120_000;
const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

class UsageError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "UsageError";
  }
}

const STRING = { type: "string" };
const FLAG = { type: "boolean" };

const COMMANDS = {
  plan: {
    summary: "Show which scenes a change needs.",
    usage:
      "plan [--base <ref|sha>] [--head <ref|sha>] [--files <csv>] [--scenarios <csv>] [--themes <csv>] [--json]",
    options: {
      base: STRING,
      head: STRING,
      files: STRING,
      scenarios: STRING,
      themes: STRING,
      json: FLAG,
    },
  },
  capture: {
    summary: "Capture before and after frames and write an evidence bundle.",
    usage:
      "capture [--before <sha>] [--after <sha>] [--camera <sha|worktree>] [--scenarios <csv>] [--themes <csv>] [--out <dir>] [--skip-install] [--keep-scratch] [--json]",
    options: {
      before: STRING,
      after: STRING,
      camera: STRING,
      scenarios: STRING,
      themes: STRING,
      out: STRING,
      "skip-install": FLAG,
      "keep-scratch": FLAG,
      json: FLAG,
    },
  },
  "capture-e2e": {
    summary: "Run a full-app scenario on both revisions and write an evidence bundle.",
    usage:
      "capture-e2e --scenario <path> [--mode diff|bug-proof] [--before <sha>] [--after <sha>] [--camera <sha|worktree>] [--out <dir>] [--video] [--video-side before|after] [--video-label <label>] [--expected-assertion <text>] [--proof-labels <csv>] [--skip-install] [--keep-scratch] [--json]",
    options: {
      scenario: STRING,
      mode: STRING,
      before: STRING,
      after: STRING,
      camera: STRING,
      out: STRING,
      video: FLAG,
      "video-side": STRING,
      "video-label": STRING,
      "expected-assertion": STRING,
      "proof-labels": STRING,
      "skip-install": FLAG,
      "keep-scratch": FLAG,
      json: FLAG,
    },
  },
  import: {
    summary: "Normalize existing screenshots and an optional recording into an evidence bundle.",
    usage:
      "import --source preview|electron|mobile-showcase|mobile-audit|agent-device|scenario-proof [--mode source-diff|single-revision] --out <dir> [--before-dir <dir>] [--after-dir <dir>] [--before-manifest <file>] [--after-manifest <file>] [--dir <dir>] [--manifest <file>] [--file <path>...] [--before-sha <sha>] [--after-sha <sha>] [--sha <sha>] [--recording <path>] [--recording-label <label>] [--coverage <text>] [--json]",
    options: {
      source: STRING,
      mode: STRING,
      out: STRING,
      "before-dir": STRING,
      "after-dir": STRING,
      "before-manifest": STRING,
      "after-manifest": STRING,
      dir: STRING,
      manifest: STRING,
      file: { type: "string", multiple: true },
      "before-sha": STRING,
      "after-sha": STRING,
      sha: STRING,
      recording: STRING,
      "recording-label": STRING,
      coverage: STRING,
      json: FLAG,
    },
  },
  dispatch: {
    summary: "Start the advisory CI capture for a pull request.",
    usage:
      "dispatch --pr <N> [--repo <owner/repo>] [--scenarios <csv>] [--themes <csv>] [--before <sha>] [--after <sha>] [--camera <sha>]",
    options: {
      pr: STRING,
      repo: STRING,
      scenarios: STRING,
      themes: STRING,
      before: STRING,
      after: STRING,
      camera: STRING,
    },
  },
  pull: {
    summary: "Download a CI evidence bundle and verify every file.",
    usage: "pull (--run <id> | --pr <N>) [--repo <owner/repo>] [--out <dir>] [--json]",
    options: { run: STRING, pr: STRING, repo: STRING, out: STRING, json: FLAG },
  },
  "compare-html": {
    summary: "Regenerate compare.html for html_preview or html_render.",
    usage: "compare-html --bundle <dir> [--out <path>] [--json]",
    options: { bundle: STRING, out: STRING, json: FLAG },
  },
  publish: {
    summary: "Upload a bundle and write the PR Visuals section.",
    usage:
      "publish (--bundle <dir> | --from-run <id>) --pr <N> [--repo <owner/repo>] [--historical] [--dry-run] [--json]",
    options: {
      bundle: STRING,
      "from-run": STRING,
      pr: STRING,
      repo: STRING,
      historical: FLAG,
      "dry-run": FLAG,
      json: FLAG,
    },
  },
  verify: {
    summary: "Check the live PR body, rendered media and hosted URLs.",
    usage: "verify --pr <N> [--repo <owner/repo>] [--bundle <dir>] [--historical] [--json]",
    options: { pr: STRING, repo: STRING, bundle: STRING, historical: FLAG, json: FLAG },
  },
  doctor: {
    summary: "Read-only check of visual evidence tools and publishing access.",
    usage: "doctor [--repo <owner/repo>] [--json]",
    options: { repo: STRING, json: FLAG },
  },
};

function usageText() {
  const lines = [
    "Usage: node scripts/jones/pr-visuals/cli.mjs <command> [options]",
    "",
    "Commands:",
  ];
  for (const command of Object.values(COMMANDS))
    lines.push(`  ${command.usage}`, `      ${command.summary}`);
  return `${lines.join("\n")}\n`;
}

function parseCsv(value) {
  if (value === undefined) return undefined;
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function requirePositiveInteger(value, flag) {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    throw new UsageError(`${flag} must be a positive integer.`);
  }
  return Number(value);
}

function resolveRepo(value) {
  const repo = value ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO;
  if (!REPO_PATTERN.test(repo)) throw new UsageError(`${repo} is not an owner/repo name.`);
  return repo;
}

function optionalSha(value, flag) {
  if (value !== undefined && !SHA_PATTERN.test(value)) {
    throw new UsageError(`${flag} must be a full 40-character lowercase commit SHA.`);
  }
  return value;
}

async function runGh(args) {
  try {
    const { stdout } = await execFile("gh", args, {
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER_BYTES,
    });
    return String(stdout);
  } catch (error) {
    const detail =
      String(error?.stderr ?? "").trim() ||
      (error instanceof Error ? error.message : String(error));
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${detail}`, { cause: error });
  }
}

function emit(options, value, humanLines) {
  if (options.json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else process.stdout.write(`${humanLines.join("\n")}\n`);
}

function summarizeFrames(manifest) {
  return manifest.frames.map((frame) => ({
    frameId: frame.frameId,
    theme: frame.theme,
    outcome: frame.outcome,
    changedPixels: frame.metrics?.changedPixels ?? null,
    diffRatio: frame.metrics?.diffRatio ?? null,
  }));
}

function describeFrameLine(frame) {
  const delta = frame.diffRatio === null ? "" : ` (${(frame.diffRatio * 100).toFixed(2)}%)`;
  return `  ${frame.outcome.padEnd(9)} ${frame.frameId}${delta}`;
}

async function readPngHeader(filePath) {
  const handle = await NodeFSP.open(filePath, "r");
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, 24, 0);
    if (bytesRead < 24 || !header.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

/**
 * Re-checks a bundle against its manifest. All assets must be regular files
 * inside the bundle with the recorded size and hash. PNGs also match their dimensions.
 */
async function readAndVerifyBundle(bundleDir) {
  const root = await NodeFSP.realpath(bundleDir).catch((error) => {
    throw new Error(`The bundle directory ${bundleDir} does not exist.`, { cause: error });
  });
  let manifest;
  try {
    manifest = JSON.parse(await NodeFSP.readFile(NodePath.join(root, "manifest.json"), "utf8"));
  } catch (error) {
    throw new Error(`${root} has no readable manifest.json.`, { cause: error });
  }
  const validation = validateManifest(manifest);
  if (!validation.ok)
    throw new Error(`manifest.json is invalid:\n- ${validation.errors.join("\n- ")}`);

  const problems = [];
  const rootPrefix = root.endsWith(NodePath.sep) ? root : root + NodePath.sep;
  const assetKinds = [...ASSET_KINDS, "video"];
  for (const frame of manifest.frames) {
    for (const kind of assetKinds) {
      const asset = frame[kind];
      if (!asset) continue;
      const label = `${frame.frameId} ${kind}`;
      const absolute = NodePath.resolve(root, asset.relativePath);
      if (!absolute.startsWith(rootPrefix)) {
        problems.push(`${label}: ${asset.relativePath} escapes the bundle.`);
        continue;
      }
      const info = await NodeFSP.lstat(absolute).catch(() => null);
      if (info === null || !info.isFile()) {
        problems.push(`${label}: ${asset.relativePath} is missing or not a regular file.`);
        continue;
      }
      const resolved = await NodeFSP.realpath(absolute);
      if (!resolved.startsWith(rootPrefix)) {
        problems.push(`${label}: ${asset.relativePath} escapes the bundle.`);
        continue;
      }
      if (info.size !== asset.bytes) {
        problems.push(
          `${label}: ${asset.relativePath} is ${info.size} bytes, expected ${asset.bytes}.`,
        );
      }
      if ((await computeFileSha256(resolved)) !== asset.sha256) {
        problems.push(`${label}: ${asset.relativePath} does not match its SHA-256.`);
      }
      if (kind === "video") continue;
      const header = await readPngHeader(resolved);
      if (header === null || header.width !== asset.width || header.height !== asset.height) {
        problems.push(
          `${label}: ${asset.relativePath} is not a PNG of ${asset.width}x${asset.height}.`,
        );
      }
    }
  }
  if (problems.length > 0)
    throw new Error(`The bundle failed verification:\n- ${problems.join("\n- ")}`);
  return { manifest, root, digest: computeManifestDigest(manifest) };
}

async function commandPlan(options) {
  const registry = loadRegistry();
  const explicitScenarios = parseCsv(options.scenarios);
  const themes = parseCsv(options.themes);
  const files = parseCsv(options.files);
  let changedFiles = files ?? [];
  let revisions = null;
  const needsGit =
    files === undefined &&
    (explicitScenarios === undefined || options.base !== undefined || options.head !== undefined);
  if (needsGit) {
    const base = options.base;
    const resolved = await resolveMergeBaseAndHead({
      cwd: REPO_ROOT,
      ...(base !== undefined && SHA_PATTERN.test(base) ? { beforeSha: base } : { baseRef: base }),
      afterSha: options.head,
    });
    changedFiles = await listChangedFiles({
      cwd: REPO_ROOT,
      beforeSha: resolved.beforeSha,
      afterSha: resolved.afterSha,
    });
    revisions = resolved;
  }
  const plan = planVisuals({ changedFiles, registry, explicitScenarios, themes });
  const lines = [
    `PR visuals plan: ${plan.shouldRun ? "run" : "skip"} (${plan.selectionReason})`,
    ...plan.scenarioDetails.map(
      (scenario) => `  ${scenario.id} [${scenario.themes.join(", ")}] ${scenario.reason}`,
    ),
    ...plan.notices.map((notice) => `  notice: ${notice}`),
  ];
  emit(options, { ...plan, changedFiles, revisions }, lines);
  return 0;
}

async function commandCapture(options) {
  const resolved = await resolveMergeBaseAndHead({
    cwd: REPO_ROOT,
    beforeSha: options.before,
    afterSha: options.after,
  });
  let scenarios = parseCsv(options.scenarios);
  let themes = parseCsv(options.themes);
  if (scenarios === undefined) {
    const changedFiles = await listChangedFiles({
      cwd: REPO_ROOT,
      beforeSha: resolved.beforeSha,
      afterSha: resolved.afterSha,
    });
    const plan = planVisuals({ changedFiles, registry: loadRegistry(), themes });
    if (!plan.shouldRun) {
      throw new Error(
        "No scene covers this change. Pass --scenarios to capture anyway; run plan to see coverage.",
      );
    }
    scenarios = plan.scenarios;
    themes = themes ?? plan.themes;
  } else {
    planVisuals({
      changedFiles: [],
      registry: loadRegistry(),
      explicitScenarios: scenarios,
      themes,
    });
  }
  themes = themes ?? ["dark", "light"];

  const outDir =
    options.out ??
    (await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), `jones-pr-visuals-bundle-${resolved.afterSha.slice(0, 7)}-`),
    ));
  const result = await runTier1Capture({
    repoDir: REPO_ROOT,
    beforeSha: resolved.beforeSha,
    afterSha: resolved.afterSha,
    cameraSha: options.camera,
    scenarios,
    themes,
    outDir,
    installDeps: !options["skip-install"],
    keepScratch: Boolean(options["keep-scratch"]),
  });
  const frames = summarizeFrames(result.manifest);
  emit(
    options,
    {
      outDir: result.outDir,
      compareHtmlPath: result.compareHtmlPath,
      manifestPath: result.manifestPath,
      bundleId: result.manifest.bundleId,
      digest: result.digest,
      frames,
      scratchRoot: result.scratchRoot,
    },
    [
      `Captured ${frames.length} frame(s) into ${result.outDir}`,
      ...frames.map(describeFrameLine),
      `Bundle ${result.manifest.bundleId}, digest ${result.digest}`,
      `Compare page: ${result.compareHtmlPath}`,
    ],
  );
  return 0;
}

function reportProducedBundle(options, result, verb) {
  const {
    bundleDir,
    manifest,
    manifestPath,
    compareHtmlPath,
    proofVerdict,
    warnings,
    scratchRoot,
  } = result;
  const frames = summarizeFrames(manifest);
  const digest = computeManifestDigest(manifest);
  emit(
    options,
    {
      bundleDir,
      manifestPath,
      compareHtmlPath,
      bundleId: manifest.bundleId,
      digest,
      frames,
      proofVerdict,
      warnings,
      scratchRoot,
    },
    [
      `${verb} ${frames.length} frame(s) into ${bundleDir}`,
      ...frames.map(describeFrameLine),
      `Bundle ${manifest.bundleId}, digest ${digest}`,
      `Compare page: ${compareHtmlPath}`,
      ...(warnings ?? []).map((warning) => `  warning: ${warning}`),
    ],
  );
  return 0;
}

async function commandCaptureE2e(options) {
  if (!options.scenario?.trim()) throw new UsageError("--scenario <path> is required.");
  const mode = options.mode ?? "diff";
  if (mode !== "diff" && mode !== "bug-proof") {
    throw new UsageError("--mode must be diff or bug-proof.");
  }
  const videoSide = options["video-side"];
  if (videoSide !== undefined && videoSide !== "before" && videoSide !== "after") {
    throw new UsageError("--video-side must be before or after.");
  }
  const cameraFromWorktree = options.camera === "worktree";
  const cameraSha = cameraFromWorktree ? "worktree" : optionalSha(options.camera, "--camera");
  const { beforeSha, afterSha } = await resolveMergeBaseAndHead({
    cwd: REPO_ROOT,
    beforeSha: options.before,
    afterSha: options.after,
  });
  const { runTier2Capture } = await import("./runner-tier2.mjs");
  const outDir =
    options.out ??
    NodePath.join(
      NodeOS.tmpdir(),
      `jones-pr-visuals-e2e-${afterSha.slice(0, 7)}-${NodeCrypto.randomUUID()}`,
    );
  const result = await runTier2Capture({
    repoDir: REPO_ROOT,
    scenario: options.scenario,
    mode,
    beforeSha,
    afterSha,
    cameraSha,
    cameraSourceDir: cameraFromWorktree ? REPO_ROOT : undefined,
    outDir,
    video: Boolean(options.video),
    videoSide,
    videoFrameLabel: options["video-label"],
    expectedFailureAssertion: options["expected-assertion"],
    proofLabels: parseCsv(options["proof-labels"]),
    installDeps: !options["skip-install"],
    keepScratch: Boolean(options["keep-scratch"]),
  });
  return reportProducedBundle(options, result, "Captured");
}

async function commandImport(options) {
  if (!options.source?.trim()) throw new UsageError("--source is required.");
  if (!options.out?.trim()) throw new UsageError("--out <dir> is required.");
  if (options.mode !== undefined && !MANIFEST_MODES.includes(options.mode)) {
    throw new UsageError(`--mode must be one of ${MANIFEST_MODES.join(", ")}.`);
  }
  const { VALID_IMPORT_SOURCES, importVisualBundle } = await import("./import.mjs");
  if (!VALID_IMPORT_SOURCES.includes(options.source)) {
    throw new UsageError(`--source must be one of ${VALID_IMPORT_SOURCES.join(", ")}.`);
  }
  const result = await importVisualBundle({
    source: options.source,
    mode: options.mode,
    outDir: options.out,
    beforeDir: options["before-dir"],
    afterDir: options["after-dir"],
    beforeManifest: options["before-manifest"],
    afterManifest: options["after-manifest"],
    dir: options.dir,
    manifest: options.manifest,
    files: options.file,
    beforeSha: optionalSha(options["before-sha"], "--before-sha"),
    afterSha: optionalSha(options["after-sha"], "--after-sha"),
    sha: optionalSha(options.sha, "--sha"),
    recordingPath: options.recording,
    recordingLabel: options["recording-label"],
    coverageLimits: options.coverage === undefined ? undefined : [options.coverage],
  });
  return reportProducedBundle(options, result, "Imported");
}

async function commandDispatch(options) {
  const prNumber = requirePositiveInteger(options.pr, "--pr");
  const repo = resolveRepo(options.repo);
  const scenarios = parseCsv(options.scenarios);
  const themes = parseCsv(options.themes);
  planVisuals({ changedFiles: [], registry: loadRegistry(), explicitScenarios: scenarios, themes });

  const pr = JSON.parse(
    await runGh([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "headRefName,headRefOid,isCrossRepository,state",
    ]),
  );
  if (pr.state !== "OPEN") throw new Error(`PR ${prNumber} is ${pr.state}, not open.`);
  if (pr.isCrossRepository) {
    throw new Error(
      `PR ${prNumber} comes from a fork; the advisory workflow only captures same-repository heads.`,
    );
  }
  const inputs = {
    pr_number: String(prNumber),
    after_sha: optionalSha(options.after, "--after") ?? pr.headRefOid,
    before_sha: optionalSha(options.before, "--before"),
    camera_sha: optionalSha(options.camera, "--camera"),
    scenarios: scenarios?.join(","),
    themes: themes?.join(","),
  };
  const args = ["workflow", "run", WORKFLOW_FILE, "--repo", repo, "--ref", pr.headRefName];
  for (const [name, value] of Object.entries(inputs)) {
    if (value !== undefined) args.push("-f", `${name}=${value}`);
  }
  await runGh(args);
  process.stdout.write(
    [
      `Dispatched ${WORKFLOW_FILE} for PR ${prNumber} at ${inputs.after_sha.slice(0, 7)}.`,
      `Find the run: gh run list --workflow ${WORKFLOW_FILE} --repo ${repo} --branch ${pr.headRefName} --limit 3`,
      "Then fetch it: vp run visuals:pull --run <run-id>",
      "",
    ].join("\n"),
  );
  return 0;
}

async function findSuccessfulRunForPr({ repo, prNumber }) {
  const pr = JSON.parse(
    await runGh(["pr", "view", String(prNumber), "--repo", repo, "--json", "headRefOid"]),
  );
  const runs = JSON.parse(
    await runGh([
      "run",
      "list",
      "--workflow",
      WORKFLOW_FILE,
      "--repo",
      repo,
      "--commit",
      pr.headRefOid,
      "--json",
      "databaseId,status,conclusion",
      "--limit",
      "20",
    ]),
  );
  const run = runs.find(
    (candidate) => candidate.status === "completed" && candidate.conclusion === "success",
  );
  if (run === undefined) {
    const seen = runs.map(
      (candidate) =>
        `${candidate.databaseId}:${candidate.status}/${candidate.conclusion ?? "none"}`,
    );
    throw new Error(
      `No successful ${WORKFLOW_FILE} run for PR ${prNumber} at ${pr.headRefOid.slice(0, 7)} (${seen.join(", ") || "no runs"}). Run dispatch first.`,
    );
  }
  return String(run.databaseId);
}

async function pullRunBundle({ runId, repo, outDir }) {
  if (!/^[1-9][0-9]*$/.test(runId)) throw new UsageError("--run must be a numeric run id.");
  const target =
    outDir === undefined
      ? await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), `jones-pr-visuals-pull-${runId}-`))
      : NodePath.resolve(outDir);
  await NodeFSP.mkdir(target, { recursive: true });
  await runGh([
    "run",
    "download",
    runId,
    "--repo",
    repo,
    "--name",
    `pr-visuals-${runId}`,
    "--dir",
    target,
  ]);
  return { ...(await readAndVerifyBundle(target)), runId };
}

async function commandPull(options) {
  if ((options.run === undefined) === (options.pr === undefined)) {
    throw new UsageError("Pass exactly one of --run or --pr.");
  }
  const repo = resolveRepo(options.repo);
  const runId =
    options.run ??
    (await findSuccessfulRunForPr({ repo, prNumber: requirePositiveInteger(options.pr, "--pr") }));
  const bundle = await pullRunBundle({ runId, repo, outDir: options.out });
  const frames = summarizeFrames(bundle.manifest);
  emit(
    options,
    {
      runId,
      bundleDir: bundle.root,
      bundleId: bundle.manifest.bundleId,
      digest: bundle.digest,
      frames,
    },
    [
      `Pulled run ${runId} into ${bundle.root}`,
      ...frames.map(describeFrameLine),
      `Bundle ${bundle.manifest.bundleId}, digest ${bundle.digest}; every file matched its SHA-256.`,
    ],
  );
  return 0;
}

async function commandCompareHtml(options) {
  if (options.bundle === undefined) throw new UsageError("--bundle <dir> is required.");
  const bundle = await readAndVerifyBundle(options.bundle);
  const outPath = options.out
    ? NodePath.resolve(options.out)
    : NodePath.join(bundle.root, "compare.html");
  const result = await buildCompareHtml({
    manifest: bundle.manifest,
    bundleDir: bundle.root,
    outPath,
  });
  emit(options, { ...result, bundleId: bundle.manifest.bundleId }, [
    `Wrote ${result.path} (${result.bytes} bytes, ${result.mode})`,
    "Pass that absolute path to html_preview or html_render as the page to show.",
    ...result.notes.map((note) => `note: ${note}`),
  ]);
  return 0;
}

async function commandPublish(options) {
  if ((options.bundle === undefined) === (options["from-run"] === undefined)) {
    throw new UsageError("Pass exactly one of --bundle or --from-run.");
  }
  const prNumber = requirePositiveInteger(options.pr, "--pr");
  const repo = resolveRepo(options.repo);
  const bundleDir =
    options.bundle === undefined
      ? (await pullRunBundle({ runId: options["from-run"], repo })).root
      : NodePath.resolve(options.bundle);
  const { publishVisualBundle } = await import("./publish.mjs");
  const result = await publishVisualBundle({
    bundleDir,
    repo,
    prNumber,
    historical: Boolean(options.historical),
    dryRun: Boolean(options["dry-run"]),
  });
  const lines = [
    result.dryRun
      ? "Dry run: nothing was uploaded or edited."
      : `Published bundle ${result.bundleId}.`,
    `Bundle: ${bundleDir}`,
  ];
  if (result.commentUrl) lines.push(`Evidence comment: ${result.commentUrl}`);
  if (result.verified === true) lines.push("Verified: marker, rendered media and hosted URLs.");
  if (result.verified === false) {
    lines.push(
      "Verification failed:",
      ...result.verification.failures.map((failure) => `  ${failure.code}: ${failure.message}`),
    );
  }
  emit(options, { ...result, bundleDir }, lines);
  return result.ok === false ? 1 : 0;
}

async function commandVerify(options) {
  const prNumber = requirePositiveInteger(options.pr, "--pr");
  const repo = resolveRepo(options.repo);
  const historical = Boolean(options.historical);
  let manifest;
  let hostedUrlsByRelativePath;
  if (options.bundle !== undefined) {
    const bundle = await readAndVerifyBundle(options.bundle);
    manifest = bundle.manifest;
    const receipt = await NodeFSP.readFile(
      NodePath.join(bundle.root, "publish-receipt.json"),
      "utf8",
    )
      .then((text) => JSON.parse(text))
      .catch(() => null);
    hostedUrlsByRelativePath = receipt?.hostedUrlsByRelativePath;
  }
  const { verifyPublishedVisuals } = await import("./verify.mjs");
  const result = await verifyPublishedVisuals({
    repo,
    prNumber,
    manifest,
    historical,
    hostedUrlsByRelativePath,
    expectedHeadSha: historical ? manifest?.revisions?.after?.sha : undefined,
  });
  emit(options, result, [
    result.ok
      ? `PR ${prNumber} visuals verified at ${result.liveHeadSha.slice(0, 7)}.`
      : `PR ${prNumber} visuals failed verification.`,
    ...result.failures.map((failure) => `  ${failure.code}: ${failure.message}`),
  ]);
  return result.ok ? 0 : 1;
}

async function probe(id, run) {
  try {
    const detail = await run();
    return { id, status: detail.status ?? "ok", detail: detail.detail };
  } catch (error) {
    return { id, status: "fail", detail: error instanceof Error ? error.message : String(error) };
  }
}

async function commandDoctor(options) {
  const repo = resolveRepo(options.repo);
  const checks = [];
  checks.push(
    await probe("node", async () => {
      const major = Number(process.version.slice(1).split(".")[0]);
      return major >= 22
        ? { detail: process.version }
        : {
            status: "fail",
            detail: `${process.version} is too old; Node 22 or newer is required.`,
          };
    }),
    await probe("git", async () => ({
      detail: (await execFile("git", ["--version"])).stdout.trim(),
    })),
    await probe("vp", async () => {
      try {
        return { detail: (await execFile("vp", ["--version"])).stdout.trim() };
      } catch {
        return { status: "warn", detail: "vp is not on PATH; capture needs it." };
      }
    }),
    await probe("pngjs", async () => {
      await import("pngjs");
      return { detail: "loads" };
    }),
    await probe("sharp", async () => {
      try {
        await import("sharp");
        return { detail: "loads" };
      } catch (error) {
        return {
          status: "warn",
          detail: `sharp did not load, so sheets use the pngjs fallback (${error?.message ?? error}).`,
        };
      }
    }),
    await probe("registry", async () => {
      const registry = loadRegistry();
      const missing = [];
      for (const scenario of registry.scenarios) {
        const scenePath = NodePath.join(REPO_ROOT, SCENE_FILE_DIRECTORY, `${scenario.id}.ts`);
        if (!(await NodeFSP.stat(scenePath).catch(() => null)))
          missing.push(`${SCENE_FILE_DIRECTORY}/${scenario.id}.ts`);
      }
      for (const cameraPath of CAMERA_OVERLAY_PATHS) {
        if (!(await NodeFSP.stat(NodePath.join(REPO_ROOT, cameraPath)).catch(() => null)))
          missing.push(cameraPath);
      }
      return missing.length === 0
        ? { detail: `${registry.scenarios.length} scenarios, camera files present` }
        : { status: "fail", detail: `Missing: ${missing.join(", ")}` };
    }),
    await probe("laptop-guard", async () =>
      (await checkLaptopGuard())
        ? {
            status: "warn",
            detail:
              "Capture is blocked on this machine. Use vp run visuals:dispatch or a linked host.",
          }
        : { detail: "capture is allowed here" },
    ),
  );

  for (const tool of ["ffmpeg", "ffprobe"]) {
    checks.push(
      await probe(tool, async () => {
        try {
          const { stdout } = await execFile(tool, ["-version"], { timeout: 5_000 });
          return { detail: stdout.trim().split("\n")[0] };
        } catch (error) {
          const detail =
            error?.code === "ENOENT" ? "not on PATH" : (error?.message ?? String(error));
          return {
            status: "warn",
            detail: `${detail}. Optional recording support may be limited.`,
          };
        }
      }),
    );
  }

  let ghClient = null;
  checks.push(
    await probe("gh", async () => {
      const { createDefaultGhClient } = await import("./publish.mjs");
      ghClient = createDefaultGhClient();
      const attach = await ghClient.checkAttachSupport();
      if (!attach.supported)
        return { status: "fail", detail: "gh has no `pr comment --attach`; upgrade GitHub CLI." };
      const token = await ghClient.checkUserToken();
      if (token.kind === "installation") {
        return {
          status: "fail",
          detail: "gh is using an installation token (ghs_); --attach needs a user login.",
        };
      }
      return token.ok
        ? { detail: "gh --attach is supported and a user token is present" }
        : { status: "fail", detail: "gh has no credentials; run gh auth login." };
    }),
  );
  if (ghClient !== null) {
    checks.push(
      await probe("repo-access", async () => {
        const name = (await runGh(["api", `repos/${repo}`, "--jq", ".full_name"])).trim();
        return { detail: `can read ${name}` };
      }),
    );
  }

  const ok = checks.every((check) => check.status !== "fail");
  emit(options, { ok, checks }, [
    ...checks.map((check) => `${check.status.padEnd(4)} ${check.id}: ${check.detail}`),
    ok ? "doctor: ready" : "doctor: fix the failing checks above",
  ]);
  return ok ? 0 : 1;
}

const HANDLERS = {
  plan: commandPlan,
  capture: commandCapture,
  "capture-e2e": commandCaptureE2e,
  import: commandImport,
  dispatch: commandDispatch,
  pull: commandPull,
  "compare-html": commandCompareHtml,
  publish: commandPublish,
  verify: commandVerify,
  doctor: commandDoctor,
};

export async function runCli(argv) {
  const [name, ...rest] = argv;
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    process.stderr.write(usageText());
    return name === undefined ? 2 : 0;
  }
  const command = COMMANDS[name];
  if (command === undefined) {
    process.stderr.write(`Unknown command ${JSON.stringify(name)}.\n${usageText()}`);
    return 2;
  }
  try {
    let values;
    try {
      ({ values } = NodeUtil.parseArgs({
        args: rest,
        options: command.options,
        strict: true,
        allowPositionals: false,
      }));
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    return await HANDLERS[name](values);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\nUsage: ${command.usage}\n`);
      return 2;
    }
    const code = typeof error?.code === "string" ? ` [${error.code}]` : "";
    process.stderr.write(
      `${name} failed${code}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

async function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const resolved = await NodeFSP.realpath(entry).catch(() => entry);
  return NodeURL.pathToFileURL(resolved).href === import.meta.url;
}

if (await isMainModule()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
