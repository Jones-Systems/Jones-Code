import { CommandId, type ThreadId } from "@t3tools/contracts";
import * as P from "@t3tools/contracts/jones/workstreamsPersonal";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { requireMcpCapability } from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as AgentWorkstreams from "../../workstreams/personal/agentService.ts";
import { setThreadAlwaysShow } from "../../workstreams/personal/alwaysShowEvents.ts";
import * as PersonalWorkstreams from "../../workstreams/personal/service.ts";
import { WorkstreamToolkit } from "./tools.ts";

export const handlers = McpToolAccess.toLayer(
  WorkstreamToolkit,
  Effect.gen(function* () {
    const service = yield* PersonalWorkstreams.PersonalWorkstreams;
    const agent = yield* AgentWorkstreams.AgentWorkstreams;
    const thread = Effect.fn("PersonalWorkstreamsMcp.thread")(function* (id?: ThreadId) {
      const scope = yield* requireMcpCapability("orchestration");
      const threadId = id ?? scope.thread?.threadId;
      if (threadId === undefined)
        return yield* new P.WorkstreamsPersonalError({ code: "invalid_request" });
      return threadId;
    });
    const result = (
      id: ThreadId,
      a: P.PersonalWorkstreamAssignment,
      w: P.PersonalWorkstream | null,
    ) => ({
      threadId: id,
      workstreamId: a.workstreamId,
      workstreamName: w?.name ?? null,
      revision: a.revision,
    });
    return {
      t3_workstreams_list: McpToolAccess.reads(() =>
        Effect.gen(function* () {
          yield* requireMcpCapability("orchestration");
          const s = yield* service.snapshot();
          return {
            environmentId: s.environmentId,
            sequence: s.sequence,
            workstreams: s.workstreams
              .filter((w) => w.deletedAt === null)
              .map((w) => ({
                id: w.id,
                name: w.name,
                lifecycle: w.lifecycle,
                color: w.color,
                orderKey: w.orderKey,
                threadCount: s.assignments.filter((a) => a.workstreamId === w.id).length,
              })),
          };
        }),
      ),
      t3_workstream_create: McpToolAccess.writes((input) => agent.create(input)),
      t3_workstream_update: McpToolAccess.writes((input) => agent.update(input)),
      t3_thread_workstream_read: McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const id = yield* thread(input.threadId);
          const r = yield* service.readThread(id);
          return {
            ...result(id, r.assignment, r.workstream),
            // Why the thread was or was not routed automatically; omitted when never observed.
            ...(r.autoRoute == null ? {} : { autoRoute: r.autoRoute }),
            ...(r.alwaysShow === undefined ? {} : { alwaysShow: r.alwaysShow }),
          };
        }),
      ),
      t3_thread_workstream_set: McpToolAccess.writesThreads(
        (input) => (input.threadId === undefined ? [] : [input.threadId]),
        (input) =>
          Effect.gen(function* () {
            const id = yield* thread(input.threadId);
            const r = yield* agent.set({ ...input, threadId: id });
            return { ...result(id, r.assignment, r.workstream), outcome: r.outcome };
          }),
      ),
      t3_thread_always_show: McpToolAccess.writesThreads(
        (input) => (input.threadId === undefined ? [] : [input.threadId]),
        (input) =>
          Effect.gen(function* () {
            const id = yield* thread(input.threadId);
            const threads = yield* ThreadManagementService;
            const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
            const updated = yield* setThreadAlwaysShow(
              { threadId: id, alwaysShow: input.alwaysShow },
              {
                getThreadSettledOverride: (threadId) =>
                  threads.getThreadShell(threadId).pipe(
                    Effect.map((shell) => shell?.settledOverride ?? null),
                    Effect.orElseSucceed(() => null),
                  ),
                unsettleThread: (threadId, commandId) =>
                  threads
                    .dispatch({
                      type: "thread.unsettle",
                      commandId,
                      threadId,
                      reason: "user",
                    })
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                    ),
                makeCommandId: () =>
                  Option.isSome(random)
                    ? random.value.uuidV4().pipe(
                        Effect.orDie,
                        Effect.map((uuid) =>
                          CommandId.make(`mcp:workstreams-always-show-unsettle:${uuid}`),
                        ),
                      )
                    : Effect.sync(() =>
                        CommandId.make(
                          `mcp:workstreams-always-show-unsettle:${crypto.randomUUID()}`,
                        ),
                      ),
                setAlwaysShow: service.setAlwaysShow,
              },
            );
            return { threadId: id, ...updated };
          }),
        { allowUnattachedConversation: true },
      ),
    };
  }),
);
