import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  authScopeRequiredResponse,
} from "@t3tools/contracts/auth";
import {
  UI_VARIATIONS_LIST_ROUTE,
  UI_VARIATIONS_REMOVE_ROUTE,
  UI_VARIATIONS_SELECT_ROUTE,
  UiVariationRemoveInputSchema,
  UiVariationSelectInputSchema,
  type UiVariationsSnapshot,
} from "@t3tools/contracts/jones/uiVariations";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { buildUiVariationCookieHeader, readSelectedUiVariationCookie } from "./staticOverride.ts";
import * as UiVariationsService from "./UiVariationsService.ts";

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const MAX_BODY_BYTES = ByteSize.bytes(8 * 1024);
const decodeSelectInput = Schema.decodeUnknownEffect(UiVariationSelectInputSchema);
const decodeRemoveInput = Schema.decodeUnknownEffect(UiVariationRemoveInputSchema);

const authorize = Effect.fn("UiVariations.authorize")(function* (action: "read" | "write") {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* Effect.option(auth.authenticateHttpRequest(request));
  if (session._tag === "None") {
    return HttpServerResponse.jsonUnsafe(
      { code: "unauthenticated", message: "Authentication required." },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }
  // Every successful response includes the host directory and variation paths.
  const required =
    action === "read"
      ? [AuthFilesystemReadScope]
      : [AuthFilesystemReadScope, AuthFilesystemWriteScope];
  const missing = required.find((permission) => !session.value.scopes.includes(permission));
  return missing === undefined
    ? null
    : HttpServerResponse.jsonUnsafe(
        { code: "scope_required", ...authScopeRequiredResponse(missing) },
        { status: 403, headers: NO_STORE_HEADERS },
      );
});

const handleList = Effect.gen(function* () {
  const denied = yield* authorize("read");
  if (denied) return denied;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const service = yield* UiVariationsService.UiVariationsService;
  const variations = yield* service.list;
  const requestedId = readSelectedUiVariationCookie(request);
  const activeEntry =
    requestedId === null ? undefined : variations.find((entry) => entry.id === requestedId);
  const snapshot: UiVariationsSnapshot = {
    variationsDir: service.variationsDir,
    activeVariationId: activeEntry?.id ?? null,
    activeCustomFrontend: activeEntry?.directory ?? null,
    variations,
  };
  return HttpServerResponse.jsonUnsafe(snapshot, { status: 200, headers: NO_STORE_HEADERS });
});

const handleSelect = Effect.gen(function* () {
  const denied = yield* authorize("write");
  if (denied) return denied;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsed = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodeSelectInput),
    Effect.option,
  );
  if (parsed._tag === "None") {
    return HttpServerResponse.jsonUnsafe(
      { code: "invalid_request", message: "Expected { variationId: string | null }." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const service = yield* UiVariationsService.UiVariationsService;
  const variations = yield* service.list;
  const targetId = parsed.value.variationId;
  let activeEntry: (typeof variations)[number] | undefined;
  if (targetId !== null) {
    activeEntry = variations.find((entry) => entry.id === targetId);
    if (!activeEntry) {
      return HttpServerResponse.jsonUnsafe(
        { code: "not_found", message: `UI variation "${targetId}" was not found.` },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }
  }

  const snapshot: UiVariationsSnapshot = {
    variationsDir: service.variationsDir,
    activeVariationId: activeEntry?.id ?? null,
    activeCustomFrontend: activeEntry?.directory ?? null,
    variations,
  };
  return HttpServerResponse.jsonUnsafe(snapshot, {
    status: 200,
    headers: {
      ...NO_STORE_HEADERS,
      "set-cookie": buildUiVariationCookieHeader(activeEntry?.id ?? null),
    },
  });
});

const handleRemove = Effect.gen(function* () {
  const denied = yield* authorize("write");
  if (denied) return denied;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsed = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodeRemoveInput),
    Effect.option,
  );
  if (parsed._tag === "None") {
    return HttpServerResponse.jsonUnsafe(
      { code: "invalid_request", message: "Expected { variationId: string }." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const service = yield* UiVariationsService.UiVariationsService;
  const targetId = parsed.value.variationId;
  const requestedId = readSelectedUiVariationCookie(request);
  const removed = yield* service.remove(targetId);
  if (!removed) {
    return HttpServerResponse.jsonUnsafe(
      { code: "not_found", message: `UI variation "${targetId}" was not found.` },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const clearedActive = requestedId === targetId;
  const variations = yield* service.list;
  const activeEntry =
    clearedActive || requestedId === null
      ? undefined
      : variations.find((entry) => entry.id === requestedId);
  const snapshot: UiVariationsSnapshot = {
    variationsDir: service.variationsDir,
    activeVariationId: activeEntry?.id ?? null,
    activeCustomFrontend: activeEntry?.directory ?? null,
    variations,
  };
  return HttpServerResponse.jsonUnsafe(snapshot, {
    status: 200,
    headers: clearedActive
      ? {
          ...NO_STORE_HEADERS,
          "set-cookie": buildUiVariationCookieHeader(null),
        }
      : NO_STORE_HEADERS,
  });
});

export const routeLayer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const services = yield* Effect.context<
      EnvironmentAuth.EnvironmentAuth | UiVariationsService.UiVariationsService
    >();
    yield* router.add("GET", UI_VARIATIONS_LIST_ROUTE, Effect.provideContext(handleList, services));
    yield* router.add(
      "POST",
      UI_VARIATIONS_SELECT_ROUTE,
      Effect.provideContext(handleSelect, services),
    );
    yield* router.add(
      "POST",
      UI_VARIATIONS_REMOVE_ROUTE,
      Effect.provideContext(handleRemove, services),
    );
  }),
).pipe(Layer.provide(UiVariationsService.layer));
