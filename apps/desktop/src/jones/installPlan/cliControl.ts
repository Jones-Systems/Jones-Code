import {
  JONES_INSTALL_PLAN_CLI_RESPONSE_BYTES,
  confirmsInstallPlanCancellation,
  findInstallPlanResultPlan,
  type JonesInstallPlanCliRequest,
  type JonesInstallPlanCliResponse,
  type JonesInstallPlanResult,
} from "@t3tools/contracts/jones/installPlan";
import * as Effect from "effect/Effect";

import type { DesktopUpdates } from "../../updates/DesktopUpdatesService.ts";

type Updater = DesktopUpdates["Service"]["installPlan"];

export function installPlanCliFailure(
  request: JonesInstallPlanCliRequest,
  code: Extract<JonesInstallPlanCliResponse, { ok: false }>["code"],
  message: string,
): JonesInstallPlanCliResponse {
  return { version: 1, requestId: request.requestId, ok: false, code, message };
}

function boundedReply(
  request: JonesInstallPlanCliRequest,
  result: JonesInstallPlanResult,
): JonesInstallPlanCliResponse {
  const { historyPlan, ...rest } = result;
  const response = {
    version: 1,
    requestId: request.requestId,
    ok: true,
    result:
      historyPlan === undefined || historyPlan.planId === result.state.last?.planId ? rest : result,
  } as const;
  const fits = (value: JonesInstallPlanCliResponse) =>
    Buffer.byteLength(JSON.stringify(value)) + 1 <= JONES_INSTALL_PLAN_CLI_RESPONSE_BYTES;
  if (fits(response)) return response;

  const planId = "planId" in request.action ? request.action.planId : undefined;
  const detail = planId === undefined ? undefined : findInstallPlanResultPlan(result, planId);
  if (detail !== undefined) {
    const { schema, laptop, documentRevision, readOnly } = result.state;
    const projected = {
      ...response,
      projection: "plan-detail",
      result: {
        state: {
          schema,
          laptop,
          current: null,
          last: null,
          view: { complete: false },
          ...(documentRevision === undefined ? {} : { documentRevision }),
          ...(readOnly === undefined ? {} : { readOnly }),
        },
        historyPlan: detail,
        ...(result.refused === undefined ? {} : { refused: result.refused }),
      },
    } as const;
    if (fits(projected)) return projected;
  }
  return installPlanCliFailure(
    request,
    "unavailable",
    planId === undefined
      ? "The plan snapshot exceeds the CLI response bound. Read one exact plan ID."
      : "The exact plan exceeds the CLI response bound. Read it in Install status.",
  );
}

export const dispatchInstallPlanCli = Effect.fn("DesktopUpdates.dispatchInstallPlanCli")(function* (
  request: JonesInstallPlanCliRequest,
  installPlan: Updater,
  inspectInstallPlan?: DesktopUpdates["Service"]["inspectInstallPlan"],
) {
  const { action } = request;
  if (action.type === "inspect-status") {
    if (inspectInstallPlan === undefined)
      return installPlanCliFailure(
        request,
        "unsupported",
        "Desktop plan diagnostics are unavailable.",
      );
    const result = yield* inspectInstallPlan(action.planId);
    return result === null
      ? installPlanCliFailure(request, "unavailable", "The Desktop plan journal is unavailable.")
      : boundedReply(request, result);
  }
  if (!installPlan) {
    return installPlanCliFailure(
      request,
      "unsupported",
      "This desktop does not support native Jones Code install plans.",
    );
  }
  const read = yield* installPlan({ type: "read" });
  const readExact = (result: JonesInstallPlanResult, planId: string) =>
    findInstallPlanResultPlan(result, planId) !== undefined ||
    result.state.view.recoveryHistory !== 1
      ? Effect.succeed(result)
      : installPlan({ type: "read-history", planId });
  if (action.type === "read") {
    const result = action.planId === undefined ? read : yield* readExact(read, action.planId);
    return boundedReply(request, result);
  }
  if (action.type === "set-migration-limit") {
    if (read.state.view.migrationLimit !== 1)
      return installPlanCliFailure(
        request,
        "unsupported",
        "This desktop cannot configure a Laptop startup limit.",
      );
    if (read.state.laptop.environmentId !== action.environmentId)
      return installPlanCliFailure(
        request,
        "environment-mismatch",
        "The running desktop does not match the selected Laptop.",
      );
    return boundedReply(request, yield* installPlan(action));
  }
  const environmentMatches = (result: JonesInstallPlanResult) => {
    const plan = findInstallPlanResultPlan(result, action.planId);
    return (
      result.state.laptop.environmentId === action.environmentId &&
      (plan === undefined || plan.laptop.environmentId === action.environmentId)
    );
  };
  const mismatch = () =>
    installPlanCliFailure(
      request,
      "environment-mismatch",
      "The running desktop does not match the requested environment ID.",
    );
  if (!environmentMatches(read)) return mismatch();
  const closedReply = (result: JonesInstallPlanResult) => {
    const plan = findInstallPlanResultPlan(result, action.planId);
    if (plan?.cancelled !== true) return undefined;
    if (confirmsInstallPlanCancellation(result, action)) {
      const { refused: _priorRefusal, ...confirmed } = result;
      return boundedReply(request, confirmed);
    }
    return boundedReply(request, {
      ...result,
      refused: {
        code: "stale-revision",
        message:
          result.state.readOnly?.message ??
          (plan.cancelledFromRevision === undefined
            ? "This plan is closed, but the desktop has no record of which revision cancelled it."
            : "That revision did not cancel this plan."),
      },
    });
  };
  const exact = yield* readExact(read, action.planId);
  if (!environmentMatches(exact)) return mismatch();
  const closed = closedReply(exact);
  if (closed !== undefined) return closed;

  const result = yield* installPlan({
    type: "cancel-plan",
    planId: action.planId,
    expectedRevision: action.expectedRevision,
    environmentId: action.environmentId,
  });
  if (!environmentMatches(result)) return mismatch();
  if (result.refused?.code === "plan-mismatch") {
    // Another window can close and move the exact plan after the first read.
    const replay = yield* readExact(result, action.planId);
    if (!environmentMatches(replay)) return mismatch();
    const closedAfterRead = closedReply(replay);
    if (closedAfterRead !== undefined) return closedAfterRead;
  }
  return boundedReply(request, result);
});
