import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ScheduledTaskError } from "@t3tools/contracts/scheduledTask";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";

import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as RpcTest from "effect/rpc/RpcTest";

import { RPC_REQUIRED_SCOPES } from "../../../auth/RpcAuthorization.ts";
import * as RpcAuthorization from "../../../auth/RpcAuthorization.ts";
import {
  RpcInstrumentation,
  makeRpcInstrumentationLayer,
} from "../../../observability/RpcInstrumentation.ts";

// Upstream builds the middleware per socket with the client's identity; these cases have none.
const rpcInstrumentationLayer = makeRpcInstrumentationLayer({
  userAgent: undefined,
  surface: undefined,
});

type WsRpcMethod = keyof typeof RPC_REQUIRED_SCOPES;

const groupOf = <const Tags extends ReadonlyArray<WsRpcMethod>>(...tags: Tags) =>
  WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<WsRpcMethod, Tags[number]> =>
        !(tags as ReadonlyArray<string>).includes(tag),
    ),
  ).middleware(RpcInstrumentation);

const connectionMiddleware = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Layer.merge(RpcAuthorization.layer(scopes), rpcInstrumentationLayer);
const readOnlyConnection = connectionMiddleware([AuthOrchestrationReadScope]);
const taskId = ScheduledTaskId.make("scheduled-task:instrumented");
const rpcSpanDefaults = { "rpc.transport": "websocket", "rpc.system": "effect-rpc" };

const withTelemetry = <A, E, R>(
  test: (ended: ReadonlyArray<Tracer.NativeSpan>) => Effect.Effect<A, E, R>,
) => {
  const ended: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push(span);
      };
      return span;
    },
  });
  return test(ended).pipe(
    Effect.scoped,
    Effect.withTracer(tracer),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  );
};

const rpcSpans = (ended: ReadonlyArray<Tracer.NativeSpan>) =>
  ended.filter((span) => span.name.startsWith("ws.rpc."));

// RpcTest keeps Effect's own RpcServer/RpcClient spans, which ws.ts turns off with
// `disableTracing: true`.

const exitTag = (span: Tracer.NativeSpan | undefined) =>
  span?.status._tag === "Ended" ? span.status.exit._tag : undefined;

const parentSpanId = (span: Tracer.NativeSpan | undefined) =>
  span?.parent._tag === "Some" ? span.parent.value.spanId : undefined;

const requestCount = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  method: string,
  outcome: string,
) =>
  snapshots.find(
    (snapshot): snapshot is Extract<Metric.Metric.Snapshot, { readonly type: "Counter" }> =>
      snapshot.type === "Counter" &&
      snapshot.id === "t3_rpc_requests_total" &&
      snapshot.attributes?.["method"] === method &&
      snapshot.attributes?.["outcome"] === outcome,
  )?.state;

const requestDuration = (snapshots: ReadonlyArray<Metric.Metric.Snapshot>, method: string) =>
  snapshots.find(
    (snapshot): snapshot is Extract<Metric.Metric.Snapshot, { readonly type: "Histogram" }> =>
      snapshot.type === "Histogram" &&
      snapshot.id === "t3_rpc_request_duration" &&
      snapshot.attributes?.["method"] === method,
  )?.state;

describe("WS RPC instrumentation middleware", () => {
  it.effect("records one span and request metric per call, including rejected calls", () =>
    withTelemetry((ended) =>
      Effect.gen(function* () {
        const group = groupOf(
          WS_METHODS.serverProbe,
          WS_METHODS.scheduledTasksRunNow,
          WS_METHODS.serverRetryResourceTelemetry,
          WS_METHODS.pullRequestsSubscribeRefreshes,
          WS_METHODS.scheduledTasksSubscribe,
          WS_METHODS.serverGetConfig,
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverProbe, () =>
                Effect.succeed({}).pipe(Effect.withSpan("serverProbe.child")),
              ),
              group.toLayerHandler(WS_METHODS.scheduledTasksRunNow, () =>
                Effect.annotateCurrentSpan({ "scheduled_task.id": taskId }).pipe(
                  Effect.andThen(new ScheduledTaskError({ message: "List failed." })),
                ),
              ),
              group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
                Effect.die("authorization let a rejected call through"),
              ),
              group.toLayerHandler(WS_METHODS.pullRequestsSubscribeRefreshes, () =>
                Stream.make(1, 2),
              ),
              group.toLayerHandler(WS_METHODS.scheduledTasksSubscribe, () =>
                Stream.concat(
                  Stream.make({ tasks: [] }),
                  Stream.fail(new ScheduledTaskError({ message: "Subscription failed." })),
                ),
              ),
              group.toLayerHandler(WS_METHODS.serverGetConfig, () => Effect.die("broken")),
              connectionMiddleware([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
            ),
          ),
        );

        assert.deepStrictEqual(yield* client[WS_METHODS.serverProbe]({}), {});
        const listError = yield* client[WS_METHODS.scheduledTasksRunNow]({ id: taskId }).pipe(
          Effect.flip,
        );
        assert.equal(listError._tag, "ScheduledTaskError");
        const rejection = yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(
          Effect.flip,
        );
        assert.equal(rejection._tag, "EnvironmentAuthorizationError");
        const refreshes = yield* Stream.runCollect(
          client[WS_METHODS.pullRequestsSubscribeRefreshes]({}),
        );
        assert.deepStrictEqual(Array.from(refreshes), [1, 2]);
        const subscribeError = yield* Stream.runDrain(
          client[WS_METHODS.scheduledTasksSubscribe]({}),
        ).pipe(Effect.flip);
        assert.equal(subscribeError._tag, "ScheduledTaskError");
        const settingsExit = yield* Effect.exit(client[WS_METHODS.serverGetConfig]({}));
        assert.isTrue(Exit.hasDies(settingsExit));

        assert.deepStrictEqual(
          rpcSpans(ended).map((span) => [span.name, Object.fromEntries(span.attributes)]),
          [
            [
              "ws.rpc.server.probe",
              {
                ...rpcSpanDefaults,
                "rpc.method": WS_METHODS.serverProbe,
                "rpc.aggregate": "server",
                "rpc.stream": false,
              },
            ],
            [
              "ws.rpc.scheduledTasks.runNow",
              {
                ...rpcSpanDefaults,
                "rpc.method": WS_METHODS.scheduledTasksRunNow,
                "rpc.aggregate": "scheduledTasks",
                "rpc.stream": false,
                "scheduled_task.id": taskId,
              },
            ],
            [
              "ws.rpc.server.retryResourceTelemetry",
              {
                ...rpcSpanDefaults,
                "rpc.method": WS_METHODS.serverRetryResourceTelemetry,
                "rpc.aggregate": "server",
                "rpc.stream": false,
              },
            ],
            [
              "ws.rpc.pullRequests.subscribeRefreshes",
              {
                ...rpcSpanDefaults,
                "rpc.method": WS_METHODS.pullRequestsSubscribeRefreshes,
                "rpc.aggregate": "pull-requests",
                "rpc.stream": true,
              },
            ],
            [
              "ws.rpc.scheduledTasks.subscribe",
              {
                ...rpcSpanDefaults,
                "rpc.method": WS_METHODS.scheduledTasksSubscribe,
                "rpc.aggregate": "scheduledTasks",
                "rpc.stream": true,
              },
            ],
            [
              "ws.rpc.server.getConfig",
              {
                ...rpcSpanDefaults,
                "rpc.method": WS_METHODS.serverGetConfig,
                "rpc.aggregate": "server",
                "rpc.stream": false,
              },
            ],
          ],
        );
        assert.deepStrictEqual(rpcSpans(ended).map(exitTag), [
          "Success",
          "Failure",
          "Failure",
          "Success",
          "Failure",
          "Failure",
        ]);
        const probeSpan = rpcSpans(ended)[0];
        const child = ended.find((span) => span.name === "serverProbe.child");
        assert.equal(parentSpanId(child), probeSpan?.spanId);

        const snapshots = yield* Metric.snapshot;
        assert.deepStrictEqual(
          [
            requestCount(snapshots, WS_METHODS.serverProbe, "success"),
            requestCount(snapshots, WS_METHODS.scheduledTasksRunNow, "failure"),
            requestCount(snapshots, WS_METHODS.serverRetryResourceTelemetry, "failure"),
            requestCount(snapshots, WS_METHODS.pullRequestsSubscribeRefreshes, "success"),
            requestCount(snapshots, WS_METHODS.scheduledTasksSubscribe, "failure"),
            requestCount(snapshots, WS_METHODS.serverGetConfig, "failure"),
          ].map((state) => state?.count),
          [1, 1, 1, 1, 1, 1],
        );
        for (const method of group.requests.keys()) {
          assert.equal(requestDuration(snapshots, method)?.count, 1);
        }
      }),
    ),
  );
});

it.effect("labels the Jones CI read with its pull request owner", () =>
  withTelemetry((ended) =>
    Effect.gen(function* () {
      const group = groupOf(WS_METHODS.pullRequestsCiStatus);
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.pullRequestsCiStatus, () =>
              Effect.succeed({
                host: "github.com",
                organization: "Jones-Systems",
                accountId: "fixture-account",
                observedAt: "2026-10-04T16:00:00Z",
                repositories: [],
                scopeTruncated: false,
                jobs: { state: "available" as const, reasons: [], items: [] },
                workflows: { state: "available" as const, reasons: [], items: [] },
                runners: { state: "available" as const, reasons: [], items: [] },
              }),
            ),
            readOnlyConnection,
          ),
        ),
      );
      yield* client[WS_METHODS.pullRequestsCiStatus]({
        host: "github.com",
        organization: "Jones-Systems",
      });
      const [span] = rpcSpans(ended);
      assert.equal(span?.attributes.get("rpc.aggregate"), "pull-requests");
      assert.equal(
        requestCount(yield* Metric.snapshot, WS_METHODS.pullRequestsCiStatus, "success")?.count,
        1,
      );
    }),
  ),
);

it.effect("records vcs.listRefs as a vcs RPC span around the driver span", () =>
  withTelemetry((ended) =>
    Effect.gen(function* () {
      const group = groupOf(WS_METHODS.vcsListRefs);
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.vcsListRefs, () =>
              Effect.succeed({
                refs: [],
                isRepo: true,
                hasPrimaryRemote: false,
                nextCursor: null,
                totalCount: 0,
              }).pipe(Effect.withSpan("listRefs")),
            ),
            readOnlyConnection,
          ),
        ),
      );
      yield* client[WS_METHODS.vcsListRefs]({ cwd: "/workspace/list-refs" });
      const [span] = rpcSpans(ended);
      assert.equal(span?.name, "ws.rpc.vcs.listRefs");
      assert.equal(span?.attributes.get("rpc.aggregate"), "vcs");
      assert.equal(span?.attributes.get("rpc.stream"), false);
      const driverSpan = ended.find((candidate) => candidate.name === "listRefs");
      assert.equal(parentSpanId(driverSpan), span?.spanId);
    }),
  ),
);
