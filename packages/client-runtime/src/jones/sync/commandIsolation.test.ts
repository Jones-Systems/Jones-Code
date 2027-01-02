import { AuthStandardClientScopes, type AuthSessionState } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  BearerConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import { layerRemoteHttpClient } from "../../rpc/http.ts";
import type { RpcSession } from "../../rpc/session.ts";
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStore,
} from "../../platform/threadTriageOutboxStore.ts";
import * as EnvironmentShells from "../../state/environmentShells.ts";
import { EnvironmentSessions } from "../../state/environmentSessions.ts";
import * as EnvironmentThreads from "../../state/environmentThreads.ts";
import { createThreadEnvironmentAtoms } from "../../state/threadCommands.ts";
import * as ThreadCommandQueue from "../../state/threadCommandQueue.ts";

describe("stop observation isolation evidence", () => {
  it.effect("records same-thread Send and interrupt waiting while another thread progresses", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("synthetic");
      const threadId = ThreadId.make("held");
      const otherThreadId = ThreadId.make("independent");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const requests = yield* Queue.unbounded<{
        command: OrchestrationV2Command;
        reply: Deferred.Deferred<{ sequence: number }>;
      }>();
      const target = new BearerConnectionTarget({
        environmentId,
        label: "Command isolation environment",
        connectionId: "command-isolation-connection",
      });
      const prepared: PreparedConnection = {
        environmentId,
        label: target.label,
        target,
        httpBaseUrl: "https://command-isolation.example.test",
        socketUrl: "wss://command-isolation.example.test/ws",
        httpAuthorization: null,
      };
      const rpcSession = {
        client: {
          [ORCHESTRATION_V2_WS_METHODS.observeCurrentThreadRuntimeStop]: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(null),
            ),
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
            Effect.gen(function* () {
              const reply = yield* Deferred.make<{ sequence: number }>();
              yield* Queue.offer(requests, { command, reply });
              return yield* Deferred.await(reply);
            }),
        },
      } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        session: yield* SubscriptionRef.make(Option.some(rpcSession)),
      } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const authSession: AuthSessionState = {
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: "test",
        },
        scopes: AuthStandardClientScopes,
        permissions: AuthStandardClientScopes,
      };
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      const runtime = Atom.runtime(
        ThreadCommandQueue.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
                networkStatus,
                run: (_id, effect) =>
                  Effect.provideService(
                    effect,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
              } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
              Layer.succeed(EnvironmentSessions, {
                initialConfig: () => Stream.make(Option.none()),
                preparedConnection: () => Stream.make(Option.some(prepared)),
                transportSession: () => Stream.make(Option.some(rpcSession)),
                sessionGeneration: () => Stream.make(1),
                authorize: () => Effect.void,
              }),
              layerRemoteHttpClient(async () => Response.json(authSession)),
              Layer.succeed(
                SecureRandom.SecureRandom,
                SecureRandom.make((size) => new Uint8Array(size)),
              ),
              Layer.succeed(
                ThreadTriageOutboxStore,
                makeThreadTriageOutboxStore(() => Effect.void),
              ),
              Layer.succeed(
                EnvironmentShells.EnvironmentShells,
                EnvironmentShells.EnvironmentShells.of({
                  changes: () =>
                    Stream.concat(
                      Stream.make({
                        ...EnvironmentShells.EMPTY_SHELL_STATE,
                        status: "live" as const,
                      }),
                      Stream.never,
                    ),
                }),
              ),
              Layer.succeed(
                EnvironmentThreads.EnvironmentThreads,
                EnvironmentThreads.EnvironmentThreads.of({
                  changes: () => Stream.never,
                  loadEarlier: () => Effect.die("unused"),
                  reconcilePendingWork: () => Effect.void,
                  saveLatestPage: () => Effect.void,
                  forget: () => Effect.void,
                }),
              ),
            ),
          ),
        ),
      );
      const commands = createThreadEnvironmentAtoms(
        runtime,
        () => Atom.make(null),
        () => Atom.make(undefined),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const observation = yield* commands.observeCurrentThreadRuntimeStop
        .run(registry, {
          environmentId,
          input: {
            commandId: CommandId.make("observe"),
            threadId,
            target: {
              evidenceRevision: 1,
              binding: {
                threadId,
                providerThreadId: ProviderThreadId.make("provider-thread"),
                providerSessionId: ProviderSessionId.make("provider-session"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                nativeThreadId: "native",
                runtimeGeneration: "generation",
              },
            },
          },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const send = yield* commands.startTurn
        .run(registry, {
          environmentId,
          input: {
            threadId,
            commandId: CommandId.make("send"),
            message: {
              messageId: MessageId.make("message"),
              role: "user",
              text: "Continue",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode: "start",
          },
        })
        .pipe(Effect.forkChild);
      const interrupt = yield* commands.interruptTurn
        .run(registry, {
          environmentId,
          input: {
            threadId,
            commandId: CommandId.make("interrupt"),
            runId: RunId.make("run"),
          },
        })
        .pipe(Effect.forkChild);
      const independent = yield* commands.interruptTurn
        .run(registry, {
          environmentId,
          input: {
            threadId: otherThreadId,
            commandId: CommandId.make("independent"),
            runId: RunId.make("other-run"),
          },
        })
        .pipe(Effect.forkChild);
      const other = yield* Queue.take(requests);
      expect(other.command).toMatchObject({ type: "run.interrupt", threadId: otherThreadId });
      yield* Deferred.succeed(other.reply, { sequence: 1 });
      expect((yield* Fiber.await(independent))._tag).toBe("Success");
      expect(yield* Queue.poll(requests)).toEqual(Option.none());
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.await(observation))._tag).toBe("Success");
      const sent = yield* Queue.take(requests);
      expect(sent.command.type).toBe("message.dispatch");
      expect(yield* Queue.poll(requests)).toEqual(Option.none());
      yield* Deferred.succeed(sent.reply, { sequence: 2 });
      expect((yield* Fiber.await(send))._tag).toBe("Success");
      const stopped = yield* Queue.take(requests);
      expect(stopped.command.type).toBe("run.interrupt");
      yield* Deferred.succeed(stopped.reply, { sequence: 3 });
      expect((yield* Fiber.await(interrupt))._tag).toBe("Success");
    }),
  );
});
