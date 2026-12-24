import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import { canonicalSendArguments } from "../remoteDelegation/shared.ts";
import { forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { canonicalJson, sha256Hex } from "../testing/PinnedFixtures.testkit.ts";
import {
  PEER,
  WIRE_FIXTURE_SCHEMA,
  clientLayer,
  recordingHttp,
  renderFixture,
  runCall,
  serveReceiver,
  SessionNames,
  wireTools,
  type CallLine,
  type FixtureLine,
  type HandlerOutcome,
  type ResponseLine,
  type WireToolName,
} from "./PeerWire.testkit.ts";

const canonicalCall = (call: CallLine): CallLine => JSON.parse(canonicalJson(call)) as CallLine;

const requestId = (request: HttpClientRequest.HttpClientRequest): unknown => {
  if (request.body._tag !== "Uint8Array") return null;
  return (JSON.parse(new TextDecoder().decode(request.body.body)) as { id?: unknown }).id ?? null;
};

/**
 * The exchanges the pinned fixtures record. Capture runs each against a live receiver; the
 * committed fixture, not this file, is what replay checks. Values are synthetic.
 */
interface Step {
  readonly note: string;
  readonly via?: CallLine["via"];
  readonly tool: WireToolName;
  readonly arguments: Record<string, unknown>;
  readonly expectedGeneration?: string;
  readonly origin?: unknown;
  readonly sender?: unknown;
  readonly context?: unknown;
  /** What the receiver's handler returns for each call of this step that reaches it. */
  readonly handler?: ReadonlyArray<HandlerOutcome>;
  /** By request index within the step: answered here instead of by the receiver. */
  readonly intercept?: Readonly<Record<number, Omit<ResponseLine, "kind" | "call" | "source">>>;
}

export interface Scenario {
  readonly name: string;
  readonly summary: string;
  readonly receiverTools?: ReadonlyArray<WireToolName>;
  readonly steps: ReadonlyArray<Step>;
}

const limits = { runtimeMode: "auto", interactionMode: "default" } as const;
const ORIGIN_ENVIRONMENT = "peer-wire-origin";
const ORIGIN_THREAD = "thread-origin-1";
const TARGET_THREAD = "thread-receiver-7";
const origin = {
  schemaVersion: "t3.linked-message-origin/v1",
  environmentId: ORIGIN_ENVIRONMENT,
  thread: { threadId: ORIGIN_THREAD, title: "Origin thread" },
};
const sender = {
  environmentId: ORIGIN_ENVIRONMENT,
  threadId: ORIGIN_THREAD,
  title: "Origin thread",
};
const context = {
  schemaVersion: "t3.linked-request-context/v1",
  sentAt: "2026-12-11T12:00:00.000Z",
  thread: { threadId: ORIGIN_THREAD, title: "Origin thread" },
  project: { projectId: "project-origin", title: "Origin project" },
};

/** The forwarded key a thread's own `send-1` becomes on the wire. */
const sendKey = forwardedRequestId(`thread:${ORIGIN_THREAD}`, "send-1");
const sendArguments = {
  threadId: TARGET_THREAD,
  message: "Status check from the origin thread.",
  mode: "auto",
  clientRequestId: sendKey,
};
const sendDigest = sha256Hex(canonicalSendArguments(sendArguments));
const sent = {
  threadId: TARGET_THREAD,
  messageId: "message-receiver-1",
  runId: "run-receiver-1",
  status: "running",
  delivery: "started",
  link: `t3-thread://${PEER.environmentId}/${TARGET_THREAD}`,
};
const ok = (success: unknown): HandlerOutcome => ({ success });
const refuse = (failure: Record<string, unknown>): HandlerOutcome => ({ failure });

const launchKey = forwardedRequestId(`thread:${ORIGIN_THREAD}`, "delegate-review-1");
const launchArguments = {
  projectId: "project-receiver",
  title: "Review the wire fixtures",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
  message: "Review the pinned peer MCP wire fixtures and report findings.",
  clientRequestId: launchKey,
  delegatedFrom: {
    environmentId: ORIGIN_ENVIRONMENT,
    threadId: ORIGIN_THREAD,
    title: "Origin thread",
  },
};
const admission = {
  id: "admission-1",
  bindingDigest: "a".repeat(64),
  status: "held",
};

const usage = (refreshed: boolean) => ({
  refreshed,
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      status: "ready",
      usageLimits: {
        checkedAt: "2026-12-11T12:00:00.000Z",
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5 hour",
            usedPercent: 42,
            resetsAt: "2026-12-11T15:00:00.000Z",
            windowDurationMins: 300,
          },
          { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 7 },
        ],
      },
      canConsumeResetCredit: false,
    },
  ],
  externalSources: [],
});

/** A synthetic JSON-RPC answer; capture gives it the id of the request it answers. */
const jsonRpc = (result: unknown) => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: { jsonrpc: "2.0", id: null, result },
});

export const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "initialize",
    summary:
      "One initialize and notifications/initialized open the session; a second call reuses it without another handshake.",
    steps: [
      {
        note: "First call opens the session.",
        tool: "t3_provider_usage_limits",
        arguments: {},
        handler: [ok({ refreshed: false, providers: [], externalSources: [] })],
      },
      {
        note: "Second call reuses the session.",
        tool: "t3_provider_usage_limits",
        arguments: {},
        handler: [ok({ refreshed: false, providers: [], externalSources: [] })],
      },
    ],
  },
  {
    name: "thread-send",
    summary:
      "t3_thread_send with its forwarded key, linked origin, sender thread and request context starts a run.",
    steps: [
      {
        note: "Accepted send.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        sender,
        context,
        handler: [ok(sent)],
      },
    ],
  },
  {
    name: "thread-send-retry",
    summary:
      "A retry with the same forwarded key gets the receipt of the original send: same message and run, nothing sent twice.",
    steps: [
      {
        note: "Original send.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        handler: [ok(sent)],
      },
      {
        note: "Retry with the same key replays the original receipt.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        handler: [ok(sent)],
      },
    ],
  },
  {
    name: "thread-send-stale",
    summary:
      "Stale conflicts: a changed link refuses before sending; a replaced target thread and a reused key with a different request are refused by the receiver.",
    steps: [
      {
        note: "The captured link generation is no longer current: refused here, nothing sent.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        expectedGeneration: "generation-0",
      },
      {
        note: "The target thread was replaced since the follow-up was captured.",
        tool: "t3_thread_send",
        arguments: { ...sendArguments, expectedThreadCreatedAt: "2026-12-01T10:00:00.000Z" },
        origin,
        handler: [
          refuse({
            code: "invalid_request",
            message: "The target thread no longer matches expectedThreadCreatedAt.",
          }),
        ],
      },
      {
        note: "The key of an accepted send reused with a different message.",
        tool: "t3_thread_send",
        arguments: { ...sendArguments, message: "A different request under the same key." },
        origin,
        handler: [
          refuse({
            code: "orchestration_error",
            message:
              "Send receipt reconciliation failed. Retain the original command key; do not resend a replacement.",
          }),
        ],
      },
    ],
  },
  {
    name: "thread-send-indeterminate",
    summary:
      "Indeterminate sends are never replayed: a proxy 502, a dropped connection and a lost session each leave the outcome unknown; the same key later returns the original receipt.",
    steps: [
      {
        note: "A tunnel answers 502 after the send left.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        intercept: {
          2: { status: 502, headers: { "content-type": "text/plain" }, text: "Bad Gateway" },
        },
      },
      {
        note: "The connection drops before the reply.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        intercept: { 0: { transportError: "connection_lost" } },
      },
      {
        note: "The receiver restarted and lost the MCP session.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        intercept: { 0: { status: 404, headers: { "content-type": "text/plain" }, text: "" } },
      },
      {
        note: "An explicit retry with the same key opens a new session and gets the original receipt.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        handler: [ok(sent)],
      },
    ],
  },
  {
    name: "thread-send-receipt-lookup",
    summary:
      "The exact SEND receipt read: refused here without its captured generation; accepted with the original result; unknown for an unrecorded key.",
    steps: [
      {
        note: "Without the captured generation the lookup is refused before anything is sent.",
        via: "lookupSendReceipt",
        tool: "t3_thread_send_receipt_lookup",
        arguments: { threadId: TARGET_THREAD, clientRequestId: sendKey, requestDigest: sendDigest },
        origin,
        expectedGeneration: "",
      },
      {
        note: "The receiver recorded the send.",
        via: "lookupSendReceipt",
        tool: "t3_thread_send_receipt_lookup",
        arguments: { threadId: TARGET_THREAD, clientRequestId: sendKey, requestDigest: sendDigest },
        origin,
        expectedGeneration: PEER.generation,
        handler: [
          ok({
            version: "jones.remote-followup-receipt/v1",
            environmentId: PEER.environmentId,
            threadId: TARGET_THREAD,
            clientRequestId: sendKey,
            requestDigest: sendDigest,
            outcome: "accepted",
            sent,
          }),
        ],
      },
      {
        note: "No receipt for this key: the outcome stays unknown and nothing is retried.",
        via: "lookupSendReceipt",
        tool: "t3_thread_send_receipt_lookup",
        arguments: {
          threadId: TARGET_THREAD,
          clientRequestId: forwardedRequestId(`thread:${ORIGIN_THREAD}`, "send-2"),
          requestDigest: "b".repeat(64),
        },
        origin,
        expectedGeneration: PEER.generation,
        handler: [
          ok({
            version: "jones.remote-followup-receipt/v1",
            environmentId: PEER.environmentId,
            threadId: TARGET_THREAD,
            clientRequestId: forwardedRequestId(`thread:${ORIGIN_THREAD}`, "send-2"),
            requestDigest: "b".repeat(64),
            outcome: "unknown",
            sent: null,
          }),
        ],
      },
    ],
  },
  {
    name: "delegate-task",
    summary:
      "delegate_task with target.environmentId travels as t3_thread_launch with delegatedFrom; a held admission is refused with its admission identity; delegate_task itself is refused to a linked caller.",
    steps: [
      {
        note: "The delegated launch is accepted.",
        tool: "t3_thread_launch",
        arguments: launchArguments,
        origin,
        expectedGeneration: PEER.generation,
        handler: [
          ok({
            threadId: "thread-receiver-delegated-1",
            projectId: "project-receiver",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
            runId: "run-receiver-delegated-1",
            status: "starting",
          }),
        ],
      },
      {
        note: "The receiving owner holds the launch for review.",
        tool: "t3_thread_launch",
        arguments: launchArguments,
        origin,
        expectedGeneration: PEER.generation,
        handler: [
          refuse({
            code: "remote_admission_pending",
            message: "This request needs input from the receiving owner.",
            remoteAdmission: admission,
          }),
        ],
      },
      {
        note: "delegate_task acts as a calling thread, which a linked caller is not.",
        tool: "delegate_task",
        arguments: { task: "Review the wire fixtures.", clientRequestId: "delegate-direct-1" },
        origin,
      },
    ],
  },
  {
    name: "remote-admission-observe-ack",
    summary:
      "The origin observes a retry attempt's launch and acknowledges its delivery; mixed selectors are rejected by the receiver's parameter schema.",
    steps: [
      {
        note: "Observe the retry attempt.",
        tool: "t3_remote_admission_observe",
        arguments: { attemptId: "attempt-1", observationKey: "observation-1" },
        handler: [
          ok({
            admission: {
              id: "admission-1",
              bindingDigest: "a".repeat(64),
              status: "dispatched",
              commandId: "command-1",
              createdAt: "2026-12-11T11:00:00.000Z",
              updatedAt: "2026-12-11T11:05:00.000Z",
            },
            result: {
              outcome: "created",
              stages: {
                creation: "confirmed",
                availability: "available",
                initialMessage: "accepted",
                preparation: "ready",
                providerProgress: "running",
              },
              threadId: "thread-receiver-delegated-1",
              recordedAt: "2026-12-11T11:05:00.000Z",
              reasonCode: "launched",
            },
          }),
        ],
      },
      {
        note: "Acknowledge the delivered wake.",
        tool: "t3_remote_admission_ack",
        arguments: {
          attemptId: "attempt-1",
          observationKey: "observation-1",
          disposition: "delivered",
        },
        handler: [ok({ acknowledged: true })],
      },
      {
        note: "Mixed selectors never reach a handler.",
        tool: "t3_remote_admission_observe",
        arguments: {
          clientRequestId: "request-1",
          attemptId: "attempt-1",
          observationKey: "observation-1",
        },
      },
    ],
  },
  {
    name: "provider-usage-limits",
    summary: "t3_provider_usage_limits with refresh returns provider windows.",
    steps: [
      {
        note: "Refresh and read one provider.",
        tool: "t3_provider_usage_limits",
        arguments: { providerInstanceId: "codex", refresh: true },
        handler: [ok(usage(true))],
      },
    ],
  },
  {
    name: "provider-usage-limits-unreported",
    summary:
      "A provider without a name or usage limits, such as a disabled one, sends null for them; the caller still reads every provider.",
    steps: [
      {
        note: "One provider reports usage and one reports none.",
        tool: "t3_provider_usage_limits",
        arguments: {},
        handler: [
          ok({
            ...usage(false),
            providers: [
              ...usage(false).providers,
              {
                instanceId: "pi",
                driver: "pi",
                displayName: null,
                enabled: false,
                status: "disabled",
                usageLimits: null,
                canConsumeResetCredit: false,
              },
            ],
          }),
        ],
      },
    ],
  },
  {
    name: "version-mismatch",
    summary:
      "Mixed versions: an older protocol is refused at initialize; an older result shape and a newer failure code are reported, not guessed; an older receiver without a tool answers Unknown tool.",
    receiverTools: (Object.keys(wireTools) as Array<WireToolName>).filter(
      (name) => name !== "t3_thread_send_receipt_lookup",
    ),
    steps: [
      {
        note: "The peer only speaks an older MCP protocol version.",
        tool: "t3_provider_usage_limits",
        arguments: {},
        intercept: {
          0: {
            ...jsonRpc({
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "T3 Code", version: "0.0.1" },
            }),
            headers: { "content-type": "application/json", "mcp-session-id": "legacy-session" },
          },
        },
      },
      {
        note: "An older receiver's send result lacks delivery.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        intercept: {
          2: jsonRpc({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  threadId: TARGET_THREAD,
                  messageId: "message-receiver-1",
                  runId: "run-receiver-1",
                  status: "running",
                }),
              },
            ],
          }),
        },
      },
      {
        note: "A newer receiver refuses with a failure code this version does not know.",
        tool: "t3_thread_send",
        arguments: sendArguments,
        origin,
        intercept: {
          0: jsonRpc({
            content: [{ type: "text", text: "Sends to this thread are paused by its owner." }],
            structuredContent: {
              code: "thread_paused",
              message: "Sends to this thread are paused by its owner.",
            },
            isError: true,
          }),
        },
      },
      {
        note: "An older receiver has no receipt lookup tool.",
        via: "lookupSendReceipt",
        tool: "t3_thread_send_receipt_lookup",
        arguments: { threadId: TARGET_THREAD, clientRequestId: sendKey, requestDigest: sendDigest },
        origin,
        expectedGeneration: PEER.generation,
      },
    ],
  },
];

/** Runs one scenario against a live receiver and returns its fixture bytes. */
export const capture = (scenario: Scenario) =>
  Effect.gen(function* () {
    const receiverTools = scenario.receiverTools ?? (Object.keys(wireTools) as Array<WireToolName>);
    const receiver = yield* serveReceiver(receiverTools);
    const sessions = new SessionNames();
    const lines: Array<FixtureLine> = [
      {
        kind: "fixture",
        schema: WIRE_FIXTURE_SCHEMA,
        name: scenario.name,
        summary: scenario.summary,
        receiverTools: [...receiverTools].toSorted(),
      },
    ];
    let current: { readonly call: number; readonly step: Step; requests: number } | undefined;
    let handled = 0;
    const http = yield* recordingHttp({
      origin: receiver.origin,
      sessions,
      intercept: (request) => {
        const synthetic = current!.step.intercept?.[current!.requests++];
        if (synthetic === undefined) return undefined;
        // A synthetic JSON-RPC answer echoes the id of the request it answers.
        const body =
          typeof synthetic.body === "object" &&
          synthetic.body !== null &&
          "jsonrpc" in synthetic.body
            ? { ...synthetic.body, id: requestId(request) }
            : synthetic.body;
        return {
          kind: "response",
          call: current!.call,
          source: "synthetic",
          ...synthetic,
          ...(body === undefined ? {} : { body }),
        };
      },
      recorded: (request, response) =>
        lines.push(
          { kind: "request", call: current!.call, ...request },
          { kind: "response", call: current!.call, ...response },
        ),
      handled: () => (receiver.consumed() > handled ? receiver.consumedAt(handled++) : undefined),
    });
    const outcomes: Array<string | null> = [];
    const client = yield* Layer.build(clientLayer(http, receiver.origin, outcomes));
    for (const [index, step] of scenario.steps.entries()) {
      for (const outcome of step.handler ?? []) receiver.script(step.tool, outcome);
      // Replay reads the call back from canonical JSON; capture sends exactly that, key order included.
      const call: CallLine = canonicalCall({
        kind: "call",
        call: index,
        note: step.note,
        via: step.via ?? "call",
        tool: step.tool,
        arguments: step.arguments,
        limits,
        ...(step.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: step.expectedGeneration }),
        ...(step.origin === undefined ? {} : { origin: step.origin }),
        ...(step.sender === undefined ? {} : { sender: step.sender }),
        ...(step.context === undefined ? {} : { context: step.context }),
      });
      lines.push(call);
      current = { call: index, step, requests: 0 };
      const outcome = yield* runCall(call, outcomes).pipe(Effect.provide(client));
      lines.push({ kind: "outcome", call: index, ...outcome });
      if (receiver.unconsumed() !== 0)
        return yield* Effect.die(`${scenario.name} step ${index}: a scripted outcome went unused`);
    }
    return renderFixture(lines);
  });
