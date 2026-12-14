#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone Node CLI runnable without workspace dependencies.
/**
 * Publishes a built web frontend directory (for example `apps/web/dist`) into
 * the Jones Code UI variations folder (`~/.t3/ui-variations/<id>/` by default)
 * with a `variation.json` descriptor, using an atomic directory swap.
 *
 * Example:
 *   node scripts/jones/publish-ui-variation.ts \
 *     --source apps/web/dist \
 *     --id composer-model-picker \
 *     --name "Compact Model Picker & Separate Mic/Send" \
 *     --description "Fits High effort width and separates mic from Send." \
 *     --source-label "Local preview"
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const VARIATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface Options {
  source: string;
  id: string;
  name: string;
  description?: string | undefined;
  home?: string | undefined;
  variationsDir?: string | undefined;
  branch?: string | undefined;
  commit?: string | undefined;
  sourceLabel?: string | undefined;
  includeMaps: boolean;
}

function usage(): never {
  console.error(
    "Usage: node scripts/jones/publish-ui-variation.ts --source <distDir> --id <slug> --name <displayName> [--description <text>] [--branch <branch>] [--commit <sha>] [--source-label <label>] [--home <baseDir> | --variations-dir <dir>] [--include-maps]",
  );
  process.exit(2);
}

function parseArgs(argv: readonly string[]): Options {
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

  const source = values.get("source")?.trim();
  const id = values.get("id")?.trim();
  const name = values.get("name")?.trim();
  if (!source || !id || !name) usage();
  if (!VARIATION_ID_PATTERN.test(id)) {
    console.error(`Invalid variation id "${id}". Must match ${VARIATION_ID_PATTERN}.`);
    process.exit(2);
  }

  return {
    source: NodePath.resolve(source),
    id,
    name,
    description: values.get("description")?.trim(),
    home: values.get("home")?.trim(),
    variationsDir: values.get("variations-dir")?.trim(),
    branch: values.get("branch")?.trim(),
    commit: values.get("commit")?.trim(),
    sourceLabel: values.get("source-label")?.trim(),
    includeMaps,
  };
}

function copyTree(src: string, dest: string, includeMaps: boolean): number {
  let fileCount = 0;
  NodeFS.mkdirSync(dest, { recursive: true });
  for (const entry of NodeFS.readdirSync(src, { withFileTypes: true })) {
    if (!includeMaps && entry.isFile() && entry.name.endsWith(".map")) continue;
    const srcPath = NodePath.join(src, entry.name);
    const destPath = NodePath.join(dest, entry.name);
    if (entry.isDirectory()) {
      fileCount += copyTree(srcPath, destPath, includeMaps);
    } else if (entry.isFile()) {
      NodeFS.copyFileSync(srcPath, destPath);
      fileCount += 1;
    }
  }
  return fileCount;
}

const options = parseArgs(process.argv.slice(2));
const indexPath = NodePath.join(options.source, "index.html");
if (!NodeFS.existsSync(indexPath) || !NodeFS.statSync(indexPath).isFile()) {
  console.error(`Source directory must contain index.html: ${options.source}`);
  process.exit(1);
}

const variationsRoot = options.variationsDir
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

NodeFS.mkdirSync(variationsRoot, { recursive: true });
const targetDir = NodePath.join(variationsRoot, options.id);
const stagingDir = NodePath.join(
  variationsRoot,
  `.staging-${options.id}-${process.pid}-${Date.now()}`,
);
const backupDir = NodePath.join(
  variationsRoot,
  `.backup-${options.id}-${process.pid}-${Date.now()}`,
);

try {
  const fileCount = copyTree(options.source, stagingDir, options.includeMaps);
  const metadata = {
    name: options.name,
    ...(options.description ? { description: options.description } : {}),
    createdAt: new Date().toISOString(),
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.commit ? { commit: options.commit } : {}),
    ...(options.sourceLabel ? { source: options.sourceLabel } : {}),
  };
  NodeFS.writeFileSync(
    NodePath.join(stagingDir, "variation.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
    "utf8",
  );

  const hadExisting = NodeFS.existsSync(targetDir);
  if (hadExisting) {
    NodeFS.renameSync(targetDir, backupDir);
  }
  try {
    NodeFS.renameSync(stagingDir, targetDir);
  } catch (error) {
    if (hadExisting && NodeFS.existsSync(backupDir) && !NodeFS.existsSync(targetDir)) {
      NodeFS.renameSync(backupDir, targetDir);
    }
    throw error;
  }
  if (hadExisting && NodeFS.existsSync(backupDir)) {
    NodeFS.rmSync(backupDir, { recursive: true, force: true });
  }

  console.log(
    JSON.stringify({
      status: "published",
      id: options.id,
      name: options.name,
      targetDir,
      fileCount,
    }),
  );
} finally {
  if (NodeFS.existsSync(stagingDir)) {
    NodeFS.rmSync(stagingDir, { recursive: true, force: true });
  }
}
