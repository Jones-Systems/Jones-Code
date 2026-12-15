#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone Node CLI runnable without workspace dependencies.
// Publishes or removes named UI variation builds in <baseDir>/ui-variations/<id>/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
      readonly sourceLabel?: string | undefined;
      readonly includeMaps: boolean;
    }
  | {
      readonly kind: "remove";
      readonly id: string;
      readonly home?: string | undefined;
      readonly variationsDir?: string | undefined;
    };

function usage(): never {
  console.error(
    [
      "Usage:",
      "  node scripts/jones/publish-ui-variation.ts --source <distDir> --id <slug> --name <displayName> [--description <text>] [--branch <branch>] [--commit <sha>] [--source-label <label>] [--created-at <iso>] [--home <baseDir> | --variations-dir <dir>] [--include-maps]",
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
  if (removeId) {
    return {
      kind: "remove",
      id: validateId(removeId),
      home: values.get("home")?.trim(),
      variationsDir: values.get("variations-dir")?.trim(),
    };
  }

  const source = values.get("source")?.trim();
  const id = values.get("id")?.trim();
  const name = values.get("name")?.trim();
  if (!source || !id || !name) usage();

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
    commit: values.get("commit")?.trim(),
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

function isWithinRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(NodePath.sep) ? root : `${root}${NodePath.sep}`;
  return candidate.startsWith(prefix);
}

function readExistingCreatedAt(targetDir: string): string | undefined {
  const manifestPath = NodePath.join(targetDir, "variation.json");
  if (!NodeFS.existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      createdAt?: unknown;
    };
    if (
      typeof parsed.createdAt === "string" &&
      parsed.createdAt.trim().length > 0 &&
      Number.isFinite(Date.parse(parsed.createdAt))
    ) {
      return parsed.createdAt.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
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

const command = parseArgs(process.argv.slice(2));
const variationsRoot = resolveVariationsRoot(command);

if (command.kind === "remove") {
  const targetDir = NodePath.join(variationsRoot, command.id);
  if (!NodeFS.existsSync(variationsRoot) || !NodeFS.existsSync(targetDir)) {
    console.log(JSON.stringify({ status: "not_found", id: command.id, targetDir }));
    process.exit(0);
  }
  const resolvedRoot = NodeFS.realpathSync(variationsRoot);
  const resolvedTarget = NodeFS.realpathSync(targetDir);
  if (resolvedTarget === resolvedRoot || !isWithinRoot(resolvedRoot, resolvedTarget)) {
    console.error(`Refusing to remove path outside ${resolvedRoot}: ${resolvedTarget}`);
    process.exit(1);
  }
  NodeFS.rmSync(resolvedTarget, { recursive: true, force: true });
  console.log(JSON.stringify({ status: "removed", id: command.id, targetDir: resolvedTarget }));
  process.exit(0);
}

const indexPath = NodePath.join(command.source, "index.html");
if (!NodeFS.existsSync(indexPath) || !NodeFS.statSync(indexPath).isFile()) {
  console.error(`Source directory must contain index.html: ${command.source}`);
  process.exit(1);
}

NodeFS.mkdirSync(variationsRoot, { recursive: true });
const targetDir = NodePath.join(variationsRoot, command.id);
const stagingDir = NodePath.join(
  variationsRoot,
  `.staging-${command.id}-${process.pid}-${Date.now()}`,
);
const backupDir = NodePath.join(
  variationsRoot,
  `.backup-${command.id}-${process.pid}-${Date.now()}`,
);

try {
  const fileCount = copyTree(command.source, stagingDir, command.includeMaps);
  const nowIso = new Date().toISOString();
  const createdAt = command.createdAt ?? readExistingCreatedAt(targetDir) ?? nowIso;
  const metadata = {
    name: command.name,
    ...(command.description ? { description: command.description } : {}),
    createdAt,
    updatedAt: nowIso,
    ...(command.branch ? { branch: command.branch } : {}),
    ...(command.commit ? { commit: command.commit } : {}),
    ...(command.sourceLabel ? { source: command.sourceLabel } : {}),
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
      id: command.id,
      name: command.name,
      targetDir,
      createdAt,
      updatedAt: nowIso,
      fileCount,
    }),
  );
} finally {
  if (NodeFS.existsSync(stagingDir)) {
    NodeFS.rmSync(stagingDir, { recursive: true, force: true });
  }
}
