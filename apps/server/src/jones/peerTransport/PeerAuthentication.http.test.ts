import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../../auth/EnvironmentAuthPolicy.ts";
import * as McpOAuth from "../../auth/McpOAuth.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as AuthSessions from "../../persistence/AuthSessions.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";

it.effect(
  "fails closed without rejecting a peer credential when its session cannot be read",
  () => {
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    const diagnostic = "private session lookup diagnostic";
    let unavailable = false;
    let failedReads = 0;
    const sessions = Layer.effect(SessionStore.SessionStore, SessionStore.make).pipe(
      Layer.updateService(AuthSessions.AuthSessionRepository, (repository) => ({
        ...repository,
        getById: (input) => {
          if (!unavailable) return repository.getById(input);
          failedReads++;
          return Effect.fail(new PersistenceSqlError({ operation: "getById", detail: diagnostic }));
        },
      })),
      Layer.provide(AuthSessions.layer),
    );
    const auth = Layer.effect(EnvironmentAuth.EnvironmentAuth, EnvironmentAuth.make).pipe(
      Layer.provide(PairingGrantStore.layer),
      Layer.provide(sessions),
      Layer.provide(EnvironmentAuthPolicy.layer),
    );
    const services = Layer.mergeAll(auth, McpSessionRegistry.layer).pipe(
      Layer.provideMerge(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("synthetic-peer")),
          getDescriptor: Effect.die("MCP authentication only needs the environment ID"),
        }),
      ),
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-peer-auth-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const peer = yield* environmentAuth.issueMcpClientSession({
          label: "Synthetic peer",
          access: "read-only",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        yield* HttpRouter.serve(
          McpHttpServer.layerMcpTransport(Layer.empty).pipe(
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
            Layer.provide(ServerSettings.layerTest()),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);
        const client = yield* HttpClient.HttpClient;
        const initialize = client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${peer.token}`,
          },
          body: HttpBody.text(
            '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"peer","version":"1"}}}',
            "application/json",
          ),
        });

        unavailable = true;
        const busy = yield* initialize;
        expect(busy.status).toBe(503);
        expect(failedReads).toBe(1);
        expect(busy.headers["retry-after"]).toBe("1");
        expect(busy.headers["cache-control"]).toBe("no-store");
        expect(busy.headers["www-authenticate"]).toBeUndefined();
        expect(busy.headers["mcp-session-id"]).toBeUndefined();
        expect(yield* busy.json).toEqual({ error: "mcp_authentication_unavailable" });
        const visible = JSON.stringify([busy.headers, messages]);
        expect(visible).not.toContain(diagnostic);
        expect(visible).not.toContain(peer.token);
        expect(visible).not.toContain(peer.sessionId);
        expect(visible).not.toContain("unknown_or_expired_token");

        unavailable = false;
        expect((yield* initialize).status).toBe(200);
        yield* environmentAuth.revokeSession(peer.sessionId);
        const revoked = yield* initialize;
        expect(revoked.status).toBe(401);
        expect(revoked.headers["www-authenticate"]).toContain('error="invalid_token"');
        expect(revoked.headers["retry-after"]).toBeUndefined();
      }),
    ).pipe(Effect.provide(services));
  },
);
