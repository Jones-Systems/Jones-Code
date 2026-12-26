#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone Node CLI runnable without workspace dependencies.
// Publishes or removes named UI variation builds in <baseDir>/ui-variations/<id>/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  fullCommit,
  InvalidBundle,
  inspectBundle,
  readManifest,
} from "../../apps/desktop/src/jones/uiVariations/bundle.ts";

const VARIATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type Command =
  | {
      readonly kind: "publish";
      readonly source: string;
      readonly id: string;
      readonly name: string;
      readonly description?: string | undefined;
      readonly createdAt?: string | undefined;
      readonly home?: string | undefined;
      readonly variationsDir?: string | undefined;
      readonly branch?: string | undefined;
      readonly commit?: string | undefined;
      readonly anchorCommit?: string | undefined;
      readonly sourceLabel?: string | undefined;
      readonly includeMaps: boolean;
    }
  | {
      readonly kind: "remove" | "rollback";
      readonly id: string;
      readonly home?: string | undefined;
      readonly variationsDir?: string | undefined;
    };

function usage(): never {
  console.error(
    [
      "Usage:",
      "  node scripts/jones/publish-ui-variation.ts --source <distDir> --id <slug> --name <displayName> [--description <text>] [--branch <branch>] [--commit <source-sha>] [--anchor-commit <installed-sha>] [--source-label <label>] [--created-at <iso>] [--home <baseDir> | --variations-dir <dir>] [--include-maps]",
      "  node scripts/jones/publish-ui-variation.ts --rollback <slug> [--home <baseDir> | --variations-dir <dir>]",
      "  node scripts/jones/publish-ui-variation.ts --remove <slug> [--home <baseDir> | --variations-dir <dir>]",
    ].join("\n"),
  );
  process.exit(2);
}

function validateId(id: string): string {
  if (!VARIATION_ID_PATTERN.test(id)) {
    console.error(`Invalid variation id "${id}". Must match ${VARIATION_ID_PATTERN}.`);
    process.exit(2);
  }
  return id;
}

function parseArgs(argv: readonly string[]): Command {
  const values = new Map<string, string>();
  let includeMaps = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--include-maps") {
      includeMaps = true;
      continue;
    }
    if (!arg?.startsWith("--")) usage();
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) usage();
    values.set(key, next);
    i += 1;
  }

  const removeId = values.get("remove")?.trim();
  const rollbackId = values.get("rollback")?.trim();
  if (removeId && rollbackId) usage();
  const existingId = removeId || rollbackId;
  if (existingId) {
    return {
      kind: removeId ? "remove" : "rollback",
      id: validateId(existingId),
      home: values.get("home")?.trim(),
      variationsDir: values.get("variations-dir")?.trim(),
    };
  }

  const source = values.get("source")?.trim();
  const id = values.get("id")?.trim();
  const name = values.get("name")?.trim();
  if (!source || !id || !name) usage();

  const anchorCommit = values.get("anchor-commit")?.trim().toLowerCase();
  const commit = values.get("commit")?.trim();
  if (
    anchorCommit !== undefined &&
    (!fullCommit.test(anchorCommit) || !commit || !/^[a-f0-9]{7,40}$/i.test(commit))
  )
    usage();
  return {
    kind: "publish",
    source: NodePath.resolve(source),
    id: validateId(id),
    name,
    description: values.get("description")?.trim(),
    createdAt: values.get("created-at")?.trim(),
    home: values.get("home")?.trim(),
    variationsDir: values.get("variations-dir")?.trim(),
    branch: values.get("branch")?.trim(),
    commit,
    anchorCommit,
    sourceLabel: values.get("source-label")?.trim(),
    includeMaps,
  };
}

function resolveVariationsRoot(options: {
  readonly home?: string | undefined;
  readonly variationsDir?: string | undefined;
}): string {
  return options.variationsDir
    ? NodePath.resolve(options.variationsDir)
    : process.env.JONES_UI_VARIATIONS_DIR?.trim()
      ? NodePath.resolve(process.env.JONES_UI_VARIATIONS_DIR.trim())
      : NodePath.join(
          options.home
            ? NodePath.resolve(options.home)
            : process.env.T3CODE_HOME?.trim()
              ? NodePath.resolve(process.env.T3CODE_HOME.trim())
              : NodePath.join(NodeOS.homedir(), ".t3"),
          "ui-variations",
        );
}

const command = parseArgs(process.argv.slice(2));
const variationsRoot = resolveVariationsRoot(command);

const targetDir = NodePath.join(variationsRoot, command.id);
const previous = NodePath.join(variationsRoot, `.previous-${command.id}`);
const lock = NodePath.join(variationsRoot, `.publishing-${command.id}`);

function hasDirectory(directory: string): boolean {
  const stat = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Expected a directory at ${directory}`);
  return !!stat;
}

async function verify(directory: string) {
  const manifest = await readManifest(directory);
  const assets = NodeFS.existsSync(NodePath.join(directory, "index.html"))
    ? directory
    : NodePath.join(directory, "dist");
  await inspectBundle(assets, manifest);
  return { manifest, assets };
}

async function run(command: Command) {
  const exists = hasDirectory(targetDir);
  const retained = hasDirectory(previous);
  if (command.kind === "remove") {
    if (exists) NodeFS.rmSync(targetDir, { recursive: true });
    if (retained) NodeFS.rmSync(previous, { recursive: true });
    console.log(
      JSON.stringify({
        status: exists || retained ? "removed" : "not_found",
        id: command.id,
        targetDir,
      }),
    );
    return;
  }
  const staging = NodePath.join(lock, "staging");
  const displaced = NodePath.join(lock, "displaced");
  const nowIso = new Date().toISOString();
  // Filesystem errors such as a permissions failure do not establish corruption.
  const current = exists
    ? await verify(targetDir).catch((error: unknown) => {
        if (
          error instanceof InvalidBundle ||
          error instanceof SyntaxError ||
          (error instanceof Error && "code" in error && error.code === "ENOENT")
        )
          return null;
        throw error;
      })
    : null;
  const createdAt = current?.manifest.createdAt;
  if (command.kind === "rollback" && !retained) throw new Error("No previous build");
  const rollback = command.kind === "rollback" ? await verify(previous) : undefined;
  const metadata =
    command.kind === "publish"
      ? {
          name: command.name,
          description: command.description || undefined,
          createdAt:
            command.createdAt ??
            (typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt))
              ? createdAt
              : nowIso),
          updatedAt: nowIso,
          branch: command.branch || undefined,
          commit: command.commit || undefined,
          sourceCommit: command.commit || undefined,
          anchorCommit: command.anchorCommit,
          source: command.sourceLabel || undefined,
        }
      : { ...rollback?.manifest, updatedAt: nowIso };
  const source = command.kind === "publish" ? command.source : rollback?.assets;
  if (!source) throw new Error("No previous build");
  const relative = NodePath.relative(NodeFS.realpathSync(source), NodeFS.realpathSync(lock));
  if (!relative || (!relative.startsWith(".." + NodePath.sep) && !NodePath.isAbsolute(relative)))
    throw new Error("Source contains the publishing directory");
  NodeFS.mkdirSync(staging);
  const { bundleSha256, fileCount } = await inspectBundle(
    source,
    metadata,
    staging,
    command.kind !== "publish" || command.includeMaps,
  );
  NodeFS.writeFileSync(
    NodePath.join(staging, "variation.json"),
    JSON.stringify({ ...metadata, bundleSha256 }, null, 2) + "\n",
  );
  // Never rotate a damaged current build over the last intact one. Keep the displaced
  // directory until the new target and, when needed, the rollback slot are both in place.
  const older = NodePath.join(lock, "older");
  if (exists) NodeFS.renameSync(targetDir, displaced);
  try {
    NodeFS.renameSync(staging, targetDir);
    if (current) {
      if (retained) NodeFS.renameSync(previous, older);
      NodeFS.renameSync(displaced, previous);
    }
  } catch (error) {
    if (NodeFS.existsSync(older)) NodeFS.renameSync(older, previous);
    if (!NodeFS.existsSync(staging)) NodeFS.renameSync(targetDir, staging);
    if (exists) NodeFS.renameSync(displaced, targetDir);
    throw error;
  }
  console.log(
    JSON.stringify({
      ...metadata,
      status: rollback ? "rolled_back" : "published",
      id: command.id,
      targetDir,
      fileCount,
    }),
  );
}

NodeFS.mkdirSync(variationsRoot, { recursive: true });
NodeFS.mkdirSync(lock);
let committed = false;
try {
  await run(command);
  committed = true;
} finally {
  // A failed recovery may leave the only copy in this directory. Preserve it for inspection.
  if (
    committed ||
    (!NodeFS.existsSync(NodePath.join(lock, "older")) &&
      !NodeFS.existsSync(NodePath.join(lock, "displaced")))
  ) {
    NodeFS.rmSync(lock, { recursive: true });
  }
}
