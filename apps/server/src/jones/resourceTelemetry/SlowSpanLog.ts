import {
  makeTraceSink,
  type TraceRecord,
  type TraceSink,
  type TraceSinkOptions,
} from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";

/** Spans at least this slow also go to the slow-span log. */
export const SLOW_SPAN_MIN_DURATION_MS = 1_000;
export const SLOW_SPAN_LOG_FILE_NAME = "slow-spans.ndjson";
export const SLOW_SPAN_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const SLOW_SPAN_LOG_MAX_FILES = 3;

/** The slow-span log sits beside the server trace file. */
export const slowSpanLogPath = (serverTracePath: string): string =>
  serverTracePath.slice(
    0,
    Math.max(serverTracePath.lastIndexOf("/"), serverTracePath.lastIndexOf("\\")) + 1,
  ) + SLOW_SPAN_LOG_FILE_NAME;

export const isSlowOrFailedSpan = (record: TraceRecord): boolean => {
  if (record.durationMs >= SLOW_SPAN_MIN_DURATION_MS) return true;
  if (record.type === "effect-span") return record.exit._tag === "Failure";
  const code = record.status?.code;
  return code === "STATUS_CODE_ERROR" || code === "2";
};

/**
 * The server trace rotates within minutes under load. This keeps slow and failed
 * spans in their own small rotating file, beside it, so stalls and slow starts can
 * still be attributed after the main trace has rotated. Records keep the trace format.
 */
export const withSlowSpanLog = Effect.fn("SlowSpanLog.withSlowSpanLog")(function* (
  main: TraceSink,
  options: Pick<TraceSinkOptions, "filePath" | "batchWindowMs">,
) {
  const slow = yield* makeTraceSink({
    filePath: options.filePath,
    maxBytes: SLOW_SPAN_LOG_MAX_BYTES,
    maxFiles: SLOW_SPAN_LOG_MAX_FILES,
    batchWindowMs: options.batchWindowMs,
  });
  return {
    filePath: main.filePath,
    push: (record: TraceRecord) => {
      main.push(record);
      if (isSlowOrFailedSpan(record)) slow.push(record);
    },
    flush: Effect.andThen(main.flush, slow.flush),
    flushSync: () => {
      main.flushSync();
      slow.flushSync();
    },
    close: () => Effect.andThen(main.close(), slow.close()),
  } satisfies TraceSink;
});
