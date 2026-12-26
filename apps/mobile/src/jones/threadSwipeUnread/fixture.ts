import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";

import { makeRawThreadShell } from "../../test-fixtures";

export const completedAt = "2026-12-06T18:00:00.000Z";
export const readThread: EnvironmentThreadShell = {
  ...presentThreadShell(EnvironmentId.make("environment-test"), makeRawThreadShell()),
  lastVisitedAt: completedAt,
  latestRun: {
    runId: RunId.make("completed-run"),
    status: "completed",
    requestedAt: completedAt,
    startedAt: completedAt,
    completedAt,
    assistantMessageId: null,
  },
};
