// oxlint-disable effecttsgo/node-builtin-import -- Vitest runs this in its main process, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TestProject } from "vite-plus/test/node";

import {
  digestSources,
  STORE_LOCATION_KEY,
  type MigrationTemplateStoreLocation,
} from "../persistence/migrationTemplateStore.ts";

const SERVER_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
/** Everything that defines what the server's migrations create, the template code included. */
export const MIGRATION_SOURCE_DIRECTORIES = ["src/persistence", "src/jones/persistence"];

/**
 * Gives the test processes of one run a private directory for migration templates, outside the
 * workspace, and removes it when the run ends. Sources can change between watch reruns, and a
 * cached single-file task would only add traced inputs, so neither gets a store.
 */
export default function setup(project: TestProject) {
  if (project.config.watch || process.env.T3_CACHED_TEST_INCLUDE) return;
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-migration-template-"));
  const location: MigrationTemplateStoreLocation = {
    directory,
    sourceDigest: digestSources(SERVER_ROOT, MIGRATION_SOURCE_DIRECTORIES),
  };
  project.provide(STORE_LOCATION_KEY as never, location as never);
  return () => NodeFS.rmSync(directory, { recursive: true, force: true });
}
