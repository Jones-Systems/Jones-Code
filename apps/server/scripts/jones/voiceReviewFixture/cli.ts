// @effect-diagnostics nodeBuiltinImport:off -- Dev-only command line entry point: argument parsing, signals and stdout belong to the process.
import * as NodeUtil from "node:util";
import {
  FixtureGuardError,
  FIXTURE_SOURCE_ID,
  resolveFixtureHome,
  startVoiceReviewFixture,
  type VoiceReviewFixture,
} from "./broker.ts";
import { fixtureQueueSource } from "./queueArtifact.ts";

/** Queue samples older than this are stale; the fixture refreshes a third as often. */
const QUEUE_MAX_AGE_MS = 15_000;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The exports that point a dev server at the fixture; all nine override any inherited live values. */
export const fixtureExports = (fixture: VoiceReviewFixture): readonly string[] => {
  const source = fixtureQueueSource(fixture.environmentRef);
  const entries: readonly (readonly [string, string])[] = [
    ["T3CODE_VOICE_REVIEW_BROKER_URL", fixture.url],
    ["T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE", fixture.tokenFile],
    ["T3CODE_VOICE_REVIEW_SOURCE_ID", FIXTURE_SOURCE_ID],
    ["T3CODE_WORK_QUEUE_METADATA_PATH", fixture.queuePath],
    ["T3CODE_WORK_QUEUE_METADATA_QUEUE_ID", source.queue_id],
    ["T3CODE_WORK_QUEUE_METADATA_HOST_ID", source.host_id],
    ["T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF", source.environment_ref],
    ["T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID", source.exporter_instance_id],
    ["T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS", String(QUEUE_MAX_AGE_MS)],
  ];
  return entries.map(([name, value]) => `export ${name}=${shellQuote(value)}`);
};

const main = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      home: { type: "string" },
      "environment-ref": { type: "string" },
      port: { type: "string" },
    },
    strict: true,
  });
  const environmentRef = values["environment-ref"];
  if (environmentRef === undefined || !/^[^\u0000-\u001f\u007f]{1,512}$/.test(environmentRef))
    throw new FixtureGuardError(
      "--environment-ref is required: the contents of <home>/userdata/environment-id.",
    );
  const home = resolveFixtureHome(values.home ?? process.env.T3CODE_HOME);
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535)
    throw new FixtureGuardError("--port must be 0-65535.");
  const fixture = await startVoiceReviewFixture({
    home,
    environmentRef,
    port,
    queueRefreshMs: QUEUE_MAX_AGE_MS / 3,
  });
  process.stdout.write(`${fixtureExports(fixture).join("\n")}\n`);
  process.stderr.write(
    `Voice review fixture listening on ${fixture.url} (pid ${process.pid}); stop with SIGINT or SIGTERM to remove ${fixture.fixtureDir}.\n`,
  );
  const stop = () => void fixture.close().then(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
};

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Fixture failed to start"}\n`);
    process.exitCode = 1;
  });
}
