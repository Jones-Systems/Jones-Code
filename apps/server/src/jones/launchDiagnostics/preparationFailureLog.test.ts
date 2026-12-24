import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchError } from "../../orchestration-v2/ThreadLaunchService.ts";
import { CheckoutError } from "../ordinaryCheckout/CheckoutProtocol.ts";
import { logPreparationFailure, preparationFailureFields } from "./preparationFailureLog.ts";

const secret = "PRIVATE_token_/home/someone/repo";
const commandId = CommandId.make("command:launch:release");
const release = (cause: unknown) =>
  new ThreadLaunchError({
    operation: "release-run",
    commandId,
    projectId: ProjectId.make("project"),
    cause: new Orchestrator.OrchestratorDispatchError({
      commandId,
      commandType: "prepared-run.release",
      cause,
    }),
  });

it.each([
  ["The prepared checkout changed before release.", "prepared_checkout_changed"],
  ["Run run:1 is not awaiting workspace preparation.", "run_not_preparing"],
  ["Thread thread:1 is archived.", "thread_deleted_or_archived"],
  ["Legacy release has no current authenticated preparation binding.", "saved_launch_mismatch"],
  [new CheckoutError({ reason: "stale", cause: new Error(secret) }), "checkout_stale"],
  [Object.assign(new Error(secret), { errcode: 5 }), "sqlite_5"],
  [Object.assign(new Error(secret), { code: "ENOSPC" }), "ENOSPC"],
  [`output: ${secret}`, "unrecognized_text"],
  [new Error(secret), "unclassified"],
  [
    new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
      commandId,
      commandType: "prepared-run.release",
      detail: "The prepared checkout changed before release.",
    }),
    "prepared_checkout_changed",
  ],
])("names the stage and cause code of %s without its text", (cause, causeCode) => {
  const fields = preparationFailureFields(release(cause));
  assert.equal(fields.stage, "release-run");
  assert.equal(fields.causeCode, causeCode);
  assert.deepEqual(fields.errorTypes.slice(0, 2), [
    "ThreadLaunchError",
    "OrchestratorDispatchError",
  ]);
  assert.notInclude(JSON.stringify(fields), "PRIVATE");
});

it("stops on a cause cycle", () => {
  const cycle: { _tag: string; cause?: unknown } = { _tag: "Loop" };
  cycle.cause = cycle;
  assert.deepEqual(preparationFailureFields(cycle).errorTypes, ["Loop"]);
});

it.effect("does not log a launch that someone stopped", () => {
  const logs: Array<unknown> = [];
  return logPreparationFailure({
    commandId,
    threadId: "thread",
    runId: "run",
    cause: "Worktree setup cancelled.",
  }).pipe(
    Effect.andThen(Effect.sync(() => assert.lengthOf(logs, 0))),
    Effect.provide(
      Logger.layer([Logger.make<unknown, void>(({ message }) => void logs.push(message))], {
        mergeWithExisting: false,
      }),
    ),
  );
});
