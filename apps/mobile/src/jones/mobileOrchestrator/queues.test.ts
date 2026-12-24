import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import {
  orchestratorOptionsKey,
  orchestratorRequest,
  readOrchestratorRequest,
  recoverOrchestratorDraft,
} from "./draft";
import {
  adjacentOrchestratorThread,
  nextFinishedExpiry,
  orchestratorQueues,
  orchestratorThreadRef,
} from "./queues";

const now = Date.parse("2026-11-27T19:00:00.000Z");
const at = (age: number) => DateTime.makeUnsafe(now - age);
const threeHours = 10_800_000;

function thread(
  id: string,
  age: number | null,
  changes: Partial<OrchestrationV2ThreadShell> = {},
  environment = "local",
) {
  return presentThreadShell(
    EnvironmentId.make(environment),
    makeRawThreadShell({
      id: ThreadId.make(id),
      updatedAt: at(0),
      latestRunId: RunId.make(`run-${id}`),
      ...(age === null ? {} : { latestRunCompletedAt: at(age) }),
      ...changes,
    }),
  );
}

describe("mobile Orchestrator queues", () => {
  it("orders by recorded completion and keeps a visited thread eligible until three hours", () => {
    const earlier = thread("earlier", 1_000, { lastVisitedAt: at(0) });
    const latest = thread("latest", 500);
    const legacy = thread("legacy-unknown-end", null);
    const oldest = thread("oldest", threeHours - 1_000);
    const expired = thread("expired", threeHours);
    const queued = thread("queued", 100);
    const ts = [earlier, expired, latest, legacy, oldest, queued];
    const queue = (time: number) => orchestratorQueues(ts, time, (row) => row === queued).done;
    expect(queue(now)).toEqual([latest, earlier, oldest]);
    expect(nextFinishedExpiry(ts, now)).toBe(now + 1_000);
    expect(queue(now + 1_000)).toEqual([latest, earlier]);
    expect(queue(now + threeHours - 1_000)).toEqual([latest]);
  });

  it("puts approvals, questions, and rolled-up child requests in Input first", () => {
    const pending = thread("pending", 200);
    const approval = { ...pending, hasPendingApprovals: true };
    const question = { ...thread("question", 300), hasPendingUserInput: true };
    const descendant = { ...thread("parent", 400), pendingSubagentRequest: "approval" as const };
    const working = thread("working", 100, { status: "running", activeRunId: RunId.make("next") });
    const settled = thread("settled", 100, { settledOverride: "settled", settledAt: at(0) });
    const previouslySettled = thread("previously-settled", 100, { settledAt: at(0) });
    const archived = thread("archived", 100, { archivedAt: at(0) });
    const result = orchestratorQueues(
      [working, descendant, archived, question, approval, settled, previouslySettled],
      now,
      () => false,
    );
    expect(result.input).toEqual([descendant, approval, question]);
    expect(result.done).toEqual([]);
  });

  it("keeps an active dispatcher question visible and sorts by when the question was asked", () => {
    const olderQuestion = thread("older-question", null, {
      updatedAt: at(0),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("older"),
        kind: "user_input",
        createdAt: at(3_000),
      },
    });
    const dispatcher = thread("dispatcher", null, {
      status: "waiting",
      activeRunId: RunId.make("dispatching"),
      updatedAt: at(1_000),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("routing-question"),
        kind: "user_input",
        createdAt: at(1_000),
      },
    });
    const result = orchestratorQueues([olderQuestion, dispatcher], now, () => false);
    expect(result.input).toEqual([dispatcher, olderQuestion]);
    expect(result.done).toEqual([]);
  });

  it("skips removed rows on swipe and keeps identical thread ids on different environments distinct", () => {
    const a = orchestratorThreadRef(thread("same", 0));
    const b = orchestratorThreadRef(thread("same", 1, {}, "remote"));
    const c = orchestratorThreadRef(thread("third", 2));
    const d = orchestratorThreadRef(thread("fourth", 3));
    const entry = [a, b, c, d];
    expect(adjacentOrchestratorThread(b, entry, entry, 1)).toEqual(c);
    expect(adjacentOrchestratorThread(b, [a, d], entry, 1)).toEqual(d);
    expect(adjacentOrchestratorThread(b, [a, d], entry, -1)).toEqual(a);
    expect(adjacentOrchestratorThread(d, [a, d], entry, 1)).toBeUndefined();
    expect(orchestratorOptionsKey(a)).not.toBe(orchestratorOptionsKey(b));
  });

  it("includes routing instructions and preserves dictated punctuation and line breaks", () => {
    const text = "Check the open request.\nThen let me know where it went.";
    const request = orchestratorRequest(text, "command-routing-1");
    expect(request).toContain("t3_thread_send with their existing settings");
    expect(request).toContain("t3_thread_launch with Gemini Mode");
    expect(request).toContain(
      "Hold dispatch and report any unresolved route or unavailable Gemini model",
    );
    expect(request.match(/^- \*\*.+?:\*\*/gm)).toEqual([
      "- **Destination:**",
      "- **What was sent:**",
      "- **Dispatch receipt:**",
      "- **Client request ID:**",
    ]);
    expect(request).toContain(
      "Actual delivery, status, and run ID when returned. Say if held or unknown.",
    );
    expect(readOrchestratorRequest(request)).toEqual({ id: "command-routing-1", text });
    expect(recoverOrchestratorDraft(request)).toBe(text);
    expect(recoverOrchestratorDraft(text)).toBe(text);
  });

  it("keeps recovering requests stored by the original mobile composer", () => {
    const oldRequest = [
      "Handle the following owner request as the Jones Code Orchestrator. ",
      "Jones mobile routing request v1: old-command",
      "Use the Jones Code thread and Workstream tools to resolve the destination from current evidence.",
      "",
      "First paragraph.\n\nSecond paragraph.",
    ].join("\n");
    expect(readOrchestratorRequest(oldRequest)).toEqual({
      id: "old-command",
      text: "First paragraph.\n\nSecond paragraph.",
    });
    expect(recoverOrchestratorDraft(oldRequest)).toBe("First paragraph.\n\nSecond paragraph.");
  });
});
