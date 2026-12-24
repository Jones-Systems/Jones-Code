import { describe, expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentAuthInvalidError,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as ServerConfig from "../config.ts";
import { layerBrowserApiCors } from "../http.ts";
import * as RetiredRoutes from "./workstreams/personal/http.ts";

const authorization = "Bearer synthetic";
const legacyHeader = "x-t3-workstreams-response-contract";

function legacyRoutes() {
  const auth = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.authorization !== authorization) {
        return yield* new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "missing_credential",
          traceId: "fixture",
        });
      }
      return yield* Effect.provideService(effect, EnvironmentAuthenticatedPrincipal, {
        sessionId: AuthSessionId.make("legacy-http-fixture"),
        subject: "fixture",
        method: "bearer-access-token",
        scopes: new Set(["orchestration:read"] as const),
      });
    }),
  );
  return HttpApiBuilder.layer(
    HttpApi.make("environment").add(EnvironmentHttpApi.groups.workstreams),
  ).pipe(
    Layer.provide(RetiredRoutes.layer),
    Layer.provide(auth),
    Layer.provide(HttpServer.layerServices),
  );
}

describe("retired Workstreams HTTP compatibility", () => {
  it("lets an older browser preflight and read the authenticated unavailable response", async () => {
    const layer = Layer.merge(legacyRoutes(), layerBrowserApiCors).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "workstreams-cors-" })),
      Layer.provide(NodeServices.layer),
    );
    const server = HttpRouter.toWebHandler(layer, { disableLogger: true });
    const url = "https://backend.example/api/workstreams";
    const origin = "https://app.example";
    try {
      const preflight = await server.handler(
        new Request(url, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "GET",
            "access-control-request-headers": `authorization, ${legacyHeader}`,
          },
        }),
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      const allowed = preflight.headers
        .get("access-control-allow-headers")
        ?.toLowerCase()
        .split(/,\s*/);
      expect(allowed).toEqual(expect.arrayContaining(["authorization", legacyHeader]));
      const response = await server.handler(
        new Request(url, {
          headers: { origin, authorization, [legacyHeader]: "1" },
        }),
      );
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        _tag: "EnvironmentHttpConflictError",
        message: "workstreams_not_configured",
      });
    } finally {
      await server.dispose();
    }
  });

  it.each(Object.values(EnvironmentHttpApi.groups.workstreams.endpoints))(
    "$method $path returns the exact unavailable failure for an old client",
    async (endpoint) => {
      const server = HttpRouter.toWebHandler(legacyRoutes());
      try {
        const path = endpoint.path.replace(/:[A-Za-z]+/g, "synthetic");
        const response = await server.handler(
          new Request("http://localhost" + path, {
            method: endpoint.method,
            headers: { authorization, "content-type": "application/json" },
            ...(endpoint.method === "POST"
              ? {
                  body: JSON.stringify({ legacy: true }),
                }
              : {}),
          }),
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
          _tag: "EnvironmentHttpConflictError",
          message: "workstreams_not_configured",
        });
      } finally {
        await server.dispose();
      }
    },
  );
  it("keeps ordinary authentication ahead of unavailable responses", async () => {
    const server = HttpRouter.toWebHandler(legacyRoutes());
    try {
      const request = new Request("http://localhost/api/workstreams", {
        headers: { [legacyHeader]: "1" },
      });
      expect((await server.handler(request)).status).toBe(401);
    } finally {
      await server.dispose();
    }
  });
  it("does not intercept unrelated paths or removed native owner routes", async () => {
    const server = HttpRouter.toWebHandler(legacyRoutes());
    try {
      for (const path of [
        "/api/workstreams/native/v1/context",
        "/api/workstreams/native/owner/v1/operations",
        "/api/unrelated",
      ]) {
        const request = new Request("http://localhost" + path, { headers: { authorization } });
        expect((await server.handler(request)).status).toBe(404);
      }
    } finally {
      await server.dispose();
    }
  });
});
