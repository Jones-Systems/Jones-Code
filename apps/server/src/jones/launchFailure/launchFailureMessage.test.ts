import { assert, describe, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import * as SqlError from "effect/sql/SqlError";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { CheckoutError } from "../ordinaryCheckout/CheckoutProtocol.ts";
import { launchFailureMessage } from "./launchFailureMessage.ts";

const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const commandId = CommandId.make("command:launch:release");
const dispatch = (cause: unknown) =>
  new Orchestrator.OrchestratorDispatchError({
    commandId,
    commandType: "prepared-run.release",
    cause,
  });
const release = (cause: unknown) => launchFailureMessage({ stage: "release-run", cause });
const prefix = "Workspace preparation failed during release run: ";

describe("launchFailureMessage", () => {
  it.each([
    ["The prepared checkout changed before release.", "The folder or branch changed"],
    ["Run run:1 is not awaiting workspace preparation.", "no longer waiting to start"],
    ["Thread thread:1 is archived.", "deleted or archived"],
    [
      "Legacy release has no current authenticated preparation binding.",
      "saved launch details no longer match",
    ],
  ])("explains the release refusal %s", (cause, reason) => {
    const message = release(dispatch(cause));
    assert.isTrue(message.startsWith(prefix));
    assert.include(message, reason);
    assert.notInclude(message, "Failed to dispatch");
    const replayed = new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
      commandId,
      commandType: "prepared-run.release",
      detail: cause,
    });
    assert.equal(release(replayed), message);
  });

  it("explains a checkout refusal inside a dispatch failure", () => {
    assert.include(release(dispatch(new CheckoutError({ reason: "conflict" }))), "is using");
  });

  it("explains a database fault without its query", () => {
    const native = Object.assign(new Error(`SELECT '${secret}'`), { errcode: 5, errno: 5 });
    const sql = new SqlError.SqlError({ reason: SqlError.classifySqliteError(native) });
    const message = release(
      dispatch(
        new EventSink.EventSinkWriteError({
          eventCount: 1,
          cause: toPersistenceSqlError("release")(sql),
        }),
      ),
    );
    assert.include(message, "SQLITE_BUSY");
    assert.notInclude(message, secret);
  });

  it("names the error types of an unknown cause and keeps its text out", () => {
    for (const cause of [
      `command output: ${secret}`,
      new Error(secret),
      new Orchestrator.OrchestratorProjectionError({
        threadId: ThreadId.make("thread:1"),
        cause: new Error(secret),
      }),
      new CheckoutError({ reason: "unavailable", cause: secret }),
    ]) {
      const message = release(dispatch(cause));
      assert.include(message, "OrchestratorDispatchError");
      assert.include(message, "check the server logs");
      assert.notInclude(message, secret);
    }
    assert.include(
      release(dispatch(new EventSink.EventSinkWriteError({ eventCount: 1 }))),
      "OrchestratorDispatchError > EventSinkWriteError",
    );
  });

  it("keeps a specific outer reason but redacts credentials in it", () => {
    const message = launchFailureMessage({
      stage: "provision-worktree",
      cause: new GitCommandError({
        operation: "createWorktree",
        cwd: "/repo",
        command: "git worktree add",
        detail: `Branch exists at https://user:${secret}@example.com/repo token=${secret} ${secret}`,
      }),
    });
    assert.include(message, "during provision worktree: ");
    assert.include(message, "Branch exists");
    assert.notInclude(message, secret);
    assert.equal(
      launchFailureMessage({ cause: "Worktree setup cancelled." }),
      "Workspace preparation failed: Worktree setup cancelled.",
    );
  });

  it("stops on a cause cycle", () => {
    const cycle: { _tag: string; cause?: unknown } = { _tag: "OrchestratorDispatchError" };
    cycle.cause = cycle;
    assert.include(release(cycle), "(OrchestratorDispatchError)");
  });
});
