import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import { expect, it, vi } from "vite-plus/test";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentAuthInvalidError,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { voiceReviewHttpApiLayer, voiceReviewResponseHeadersLayer } from "./http.ts";
import * as VoiceReview from "./bridge.ts";
import { voiceReviewConfigFromEnv } from "./config.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.voiceReview) {}
const auth = Layer.succeed(EnvironmentAuthenticatedAuth, (handler) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authorization = request.headers.authorization;
    const writer = authorization === "Bearer owner";
    if (!writer && authorization !== "Bearer reader")
      return yield* new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: authorization ? "invalid_credential" : "missing_credential",
        traceId: "test",
      });
    return yield* handler.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: AuthSessionId.make(writer ? "owner" : "reader"),
        subject: "generic-subject",
        method: "bearer-access-token",
        scopes: new Set<AuthEnvironmentScope>(
          writer ? ["orchestration:read", "orchestration:operate"] : ["orchestration:read"],
        ),
      }),
    );
  }),
);
const makeApp = (
  serviceLayer = VoiceReview.layer.pipe(Layer.provide(VoiceReview.dependenciesLayer)),
  authLayer = auth,
) =>
  HttpRouter.toWebHandler(
    HttpApiBuilder.layer(TestApi).pipe(
      Layer.provide(voiceReviewHttpApiLayer.pipe(Layer.provide(serviceLayer))),
      Layer.provide(authLayer),
      Layer.provide(voiceReviewResponseHeadersLayer),
      Layer.provide(HttpPlatform.layer.pipe(Layer.provide(NodeServices.layer))),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    ),
    { disableLogger: true },
  );

it("serves closed unconfigured and scope-denied responses with no-store, without broker access", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  vi.stubEnv("T3CODE_VOICE_REVIEW_BROKER_URL", "");
  let app = makeApp();
  try {
    expect((await app.handler(new Request("http://local/api/voice-review/drafts"))).status).toBe(
      401,
    );
    const response = await app.handler(
      new Request("http://local/api/voice-review/drafts", {
        headers: { authorization: "Bearer owner" },
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ _tag: "VoiceReviewNotConfiguredError" });
    await app.dispose();
    vi.stubEnv("T3CODE_VOICE_REVIEW_BROKER_URL", "http://127.0.0.1:7000");
    vi.stubEnv("T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE", "/not-read");
    vi.stubEnv("T3CODE_VOICE_REVIEW_SOURCE_ID", "microphone");
    vi.stubEnv("T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS", '["owner"]');
    app = makeApp(
      undefined,
      Layer.succeed(EnvironmentAuthenticatedAuth, (handler) =>
        handler.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: AuthSessionId.make("other"),
            subject: "generic-subject",
            method: "bearer-access-token",
            scopes: new Set<AuthEnvironmentScope>(),
          }),
        ),
      ),
    );
    const denied = await app.handler(
      new Request("http://local/api/voice-review/drafts", {
        headers: { authorization: "Bearer other" },
      }),
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ _tag: "VoiceReviewForbiddenError" });
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.dispose();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
it("rejects strict mutation and list-window violations before credential or broker access", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const app = makeApp();
  try {
    for (const payload of [
      { expected_revision: true },
      { expected_revision: "1" },
      { expected_revision: 0 },
      { expected_revision: 1, broker_url: "https://evil.test" },
    ]) {
      const response = await app.handler(
        new Request("http://local/api/voice-review/drafts/capture/pause", {
          method: "POST",
          headers: { authorization: "Bearer owner", "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(
      (
        await app.handler(
          new Request("http://local/api/voice-review/drafts?limit=201", {
            headers: { authorization: "Bearer owner" },
          }),
        )
      ).status,
    ).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.dispose();
    vi.unstubAllGlobals();
  }
});

it("protects both reviewed-send endpoints and rejects malformed reviewed sends before broker access", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const config = voiceReviewConfigFromEnv({
    T3CODE_VOICE_REVIEW_BROKER_URL: "http://127.0.0.1:7000",
    T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: "/not-read",
    T3CODE_VOICE_REVIEW_SOURCE_ID: "microphone",
  });
  const app = makeApp(
    VoiceReview.layer.pipe(
      Layer.provide(Layer.succeed(VoiceReview.VoiceReviewDependencies, { config, fetcher })),
    ),
  );
  const draftUrl = "http://local/api/voice-review/drafts/capture";
  const send = (headers: Headers, payload: unknown, action = "send-reviewed") =>
    app.handler(
      new Request(`${draftUrl}/${action}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      }),
    );
  const valid = { expected_revision: 1, workstream_id: null };
  try {
    for (const [authorization, status] of [
      [null, 401],
      ["Bearer wrong", 401],
      ["Bearer reader", 403],
    ] as const) {
      const headers = new Headers({ "content-type": "application/json" });
      if (authorization !== null) headers.set("authorization", authorization);
      const probe = await app.handler(new Request(`${draftUrl}/send-options`, { headers }));
      expect(probe.status).toBe(status);
      expect(probe.headers.get("cache-control")).toBe("no-store");
      expect((await send(headers, valid)).status).toBe(status);
    }
    const owner = new Headers({
      authorization: "Bearer owner",
      "content-type": "application/json",
    });
    for (const invalid of [{ expected_revision: 1 }, { ...valid, edit_handle: null }]) {
      expect((await send(owner, invalid)).status).toBe(400);
    }
    expect((await send(owner, valid, "send-now")).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.dispose();
  }
});

it("delegates authenticated draft reads to the injected domain service", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const list = vi.fn(() => Effect.succeed({ server_now: "2026-10-02T00:00:00Z", drafts: [] }));
  const app = makeApp(
    Layer.succeed(VoiceReview.VoiceReview, {
      recent: () => Effect.die("unexpected recent"),
      registrySnapshot: () => Effect.die("unexpected registrySnapshot"),
      registryWorkstreams: () => Effect.die("unexpected registryWorkstreams"),
      registryEvents: () => Effect.die("unexpected registryEvents"),
      correctAssociation: () => Effect.die("unexpected correctAssociation"),
      correctLabel: () => Effect.die("unexpected correctLabel"),
      diagnostics: () => Effect.die("unexpected diagnostics"),
      list,
      get: () => Effect.die("unexpected get"),
      mutate: () => Effect.die("unexpected mutation"),
      sendOptions: () => Effect.die("unexpected sendOptions"),
      sendReviewed: () => Effect.die("unexpected sendReviewed"),
      holdSettings: () => Effect.die("unexpected holdSettings"),
      updateHoldSettings: () => Effect.die("unexpected updateHoldSettings"),
    }),
  );
  try {
    const response = await app.handler(
      new Request("http://local/api/voice-review/drafts?scope=recent&limit=7", {
        headers: { authorization: "Bearer owner" },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ server_now: "2026-10-02T00:00:00Z", drafts: [] });
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "owner" }), "recent", 7);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.dispose();
    vi.unstubAllGlobals();
  }
});

it("serves review time reads and strict updates through the domain service", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const view = { source_id: "fixture", hold_seconds: 30, revision: 1 };
  const holdSettings = vi.fn(() => Effect.succeed(view));
  const updateHoldSettings = vi.fn(
    (_principal: unknown, payload: { hold_seconds: number; expected_revision: number }) =>
      Effect.succeed({ ...view, hold_seconds: payload.hold_seconds, revision: 2 }),
  );
  const app = makeApp(
    Layer.succeed(VoiceReview.VoiceReview, {
      recent: () => Effect.die("unexpected recent"),
      registrySnapshot: () => Effect.die("unexpected registrySnapshot"),
      registryWorkstreams: () => Effect.die("unexpected registryWorkstreams"),
      registryEvents: () => Effect.die("unexpected registryEvents"),
      correctAssociation: () => Effect.die("unexpected correctAssociation"),
      correctLabel: () => Effect.die("unexpected correctLabel"),
      diagnostics: () => Effect.die("unexpected diagnostics"),
      list: () => Effect.die("unexpected list"),
      get: () => Effect.die("unexpected get"),
      mutate: () => Effect.die("unexpected mutation"),
      sendOptions: () => Effect.die("unexpected sendOptions"),
      sendReviewed: () => Effect.die("unexpected sendReviewed"),
      holdSettings,
      updateHoldSettings,
    }),
  );
  const put = (body: unknown) =>
    app.handler(
      new Request("http://local/api/voice-review/settings", {
        method: "PUT",
        headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  try {
    const read = await app.handler(
      new Request("http://local/api/voice-review/settings", {
        headers: { authorization: "Bearer reader" },
      }),
    );
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual(view);
    // A client never names the source, and values stay within 0–30 seconds.
    for (const invalid of [
      { hold_seconds: 31, expected_revision: 1 },
      { hold_seconds: -1, expected_revision: 1 },
      { hold_seconds: 1.5, expected_revision: 1 },
      { hold_seconds: 10, expected_revision: 0 },
      { hold_seconds: 10, expected_revision: 1, source_id: "other" },
    ]) {
      expect((await put(invalid)).status).toBe(400);
    }
    expect(updateHoldSettings).not.toHaveBeenCalled();
    const saved = await put({ hold_seconds: 0, expected_revision: 1 });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ...view, hold_seconds: 0, revision: 2 });
    expect(updateHoldSettings).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "owner" }),
      { hold_seconds: 0, expected_revision: 1 },
    );
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.dispose();
    vi.unstubAllGlobals();
  }
});

it("leaves the removed device identity route unavailable without broker access", async () => {
  const fetcher = vi.fn();
  const app = makeApp(
    VoiceReview.layer.pipe(
      Layer.provide(Layer.succeed(VoiceReview.VoiceReviewDependencies, { config: null, fetcher })),
    ),
  );
  try {
    const response = await app.handler(
      new Request("http://local/api/voice-review/self-identity", {
        headers: { authorization: "Bearer owner" },
      }),
    );
    expect(response.status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.dispose();
  }
});
