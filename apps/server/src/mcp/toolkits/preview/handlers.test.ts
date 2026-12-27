import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type PreviewAutomationRequest,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { ActionReceipts } from "../../../jones/previewActions/ActionReceipts.ts";
import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const withPreviewScope = Function.flow(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: 1,
  }),
  Effect.provide(
    Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.effect("preview_open navigates the opened tab to a dev server in one tool call", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("opened-tab");
    const target = {
      kind: "environment-port" as const,
      port: 3000,
      path: "/settings?tab=account",
    };
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "http://localhost:3000/settings?tab=account",
      title: "Settings",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "open" ? { ...status, url: "about:blank" } : status,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const results = yield* toolkit
      .handle("preview_open", {
        url: "http://localhost:3000",
        target,
        open: false,
        reuseExistingTab: false,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toEqual(status);
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
      { operation: "open", input: { open: false, show: false, reuseExistingTab: false } },
      { operation: "navigate", input: { target } },
    ]);
    expect(requests[1]?.tabId).toBe(tabId);
    expect(requests[1]?.tabIdExplicit).toBe(true);
  }).pipe(withPreviewScope),
);

// Jones: a secretRef is a handle, not the secret, and must never reach a page or come back.
it.effect("preview tools refuse a secretRef anywhere in their input without repeating it", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const requests: PreviewAutomationRequest[] = [];
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: { completed: true },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const call = (name: string, input: unknown) =>
      toolkit.handle(name as "preview_act", input as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)!),
      );
    const hex = "0123456789abcdef".repeat(2);
    const ref = `secret-ref:${hex}`;
    for (const [name, input] of [
      ["preview_act", { action: "type", text: ref }],
      ["preview_act", { action: "type", text: `token ${ref.toUpperCase()} end` }],
      // Refused before the action's own decoding, whose error could quote a misplaced value.
      ["preview_act", { action: "click", text: ref }],
      ["preview_evaluate", { expression: `document.querySelector("#password").value = "${ref}"` }],
      [
        "preview_navigate",
        { url: `https://example.test/sign-in?token=${encodeURIComponent(ref)}` },
      ],
      ["preview_wait_for", { text: ref }],
      ["preview_open", { url: `https://example.test/${ref}` }],
      ["preview_dialog", { accept: true, promptText: ref }],
    ] as const) {
      const refused = yield* call(name, input).pipe(Effect.flip);
      expect(refused, `${name} ${JSON.stringify(input).length}`).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message: expect.stringContaining("contains a secretRef"),
      });
      expect(`${refused.message} ${JSON.stringify(refused)}`).not.toContain(hex);
    }
    expect(requests).toEqual([]);
    // Text that only mentions the prefix, or a different length of hex, is ordinary text.
    for (const text of [
      "Paste your secret-ref: here",
      `secret-ref:${hex.slice(1)}`,
      `secret-ref:${hex}0`,
    ]) {
      const typed = yield* call("preview_act", { action: "type", text });
      expect(typed.isFailure).toBe(false);
    }
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual(
      expect.arrayContaining([
        { operation: "type", input: { text: "Paste your secret-ref: here" } },
      ]),
    );
  }).pipe(withPreviewScope),
);

describe("claimPreviewRecording", () => {
  it.effect("overlapping and repeated claims return the same retained recording", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const claim = claimPreviewRecording(ThreadId.make("thread-1"), response);
      const [first, second] = yield* Effect.all([claim, claim], { concurrency: "unbounded" });
      expect(first).toEqual(second);
      expect(yield* claim).toEqual(first);
      expect(yield* fileSystem.readFileString(first.path)).toBe("video!");
      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      const wrongThread = yield* claimPreviewRecording(ThreadId.make("thread-2"), response).pipe(
        Effect.result,
      );
      expect(wrongThread._tag).toBe("Failure");
      const wrongPath = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        ...response,
        uploadedAttachmentId: `../${uploadedAttachmentId}`,
      }).pipe(Effect.result);
      expect(wrongPath._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("rejects an incomplete uploaded recording and keeps the pending file", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 5,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const failure = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
        Effect.flip,
      );
      expect(failure._tag).toBe("PreviewAutomationRecordingTransferError");
      expect(yield* fileSystem.exists(pendingPath)).toBe(true);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});

// Jones: exercise receipt encoding and the existing per-action decoder together.
it.effect(
  "the toolkit returns only a bounded receipt, never the original page result or error text",
  () =>
    Effect.gen(function* () {
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const { environmentId } = yield* McpInvocationContext.McpInvocationContext;
      const clientId = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
      const lookup = { tabId: PreviewTabId.make("tab"), actionId: "submit" };
      const ledger = new ActionReceipts(() => true);
      const connected = yield* Deferred.make<void>();
      const events = yield* broker.connect({ clientId, environmentId }, { actionReceipts: ledger });
      const requests: PreviewAutomationRequest[] = [];
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        const { request } = event;
        requests.push(request);
        const outcome =
          request.operation === "navigate"
            ? {
                ok: false,
                error: {
                  _tag: "PreviewAutomationTimeoutError",
                  message: "sensitive page",
                  detail: { reason: "private URL" },
                },
              }
            : { ok: true, result: { private: "page" } };
        if (outcome.ok) ledger.begin(request);
        ledger.finish(request, outcome);
        return broker.respond({
          clientId,
          connectionId: event.connectionId,
          requestId: request.requestId,
          ...outcome,
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
      const toolkit = yield* PreviewStandardToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
      );
      const call = (
        name: "preview_act" | "preview_status" | "preview_navigate" | "preview_evaluate",
        args: unknown,
      ) =>
        toolkit.handle(name, args as never).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)!.encodedResult),
        );
      const input = { ...lookup, action: "type", text: "fixture passphrase" };
      expect(
        yield* call("preview_act", {
          action: "type",
          text: input.text,
          actionId: lookup.actionId,
        }).pipe(Effect.asVoid, Effect.flip),
      ).toMatchObject({ code: "invalid_request" });
      expect(
        yield* call("preview_status", { actionId: lookup.actionId }).pipe(
          Effect.asVoid,
          Effect.flip,
        ),
      ).toMatchObject({ code: "invalid_request" });
      yield* call("preview_act", input);
      expect(yield* call("preview_status", lookup)).toEqual({ state: "completed" });
      expect(yield* call("preview_act", input)).toEqual({ state: "completed" });
      for (const change of [{ text: "changed" }, { action: "press", key: "Enter" }]) {
        const conflict = yield* call("preview_act", { ...input, ...change }).pipe(
          Effect.asVoid,
          Effect.flip,
        );
        expect(conflict).toMatchObject({ code: "action_id_conflict" });
        expect(JSON.stringify(conflict)).not.toContain("passphrase");
      }
      const failed = { ...lookup, actionId: "nav" };
      const navigate = call("preview_navigate", { ...failed, url: "https://example.test" });
      yield* navigate.pipe(Effect.asVoid, Effect.flip);
      const failure = { state: "failed", errorCode: "timeout" };
      expect(yield* call("preview_status", failed)).toEqual(failure);
      expect(yield* navigate).toEqual(failure);
      const evaluate = call("preview_evaluate", {
        ...lookup,
        actionId: "eval",
        expression: "document.title",
      });
      expect(yield* evaluate).toEqual({ value: { private: "page" } });
      expect(yield* evaluate).toEqual({ state: "completed" });
      expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
        { operation: "type", input: { text: input.text } },
        { operation: "navigate", input: { url: "https://example.test" } },
        { operation: "evaluate", input: { expression: "document.title" } },
      ]);
    }).pipe(withPreviewScope),
);
