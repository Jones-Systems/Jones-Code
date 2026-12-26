import {
  isValidUiVariationId,
  UI_VARIATIONS_COOKIE_NAME,
  UI_VARIATIONS_RESTORE_QUERY_PARAM,
  type UiVariationId,
} from "@t3tools/contracts/jones/uiVariations";
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Path from "effect/Path";
import * as ServerConfig from "../../config.ts";
import { resolveUiVariationDirectory, resolveUiVariationsDir } from "./UiVariationsService.ts";

export function readSelectedUiVariationCookie(
  request: HttpServerRequest.HttpServerRequest,
): UiVariationId | null {
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return null;
  const parsed = Cookies.parseHeader(cookieHeader);
  const raw = parsed[UI_VARIATIONS_COOKIE_NAME]?.trim();
  if (!raw || !isValidUiVariationId(raw)) return null;
  return raw;
}

export function buildUiVariationCookieHeader(variationId: UiVariationId | null): string {
  if (variationId === null) {
    return `${UI_VARIATIONS_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  }
  return `${UI_VARIATIONS_COOKIE_NAME}=${variationId}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`;
}

export const resolveUiVariationStaticOverride = Effect.fn("jones.uiVariations.staticOverride")(
  function* (request: HttpServerRequest.HttpServerRequest, url: URL) {
    if (url.searchParams.has(UI_VARIATIONS_RESTORE_QUERY_PARAM)) {
      const nextUrl = new URL(url.href);
      nextUrl.searchParams.delete(UI_VARIATIONS_RESTORE_QUERY_PARAM);
      const location = `${nextUrl.pathname}${nextUrl.search}` || "/";
      return {
        response: HttpServerResponse.redirect(location, {
          status: 302,
          headers: {
            "set-cookie": buildUiVariationCookieHeader(null),
            "cache-control": "no-store",
          },
        }),
        staticDir: undefined,
      };
    }

    const selectedId = readSelectedUiVariationCookie(request);
    if (selectedId === null) {
      return { response: undefined, staticDir: undefined };
    }

    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const variationsDir = resolveUiVariationsDir(config.baseDir, path);
    const assetDir = yield* resolveUiVariationDirectory(variationsDir, selectedId);
    return {
      response: undefined,
      staticDir: assetDir ?? undefined,
    };
  },
);
