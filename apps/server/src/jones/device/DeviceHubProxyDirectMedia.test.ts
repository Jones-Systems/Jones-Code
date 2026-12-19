/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones direct-media grants and Duo routes through the device hub proxy. Moved from
// device/DeviceHubProxy.test.ts, whose upstream version runs over real auth and devices.
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  LOCAL_DEVICE_HOST_ID,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  DEVICE_HUB_POLICY,
  deviceHubRoutePolicy,
  directDeviceRouteMatches,
  validDirectClientOrigin,
} from "./directMediaPolicy.ts";
import * as DeviceDirectGrants from "./DeviceDirectGrants.ts";

import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { mockSessionInvalidation } from "../auth/SessionInvalidation.testkit.ts";
import type * as DeviceHost from "../../device/DeviceHost.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as DeviceHubProxy from "../../device/DeviceHubProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  fail = false,
  authError?: EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError,
  upstreamOrDirect?: DeviceHost.DeviceHostReady["upstream"] | boolean,
  stream?: ReadableStream<Uint8Array>,
  invalidated?: Promise<void>,
) => {
  const direct = upstreamOrDirect === true;
  const upstream = typeof upstreamOrDirect === "function" ? upstreamOrDirect : undefined;
  let finalized = 0;
  let revoked = false;
  let generation = "generation";
  const tokenScopes = [...scopes];
  const forwardedHeaders: Array<Readonly<Record<string, string>>> = [];
  const endpoint = () => ({ target: "mac-mini", gatewayPort: 1234, owner: "owner", generation });
  const requests: string[] = [];
  const screenshots: Array<Parameters<DeviceService.DeviceService["Service"]["screenshot"]>[0]> =
    [];
  const headers: Array<Readonly<Record<string, string>>> = [];
  const unexpectedOperation = Effect.die("Unexpected device operation");
  const client = HttpClient.make((request, _url, signal) =>
    Effect.gen(function* () {
      requests.push(request.url);
      headers.push(request.headers);
      forwardedHeaders.push(request.headers);
      signal.addEventListener("abort", () => {
        finalized++;
      });
      if (fail) return yield* Effect.die(new Error("upstream failed"));
      return HttpClientResponse.fromWeb(
        request,
        new Response(stream ?? "frame", {
          headers: {
            "set-cookie": "upstream=1",
            "clear-site-data": '"*"',
            "content-type": "text/html",
            "content-security-policy": "script-src *",
          },
        }),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    DeviceHubProxy.layer.pipe(
      Layer.provideMerge(DeviceDirectGrants.layer),
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            authError
              ? Effect.fail(authError)
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes,
                }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(DeviceService.DeviceService)({
          currentReadiness: (hostId) =>
            Effect.succeed({
              hostId: hostId ?? LOCAL_DEVICE_HOST_ID,
              nodePath: "node",
              hub: { origin: "http://hub.test", token: "hub-token" },
              devices: {
                list: unexpectedOperation,
                boot: () => unexpectedOperation,
                attach: () => unexpectedOperation,
                shutdown: () => unexpectedOperation,
                screenshot: () => unexpectedOperation,
              },
              run: () => unexpectedOperation,
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              ...(direct ? { directMedia: endpoint() } : {}),
              ...(upstream ? { upstream } : {}),
            }),
          state: Effect.succeed({
            hosts: [],
            hostStatus: "ready",
            hostStatuses: {},
            devices: [
              {
                hostId: LOCAL_DEVICE_HOST_ID,
                id: "phone",
                platform: "ios",
                name: "Phone",
                version: "27.0",
                booted: true,
                physical: false,
              },
            ],
            sessions: [],
            onboardingCompleted: true,
            agentAccessEnabled: false,
            hubBasePath: DeviceService.DEVICE_HUB_ROUTE_PREFIX,
            revision: 0,
          }),
          screenshot: (input) =>
            Effect.sync(() => {
              screenshots.push(input);
              return {
                device: {
                  hostId: input.hostId ?? LOCAL_DEVICE_HOST_ID,
                  id: input.deviceId,
                  platform: "ios",
                  name: "Phone",
                  version: "27.0",
                  booted: true,
                  physical: false,
                },
                png: new Uint8Array([137, 80, 78, 71]),
              };
            }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore, {
          cookieName: "test",
          legacyCookieName: undefined,
          ...mockSessionInvalidation(() =>
            invalidated ? Effect.promise(() => invalidated) : Effect.never,
          ),
          issueWebSocketToken: () =>
            DateTime.now.pipe(
              Effect.map((now) => ({
                token: "private-vps-token",
                expiresAt: DateTime.makeUnsafe(now.epochMilliseconds + 300000),
              })),
            ),
          verifyWebSocketToken: (token) =>
            token !== "private-vps-token" || revoked
              ? Effect.fail(new SessionStore.InvalidWebSocketTokenSignatureError({}))
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  token,
                  method: "bearer-access-token",
                  client: { deviceType: "bot" },
                  subject: "test",
                  scopes: tokenScopes,
                }),
        }),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return {
    handler,
    headers,
    requests,
    screenshots,
    forwardedHeaders,
    finalized: () => finalized,
    revoke: () => {
      revoked = true;
    },
    rotate: () => {
      generation = "next-generation";
    },
    tokenScopes,
  };
};

const accessSchema = Schema.Struct({
  grant: Schema.String,
  expiresAt: Schema.Number,
  target: Schema.String,
  gatewayPort: Schema.Number,
  owner: Schema.String,
  generation: Schema.String,
});

const decodeSyncFromJsonStringAccessSchema = Schema.decodeSync(Schema.fromJsonString(accessSchema));

const getDirect = async (f: ReturnType<typeof fixture>, extra = "") => {
  const response = await f.handler(
    new Request(
      "http://t3.test/api/device-hub/direct-access?hostId=local&deviceId=phone&platform=ios&clientOrigin=t3code%3A%2F%2Fapp" +
        extra,
    ),
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain("private-vps-token");
  return decodeSyncFromJsonStringAccessSchema(text);
};

it("rejects unsupported Duo routes", async () => {
  const { handler, requests } = fixture([AuthOrchestrationReadScope]);
  const response = await handler(
    new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/duo/panel/1/webrtc/offer"),
  );
  expect(response.status).toBe(404);
  expect(requests).toEqual([]);
});

it("keeps the private callback absent from the main router", async () => {
  const f = fixture([AuthOrchestrationReadScope], false, undefined, true);
  const access = await getDirect(f);
  expect(access.target).toBe("mac-mini");
  for (const method of ["GET", "POST", "PUT"]) {
    const response = await f.handler(
      new Request("http://t3.test/api/device-hub/direct-admission", {
        method,
        ...(method === "GET" ? {} : { body: JSON.stringify({ grant: access.grant }) }),
      }),
    );
    expect(response.status).toBe(404);
  }
  expect(f.requests).toEqual([]);
});

it("preserves fallback and validates grant issuance origin, device, authentication and method", async () => {
  const unsupported = fixture([AuthOrchestrationReadScope]);
  const path =
    "http://t3.test/api/device-hub/direct-access?hostId=local&deviceId=phone&platform=ios&clientOrigin=t3code%3A%2F%2Fapp";
  expect((await unsupported.handler(new Request(path))).status).toBe(204);
  const f = fixture([AuthOrchestrationReadScope], false, undefined, true);
  expect(
    (await f.handler(new Request(path.replace("deviceId=phone", "deviceId=unknown")))).status,
  ).toBe(404);
  expect((await f.handler(new Request(path, { method: "POST" }))).status).toBe(405);
  expect(
    (await f.handler(new Request(path, { headers: { origin: "http://localhost:9999" } }))).status,
  ).toBe(403);
  expect((await f.handler(new Request(path.replace("t3code%3A%2F%2Fapp", "null")))).status).toBe(
    400,
  );
  expect((await fixture([]).handler(new Request(path))).status).toBe(403);
  expect((await f.handler(new Request(path + "&deviceId=another"))).status).toBe(400);
});

it("strips client credentials from the shared forwarding surface", async () => {
  const f = fixture([AuthOrchestrationReadScope]);
  const response = await f.handler(
    new Request(
      "http://t3.test/api/device-hub/vendor/serve-sim/helper/phone/stream.avcc?wsTicket=secret&grant=direct-secret&clientOrigin=t3code%3A%2F%2Fapp&hostId=local",
      {
        headers: {
          authorization: "Bearer private",
          cookie: "session=secret",
          dpop: "proof",
          "proxy-authorization": "private",
          origin: "t3code://app",
        },
      },
    ),
  );
  expect(response.status).toBe(200);
  await response.text();
  expect(f.requests).toEqual(["http://hub.test/vendor/serve-sim/helper/phone/stream.avcc"]);
  expect(f.forwardedHeaders[0]?.authorization).toBe("Bearer hub-token");
  expect(f.forwardedHeaders[0]).not.toHaveProperty("cookie");
  expect(f.forwardedHeaders[0]).not.toHaveProperty("dpop");
  expect(f.forwardedHeaders[0]).not.toHaveProperty("proxy-authorization");
  expect(f.forwardedHeaders[0]?.origin).toBe("http://hub.test");
});

it("bounds direct origins and applies the shared method policy to both platforms", () => {
  for (const origin of [
    "t3code://app",
    "t3code-dev://app",
    "http://localhost:3000",
    "https://127.0.0.1:8443",
    "http://[::1]:3000",
  ])
    expect(validDirectClientOrigin(origin)).toBe(true);
  for (const origin of [
    "null",
    "*",
    "https://other.example",
    "http://localhost:3000/",
    "http://user@localhost:3000",
    "t3code://other",
  ])
    expect(validDirectClientOrigin(origin)).toBe(false);
  expect(deviceHubRoutePolicy(DEVICE_HUB_POLICY, "/vendor/serve-emu/ws", "GET", true)).toBe(
    "operate",
  );
  expect(
    deviceHubRoutePolicy(
      DEVICE_HUB_POLICY,
      "/vendor/serve-sim/helper/phone/stream.avcc",
      "POST",
      false,
    ),
  ).toBe(405);
  expect(
    deviceHubRoutePolicy(
      DEVICE_HUB_POLICY,
      "/vendor/serve-sim/helper/phone/webrtc/offer",
      "POST",
      false,
    ),
  ).toBe(404);
  expect(
    directDeviceRouteMatches(
      "/vendor/serve-emu/ws",
      "?device=emulator-5554",
      "emulator-5554",
      "android",
    ),
  ).toBe(true);
  expect(
    directDeviceRouteMatches("/vendor/serve-emu/ws", "?device=emulator-5554", "phone", "ios"),
  ).toBe(false);
});

it.each([1, 3])(
  "forwards fixed Duo display %s through the authenticated read proxy",
  async (panel) => {
    const { handler, requests } = fixture([AuthOrchestrationReadScope]);
    const route = `/vendor/serve-sim/helper/duo/panel/${panel}/stream.avcc`;
    const response = await handler(
      new Request(`http://t3.test/api/device-hub${route}?wsTicket=secret`),
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(requests).toEqual([`http://hub.test${route}`]);
  },
);

it.each(["/panel/2/stream.avcc", "/panel/1/webrtc/offer", "/panel/3/exec"])(
  "rejects unsupported Duo route %s",
  async (route) => {
    const { handler, requests } = fixture([AuthOrchestrationReadScope]);
    const response = await handler(
      new Request(`http://t3.test/api/device-hub/vendor/serve-sim/helper/duo${route}`),
    );
    expect(response.status).toBe(404);
    expect(requests).toEqual([]);
  },
);
