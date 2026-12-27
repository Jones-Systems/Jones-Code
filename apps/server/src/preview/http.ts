import { AuthOrchestrationReadScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as ThreadBrowser from "./ThreadBrowser.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "preview",
  Effect.fnUntraced(function* (handlers) {
    const threadBrowser = yield* ThreadBrowser.ThreadBrowser;
    return handlers
      .handle(
        "status",
        Effect.fn("environment.preview.status")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return (
            threadBrowser.status?.(args.query.threadId) ??
            (yield* failEnvironmentInternal("preview_status_failed"))
          );
        }),
      )
      .handle(
        "open",
        Effect.fn("environment.preview.open")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthPreviewOperateScope);
          return yield* threadBrowser.open(args.payload).pipe(
            Effect.map((receipt) => (typeof receipt === "string" ? { target: receipt } : receipt)),
            traceLocalHandlerWork,
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (cause._tag === "PreviewProfileError")
                  return yield* failEnvironmentInvalidRequest(
                    "managed_chrome_requires_profile_chooser",
                  );
                return yield* failEnvironmentInternal("preview_open_failed", cause);
              }),
            ),
          );
        }),
      );
  }),
);
