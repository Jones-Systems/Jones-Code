import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type { Tool } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  IngressProvenanceError,
  IngressProvenanceService,
  type PropagateLineageInput,
  type ResolvedRunLineage,
} from "./IngressProvenanceService.ts";
import { LINEAGE_PROPAGATING_TOOLS, wrap } from "./mcp.ts";

const callerThread = ThreadId.make("caller-thread");
const callerRun = RunId.make("caller-run");
const targetThread = ThreadId.make("target-thread");
const targetRun = RunId.make("target-run");

const lineage = (channel: ResolvedRunLineage["channel"]): ResolvedRunLineage => ({
  rootIngressId: "cmd-1",
  channel,
  trustTier: channel === "voice_wake" ? "ambient_voice" : "autonomous",
  originLabel: channel,
  provenance: undefined,
  viaTool: null,
});

interface Calls {
  readonly propagated: Array<PropagateLineageInput>;
  readonly seeded: Array<string>;
}

const harness = (options: {
  readonly callerLineage?: ResolvedRunLineage | undefined;
  readonly requestLineage?: ResolvedRunLineage | undefined;
  readonly failPropagate?: boolean;
}) => {
  const calls: Calls = { propagated: [], seeded: [] };
  const service = IngressProvenanceService.of({
    recordQueueIngress: () => Effect.die("unused"),
    lineageForRun: () => Effect.die("unused"),
    currentRun: (threadId) =>
      Effect.succeed(
        threadId === callerThread
          ? { runId: callerRun, lineage: options.callerLineage }
          : threadId === targetThread
            ? { runId: targetRun, lineage: undefined }
            : undefined,
      ),
    lineageForRequest: () => Effect.succeed(options.requestLineage),
    propagate: (input) =>
      options.failPropagate === true
        ? Effect.fail(new IngressProvenanceError({ code: "storage_unavailable" }))
        : Effect.sync(() => void calls.propagated.push(input)),
    seedScheduledTask: (input) => Effect.sync(() => void calls.seeded.push(input.scheduledTaskId)),
  });
  return { calls, layer: Layer.succeed(IngressProvenanceService, service) };
};

const tool = (name: string) => ({ name }) as unknown as Tool.Any;

const invoke = (
  name: string,
  options: Parameters<typeof harness>[0],
  params: object,
  result: unknown,
) =>
  Effect.gen(function* () {
    const { calls, layer } = harness(options);
    const handled = yield* Ref.make<ReadonlyArray<object>>([]);
    const handler = (input: object) =>
      Ref.update(handled, (all) => [...all, input]).pipe(Effect.as(result));
    const wrapped = yield* wrap(tool(name), handler).pipe(Effect.provide(layer));
    const exit = yield* Effect.exit(
      wrapped(params).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          thread: { threadId: callerThread },
        } as never),
      ),
    );
    return { calls, exit, handled: yield* Ref.get(handled) };
  });

const failureCode = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return undefined;
  const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
  return reason?._tag === "Fail" ? (reason.error as { code?: string }).code : undefined;
};

describe("IngressProvenanceMcp.wrap", () => {
  it("covers exactly the tools that start, steer or schedule work", () => {
    assert.deepStrictEqual([...LINEAGE_PROPAGATING_TOOLS].toSorted(), [
      "delegate_task",
      "schedule_task",
      "t3_thread_launch",
      "t3_thread_send",
    ]);
  });

  it.effect("leaves other tools, and every tool without the service, untouched", () =>
    Effect.gen(function* () {
      const handler = (_: object) => Effect.succeed("ok");
      const { layer } = harness({});
      const other = yield* wrap(tool("t3_thread_read"), handler).pipe(Effect.provide(layer));
      assert.strictEqual(other, handler);
      const without = yield* wrap(tool("t3_thread_send"), handler);
      assert.strictEqual(without, handler);
    }),
  );

  it.effect("hands a voice run's lineage to the run a message reached", () =>
    Effect.gen(function* () {
      const { calls, exit } = yield* invoke(
        "t3_thread_send",
        { callerLineage: lineage("voice_wake") },
        { threadId: targetThread, text: "do it" },
        { threadId: targetThread, messageId: "m", runId: targetRun },
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.lengthOf(calls.propagated, 1);
      assert.deepStrictEqual(
        { ...calls.propagated[0], from: undefined },
        {
          fromRunId: callerRun,
          from: undefined,
          toThreadId: targetThread,
          toRunId: targetRun,
          viaTool: "t3_thread_send",
        },
      );
      assert.strictEqual(calls.propagated[0]?.from.channel, "voice_wake");
    }),
  );

  it.effect("follows a delegated child and falls back to the target thread's current run", () =>
    Effect.gen(function* () {
      const delegated = yield* invoke(
        "delegate_task",
        { callerLineage: lineage("voice_wake") },
        { task: "x" },
        { taskId: "t", childThreadId: targetThread, childRunId: targetRun },
      );
      assert.strictEqual(delegated.calls.propagated[0]?.toRunId, targetRun);
      const launched = yield* invoke(
        "t3_thread_launch",
        { callerLineage: lineage("voice_wake") },
        { message: "x" },
        { threadId: targetThread },
      );
      assert.strictEqual(launched.calls.propagated[0]?.toRunId, targetRun);
      assert.strictEqual(launched.calls.propagated[0]?.viaTool, "t3_thread_launch");
    }),
  );

  it.effect("propagates nothing when the calling run started clean", () =>
    Effect.gen(function* () {
      const { calls, exit } = yield* invoke(
        "t3_thread_send",
        { callerLineage: undefined },
        { threadId: targetThread },
        { threadId: targetThread, runId: targetRun },
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.lengthOf(calls.propagated, 0);
    }),
  );

  it.effect("seeds a scheduled task so its later runs start tainted", () =>
    Effect.gen(function* () {
      const { calls } = yield* invoke(
        "schedule_task",
        { callerLineage: lineage("voice_wake") },
        { prompt: "x" },
        { scheduledTaskId: "task-9" },
      );
      assert.deepStrictEqual(calls.seeded, ["task-9"]);
      assert.lengthOf(calls.propagated, 0);
    }),
  );

  it.effect("fails the call rather than hide a lineage that could not be written", () =>
    Effect.gen(function* () {
      const { exit } = yield* invoke(
        "t3_thread_send",
        { callerLineage: lineage("voice_wake"), failPropagate: true },
        { threadId: targetThread },
        { threadId: targetThread, runId: targetRun },
      );
      assert.strictEqual(failureCode(exit), "orchestration_error");
    }),
  );
});

describe("IngressProvenanceMcp.wrap t3_pending_request", () => {
  const respond = {
    action: "respond",
    requestId: "request-1",
    threadId: targetThread,
    decision: "accept",
  };

  it.effect("refuses an answer from a voice-originated run before it reaches the handler", () =>
    Effect.gen(function* () {
      const { exit, handled } = yield* invoke(
        "t3_pending_request",
        { callerLineage: lineage("voice_wake") },
        respond,
        { ok: true },
      );
      assert.strictEqual(failureCode(exit), "capability_denied");
      assert.lengthOf(handled, 0);
    }),
  );

  it.effect("refuses an answer to a request a voice-originated run raised", () =>
    Effect.gen(function* () {
      const { exit, handled } = yield* invoke(
        "t3_pending_request",
        { callerLineage: undefined, requestLineage: lineage("voice_ptt") },
        respond,
        { ok: true },
      );
      assert.strictEqual(failureCode(exit), "capability_denied");
      assert.lengthOf(handled, 0);
    }),
  );

  it.effect(
    "passes an answer between runs that did not come from voice, and every other action",
    () =>
      Effect.gen(function* () {
        const typed = yield* invoke("t3_pending_request", { callerLineage: undefined }, respond, {
          ok: true,
        });
        assert.isTrue(Exit.isSuccess(typed.exit));
        assert.lengthOf(typed.handled, 1);
        const scheduled = yield* invoke(
          "t3_pending_request",
          { callerLineage: lineage("scheduled"), requestLineage: lineage("mcp_agent") },
          respond,
          { ok: true },
        );
        assert.isTrue(Exit.isSuccess(scheduled.exit));
        const listing = yield* invoke(
          "t3_pending_request",
          { callerLineage: lineage("voice_wake") },
          { action: "list" },
          { requests: [] },
        );
        assert.isTrue(Exit.isSuccess(listing.exit));
        assert.lengthOf(listing.handled, 1);
      }),
  );
});

describe("External MCP lineage", () => {
  const external = {
    ...lineage("unattested"),
    trustTier: "unattested",
    externalRequestId: "external-request-1",
  } as const;

  it.effect("refuses programmatic answers when either run is external", () =>
    Effect.gen(function* () {
      for (const lineage of [{ callerLineage: external }, { requestLineage: external }]) {
        const answered = yield* invoke(
          "t3_pending_request",
          lineage,
          {
            action: "respond",
            threadId: targetThread,
            requestId: "request",
          },
          {},
        );
        assert.strictEqual(failureCode(answered.exit), "capability_denied");
        assert.lengthOf(answered.handled, 0);
        const list = yield* invoke("t3_pending_request", lineage, { action: "list" }, {});
        assert.isTrue(Exit.isSuccess(list.exit));
      }
    }),
  );

  it.effect(
    "passes the external ID through local sends and refuses unsupported linked delegation",
    () =>
      Effect.gen(function* () {
        const local = yield* invoke(
          "t3_thread_send",
          { callerLineage: external },
          {
            threadId: targetThread,
          },
          { threadId: targetThread, runId: targetRun },
        );
        assert.strictEqual(
          local.calls.propagated[0]?.from.externalRequestId,
          external.externalRequestId,
        );
        const remote = yield* invoke(
          "delegate_task",
          { callerLineage: external },
          {
            target: { environmentId: "linked" },
          },
          {},
        );
        assert.strictEqual(failureCode(remote.exit), "capability_denied");
        assert.lengthOf(remote.handled, 0);
      }),
  );
});
