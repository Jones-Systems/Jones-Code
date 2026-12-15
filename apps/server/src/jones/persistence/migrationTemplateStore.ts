// oxlint-disable effecttsgo/node-builtin-import -- a test-only cache read and written synchronously from any Effect context, which need not provide FileSystem.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Where server test processes of one Vitest run share migration templates. The run's global setup
 * (src/jones/serverTestStartup/migrationTemplateStore.globalSetup.ts) creates the directory and
 * removes it afterwards; `sourceDigest` covers the persistence sources that define the migrations.
 */
export interface MigrationTemplateStoreLocation {
  readonly directory: string;
  readonly sourceDigest: string;
}

/** Provided by the global setup, then published by migrationTemplate.setup.ts for this process. */
export const STORE_LOCATION_KEY = "jonesServerTestMigrationTemplateStore";
const STORE_LOCATION = Symbol.for("jones.server.testMigrationTemplateStore");

const DIGEST = /^[0-9a-f]{64}$/;

export const isStoreLocation = (value: unknown): value is MigrationTemplateStoreLocation =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { directory?: unknown }).directory === "string" &&
  NodePath.isAbsolute((value as { directory: string }).directory) &&
  typeof (value as { sourceDigest?: unknown }).sourceDigest === "string" &&
  DIGEST.test((value as { sourceDigest: string }).sourceDigest);

export const publishStoreLocation = (value: unknown) => {
  if (isStoreLocation(value)) (globalThis as Record<symbol, unknown>)[STORE_LOCATION] = value;
};

export const publishedStoreLocation = (): MigrationTemplateStoreLocation | undefined => {
  const value = (globalThis as Record<symbol, unknown>)[STORE_LOCATION];
  return isStoreLocation(value) ? value : undefined;
};

export const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** Content-addressed JSON files; a reader sees a whole file or none, never a partial one. */
export interface MigrationTemplateStore {
  readonly load: (key: string) => unknown;
  readonly save: (key: string, value: unknown) => void;
}

export const makeDirectoryStore = (directory: string): MigrationTemplateStore => {
  const pathOf = (key: string) => {
    if (!DIGEST.test(key)) throw new Error(`Invalid migration template key ${key}`);
    return NodePath.join(directory, `${key}.json`);
  };
  return {
    // A missing, unreadable or malformed file reads as absent, so the caller migrates for real.
    load: (key) => {
      try {
        return JSON.parse(NodeFS.readFileSync(pathOf(key), "utf8")) as unknown;
      } catch {
        return undefined;
      }
    },
    // Writes a private file and renames it into place, which replaces any earlier file at once.
    // The cache is optional, so a failed write leaves nothing behind and is otherwise ignored.
    save: (key, value) => {
      const target = pathOf(key);
      const temporary = NodePath.join(
        directory,
        `.${key}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`,
      );
      try {
        NodeFS.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
        NodeFS.renameSync(temporary, target);
      } catch {
        NodeFS.rmSync(temporary, { force: true });
      }
    },
  };
};

/** Digest of every non-test TypeScript source under the given directories, by relative path. */
export const digestSources = (root: string, directories: ReadonlyArray<string>) => {
  const files: Array<string> = [];
  const walk = (directory: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const path = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && path.endsWith(".ts") && !path.endsWith(".test.ts"))
        files.push(path);
    }
  };
  for (const directory of directories) walk(NodePath.join(root, directory));
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files
    .map((path) => NodePath.relative(root, path).replaceAll("\\", "/"))
    .toSorted()) {
    hash.update(`${file}\0`);
    hash.update(NodeFS.readFileSync(NodePath.join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
};
