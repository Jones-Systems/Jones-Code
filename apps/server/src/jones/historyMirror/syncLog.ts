// oxlint-disable effecttsgo/node-builtin-import -- Path of the log beside the server's own logs.
import * as NodePath from "node:path";
import { RotatingFileSink } from "@t3tools/shared/logging";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const HISTORY_MIRROR_SYNC_LOG = "history-mirror-syncs.ndjson";
const MAX_BYTES = 1024 * 1024;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// A server can be a mirror and a source at once. Both write here through one sink, because the
// sink counts the file's size itself.
const sinks = new Map<string, RotatingFileSink>();

/**
 * Appends one line about a sync, next to `event-loop-stalls.ndjson`. Bounded by one rotated
 * backup. Callers pass counts, times and environment ids only: never titles, text or tokens.
 */
export const recordSyncLine = (serverTracePath: string, line: Record<string, unknown>) =>
  DateTime.now.pipe(
    Effect.flatMap((now) =>
      Effect.try({
        try: () => {
          const filePath = NodePath.join(
            NodePath.dirname(serverTracePath),
            HISTORY_MIRROR_SYNC_LOG,
          );
          let sink = sinks.get(filePath);
          if (sink === undefined) {
            sink = new RotatingFileSink({
              filePath,
              maxBytes: MAX_BYTES,
              maxFiles: 1,
              throwOnError: true,
            });
            sinks.set(filePath, sink);
          }
          sink.write(`${encodeJson({ time: DateTime.formatIso(now), ...line })}\n`);
        },
        catch: () => "unwritable" as const,
      }),
    ),
    Effect.catch(() => Effect.logWarning("history mirror sync log write failed")),
  );
