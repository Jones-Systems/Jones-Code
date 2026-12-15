#!/usr/bin/env node
// Registers the Jones namespace in the cache index D1 database after the deployment's migrations.
// Idempotent: a matching row is a no-op and a drifted row is rejected, never rewritten.
// See infra/task-cache/jones/seedCli.ts for the options and infra/task-cache/README.md for the runbook.
import { run } from "../jones/seedCli.ts";

process.exitCode = await run(process.argv.slice(2), process.env, fetch, {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
