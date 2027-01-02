import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  authScopeRequiredResponse,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  ERROR_DESK_ROUTE,
  type ErrorDeskFailure,
  ErrorDeskRequest,
} from "@t3tools/contracts/jones/errorDesk";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { failEnvironmentInternal, requireEnvironmentScope } from "../../auth/http.ts";
import * as ErrorDesk from "./ErrorDesk.ts";
import * as Fixer from "./Fixer.ts";

const MAX_BODY_BYTES = ByteSize.bytes(32 * 1024);
const decodeRequest = Schema.decodeUnknownEffect(ErrorDeskRequest);

const respond = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
const refuse = (status: number, failure: ErrorDeskFailure) => respond(failure, status);

const handlePost = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* Effect.option(auth.authenticateHttpRequest(request));
  if (Option.isNone(session))
    return refuse(401, { code: "unauthenticated", message: "Authentication required." });
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodeRequest),
    Effect.option,
  );
  if (Option.isNone(input))
    return refuse(400, { code: "invalid_request", message: "The request could not be read." });
  const { action } = input.value;
  const scope =
    action === "list" || action === "show" || action === "status" || action === "preview-report"
      ? AuthOrchestrationReadScope
      : AuthOrchestrationOperateScope;
  if (!session.value.scopes.includes(scope))
    return respond({ code: "scope_required", ...authScopeRequiredResponse(scope) }, 403);
  const desk = yield* ErrorDesk.ErrorDesk;
  const fixer = yield* Fixer.ErrorDeskFixer;
  const asked = input.value;
  return yield* Effect.gen(function* () {
    return asked.action === "start" ? yield* fixer.start(asked) : yield* desk.handle(asked);
  }).pipe(
    Effect.map((result) => respond(result)),
    Effect.catchTags({
      ErrorDeskRefused: (error) =>
        Effect.succeed(
          refuse(error.code === "not_found" ? 404 : 409, {
            code: error.code,
            message: error.message,
          }),
        ),
      FixerRefused: ({ code, message, threadId, prUrl }) =>
        Effect.succeed(
          refuse(code === "not_found" ? 404 : 409, {
            code,
            message,
            ...(threadId === undefined ? {} : { threadId }),
            ...(prUrl === undefined ? {} : { prUrl }),
          }),
        ),
    }),
    Effect.catch((cause) =>
      Effect.logWarning("Error Desk request failed", { action, cause }).pipe(
        Effect.as(
          refuse(500, { code: "unavailable", message: "The Error Desk could not be read." }),
        ),
      ),
    ),
  );
});

export const routeLayer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const services = yield* Effect.context<
      EnvironmentAuth.EnvironmentAuth | ErrorDesk.ErrorDesk | Fixer.ErrorDeskFixer
    >();
    yield* router.add("POST", ERROR_DESK_ROUTE, Effect.provideContext(handlePost, services));
  }),
);

/** Desktops report here through their app's connection, so it is part of the environment's API. */
export const superwhisperHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "errorDesk",
  Effect.fnUntraced(function* (handlers) {
    const desk = yield* ErrorDesk.ErrorDesk;
    return handlers.handle(
      "reportSuperwhisper",
      Effect.fn("errorDesk.reportSuperwhisper")(function* ({ payload }) {
        yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
        yield* desk
          .recordSuperwhisperLosses(payload)
          .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
        return {};
      }),
    );
  }),
);

/** The routes and the collector share one desk, so `status` shows the running collector. */
export const layer = Layer.mergeAll(
  routeLayer,
  superwhisperHttpApiLayer,
  ErrorDesk.collectorLayer,
).pipe(Layer.provide(Layer.merge(ErrorDesk.layer, Fixer.layer)));
