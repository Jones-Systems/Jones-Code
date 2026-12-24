import {
  EnvironmentHttpApi,
  EnvironmentAuthenticatedPrincipal,
} from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as ByteSize from "effect/ByteSize";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as VoiceReview from "./bridge.ts";

export const voiceReviewResponseHeadersLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const path = new URL(request.originalUrl, "http://environment.invalid").pathname;
      if (!path.startsWith("/api/voice-review/")) return yield* httpEffect;
      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(
          HttpServerResponse.setHeaders(response, {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          }),
        ),
      );
      return yield* httpEffect.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(VoiceReview.VOICE_REVIEW_MAX_REQUEST_BYTES),
        ),
      );
    }),
  { global: true },
);

export const voiceReviewHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voiceReview",
  Effect.fnUntraced(function* (handlers) {
    const bridge = yield* VoiceReview.VoiceReview;
    const call = <A, E>(
      run: (principal: EnvironmentAuthenticatedPrincipal["Service"]) => Effect.Effect<A, E>,
    ) => Effect.flatMap(EnvironmentAuthenticatedPrincipal, run);
    return handlers
      .handle("recent", ({ query }) =>
        call((principal) => bridge.recent(principal, query.limit ?? 50)),
      )
      .handle("registrySnapshot", ({ query }) =>
        call((principal) => bridge.registrySnapshot(principal, query.cursor, query.limit ?? 50)),
      )
      .handle("registryWorkstreams", () =>
        call((principal) => bridge.registryWorkstreams(principal)),
      )
      .handle("registryEvents", ({ query }) =>
        call((principal) => bridge.registryEvents(principal, query.after ?? 0, query.limit ?? 50)),
      )
      .handle("correctAssociation", ({ payload }) =>
        call((principal) => bridge.correctAssociation(principal, payload)),
      )
      .handle("correctLabel", ({ payload }) =>
        call((principal) => bridge.correctLabel(principal, payload)),
      )
      .handle("diagnostics", ({ params }) =>
        call((principal) => bridge.diagnostics(principal, params.id)),
      )
      .handle("list", ({ query }) =>
        call((principal) => bridge.list(principal, query.scope ?? "pending", query.limit ?? 50)),
      )
      .handle("get", ({ params }) => call((principal) => bridge.get(principal, params.id)))
      .handle("pause", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "pause", payload)),
      )
      .handle("play", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "play", payload)),
      )
      .handle("editBegin", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "edit-begin", payload)),
      )
      .handle("editSave", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "edit-save", payload)),
      )
      .handle("editCancel", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "edit-cancel", payload)),
      )
      .handle("sendNow", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "send-now", payload)),
      )
      .handle("sendOptions", ({ params }) =>
        call((principal) => bridge.sendOptions(principal, params.id)),
      )
      .handle("sendReviewed", ({ params, payload }) =>
        call((principal) => bridge.sendReviewed(principal, params.id, payload)),
      )
      .handle("holdSettings", () => call((principal) => bridge.holdSettings(principal)))
      .handle("updateHoldSettings", ({ payload }) =>
        call((principal) => bridge.updateHoldSettings(principal, payload)),
      )
      .handle("delete", ({ params, payload }) =>
        call((principal) => bridge.mutate(principal, params.id, "delete", payload)),
      );
  }),
);
