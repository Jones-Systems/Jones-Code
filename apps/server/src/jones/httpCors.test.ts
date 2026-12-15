import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { layerBrowserApiCors } from "../http.ts";

const putPaths = [
  "/api/jones/remote-admission/policy",
  "/api/jones-fleet-updates/enrollment",
  "/api/jones-fleet-updates/leader",
  "/api/jones-fleet-updates/plan-directive",
  "/api/jones/preview-companion/default",
  "/api/jones/preview-companion/threads/thread-123",
  "/api/voice-review/settings",
] as const;
const webhookPath = "/api/hooks/hook-123/synthetic-token";
const unrelatedPaths = [
  "/api/environment",
  "/api/jones-fleet-updates/plan-directive/fence",
  "/api/jones/preview-companion/hosts",
  "/api/jones/preview-companion/default/extra",
  "/api/jones/preview-companion/threads",
  "/api/jones/preview-companion/threads/thread-123/extra",
  "/api/hooks/hook-123",
  "/api/hooks/hook-123/synthetic-token/extra",
  "/api/voice-review/settings/extra",
];

const routes = [
  ...putPaths.map((path) => ({ path, methods: ["PUT"] as const })),
  { path: webhookPath, methods: ["PUT", "PATCH"] as const },
] as const;

it.each([
  { mode: "wildcard", origin: "t3code://app", devUrl: undefined },
  {
    mode: "credentialed dev",
    origin: "t3code-dev://app",
    devUrl: new URL("http://127.0.0.1:5733"),
  },
])("scopes cross-origin write methods in $mode mode", async ({ origin, devUrl }) => {
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, devUrl })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "jones-http-cors-" })));
  const layerRoutes = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      for (const { path, methods } of routes) {
        for (const method of methods) {
          yield* router.add(method, path, HttpServerResponse.empty({ status: 202 }));
        }
      }
    }),
  );
  const layer = Layer.merge(layerRoutes, layerBrowserApiCors).pipe(
    Layer.provide(layerConfig),
    Layer.provide(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });

  const urlFor = (path: string) => `https://backend.example${path}?source=renderer`;
  const preflight = (path: string, method: string) =>
    handler(
      new Request(urlFor(path), {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": method,
          "access-control-request-headers": "authorization, content-type",
        },
      }),
    );
  const expectOriginHeaders = (response: Response, context: string) => {
    expect(response.headers.get("access-control-allow-origin"), context).toBe(
      devUrl ? origin : "*",
    );
    expect(response.headers.get("access-control-allow-credentials"), context).toBe(
      devUrl ? "true" : null,
    );
  };
  const defaultMethods = "GET, POST, OPTIONS";

  try {
    for (const { path, methods } of routes) {
      for (const method of methods) {
        const context = `${method} ${path}`;
        const options = await preflight(path, method);
        expect(options.status, context).toBe(204);
        expect(options.headers.get("access-control-allow-methods"), context).toBe(
          [defaultMethods, ...methods].join(", "),
        );
        expectOriginHeaders(options, context);

        const response = await handler(new Request(urlFor(path), { method, headers: { origin } }));
        expect(response.status, context).toBe(202);
        expectOriginHeaders(response, context);
      }
    }

    for (const path of unrelatedPaths) {
      for (const method of ["PUT", "PATCH"]) {
        const options = await preflight(path, method);
        expect(options.status, path).toBe(204);
        expect(options.headers.get("access-control-allow-methods"), path).toBe(defaultMethods);
      }
    }
  } finally {
    await dispose();
  }
});
