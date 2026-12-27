/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthRequestsManageScope,
  AuthSettingsWriteScope,
  AuthAdministrativeScopes,
  type AuthEnvironmentScope,
  type ServerAuthSessionMethod,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { REMOTE_ADMISSION_REVIEW_VERSION } from "@t3tools/contracts/jones/remoteAdmissionReview";
import { REQUESTS_CLI_SUBJECT } from "@t3tools/contracts/jones/requestManagement";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as AuthHttp from "../../auth/http.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { RemoteAdmissionIntakeError } from "./RemoteAdmissionIntake.ts";
import { RemoteAdmissionReviewService } from "./ReviewService.ts";
import { remoteAdmissionReviewHttpApiLayer } from "./http.ts";
import { makeDpopKey } from "../../auth/dpop.testkit.ts";
import * as DateTime from "effect/DateTime";
import { canReviewRemoteRequests, isRemoteAdmissionOwner } from "./owner.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

function fixture(
  subject: string,
  method: ServerAuthSessionMethod,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  supported = true,
) {
  const calls = { decision: 0, restore: 0, retry: 0, recheck: 0 };
  const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("synthetic-review-session"),
        ...(method === "dpop-access-token" ? { proofKeyThumbprint: "synthetic-key" } : {}),
        subject,
        method,
        scopes,
      }),
  });
  const reached = (kind: keyof typeof calls) =>
    Effect.suspend(() => {
      calls[kind]++;
      return Effect.fail(
        new RemoteAdmissionIntakeError({ cause: "synthetic mutation service reached" }),
      );
    });
  const service = Layer.mock(RemoteAdmissionReviewService)({
    capabilities: (principal) =>
      Effect.succeed({
        version: REMOTE_ADMISSION_REVIEW_VERSION,
        features: {
          reviewV2: supported,
          grants: supported,
          conflicts: supported,
          changeFeed: supported,
          grantRestore: supported,
          blockedAudit: supported,
          blockedReview: supported,
          history: supported,
          launchRetry: supported,
          recoveredResult: supported,
          managedAccess: supported,
        },
        principal: { canDecide: isRemoteAdmissionOwner(principal) },
      }),
    decide: () => reached("decision"),
    restore: () => reached("restore"),
    retry: () => reached("retry"),
    recheck: () => reached("recheck"),
  });
  const routes = HttpApiBuilder.layer(
    HttpApi.make("environment").add(EnvironmentHttpApi.groups.remoteAdmissionReview),
  ).pipe(
    Layer.provide(remoteAdmissionReviewHttpApiLayer),
    Layer.provide(service),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(auth),
    Layer.provide(HttpServer.layerServices),
  );
  return { ...HttpRouter.toWebHandler(routes), calls };
}
const digest = "a".repeat(64);
const mutations = [
  ["decision", "/review/decision", { id: "admission", bindingDigest: digest, decision: "approve" }],
  ["decision", "/review/decision", { id: "admission", bindingDigest: digest, decision: "deny" }],
  [
    "restore",
    "/grants/restore",
    {
      grantId: "grant",
      expectedGeneration: 1,
      durationSeconds: 86400,
      commandKey: "original-command",
    },
  ],
  [
    "retry",
    "/review/retry",
    { id: "admission", bindingDigest: digest, commandKey: "retry-command" },
  ],
  ["recheck", "/review/recheck", { id: "admission", bindingDigest: digest }],
] as const;
const base = "http://localhost/api/jones/remote-admission";
describe("V2 review HTTP owner boundary", () => {
  it.each([
    ["mcp-client", "bearer-access-token", AuthAdministrativeScopes, false, true],
    ["desktop-bootstrap", "bearer-access-token", AuthAdministrativeScopes, true, true],
    ["administrative-bootstrap", "browser-session-cookie", AuthAdministrativeScopes, true, true],
    ["desktop-bootstrap", "browser-session-cookie", [AuthAccessWriteScope], false, true],
    ["desktop-bootstrap", "browser-session-cookie", AuthAdministrativeScopes, true, false],
  ] as const)(
    "capabilities stay separate from canDecide for %s/%s",
    async (subject, method, scopes, canDecide, supported) => {
      const server = fixture(subject, method, scopes, supported);
      try {
        const response = await server.handler(new Request(`${base}/capabilities`));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          version: REMOTE_ADMISSION_REVIEW_VERSION,
          features: { reviewV2: supported },
          principal: { canDecide },
        });
        expect(server.calls).toEqual({ decision: 0, restore: 0, retry: 0, recheck: 0 });
      } finally {
        await server.dispose();
      }
    },
  );
  it.each([
    ["mcp-client", "bearer-access-token", AuthAdministrativeScopes],
    ["mcp-client", "dpop-access-token", AuthAdministrativeScopes],
    ["mcp-approval:full-access", "dpop-access-token", AuthAdministrativeScopes],
    ["mcp-approval:full-access", "browser-session-cookie", AuthAdministrativeScopes],
    ["one-time-token", "dpop-access-token", [AuthSettingsWriteScope]],
    ["one-time-token", "dpop-access-token", [AuthAccessWriteScope]],
    [REQUESTS_CLI_SUBJECT, "bearer-access-token", [AuthRequestsManageScope]],
    ["mcp-client", "browser-session-cookie", AuthAdministrativeScopes],
    ["desktop-bootstrap", "browser-session-cookie", [AuthAccessWriteScope]],
    ["desktop-bootstrap", "browser-session-cookie", [AuthSettingsWriteScope]],
    ["desktop-bootstrap", "bearer-access-token", []],
    ["desktop-bootstrap-impostor", "bearer-access-token", AuthAdministrativeScopes],
  ] as const)(
    "never reaches mutations for %s/%s without exact owner identity and both scopes",
    async (subject, method, scopes) => {
      const server = fixture(subject, method, scopes);
      try {
        for (const [, path, payload] of mutations) {
          const response = await server.handler(
            new Request(`${base}${path}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
          );
          expect(response.status).toBe(403);
          expect(await response.json()).toMatchObject({ code: "owner_required" });
        }
        expect(server.calls).toEqual({ decision: 0, restore: 0, retry: 0, recheck: 0 });
      } finally {
        await server.dispose();
      }
    },
  );
  it("admits key-bound owner decisions but refuses restore, retry and recheck", async () => {
    const server = fixture("one-time-token", "dpop-access-token", AuthAdministrativeScopes);
    try {
      for (const [kind, path, payload] of mutations) {
        const response = await server.handler(
          new Request(base + path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
        // This fixture fails once a mutation reaches the service.
        expect(response.status).toBe(kind === "decision" ? 500 : 403);
      }
      expect(server.calls).toEqual({ decision: 2, restore: 0, retry: 0, recheck: 0 });
    } finally {
      await server.dispose();
    }
  });
  it.each(["browser-session-cookie", "bearer-access-token"] as const)(
    "exact owner %s reaches each requested mutation service",
    async (method) => {
      const server = fixture("desktop-bootstrap", method, AuthAdministrativeScopes);
      try {
        for (const [kind, path, payload] of mutations) {
          const before = server.calls[kind];
          const response = await server.handler(
            new Request(`${base}${path}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
          );
          // The synthetic service deliberately fails after entry; this proves route reachability,
          // independently of domain mutation success, with no live receiver effect.
          expect(response.status).toBe(500);
          expect(server.calls[kind]).toBe(before + 1);
        }
        expect(server.calls).toEqual({ decision: 2, restore: 1, retry: 1, recheck: 1 });
      } finally {
        await server.dispose();
      }
    },
  );
});

describe("remote admission owner", () => {
  const bootstrapToken = "synthetic-desktop-bootstrap-token";
  const config = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const defaults = yield* ServerConfig.ServerConfig;
      return { ...defaults, desktopBootstrapToken: bootstrapToken };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "remote-admission-owner-" })),
  );
  const authLayer = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(config),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  it.effect(
    "only a proof-bound direct pairing with both owner scopes can review from a phone",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const url = base + "/review/decision";
        const method = "POST";
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
        for (const administrative of [false, true]) {
          const pairing = yield* auth.issuePairingCredential(
            administrative ? { scopes: [AuthSettingsWriteScope, AuthAccessWriteScope] } : {},
          );
          const { access_token: token } = yield* auth.exchangeBootstrapCredentialForAccessToken(
            pairing.credential,
            undefined,
            { deviceType: "mobile" },
            { proofKeyThumbprint: key.thumbprint },
          );
          const session = yield* auth.authenticateHttpRequest(
            HttpServerRequest.fromWeb(
              new Request(url, {
                method,
                headers: {
                  host: "localhost",
                  authorization: "DPoP " + token,
                  dpop: key.sign({ method, url, token, iat }),
                },
              }),
            ),
          );
          const principal = { ...session, scopes: new Set(session.scopes) };
          expect(isRemoteAdmissionOwner(principal)).toBe(false);
          expect(canReviewRemoteRequests(principal)).toBe(administrative);
        }
      }).pipe(Effect.provide(authLayer)),
  );

  it.effect(
    "binds desktop owner authority to the verified bootstrap session, not request claims",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const desktop = yield* auth.exchangeBootstrapCredentialForAccessToken(
          bootstrapToken,
          undefined,
          { deviceType: "desktop" },
        );
        const ordinary = yield* auth.issuePairingCredential({ scopes: AuthAdministrativeScopes });
        const paired = yield* auth.exchangeBootstrapCredentialForAccessToken(
          ordinary.credential,
          undefined,
          { deviceType: "desktop" },
        );
        const cli = yield* auth.issueSession();
        for (const [token, expectedSubject, owner] of [
          [desktop.access_token, "desktop-bootstrap", true],
          [paired.access_token, "one-time-token", false],
          [cli.token, "cli-issued-session", false],
        ] as const) {
          const session = yield* auth.authenticateHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://localhost/api/jones/remote-admission", {
                headers: { authorization: `Bearer ${token}`, "x-subject": "desktop-bootstrap" },
              }),
            ),
          );
          expect(session.subject).toBe(expectedSubject);
          expect(session.method).toBe("bearer-access-token");
          expect(isRemoteAdmissionOwner({ ...session, scopes: new Set(session.scopes) })).toBe(
            owner,
          );
        }
      }).pipe(Effect.provide(authLayer)),
  );
});
