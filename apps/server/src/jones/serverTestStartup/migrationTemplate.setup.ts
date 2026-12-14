// Later empty databases in a test process restore the first one's migrated schema and seed rows
// (src/jones/persistence/migrationTemplate.ts). Setting the flag here, without importing that
// module, leaves module evaluation order unchanged. The run's global setup provides a store that
// lets this process restore a template an earlier process of the same run captured.
import { inject } from "vite-plus/test";
import { publishStoreLocation, STORE_LOCATION_KEY } from "../persistence/migrationTemplateStore.ts";

(globalThis as Record<symbol, unknown>)[Symbol.for("jones.server.testMigrationTemplate")] = true;
// Untyped key: ProvidedContext cannot be augmented through vite-plus's re-export. The value is
// validated before use.
publishStoreLocation(inject(STORE_LOCATION_KEY as never));
