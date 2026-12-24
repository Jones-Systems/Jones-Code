import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as HostStatus from "./HostStatus.ts";

export const hostStatusHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "hostStatus",
  (handlers) =>
    Effect.gen(function* () {
      const hostStatus = yield* HostStatus.HostStatus;
      return handlers.handle(
        "snapshot",
        Effect.fn("environment.hostStatus.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
          );
          return yield* hostStatus
            .snapshot()
            .pipe(Effect.catchDefect((cause) => failEnvironmentInternal("internal_error", cause)));
        }),
      );
    }),
);
