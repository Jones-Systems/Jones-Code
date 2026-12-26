import {
  makeTraceSink,
  type TraceRecord,
  type TraceSink,
  type TraceSinkOptions,
} from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";

/** Spans at least this slow also go to the slow-span log. */
const SLOW_SPAN_MIN_DURATION_MS = 1_000;
const SLOW_SPAN_LOG_FILE_NAME = "slow-spans.ndjson";
const SLOW_SPAN_LOG_MAX_BYTES = 2 * 1024 * 1024;
const SLOW_SPAN_LOG_MAX_FILES = 3;
const FAILED_SPAN_LOG_FILE_NAME = "failed-spans.ndjson";
/** The live file plus four backups hold 20 MB. */
const FAILED_SPAN_LOG_MAX_BYTES = 4_000_000;
const FAILED_SPAN_LOG_MAX_FILES = 4;

const besideServerTrace = (serverTracePath: string, fileName: string): string =>
  serverTracePath.slice(
    0,
    Math.max(serverTracePath.lastIndexOf("/"), serverTracePath.lastIndexOf("\\")) + 1,
  ) + fileName;

/** The slow-span log sits beside the server trace file. */
export const slowSpanLogPath = (serverTracePath: string): string =>
  besideServerTrace(serverTracePath, SLOW_SPAN_LOG_FILE_NAME);

/** The failed-span log and its backups, for the trace diagnostics reader. */
export const failedSpanLog = (serverTracePath: string) => ({
  filePath: besideServerTrace(serverTracePath, FAILED_SPAN_LOG_FILE_NAME),
  maxFiles: FAILED_SPAN_LOG_MAX_FILES,
});

const isFailedSpan = (record: TraceRecord): boolean => {
  if (record.type === "effect-span") return record.exit._tag === "Failure";
  const code = record.status?.code;
  return code === "STATUS_CODE_ERROR" || code === "2";
};

/**
 * The server trace rotates within minutes under load, so slow and failed spans also go to a
 * rotating file each. Slow successes would rotate failures out of a shared file.
 */
export const withSlowSpanLog = Effect.fn("SlowSpanLog.withSlowSpanLog")(function* (
  main: TraceSink,
  options: Pick<TraceSinkOptions, "batchWindowMs">,
) {
  const slow = yield* makeTraceSink({
    filePath: slowSpanLogPath(main.filePath),
    maxBytes: SLOW_SPAN_LOG_MAX_BYTES,
    maxFiles: SLOW_SPAN_LOG_MAX_FILES,
    batchWindowMs: options.batchWindowMs,
  });
  const failed = yield* makeTraceSink({
    ...failedSpanLog(main.filePath),
    maxBytes: FAILED_SPAN_LOG_MAX_BYTES,
    batchWindowMs: options.batchWindowMs,
  });
  return {
    filePath: main.filePath,
    push: (record: TraceRecord) => {
      main.push(record);
      if (record.durationMs >= SLOW_SPAN_MIN_DURATION_MS) slow.push(record);
      if (isFailedSpan(record)) failed.push(record);
    },
    flush: Effect.all([main.flush, slow.flush, failed.flush], { discard: true }),
    flushSync: () => {
      main.flushSync();
      slow.flushSync();
      failed.flushSync();
    },
    close: () => Effect.all([main.close(), slow.close(), failed.close()], { discard: true }),
  } satisfies TraceSink;
});
