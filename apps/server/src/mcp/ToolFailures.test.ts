import { expect, it } from "@effect/vitest";
import { PreviewActionRefusal } from "@t3tools/contracts/jones/previewActions";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

import {
  PreviewAutomationControlReason,
  PreviewAutomationError,
} from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import { previewFailureCode } from "../jones/previewHealth/toolFailure.ts";
import * as ToolFailures from "./ToolFailures.ts";

it("reads a failure's closed code and never a value it carries", () => {
  expect(
    ToolFailures.declaredFailureCode(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No." }),
    ),
  ).toBe("thread_not_found");
  // Only the orchestrator's `code` is a closed list; another error's may be a value.
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestUnavailableError",
      code: "/home/ana/app",
    }),
  ).toBe("PullRequestUnavailableError");
  // An error whose tag covers several causes declares the finer code itself.
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestForgeError",
      [ToolFailures.FailureCode]: "PullRequestForgeRateLimited",
    }),
  ).toBe("PullRequestForgeRateLimited");
  expect(
    ToolFailures.declaredFailureCode(new Error("/home/ana/app is not a repository")),
  ).toBeUndefined();
});

const decodeFailure = Schema.decodeUnknownSync(PreviewAutomationError);
const failure = (tag: string, fields: Record<string, unknown> = {}) =>
  decodeFailure({
    _tag: `PreviewAutomation${tag}Error`,
    threadId: "thread",
    environmentId: "environment",
    capability: "preview",
    providerInstanceId: "codex",
    providerSessionId: "session",
    operation: "click",
    clientId: "client",
    connectionId: "connection",
    requestId: "request",
    timeoutMs: 500,
    remoteTag: "remote",
    remoteMessageLength: 1,
    cause: "private diagnostic",
    ...fields,
  });

it.each([
  ["Unavailable", "capabilityDenied"],
  ["NoAvailableHost", "noAvailableHost"],
  ["UnsupportedClient", "unsupportedClient"],
  ["TabNotFound", "tabNotFound"],
  ["Timeout", "timeout"],
  ["ControlInterrupted", "interrupted"],
  ["Execution", "executionError"],
  ["InvalidSelector", "invalidSelector"],
  ["TargetNotEditable", "targetNotEditable"],
  ["ResultTooLarge", "resultTooLarge"],
  ["ClientDisconnected", "clientDisconnected"],
  ["RequestQueueClosed", "requestQueueClosed"],
  ["RemoteUnavailable", "remoteUnavailable"],
  ["MalformedResponse", "malformedResponse"],
  ["RecordingTransfer", "recordingTransfer"],
  ["RecordingDesktopUpdateRequired", "recordingDesktopUpdateRequired"],
  ["RecordingTooLarge", "recordingTooLarge"],
  ["RecordingDeadlineExpired", "recordingDeadlineExpired"],
] as const)("exposes a stable code for %s", (tag, code) => {
  expect(previewFailureCode(failure(tag))).toBe(code);
});

it.each(PreviewAutomationControlReason.literals)("preserves the control reason %s", (reason) => {
  expect(previewFailureCode(failure("ControlInterrupted", { reason }))).toBe(reason);
});

it("distinguishes stale refs and never uses diagnostics or unknown tags as codes", () => {
  expect(previewFailureCode(failure("InvalidSelector", { staleRef: true }))).toBe("staleRef");
  expect(previewFailureCode(failure("Timeout", { reason: "private diagnostic" }))).toBe("timeout");
  expect(previewFailureCode(failure("Execution", { reason: "humanControl" }))).toBe(
    "executionError",
  );
  expect(previewFailureCode({ _tag: "private diagnostic", reason: "private diagnostic" })).toBe(
    "unknown",
  );
});

it.each(["action_id_conflict", "action_receipts_full", "action_tab_unavailable"] as const)(
  "keeps the receipt refusal code %s",
  (code) =>
    expect(previewFailureCode(new PreviewActionRefusal({ code, message: "refused" }))).toBe(code),
);
