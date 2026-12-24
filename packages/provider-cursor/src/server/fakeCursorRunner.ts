import type { InteractionUpdate, RunResult } from "@cursor/sdk";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeCursorAdapter } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";

export const CURSOR_PLATFORM_LAYER = Layer.mergeAll(
  Layer.succeed(HostProcess.Platform, "linux"),
  ProviderContinuationRequests.layer,
);

export const CURSOR_TEST_LAYER = CURSOR_PLATFORM_LAYER.pipe(
  Layer.provideMerge(AdapterHarness.testLayer()),
);

export const cursorRunResult = (
  status: "finished" | "cancelled" | "error" = "finished",
  extra: Record<string, unknown> = {},
): RunResult =>
  ({
    id: "native-cursor-run",
    requestId: "native-request",
    status,
    model: { id: "composer-2.5" },
    durationMs: 1,
    ...extra,
  }) as RunResult;

export interface CursorSendContext {
  readonly input: Omit<CursorAgentSdk.CursorAgentSdkSendInput<never>, "onDelta">;
  readonly emitDelta: (update: InteractionUpdate) => Effect.Effect<void>;
  readonly agentId: string;
  readonly runId: string;
  readonly sendIndex: number;
}

// Jones runs carry a native exit witness (`nativeWait`) for retirement. A double owns no
// native process, so its physical exit is independent of `wait` and its callback failures.
export type FakeCursorRun = Omit<CursorAgentSdk.CursorAgentSdkRun, "nativeWait"> & {
  readonly nativeWait?: CursorAgentSdk.CursorAgentSdkRun["nativeWait"];
};

export type FakeCursorSession = Omit<CursorAgentSdk.CursorAgentSdkSession, "send"> & {
  readonly send: <Error>(
    input: CursorAgentSdk.CursorAgentSdkSendInput<Error>,
  ) => Effect.Effect<FakeCursorRun, CursorAgentSdk.CursorAgentSdkRunnerError>;
};

const withNativeWait = (run: FakeCursorRun): CursorAgentSdk.CursorAgentSdkRun => ({
  ...run,
  nativeWait: run.nativeWait ?? Effect.succeed(cursorRunResult("finished", { id: run.runId })),
});

const withNativeWaitSession = (
  session: FakeCursorSession,
): CursorAgentSdk.CursorAgentSdkSession => ({
  ...session,
  send: (input) => Effect.map(session.send(input), withNativeWait),
});

export interface FakeCursorRunnerOptions {
  readonly agentId?: string;
  readonly open?: (
    input: CursorAgentSdk.CursorAgentSdkOpenInput,
  ) => Effect.Effect<FakeCursorSession, CursorAgentSdk.CursorAgentSdkRunnerError>;
  readonly onSend?: (
    ctx: CursorSendContext,
  ) => Effect.Effect<FakeCursorRun, CursorAgentSdk.CursorAgentSdkRunnerError>;
  readonly readContextUsage?: CursorAgentSdk.CursorAgentSdkSession["readContextUsage"];
  readonly runCheckpointed?: CursorAgentSdk.CursorAgentSdkSession["runCheckpointed"];
  readonly rewindAfterRun?: CursorAgentSdk.CursorAgentSdkSession["rewindAfterRun"];
  // Jones: the SDK's close ends the session's runs; a double that keeps runs open supplies it.
  readonly close?: CursorAgentSdk.CursorAgentSdkSession["close"];
}

export const makeCursorRunner = (
  options: FakeCursorRunnerOptions = {},
): CursorAgentSdk.CursorAgentSdkRunner["Service"] => {
  let runCounter = 0;
  let agentCounter = 0;
  return CursorAgentSdk.CursorAgentSdkRunner.of({
    assertComplete: Effect.void,
    open:
      options.open !== undefined
        ? (openInput) => Effect.map(options.open!(openInput), withNativeWaitSession)
        : (openInput) =>
            Effect.sync((): CursorAgentSdk.CursorAgentSdkSession => {
              const agentId =
                options.agentId ?? openInput.agentId ?? `cursor-agent-${++agentCounter}`;
              return {
                agentId,
                listMessages: Effect.succeed([]),
                close: options.close ?? Effect.void,
                ...(options.readContextUsage === undefined
                  ? {}
                  : { readContextUsage: options.readContextUsage }),
                ...(options.runCheckpointed === undefined
                  ? {}
                  : { runCheckpointed: options.runCheckpointed }),
                ...(options.rewindAfterRun === undefined
                  ? {}
                  : { rewindAfterRun: options.rewindAfterRun }),
                send: Effect.fn("CursorFake.send")(function* (sendInput) {
                  const sendIndex = ++runCounter;
                  const runId = `native-cursor-run-${sendIndex}`;
                  const emitDelta = (update: InteractionUpdate) =>
                    sendInput.onDelta === undefined
                      ? Effect.void
                      : sendInput.onDelta(update).pipe(Effect.ignore);
                  if (options.onSend !== undefined) {
                    return withNativeWait(
                      yield* options.onSend({
                        input: sendInput,
                        emitDelta,
                        agentId,
                        runId,
                        sendIndex,
                      }),
                    );
                  }
                  if (sendInput.onPromptReady !== undefined) {
                    yield* sendInput.onPromptReady.pipe(
                      Effect.mapError(
                        (cause) =>
                          new CursorAgentSdk.CursorAgentSdkRunnerError({
                            method: "run.start",
                            cause,
                          }),
                      ),
                    );
                  }
                  const promptText =
                    typeof sendInput.message === "string"
                      ? sendInput.message
                      : sendInput.message.text;
                  yield* emitDelta({
                    type: "text-delta",
                    text: `Reply to: ${promptText}`,
                  } as unknown as InteractionUpdate);
                  const wait = Effect.succeed(cursorRunResult("finished", { id: runId }));
                  return {
                    runId,
                    agentId,
                    wait,
                    nativeWait: Effect.succeed(cursorRunResult("finished", { id: runId })),
                    cancel: Effect.void,
                    steer: () => Effect.succeed("complete_delivered"),
                  };
                }),
              };
            }),
  });
};

export const openCursorHarness = Effect.fn("CursorTest.openHarness")(function* (
  options: FakeCursorRunnerOptions & {
    readonly instanceId?: ProviderInstanceId;
    readonly threadId?: ThreadId;
    readonly model?: string;
    readonly modelSelection?: ModelSelection;
    readonly cwd?: string;
    readonly environment?: Record<string, string>;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
    readonly continuationRequests?: ReturnType<
      typeof ProviderContinuationRequests.ProviderContinuationRequests.defaultValue
    >;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const workspace =
    options.cwd ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-test-" }));
  const instanceId = options.instanceId ?? ProviderInstanceId.make("cursor");
  const threadId = options.threadId ?? ThreadId.make("cursor-test-thread");
  const modelSelection = options.modelSelection ?? {
    instanceId,
    model: options.model ?? "composer-2.5",
  };
  const runtimePolicy: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy> = {
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: workspace,
    ...options.runtimePolicy,
  };
  const runner = makeCursorRunner(options);
  let adapterEffect = makeCursorAdapter({
    instanceId,
    environment: { HOME: workspace, ...options.environment },
  }).pipe(
    Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, runner),
    Effect.provide(TestProviderHost.layer({ cwd: workspace })),
  );
  if (options.continuationRequests !== undefined) {
    adapterEffect = adapterEffect.pipe(
      Effect.provideService(
        ProviderContinuationRequests.ProviderContinuationRequests,
        options.continuationRequests,
      ),
    );
  }
  const adapter = yield* adapterEffect;
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make(`session-${threadId}`),
    modelSelection,
    runtimePolicy,
  });
  const thread = yield* harness.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  return { workspace, instanceId, threadId, modelSelection, adapter, harness, thread };
});
