// Later empty databases in a test process restore the first one's migrated schema and seed rows
// (src/jones/persistence/migrationTemplate.ts). Setting the flag here, without importing that
// module, leaves module evaluation order unchanged.
(globalThis as Record<symbol, unknown>)[Symbol.for("jones.server.testMigrationTemplate")] = true;
