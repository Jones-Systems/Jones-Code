// Later empty databases in a test process restore the first one's migrated schema and seed rows
// (src/jones/persistence/migrationTemplate.ts). Setting the flag here, without importing that
// module, leaves module evaluation order unchanged. The run's global setup provides a store that
// lets this process restore a template an earlier process of the same run captured.
import { inject } from "vite-plus/test";
import { publishStoreLocation, STORE_LOCATION_KEY } from "../persistence/migrationTemplateStore.ts";

(globalThis as Record<symbol, unknown>)[Symbol.for("jones.server.testMigrationTemplate")] = true;
// Untyped key: ProvidedContext cannot be augmented through vite-plus's re-export, so the value is
// validated before use. Simulation history threads import this file outside Vitest, where inject
// throws; they keep a template of their own.
try {
  publishStoreLocation(inject(STORE_LOCATION_KEY as never));
} catch {}
