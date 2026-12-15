// oxlint-disable effecttsgo/node-builtin-import -- Dev-only command line entry point: argument parsing, signals, stdout and the owned fixture.env file belong to the process.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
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

/**
 * Every voice-review and work-queue variable the server reads. fixture.env
 * unsets them all first, so a live value the fixture does not replace, such as
 * T3CODE_VOICE_REVIEW_NATIVE_BINDING, cannot reach the dev server.
 */
export const KNOWN_FIXTURE_VARIABLES = [
  "T3CODE_VOICE_REVIEW_BROKER_URL",
  "T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE",
  "T3CODE_VOICE_REVIEW_SOURCE_ID",
  "T3CODE_VOICE_REVIEW_NATIVE_BINDING",
  "T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS",
  "T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES",
  "T3CODE_WORK_QUEUE_METADATA_PATH",
  "T3CODE_WORK_QUEUE_METADATA_QUEUE_ID",
  "T3CODE_WORK_QUEUE_METADATA_HOST_ID",
  "T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF",
  "T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID",
  "T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS",
] as const;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The nine exports that point a dev server at the fixture. */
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

/** fixture.env: unset every known name, then export the fixture's values and its home. */
export const fixtureEnvFile = (fixture: VoiceReviewFixture, home: string): string =>
  [
    ...KNOWN_FIXTURE_VARIABLES.map((name) => `unset ${name}`),
    ...fixtureExports(fixture),
    `export T3CODE_HOME=${shellQuote(home)}`,
    "",
  ].join("\n");

/** The subset of `process` the cleanup hooks use, so tests can drive it. */
export interface CleanupProcess {
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code?: number): void;
}

/**
 * Removes `<home>/fixture` on SIGINT, SIGTERM and SIGHUP through the fixture's
 * own close, and synchronously on `exit` and `uncaughtException`, so a closed
 * terminal or a crash after startup does not leave the token behind.
 */
export const installFixtureCleanup = (
  fixture: VoiceReviewFixture,
  proc: CleanupProcess = process,
  report: (message: string) => void = (message) => void process.stderr.write(message),
) => {
  const removeNow = () => NodeFS.rmSync(fixture.fixtureDir, { recursive: true, force: true });
  const stop = () =>
    void fixture.close().then(
      () => proc.exit(0),
      () => {
        removeNow();
        proc.exit(1);
      },
    );
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) proc.once(signal, stop);
  proc.once("exit", removeNow);
  proc.once("uncaughtException", (error: unknown) => {
    removeNow();
    report(`${error instanceof Error ? error.message : "Fixture failed"}\n`);
    proc.exit(1);
  });
};

const main = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      home: { type: "string" },
      "environment-ref": { type: "string" },
      port: { type: "string" },
      realtime: { type: "boolean" },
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
    realtime: values.realtime === true,
  });
  installFixtureCleanup(fixture);
  const envFile = NodePath.join(fixture.fixtureDir, "fixture.env");
  const contents = fixtureEnvFile(fixture, home);
  try {
    NodeFS.writeFileSync(envFile, contents, { mode: 0o600, flag: "wx" });
  } catch (error) {
    await fixture.close();
    throw error;
  }
  process.stdout.write(contents);
  process.stderr.write(
    `Voice review fixture listening on ${fixture.url} (pid ${process.pid}); wrote ${envFile}. Stop with SIGINT, SIGTERM or SIGHUP to remove ${fixture.fixtureDir}.\n`,
  );
};

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Fixture failed to start"}\n`);
    process.exitCode = 1;
  });
}
