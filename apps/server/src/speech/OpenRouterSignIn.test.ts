import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { expect } from "vite-plus/test";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";

const setup = (
  respond: (body: Record<string, string>) => Response,
  answered: Effect.Effect<void> = Effect.void,
) => {
  const exchanges: Array<{ url: string; body: Record<string, string> }> = [];
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : {};
        exchanges.push({ url: request.url, body });
        return HttpClientResponse.fromWeb(request, respond(body));
      }).pipe(Effect.tap(() => answered)),
    ),
  );
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest();
  const cloudLayer = CloudSpeech.layer.pipe(
    Layer.provide(SecretResolverLayer.layer),
    Layer.provide(httpLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
  );
  const layer = OpenRouterSignIn.layer.pipe(
    Layer.provideMerge(cloudLayer),
    Layer.provide(httpLayer),
    Layer.provideMerge(NodeCrypto.layer),
  );
  return { exchanges, layer };
};

it.effect("saves the key OpenRouter returns for a started sign-in, once", () => {
  const fake = setup(() => Response.json({ key: "sk-or-v1-signed-in" }));
  return Effect.gen(function* () {
    const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
    const { authorizationUrl, state } = yield* signIn.start({
      callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
      label: "T3 Code (Laptop)",
    });
    const url = new URL(authorizationUrl);
    expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
    expect(url.searchParams.get("callback_url")).toBe(
      "http://localhost:7243/api/voice/cloud/openrouter/callback",
    );
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("key_label")).toBe("T3 Code (Laptop)");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(yield* signIn.status(state)).toBe("pending");

    yield* signIn.finish(state, "returned-code");
    expect(yield* signIn.status(state)).toBe("signed-in");
    const [exchange] = fake.exchanges;
    expect(exchange?.url).toBe("https://openrouter.ai/api/v1/auth/keys");
    expect(exchange?.body).toMatchObject({ code: "returned-code", code_challenge_method: "S256" });
    // The verifier sent is the one the challenge was made from.
    const digest = yield* Digest.Digest;
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(exchange!.body.code_verifier)),
    );
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    const settings = yield* ServerSettings.ServerSettingsService;
    const cloud = yield* CloudSpeech.CloudSpeech;
    expect(yield* cloud.configured()).toMatchObject({ openrouter: true });
    expect((yield* settings.getSettings).cloudSpeechCredentials.openrouter).toBe(
      "sk-or-v1-signed-in",
    );

    // A state works once, so a replayed callback cannot save another key.
    const replay = yield* signIn.finish(state, "returned-code").pipe(Effect.flip);
    expect(replay.reason).toBe("expired");
    expect(fake.exchanges).toHaveLength(1);
    // The replay does not change how the real sign-in ended.
    expect(yield* signIn.status(state)).toBe("signed-in");
  }).pipe(Effect.provide(fake.layer));
});

it.effect("asks for a code to paste without a callback, and reports a refused code", () => {
  const fake = setup(() => new Response("Invalid code or code_verifier", { status: 403 }));
  return Effect.gen(function* () {
    const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
    const { authorizationUrl, state } = yield* signIn.start({ callbackUrl: null, label: "T3" });
    expect(new URL(authorizationUrl).searchParams.has("callback_url")).toBe(false);
    const refused = yield* signIn.finish(state, "typo").pipe(Effect.flip);
    expect(refused.reason).toBe("rejected");
    expect(yield* signIn.status(state)).toBe("rejected");
    expect(yield* signIn.status("never-started")).toBe("expired");
    const cloud = yield* CloudSpeech.CloudSpeech;
    expect((yield* cloud.configured()).openrouter).toBe(false);
    expect((yield* signIn.finish("never-started", "code").pipe(Effect.flip)).reason).toBe(
      "expired",
    );
  }).pipe(Effect.provide(fake.layer));
});

it.effect("coming back before OpenRouter answers waits for how the sign-in ends", () =>
  Effect.gen(function* () {
    const asked = yield* Queue.unbounded<void>();
    const answered = yield* Deferred.make<void>();
    const fake = setup(
      () => Response.json({ key: "sk-or-v1-signed-in" }),
      Queue.offer(asked, undefined).pipe(Effect.andThen(Deferred.await(answered))),
    );
    yield* Effect.gen(function* () {
      const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
      const comeBackEarly = Effect.fnUntraced(function* () {
        const { state } = yield* signIn.start({ callbackUrl: null, label: "T3" });
        const finishing = yield* signIn.finish(state, "returned-code").pipe(Effect.forkChild);
        yield* Queue.take(asked);
        const status = yield* signIn
          .status(state)
          .pipe(Effect.forkChild({ startImmediately: true }));
        return { state, finishing, status };
      });

      // Closing the browser tab first ends the sign-in.
      const closed = yield* comeBackEarly();
      yield* Fiber.interrupt(closed.finishing);
      expect(yield* Fiber.join(closed.status)).toBe("expired");

      const slow = yield* comeBackEarly();
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(slow.status)).toBe("pending");

      const saved = yield* comeBackEarly();
      yield* Deferred.succeed(answered, undefined);
      expect(yield* Fiber.join(saved.status)).toBe("signed-in");
      yield* Fiber.join(slow.finishing);
      expect(yield* signIn.status(slow.state)).toBe("signed-in");
    }).pipe(Effect.provide(fake.layer));
  }),
);
