import type { SuperwhisperLossReport } from "@t3tools/contracts/jones/errorDesk";
import {
  isSuperwhisperFailureCode,
  superwhisperLossVerdict,
} from "@t3tools/contracts/jones/superwhisper";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { isDeskThread } from "./provenance.ts";
import type { ErrorDeskStore } from "./store.ts";

/** Longer than a desktop keeps a loss, so only a wrong clock is cut off. */
const MAX_AGE = Duration.days(30);
const PHASES: ReadonlySet<string> = new Set([
  "setup",
  "waiting",
  "recording",
  "transcribing",
  "delivering",
]);

type Loss = SuperwhisperLossReport["losses"][number];

/**
 * Records captures that a desktop lost for this server's threads. The desktop has judged them, but
 * only this server knows whether a thread was removed and whether the words arrived after all.
 */
export const makeSuperwhisperCollector = (
  sql: SqlClient.SqlClient,
  store: ErrorDeskStore,
  installed: {
    readonly environmentId: string;
    readonly installedVersion: string;
    readonly installedSha: string | null;
  },
) => {
  const judge = ({ failureCode, hadAudio }: Loss) => {
    if (isSuperwhisperFailureCode(failureCode)) {
      const verdict = superwhisperLossVerdict(failureCode, hadAudio);
      return verdict === null ? null : { code: failureCode, verdict };
    }
    // A newer desktop's code. Its text is not stored, because this server cannot vouch for it.
    return hadAudio ? { code: "unlisted", verdict: "unknown" as const } : null;
  };

  const isRemoved = Effect.fnUntraced(function* (threadId: string) {
    const [thread] = yield* sql<{ readonly removed: number }>`
      SELECT archived_at IS NOT NULL OR deleted_at IS NOT NULL AS removed
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
    return thread === undefined || thread.removed === 1;
  });

  const hasArrived = Effect.fnUntraced(function* (deliveryId: string) {
    const rows = yield* sql`SELECT 1 FROM orchestration_v2_projection_messages
      WHERE message_id = ${`superwhisper:${deliveryId}`}`;
    return rows.length > 0;
  });

  return Effect.fn("ErrorDesk.recordSuperwhisperLosses")(function* (
    report: SuperwhisperLossReport,
  ) {
    const now = yield* DateTime.now;
    for (const loss of report.losses) {
      const judged = judge(loss);
      const { threadId, deliveryId, phase, appVersion } = loss;
      if (judged === null) continue;
      if (threadId !== null) {
        if ((yield* isRemoved(threadId)) || (yield* isDeskThread(sql, threadId))) continue;
      }
      if (deliveryId !== null && (yield* hasArrived(deliveryId))) continue;
      const ageMs = Math.min(loss.ageMs, Duration.toMillis(MAX_AGE));
      const isOwnBuild = appVersion === null || appVersion === installed.installedVersion;
      yield* store.record({
        environmentId: installed.environmentId,
        installedVersion: appVersion ?? installed.installedVersion,
        installedSha: isOwnBuild ? installed.installedSha : null,
        source: "superwhisper",
        subsystem: "capture",
        stage: PHASES.has(phase) ? phase : "unlisted",
        code: judged.code,
        driverOrPlatform: "macos",
        verdict: judged.verdict,
        operationId: loss.captureId,
        deliveryCertainty:
          judged.code === "delivery_unacknowledged" ? "uncertain" : "confirmed_unsent",
        threadId,
        runId: null,
        summary: null,
        occurredAt: DateTime.formatIso(DateTime.subtract(now, { milliseconds: ageMs })),
      });
    }
  });
};
