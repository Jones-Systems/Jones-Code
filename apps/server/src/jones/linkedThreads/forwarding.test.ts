import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Schema from "effect/Schema";
import { legacyCapabilities } from "../remoteAdmissionOrigin/capabilities.testkit.ts";
import { REMOTE_ADMISSION_OBSERVATION_VERSION } from "@t3tools/contracts/jones/remoteAdmissionReview";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Links from "./LinkedThreads.ts";
import { linkedThreadIdentity } from "./identity.ts";
import { ThreadLinksTool } from "./tools.ts";
import * as OriginDelivery from "../remoteAdmissionOrigin/OriginDelivery.ts";
import { encodeIntent } from "../remoteAdmissionOrigin/OriginStore.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";

it.effect(
  "forwards authenticated launch origins, records the returned copy, and excludes remote delegation",
  () => {
    const here = EnvironmentId.make("here"),
      away = EnvironmentId.make("away"),
      origin = ThreadId.make("origin"),
      destination = ThreadId.make("destination");
    const scope: Invocation.McpInvocationScope = {
      environmentId: here,
      issuedAt: 0,
      requestNamespace: "forward-test",
      capabilities: new Set(["orchestration"]),
      thread: {
        threadId: origin,
        providerInstanceId: liveThreadShell(origin).providerInstanceId,
        providerSessionId: "session",
      },
      client: undefined,
    };
    const id = linkedThreadIdentity(
      "launch",
      { environmentId: here, threadId: origin },
      { environmentId: away, threadId: destination },
    ).linkId;
    const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
    const copies: Parameters<Links.LinkedThreads["Service"]["recordRemoteLaunch"]>[0][] = [];
    let supportsObservation = false;
    const services = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
      }),
      Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
      Layer.mock(PeerLinks.PeerLinks)({
        enabled: Effect.succeed(true),
        get: () => Effect.succeedNone,
      }),
      Layer.mock(Peers.PeerMcpClient)({
        call: (input) => {
          calls.push(input);
          // Each generic peer call supplies its own result schema.
          const decode = Schema.decodeEffect(input.success);
          if (input.tool === "orchestrator_capabilities")
            return decode({
              ...legacyCapabilities,
              features: {
                ...legacyCapabilities.features,
                ...(supportsObservation
                  ? { remoteAdmissionObservationVersion: REMOTE_ADMISSION_OBSERVATION_VERSION }
                  : {}),
              },
            }).pipe(Effect.orDie);
          return decode({
            threadId: destination,
            projectId: liveThreadShell(destination).projectId,
            modelSelection: liveThreadShell(destination).modelSelection,
            runId: null,
            status: null,
            ...(input.arguments.title === "Old"
              ? {}
              : { originLink: { linkId: id, state: "recorded" } }),
          }).pipe(Effect.orDie);
        },
      }),
      Layer.mock(Links.LinkedThreads)({
        recordRemoteLaunch: (input) => {
          copies.push(input);
          return Effect.succeed({
            linkId: id,
            state: "recorded",
            reverse: input.reported?.state === "recorded" ? "recorded" : "unavailable",
          });
        },
      }),
    );
    return Effect.gen(function* () {
      const forwarding = yield* Forwarding.PeerForwarding;
      const result = yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, away, {
        title: "New",
        clientRequestId: "key",
      });
      expect(result.originLink?.reverse).toBe("recorded");
      expect(copies.length).toBe(1);
      expect(calls.find((call) => call.tool === "t3_thread_launch")?.origin).toEqual({
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: here,
        thread: { threadId: origin, title: origin },
      });
      expect(copies[0]?.reported?.linkId).toBe(id);
      const old = yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, away, {
        title: "Old",
      });
      expect(old.originLink?.reverse).toBe("unavailable");
      expect(copies.length).toBe(2);
      yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, away, {
        title: "Delegated",
        delegatedFrom: { environmentId: here, threadId: origin, title: "Origin" },
      });
      expect(copies.length).toBe(2);
      expect(calls.filter((call) => call.tool === "orchestrator_capabilities")).toHaveLength(2);
      expect(calls.filter((call) => call.tool === "t3_thread_launch")).toHaveLength(3);
      // Negotiated support cannot silently fall back when origin persistence is missing.
      supportsObservation = true;
      const unsupported = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_thread_launch, away, {
          title: "Requires durable origin",
        })
        .pipe(Effect.flip);
      expect(unsupported.code).toBe("capability_denied");
      expect(calls.filter((call) => call.tool === "t3_thread_launch")).toHaveLength(3);
      expect(copies.length).toBe(2);
    }).pipe(Effect.provide(Forwarding.layer.pipe(Layer.provide(services))));
  },
);

const here = EnvironmentId.make("here"),
  away = EnvironmentId.make("away"),
  originThread = ThreadId.make("origin"),
  destinationThread = ThreadId.make("destination");
// A credential the session registry issued: its namespace is the provider session id.
const issuedScope = (credential: string): Invocation.McpInvocationScope => ({
  environmentId: here,
  registryIssued: true,
  issuedAt: 1_700_000_000_000,
  requestNamespace: credential,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: originThread,
    providerInstanceId: liveThreadShell(originThread).providerInstanceId,
    providerSessionId: credential,
  },
  client: undefined,
});
// The key the peer sees: the caller's key hashed within the namespace it was scoped to.
const forwardedKey = (namespace: string, key: string) =>
  Digest.Digest.pipe(
    Effect.flatMap((digest) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${key}`)),
    ),
    Effect.map((bytes) => `fwd:${Hex.encode(bytes)}`),
    Effect.orDie,
    Effect.provide(NodeCrypto.layer),
  );
const launchResult = {
  threadId: destinationThread,
  projectId: liveThreadShell(destinationThread).projectId,
  modelSelection: liveThreadShell(destinationThread).modelSelection,
  runId: null,
  status: null,
};
const forwardingServices = (options: {
  readonly observation: boolean;
  readonly calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][];
  readonly result?: (input: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0]) => unknown;
  readonly prepared?: string[];
  /** Forwarded keys that already have an origin row before the test's first call. */
  readonly seeded?: ReadonlyArray<string>;
}) => {
  const intents = new Map<string, unknown>();
  for (const clientRequestId of options.seeded ?? []) {
    const key = `origin:${away}:${clientRequestId}`;
    intents.set(key, {
      observation_key: key,
      client_request_id: clientRequestId,
      intent_json: encodeIntent({
        phase: "prepared",
        fingerprint: "historical",
        registered: true,
        acknowledged: false,
      }),
      return_binding_json: JSON.stringify({
        rootObservationKey: key,
        originThreadId: originThread,
        returnRouteKey: key,
        waiterGeneration: 0,
        waiterRunId: null,
      }),
    });
  }
  return Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
      getThreadRecords: () => Effect.succeed({ runs: [] } as never),
    }),
    Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
    Layer.mock(PeerLinks.PeerLinks)({
      enabled: Effect.succeed(true),
      get: () => Effect.succeedNone,
    }),
    Layer.mock(Peers.PeerMcpClient)({
      call: (input) => {
        options.calls.push(input);
        const decode = Schema.decodeEffect(input.success);
        if (input.tool === "orchestrator_capabilities")
          return decode({
            ...legacyCapabilities,
            features: {
              ...legacyCapabilities.features,
              ...(options.observation
                ? { remoteAdmissionObservationVersion: REMOTE_ADMISSION_OBSERVATION_VERSION }
                : {}),
            },
          }).pipe(Effect.orDie);
        return decode(options.result?.(input) ?? launchResult).pipe(Effect.orDie);
      },
    }),
    Layer.mock(Links.LinkedThreads)({
      recordRemoteLaunch: () => Effect.succeed({ linkId: "link", state: "recorded" } as never),
    }),
    Layer.mock(OriginDelivery.OriginDelivery)({
      prepare: (input) =>
        Effect.sync(() => {
          options.prepared?.push(input.clientRequestId);
          const key = input.binding.rootObservationKey;
          const transmit = !intents.has(key);
          const row = {
            observation_key: key,
            link_generation: "generation-1",
            client_request_id: input.clientRequestId,
            intent_json: encodeIntent({
              phase: "prepared",
              fingerprint: input.fingerprint,
              registered: !input.legacyWire,
              acknowledged: false,
              ...(input.legacyWire ? { legacyWire: true } : {}),
            }),
            return_binding_json: JSON.stringify(input.binding),
          };
          if (transmit) intents.set(key, row);
          return { ...row, transmit } as never;
        }),
      recorded: (key) => Effect.sync(() => intents.get(key) as never),
      isSending: () => false,
      release: () => Effect.void,
      pending: () => Effect.void,
    }),
  );
};

it.effect("a keyed linked launch retried under a new credential is not transmitted again", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  const prepared: string[] = [];
  const launches = () => calls.filter((call) => call.tool === "t3_thread_launch");
  return Effect.gen(function* () {
    const forwarding = yield* Forwarding.PeerForwarding;
    const request = { title: "Keyed", clientRequestId: "key" };
    yield* forwarding.call(
      issuedScope("credential-1"),
      ProjectToolkit.tools.t3_thread_launch,
      away,
      request,
    );
    // A provider restart re-issues the thread's credential before the agent retries.
    const retried = yield* forwarding
      .call(issuedScope("credential-2"), ProjectToolkit.tools.t3_thread_launch, away, request)
      .pipe(Effect.flip);
    expect(retried.code).toBe("request_conflict");
    expect(retried.message).toMatch(/not sent again/);
    expect(retried.message).toMatch(/check this thread for a linked launch result notice/i);
    expect(retried.message).toMatch(/do not launch a replacement/i);
    expect(launches()).toHaveLength(1);
    // The retry uses the recorded intent without talking to the peer again.
    const key = yield* forwardedKey("thread:origin", "key");
    expect(prepared).toEqual([key]);
    expect(calls.map(({ tool }) => tool)).toEqual([
      "orchestrator_capabilities",
      "t3_thread_launch",
    ]);
    expect(launches()[0]?.arguments.clientRequestId).toBe(key);
  }).pipe(
    Effect.provide(
      Forwarding.layer.pipe(
        Layer.provide(forwardingServices({ observation: true, calls, prepared })),
      ),
    ),
  );
});

it.effect(
  "a keyed linked launch to an older receiver keeps one forwarded key across credentials",
  () => {
    const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
    return Effect.gen(function* () {
      const forwarding = yield* Forwarding.PeerForwarding;
      const request = { title: "Keyed", clientRequestId: "key" };
      for (const credential of ["credential-1", "credential-2"])
        yield* forwarding.call(
          issuedScope(credential),
          ProjectToolkit.tools.t3_thread_launch,
          away,
          request,
        );
      // The receiver deduplicates the retry because both attempts carry the same key.
      const key = yield* forwardedKey("thread:origin", "key");
      expect(
        calls
          .filter((call) => call.tool === "t3_thread_launch")
          .map((call) => call.arguments.clientRequestId),
      ).toEqual([key, key]);
    }).pipe(
      Effect.provide(
        Forwarding.layer.pipe(Layer.provide(forwardingServices({ observation: false, calls }))),
      ),
    );
  },
);

it.effect("a pre-upgrade subagent launch replays on a receiver without observation", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  return Effect.gen(function* () {
    const legacy = yield* forwardedKey("thread:origin:subagent", "key");
    const accepted = new Map([[legacy, launchResult]]);
    const oldReceiver = forwardingServices({
      observation: false,
      calls,
      result: ({ arguments: args }) => {
        const key = String(args.clientRequestId);
        const original = accepted.get(key);
        if (original !== undefined) return original;
        const second = { ...launchResult, threadId: ThreadId.make("duplicate") };
        accepted.set(key, second);
        return second;
      },
    });
    const base = issuedScope("rotated-credential");
    const scope = { ...base, thread: { ...base.thread!, subagent: true } };
    const retry = yield* Forwarding.PeerForwarding.pipe(
      Effect.flatMap((forwarding) =>
        forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, away, {
          title: "Keyed",
          clientRequestId: "key",
        }),
      ),
      Effect.provide(Forwarding.layer.pipe(Layer.provide(oldReceiver))),
    );
    expect(retry.threadId).toBe(launchResult.threadId);
    expect(accepted.size).toBe(1);
  }).pipe(Effect.provide(NodeCrypto.layer));
});

it.effect("a launch to an older receiver keeps its wire key after the receiver upgrades", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  const prepared: string[] = [];
  const accepted = new Map<string, typeof launchResult>();
  const options = {
    observation: false,
    calls,
    prepared,
    result: ({ arguments: args }: (typeof calls)[number]) => {
      const key = String(args.clientRequestId);
      const existing = accepted.get(key);
      if (existing !== undefined) return existing;
      const launched = { ...launchResult, threadId: ThreadId.make(`launched-${accepted.size}`) };
      accepted.set(key, launched);
      return launched;
    },
  };
  return Effect.gen(function* () {
    const forwarding = yield* Forwarding.PeerForwarding;
    const base = issuedScope("first-credential");
    const request = { title: "Keyed", clientRequestId: "key" };
    const first = yield* forwarding.call(
      { ...base, thread: { ...base.thread!, subagent: true } },
      ProjectToolkit.tools.t3_thread_launch,
      away,
      request,
    );
    options.observation = true;
    const retry = yield* forwarding.call(
      issuedScope("replacement-credential"),
      ProjectToolkit.tools.t3_thread_launch,
      away,
      request,
    );
    expect(retry.threadId).toBe(first.threadId);
    expect(accepted.size).toBe(1);
    const legacy = yield* forwardedKey("thread:origin:subagent", "key");
    expect(prepared).toEqual([legacy]);
    const launches = calls.filter((call) => call.tool === "t3_thread_launch");
    expect(launches.map((call) => call.arguments.clientRequestId)).toEqual([legacy, legacy]);
    expect(launches.map((call) => call.expectedGeneration)).toEqual([
      "generation-1",
      "generation-1",
    ]);
  }).pipe(Effect.provide(Forwarding.layer.pipe(Layer.provide(forwardingServices(options)))));
});

it.effect.each([false, true])(
  "a subagent and a distinct suffixed thread (subagent=%s) use different keys on older receivers",
  (subagent) => {
    const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
    return Effect.gen(function* () {
      const forwarding = yield* Forwarding.PeerForwarding;
      const first = issuedScope("first-credential");
      const second = issuedScope("second-credential");
      const request = { title: "Keyed", clientRequestId: "key" };
      for (const scope of [
        { ...first, thread: { ...first.thread!, subagent: true } },
        {
          ...second,
          thread: { ...second.thread!, threadId: ThreadId.make("origin:subagent"), subagent },
        },
      ]) {
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, away, request);
      }
      const keys = calls
        .filter((call) => call.tool === "t3_thread_launch")
        .map((call) => call.arguments.clientRequestId);
      expect(keys).toEqual([
        yield* forwardedKey("thread:origin:subagent", "key"),
        yield* forwardedKey(
          subagent ? "thread:origin:subagent:subagent" : "thread-launch:origin:subagent",
          "key",
        ),
      ]);
    }).pipe(
      Effect.provide(
        Forwarding.layer.pipe(Layer.provide(forwardingServices({ observation: false, calls }))),
      ),
    );
  },
);

it.effect("delegated launches keep the persisted intent namespace", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  return Effect.gen(function* () {
    const forwarding = yield* Forwarding.PeerForwarding;
    yield* forwarding.call(
      issuedScope("credential-1"),
      ProjectToolkit.tools.t3_thread_launch,
      away,
      {
        title: "Delegated",
        clientRequestId: "delegate:origin:key",
        delegatedFrom: { environmentId: here, threadId: originThread, title: "Origin" },
      },
    );
    // Delegated launches replay persisted scopes; changing their hash would duplicate the child.
    expect(calls.find((call) => call.tool === "t3_thread_launch")?.arguments.clientRequestId).toBe(
      yield* forwardedKey("credential-1", "delegate:origin:key"),
    );
  }).pipe(
    Effect.provide(
      Forwarding.layer.pipe(Layer.provide(forwardingServices({ observation: true, calls }))),
    ),
  );
});

it.effect("forwards t3_thread_links with the calling thread as origin", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  return Effect.gen(function* () {
    const forwarding = yield* Forwarding.PeerForwarding;
    yield* forwarding.call(issuedScope("credential-1"), ThreadLinksTool, away, {
      threadId: originThread,
      threadEnvironmentId: here,
    });
    expect(calls.find((call) => call.tool === "t3_thread_links")?.origin).toEqual({
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: here,
      thread: { threadId: originThread, title: originThread },
    });
  }).pipe(
    Effect.provide(
      Forwarding.layer.pipe(
        Layer.provide(
          forwardingServices({
            observation: false,
            calls,
            result: () => ({ environmentId: away, links: [], siblings: [], truncated: false }),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "F1: a linked launch first keyed under the suffixed namespace keeps that origin row",
  () => {
    const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
    const prepared: string[] = [];
    return Effect.gen(function* () {
      const forwarding = yield* Forwarding.PeerForwarding;
      const retried = yield* forwarding
        .call(issuedScope("credential-2"), ProjectToolkit.tools.t3_thread_launch, away, {
          title: "Keyed",
          clientRequestId: "key",
        })
        .pipe(Effect.flip);
      // The retry reaches the row recorded under the older key and is not sent again.
      expect(retried.code).toBe("request_conflict");
      expect(retried.message).toMatch(/not sent again/);
      expect(prepared).toEqual([]);
      expect(calls).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          forwardedKey("thread:origin:subagent", "key").pipe(
            Effect.map((legacy) =>
              Forwarding.layer.pipe(
                Layer.provide(
                  forwardingServices({ observation: true, calls, prepared, seeded: [legacy] }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  },
);

it.effect("F1: a key with no older origin row is keyed by the thread", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  const prepared: string[] = [];
  return Effect.gen(function* () {
    const forwarding = yield* Forwarding.PeerForwarding;
    yield* forwarding.call(
      issuedScope("credential-1"),
      ProjectToolkit.tools.t3_thread_launch,
      away,
      {
        title: "Keyed",
        clientRequestId: "fresh",
      },
    );
    const primary = yield* forwardedKey("thread:origin", "fresh");
    expect(prepared).toEqual([primary]);
    expect(calls.find((call) => call.tool === "t3_thread_launch")?.arguments.clientRequestId).toBe(
      primary,
    );
  }).pipe(
    Effect.provide(
      Forwarding.layer.pipe(
        Layer.provide(forwardingServices({ observation: true, calls, prepared })),
      ),
    ),
  );
});

it.effect("S2: a forwarded send keeps one key across the caller's credentials", () => {
  const calls: Parameters<Peers.PeerMcpClient["Service"]["call"]>[0][] = [];
  return Effect.gen(function* () {
    const forwarding = yield* Forwarding.PeerForwarding;
    for (const credential of ["credential-1", "credential-2"])
      yield* forwarding.call(
        issuedScope(credential),
        OrchestratorToolkit.tools.t3_thread_send,
        away,
        {
          threadId: destinationThread,
          message: "Once.",
          clientRequestId: "k",
        },
      );
    const sent = calls.filter((call) => call.tool === "t3_thread_send");
    expect(sent).toHaveLength(2);
    expect(sent[0]?.arguments.clientRequestId).toBe(yield* forwardedKey("thread:origin", "k"));
    expect(sent[1]?.arguments.clientRequestId).toBe(sent[0]?.arguments.clientRequestId);
  }).pipe(
    Effect.provide(
      Forwarding.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(Threads.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
              getThreadRecords: () => Effect.succeed({ subagents: [] } as never),
            }),
            Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(PeerLinks.PeerLinks)({
              enabled: Effect.succeed(true),
              get: () => Effect.succeedNone,
            }),
            Layer.mock(Peers.PeerMcpClient)({
              call: (input) =>
                Effect.sync(() => {
                  calls.push(input);
                  return (
                    input.tool === "t3_thread_read"
                      ? {
                          thread: liveThreadShell(destinationThread),
                          recentRuns: [],
                          remoteMessagePolicy: {
                            schemaVersion: "t3.linked-message-policy/v1",
                            authenticatedOrigin: true,
                            incomingAcceptance: true,
                          },
                        }
                      : {
                          threadId: destinationThread,
                          messageId: "message",
                          runId: null,
                          status: "queued",
                          delivery: "queued",
                        }
                  ) as never;
                }),
            }),
            Layer.mock(Links.LinkedThreads)({}),
          ),
        ),
      ),
    ),
  );
});
