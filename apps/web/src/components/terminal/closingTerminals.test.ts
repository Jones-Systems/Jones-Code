import {
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
} from "@t3tools/client-runtime/state/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import { expect, it } from "vite-plus/test";

import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import {
  closingTerminalIds,
  holdTerminalIdWhileClosing,
  restoreUnclosedTerminal,
} from "./closingTerminals";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

it("keeps a closing terminal's ID out of reach until its last close settles", async () => {
  const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  const otherThread = { ...thread, threadId: ThreadId.make("other") };
  const first = deferred();
  const second = deferred();

  const firstClose = holdTerminalIdWhileClosing(thread, "term-1", () => first.promise);
  const secondClose = holdTerminalIdWhileClosing(thread, "term-1", () => second.promise);
  expect(closingTerminalIds(thread)).toEqual(["term-1"]);
  expect(closingTerminalIds(otherThread)).toEqual([]);

  first.reject(new Error("close failed"));
  await expect(firstClose).rejects.toThrow("close failed");
  expect(closingTerminalIds(thread)).toEqual(["term-1"]);

  second.resolve();
  await secondClose;
  expect(closingTerminalIds(thread)).toEqual([]);
});

it.each([
  { status: "running", shown: ["term-1", "term-2"] },
  { status: "exited", shown: ["term-1"] },
  { status: "removed", shown: ["term-1"] },
] as const)("shows a terminal that failed to close while $status: $shown", ({ status, shown }) => {
  const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(status) };
  const store = useTerminalUiStateStore.getState();
  store.newTerminal(thread, "term-1");
  store.newTerminal(thread, "term-2");
  store.reconcileTerminalIds(thread, ["term-1", "term-2"], "server-1");
  store.closeTerminal(thread, "term-2");

  const summary = (listed: TerminalSummary["status"]): TerminalSummary => ({
    threadId: thread.threadId,
    terminalId: "term-2",
    cwd: "/repo",
    worktreePath: null,
    status: listed,
    pid: null,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: false,
    label: "term-2",
    updatedAt: "2026-12-25T00:00:00.000Z",
  });
  const sessions =
    status === "removed"
      ? []
      : [
          {
            target: { ...thread, terminalId: "term-2" },
            state: combineTerminalSessionState(summary(status), EMPTY_TERMINAL_BUFFER_STATE),
          },
        ];
  restoreUnclosedTerminal(thread, "term-2", sessions);

  const layout = selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    thread,
  );
  expect(layout.terminalIds).toEqual(shown);
});
