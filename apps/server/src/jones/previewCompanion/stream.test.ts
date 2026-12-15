/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthSessionId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { mockSessionInvalidation } from "../auth/SessionInvalidation.testkit.ts";
import * as ServerBrowser from "../../preview/ServerBrowser.ts";
import * as ServerBrowserStream from "../../preview/ServerBrowserStream.ts";
import { CompanionHostUnavailable } from "./CompanionHostRegistry.ts";
import { companionCloseReason } from "./streamCloseReason.ts";
import {
  CompanionFrameDecoder,
  CompanionFrameError,
  encodeFrames,
  CHUNK_BYTES,
  MAX_MESSAGE_BYTES,
} from "./framing.ts";

it.live("closes the real stream socket with 4504 and bounded host status", () =>
  Effect.gen(function* () {
    const hostId = "m".repeat(64);
    const auth = Layer.merge(
      Layer.mock(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("test"),
            subject: "human",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationReadScope],
          }),
      }),
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "fixture-session",
        legacyCookieName: undefined,
        ...mockSessionInvalidation(),
      }),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(
        ServerBrowserStream.routeLayer.pipe(
          Layer.provide(
            Layer.mock(ServerBrowser.ServerBrowser, {
              attachViewer: () =>
                Effect.fail(
                  new ServerBrowser.ServerBrowserLaunchError({
                    cause: new CompanionHostUnavailable({
                      hostId,
                      label: "😀".repeat(32),
                      state: "offline",
                    }),
                  }),
                ),
            }),
          ),
          Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(auth)),
    );
    const origin = HttpServer.formatAddress(
      Context.get(services, HttpServer.HttpServer).address,
    ).replace(/^http/, "ws");
    const closed = Promise.withResolvers<CloseEvent>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(`${origin}/api/preview-stream/ws?threadId=thread&tabId=tab`)),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.addEventListener("close", closed.resolve);
    socket.addEventListener("error", () => closed.reject(new Error("stream upgrade failed")));
    const result = yield* Effect.promise(() => closed.promise);
    expect(result.code).toBe(4504);
    expect(new TextEncoder().encode(result.reason).byteLength).toBeLessThanOrEqual(123);
    expect(JSON.parse(result.reason)).toMatchObject({ hostId, state: "offline" });
  }).pipe(Effect.scoped),
);

describe("companion close reason", () => {
  it.each(["offline", "timeout", "unknown"] as const)(
    "bounds complete JSON for %s without losing host identity",
    (state) => {
      for (const label of [
        "a".repeat(64),
        "漢".repeat(64),
        "😀".repeat(32),
        '"\\'.repeat(32),
        "\n\t\u0000".repeat(20),
        "\ud800".repeat(64),
        "👩‍💻".repeat(12),
        "e\u0301".repeat(32),
      ]) {
        const cause = new CompanionHostUnavailable({ hostId: "h".repeat(64), label, state });
        const reason = companionCloseReason(cause)!;
        expect(new TextEncoder().encode(reason).byteLength).toBeLessThanOrEqual(123);
        const decoded = JSON.parse(reason);
        expect(decoded.hostId).toBe(cause.hostId);
        expect(decoded.state).toBe(state);
        if (state === "unknown") expect(decoded.label).toBe("");
        else if (decoded.label !== "") {
          const prefix = decoded.label.endsWith("…") ? decoded.label.slice(0, -1) : decoded.label;
          expect(label.trim().startsWith(prefix)).toBe(true);
          expect(Array.from(label.trim()).slice(0, Array.from(prefix).length).join("")).toBe(
            prefix,
          );
        }
      }
    },
  );
  it("preserves fitting labels and ignores other launch failures", () => {
    expect(
      JSON.parse(
        companionCloseReason(
          new CompanionHostUnavailable({ hostId: "mini", label: " Mini ", state: "offline" }),
        )!,
      ).label,
    ).toBe("Mini");
    expect(companionCloseReason(new Error("browser launch"))).toBeUndefined();
  });
});

describe("companion stream framing", () => {
  describe("companion framing", () => {
    it("round-trips large CDP payloads without splitting Unicode scalars", () => {
      const message = {
        type: "browser",
        event: { type: "cdp", threadId: "t", tabId: "p", message: '😀\\"'.repeat(80_000) },
      } as const;
      const frames = encodeFrames(message, "screen");
      expect(frames.length).toBeGreaterThan(1);
      const decoder = new CompanionFrameDecoder();
      for (const frame of frames.slice(0, -1)) {
        expect(new TextEncoder().encode(JSON.parse(frame).data).length).toBeLessThanOrEqual(
          CHUNK_BYTES,
        );
        expect(decoder.accept(frame)).toBeUndefined();
      }
      expect(decoder.accept(frames.at(-1)!)).toEqual(message);
    });
    it.each([
      { name: "missing first chunk", parts: [{ index: 1 }] },
      { name: "duplicate chunk", parts: [{ index: 0 }, { index: 0 }] },
      { name: "interleaved identity", parts: [{ index: 0 }, { index: 1, id: "other" }] },
      { name: "UTF-8 overflow", parts: [{ index: 0, data: "😀".repeat(CHUNK_BYTES / 2) }] },
    ])("rejects $name", ({ parts }) => {
      const decoder = new CompanionFrameDecoder();
      expect(() => {
        for (const part of parts)
          decoder.accept(
            JSON.stringify({ type: "chunk", id: "x", final: false, data: "x", ...part }),
          );
      }).toThrow(CompanionFrameError);
    });
    it("bounds total reassembly and rejects nested chunks", () => {
      const decoder = new CompanionFrameDecoder();
      for (let index = 0; index < MAX_MESSAGE_BYTES / CHUNK_BYTES; index++)
        decoder.accept(
          JSON.stringify({
            type: "chunk",
            id: "x",
            index,
            final: false,
            data: "x".repeat(CHUNK_BYTES),
          }),
        );
      expect(() =>
        decoder.accept(
          JSON.stringify({
            type: "chunk",
            id: "x",
            index: MAX_MESSAGE_BYTES / CHUNK_BYTES,
            final: true,
            data: "x",
          }),
        ),
      ).toThrow(CompanionFrameError);
      expect(() =>
        new CompanionFrameDecoder().accept(
          JSON.stringify({
            type: "chunk",
            id: "x",
            index: 0,
            final: true,
            data: '{"type":"chunk"}',
          }),
        ),
      ).toThrow(CompanionFrameError);
    });
  });
});
