// Drives the real Ws.layer with the mirror provided as server.ts does: to the route layers, not
// HttpRouter.serve, since a per-socket `Effect.serviceOption(HistoryMirror)` cannot see it. The
// `t3 jones history-mirror` and `t3 routing` billing CLI tests reuse the server; RpcAuthorization
// checks each command's requested scopes.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { AccountRoutingUpdateInput } from "@t3tools/contracts/jones/accountRouting";
import { HistoryMirrorError } from "@t3tools/contracts/jones/historyMirror";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";
import { makeHistoryMirrorCommand } from "./cli.ts";
import { HistoryMirrorCliError } from "./cliConnection.ts";
import { makeRoutingCommand } from "../cli/accountRouting.ts";
import { openRpcClient, rpcSocketUrl } from "../cli/ownerRpc.ts";
import { serveHistoryMirrorWs, type HistoryMirrorWsServer } from "./wsServer.testkit.ts";

const WS_SOURCE = EnvironmentId.make("synthetic-ws-mirror-source");
const WS_MIRROR = EnvironmentId.make("synthetic-ws-mirror-peer");

/** Serves /ws with server.ts's composition: the mirror reaches the route layer, not the server. */
const connect = (options: { readonly mirror: boolean }) =>
  Effect.gen(function* () {
    const { rpcUrl } = yield* serveHistoryMirrorWs(options);
    const protocol = yield* Layer.build(
      Layer.effect(
        RpcClient.Protocol,
        RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
      ).pipe(
        Layer.provide(
          Layer.merge(
            Socket.layerWebSocket(rpcUrl).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
            RpcSerialization.layerJson,
          ),
        ),
      ),
    );
    return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
  });

const isHistoryMirrorError = Schema.is(HistoryMirrorError);
const failureReason = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : exit;
  return isHistoryMirrorError(error) ? error.reason : error;
};

describe("history mirror over /ws", () => {
  it.live("reaches the server's mirror for every mirror RPC", () =>
    Effect.gen(function* () {
      const client = yield* connect({ mirror: true });

      assert.deepStrictEqual(yield* client["jones.historyMirror.listSubscriptions"]({}), {
        subscriptions: [],
      });
      const subscription = yield* client["jones.historyMirror.setSubscription"]({
        sourceEnvironmentId: WS_SOURCE,
        enabled: true,
      });
      assert.strictEqual(subscription.sourceEnvironmentId, WS_SOURCE);
      assert.isTrue(subscription.enabled);
      const synced = yield* client["jones.historyMirror.syncNow"]({
        sourceEnvironmentId: WS_SOURCE,
      });
      assert.strictEqual(synced.sourceEnvironmentId, WS_SOURCE);
      // Only the mirror's own sync burst records an attempt.
      assert.isNotNull(synced.lastAttemptAt);
      const listed = yield* client["jones.historyMirror.listSubscriptions"]({});
      assert.deepStrictEqual(
        listed.subscriptions.map((row) => row.sourceEnvironmentId),
        [WS_SOURCE],
      );

      assert.deepStrictEqual(yield* client["jones.historyMirror.listRoutes"]({}), { routes: [] });
      const { route } = yield* client["jones.historyMirror.setRoute"]({
        sourceEnvironmentId: WS_SOURCE,
        mirrorEnvironmentId: WS_MIRROR,
      });
      assert.strictEqual(route?.mirrorEnvironmentId, WS_MIRROR);
      const routes = yield* client["jones.historyMirror.listRoutes"]({});
      assert.deepStrictEqual(
        routes.routes.map((row) => [row.sourceEnvironmentId, row.mirrorEnvironmentId]),
        [[WS_SOURCE, WS_MIRROR]],
      );

      const purge = yield* client["jones.historyMirror.purgeMirror"]({
        sourceEnvironmentId: WS_SOURCE,
      });
      assert.isBoolean(purge.purged);
      assert.deepStrictEqual(yield* client["jones.historyMirror.listGrants"]({}), { grants: [] });
    }).pipe(Effect.scoped),
  );

  it.live("answers unavailable for mirror RPCs when a reduced server has no mirror", () =>
    Effect.gen(function* () {
      const client = yield* connect({ mirror: false });

      // Grants live in SQL alone and keep working.
      assert.deepStrictEqual(yield* client["jones.historyMirror.listGrants"]({}), { grants: [] });
      const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(client["jones.historyMirror.listSubscriptions"]({})),
        yield* Effect.exit(
          client["jones.historyMirror.setSubscription"]({
            sourceEnvironmentId: WS_SOURCE,
            enabled: true,
          }),
        ),
        yield* Effect.exit(
          client["jones.historyMirror.syncNow"]({ sourceEnvironmentId: WS_SOURCE }),
        ),
        yield* Effect.exit(
          client["jones.historyMirror.purgeMirror"]({ sourceEnvironmentId: WS_SOURCE }),
        ),
        yield* Effect.exit(client["jones.historyMirror.listRoutes"]({})),
        yield* Effect.exit(
          client["jones.historyMirror.setRoute"]({
            sourceEnvironmentId: WS_SOURCE,
            mirrorEnvironmentId: WS_MIRROR,
          }),
        ),
      ];
      assert.deepStrictEqual(exits.map(failureReason), Array(exits.length).fill("unavailable"));
    }).pipe(Effect.scoped),
  );
});

const SOURCE = EnvironmentId.make("synthetic-cli-source");
const MIRROR = EnvironmentId.make("synthetic-cli-mirror");
const TWIN_A = EnvironmentId.make("synthetic-cli-twin-a");
const TWIN_B = EnvironmentId.make("synthetic-cli-twin-b");
const PEER_NAMES = [
  { environmentId: SOURCE, label: "Laptop" },
  { environmentId: MIRROR, label: "Mac mini" },
  { environmentId: TWIN_A, label: "Twin" },
  { environmentId: TWIN_B, label: "Twin" },
];

interface Harness {
  readonly server: HistoryMirrorWsServer;
  /** Scopes each connection asked for, in order. */
  readonly requested: Array<ReadonlyArray<AuthEnvironmentScope>>;
  /** Narrows what the server grants, whatever the CLI asks for. */
  limitScopes: (scopes: ReadonlyArray<AuthEnvironmentScope> | undefined) => void;
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<{
    readonly exit: Exit.Exit<void, unknown>;
    readonly stdout: string;
    readonly stderr: string;
  }>;
}

const harness = (options: { readonly mirror?: boolean } = {}) =>
  Effect.gen(function* () {
    let requested: ReadonlyArray<AuthEnvironmentScope> = [];
    let limit: ReadonlyArray<AuthEnvironmentScope> | undefined;
    const server = yield* serveHistoryMirrorWs({
      mirror: options.mirror ?? true,
      peerLinkNames: PEER_NAMES,
      // The server grants what the CLI's session asked for, as a real issued session would.
      scopes: () =>
        limit === undefined ? requested : requested.filter((scope) => limit!.includes(scope)),
    });
    const requests: Array<ReadonlyArray<AuthEnvironmentScope>> = [];
    const command = makeHistoryMirrorCommand((_flags, scopes) =>
      Effect.gen(function* () {
        requested = scopes;
        requests.push(scopes);
        const client = yield* openRpcClient(server.rpcUrl);
        return { origin: server.origin, client };
      }),
    );
    const self: Harness = {
      server,
      requested: requests,
      limitScopes: (scopes) => {
        limit = scopes;
      },
      run: (args) =>
        Effect.gen(function* () {
          const console = yield* Console.Console;
          const stdout: Array<string> = [];
          const stderr: Array<string> = [];
          const exit = yield* Command.runWith(command, { version: "1.0.0" })(args).pipe(
            Effect.provideService(Console.Console, {
              ...console,
              log: (...parts: ReadonlyArray<unknown>) =>
                void stdout.push(parts.map(String).join(" ")),
              error: (...parts: ReadonlyArray<unknown>) =>
                void stderr.push(parts.map(String).join(" ")),
            }),
            Effect.provide(NodeServices.layer),
            Effect.scoped,
            Effect.exit,
          );
          return { exit, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
        }),
    };
    return self;
  });

const cliError = (exit: Exit.Exit<void, unknown>) => {
  const error = Exit.isFailure(exit)
    ? Option.getOrUndefined(Exit.findErrorOption(exit))
    : undefined;
  assert.instanceOf(error, HistoryMirrorCliError);
  return error as HistoryMirrorCliError;
};

const json = (stdout: string): any => JSON.parse(stdout);

let sessionCount = 0;
const seedPeerSession = (server: HistoryMirrorWsServer, label: string) =>
  server.runSql((sql) =>
    Effect.gen(function* () {
      sessionCount++;
      const sessionId = AuthSessionId.make(`synthetic-cli-peer-${sessionCount}`);
      yield* sql`INSERT INTO auth_sessions
        (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
        VALUES (${sessionId}, 'mcp-client', '[]', 'bearer-access-token', ${label}, 'bot',
          '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`;
      yield* makePeerLinkSourceReadGrants(sql).record(sessionId);
      return sessionId;
    }).pipe(Effect.orDie),
  );

describe("t3 jones history-mirror", () => {
  it("builds the /ws URL with the orchestration protocol and an rpc ticket", () => {
    const url = new URL(rpcSocketUrl("http://127.0.0.1:3773", "ticket-value"));
    assert.strictEqual(url.protocol, "ws:");
    assert.strictEqual(url.pathname, "/ws");
    assert.strictEqual(
      url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM),
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    assert.strictEqual(url.searchParams.get("wsTicket"), "ticket-value");
    assert.strictEqual(new URL(rpcSocketUrl("https://host.example")).protocol, "wss:");
  });

  it.live("status summarizes grants, hosted mirrors and routes in text and JSON", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const sessionId = yield* seedPeerSession(t.server, "Laptop");

      const asJson = yield* t.run(["status", "--json"]);
      assert.isTrue(Exit.isSuccess(asJson.exit));
      const body = json(asJson.stdout);
      assert.deepStrictEqual(Object.keys(body).sort(), [
        "grants",
        "peers",
        "routes",
        "subscriptions",
      ]);
      assert.deepStrictEqual(
        body.grants.map((grant: { sessionId: string }) => grant.sessionId),
        [sessionId],
      );
      assert.deepStrictEqual(body.subscriptions, []);
      assert.deepStrictEqual(body.routes, []);
      assert.strictEqual(body.peers.length, PEER_NAMES.length);
      assert.deepStrictEqual(t.requested[0], [AuthAccessReadScope, AuthOrchestrationReadScope]);

      // The bare group runs the same overview.
      const text = yield* t.run([]);
      assert.isTrue(Exit.isSuccess(text.exit));
      assert.include(text.stdout, `History mirror on ${t.server.origin}`);
      assert.include(text.stdout, "Inbound grants");
      assert.include(text.stdout, `Laptop  session ${sessionId}  revision 0`);
      assert.include(text.stdout, "(no mirrors hosted here)");
      assert.include(text.stdout, "(no offline mirror routes)");
    }).pipe(Effect.scoped),
  );

  it.live("status reports a refused section without failing the overview", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      t.limitScopes([AuthOrchestrationReadScope]);
      const result = yield* t.run(["status", "--json"]);
      assert.isTrue(Exit.isSuccess(result.exit));
      const body = json(result.stdout);
      assert.isNull(body.grants);
      assert.deepStrictEqual(body.subscriptions, []);
      assert.deepStrictEqual(body.routes, []);
      assert.strictEqual(body.unavailable.grants.code, "denied");
      assert.strictEqual(body.unavailable.grants.requiredScope, AuthAccessReadScope);

      const text = yield* t.run(["status"]);
      assert.include(text.stdout, "unavailable: The server refused the request");

      // With nothing readable, the overview fails like any refused command.
      t.limitScopes([]);
      const none = yield* t.run(["status", "--json"]);
      assert.strictEqual(cliError(none.exit).code, "denied");
      assert.strictEqual(json(none.stderr).error.code, "denied");
    }).pipe(Effect.scoped),
  );

  it.live("status on a server without the mirror keeps grants and marks the rest unavailable", () =>
    Effect.gen(function* () {
      const t = yield* harness({ mirror: false });
      const result = yield* t.run(["status", "--json"]);
      assert.isTrue(Exit.isSuccess(result.exit));
      const body = json(result.stdout);
      assert.deepStrictEqual(body.grants, []);
      assert.isNull(body.subscriptions);
      assert.strictEqual(body.unavailable.subscriptions.code, "unavailable");
      assert.strictEqual(body.unavailable.routes.code, "unavailable");
    }).pipe(Effect.scoped),
  );

  it.live("grants lists inbound peer sessions", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const sessionId = yield* seedPeerSession(t.server, "Mac mini");
      const result = yield* t.run(["grants", "--json"]);
      assert.isTrue(Exit.isSuccess(result.exit));
      const [grant] = json(result.stdout).grants;
      assert.deepInclude(grant, {
        sessionId,
        label: "Mac mini",
        allowMirrorSync: false,
        allowOfflineMirrorRead: false,
        excludedProjectIds: [],
        mirrorEnvironmentId: null,
        revision: 0,
      });
      assert.deepStrictEqual(t.requested[0], [AuthAccessReadScope]);
      const text = yield* t.run(["grants"]);
      assert.include(text.stdout, "sync off · offline read off");
    }).pipe(Effect.scoped),
  );

  it.live("grant changes only the named settings and sends the revision it read", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const sessionId = yield* seedPeerSession(t.server, "Mac mini");
      yield* seedPeerSession(t.server, "Laptop");

      const first = yield* t.run([
        "grant",
        "--label",
        "Mac mini",
        "--sync",
        "--allow-offline-read",
        "true",
        "--retention-days",
        "14",
        "--exclude-project",
        "project-a",
        "--exclude-project",
        "project-b",
        "--json",
      ]);
      assert.isTrue(Exit.isSuccess(first.exit), first.stderr);
      assert.deepInclude(json(first.stdout), {
        sessionId,
        allowMirrorSync: true,
        allowOfflineMirrorRead: true,
        offlineRetentionDays: 14,
        excludedProjectIds: ["project-a", "project-b"],
        revision: 1,
      });
      assert.deepStrictEqual(t.requested[0], [AuthAccessReadScope, AuthAccessWriteScope]);

      const second = yield* t.run([
        "grant",
        "--session-id",
        sessionId,
        "--include-project",
        "project-a",
        "--no-offline-read",
        "--json",
      ]);
      assert.isTrue(Exit.isSuccess(second.exit), second.stderr);
      assert.deepInclude(json(second.stdout), {
        allowMirrorSync: true,
        allowOfflineMirrorRead: false,
        offlineRetentionDays: 14,
        excludedProjectIds: ["project-b"],
        revision: 2,
      });

      const cleared = yield* t.run([
        "grant",
        "--session-id",
        sessionId,
        "--clear-excluded-projects",
        "--expected-revision",
        "2",
      ]);
      assert.isTrue(Exit.isSuccess(cleared.exit), cleared.stderr);
      assert.include(cleared.stdout, "Grant updated:");
      assert.include(cleared.stdout, "excluded projects: none");
    }).pipe(Effect.scoped),
  );

  it.live("grant refuses a stale --expected-revision without writing", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const sessionId = yield* seedPeerSession(t.server, "Mac mini");
      yield* t.run(["grant", "--session-id", sessionId, "--sync"]);

      const stale = yield* t.run([
        "grant",
        "--session-id",
        sessionId,
        "--no-sync",
        "--expected-revision",
        "0",
        "--json",
      ]);
      assert.strictEqual(cliError(stale.exit).code, "conflict");
      assert.strictEqual(json(stale.stderr).error.code, "conflict");
      const [grant] = json((yield* t.run(["grants", "--json"])).stdout).grants;
      assert.strictEqual(grant.allowMirrorSync, true);
      assert.strictEqual(grant.revision, 1);
    }).pipe(Effect.scoped),
  );

  it.live("grant fails closed when a label matches no session or several", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const first = yield* seedPeerSession(t.server, "Twin");
      const second = yield* seedPeerSession(t.server, "Twin");

      const ambiguous = yield* t.run(["grant", "--label", "Twin", "--sync"]);
      const error = cliError(ambiguous.exit);
      assert.strictEqual(error.code, "ambiguous");
      assert.include(error.message, first);
      assert.include(error.message, second);
      assert.include(ambiguous.stderr, "Pass --session-id instead.");

      const missing = yield* t.run(["grant", "--label", "Nobody", "--sync", "--json"]);
      assert.strictEqual(cliError(missing.exit).code, "not_found");

      const unknown = yield* t.run(["grant", "--session-id", "no-such-session", "--sync"]);
      assert.strictEqual(cliError(unknown.exit).code, "inactive_link");

      const grants = json((yield* t.run(["grants", "--json"])).stdout).grants;
      assert.deepStrictEqual(
        grants.map((grant: { revision: number }) => grant.revision),
        [0, 0],
      );
    }).pipe(Effect.scoped),
  );

  it.live("grant validates its flags before connecting", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const cases: ReadonlyArray<ReadonlyArray<string>> = [
        ["grant", "--label", "Laptop", "--retention-days", "91"],
        ["grant", "--label", "Laptop", "--retention-days", "0"],
        ["grant", "--label", "Laptop"],
        ["grant", "--sync"],
        ["grant", "--label", "Laptop", "--session-id", "s", "--sync"],
        ["grant", "--label", "Laptop", "--exclude-project", "p", "--include-project", "p"],
      ];
      for (const args of cases) {
        const result = yield* t.run(args);
        assert.strictEqual(cliError(result.exit).code, "usage", args.join(" "));
      }
      assert.include((yield* t.run(cases[0]!)).stderr, "from 1 to 90");
      assert.strictEqual(t.requested.length, 0);
    }).pipe(Effect.scoped),
  );

  it.live("subscribe resolves a unique peer label and keeps settings not named", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const enabled = yield* t.run([
        "subscribe",
        "--source",
        "laptop",
        "--enable",
        "--poll-interval",
        "120",
        "--json",
      ]);
      assert.isTrue(Exit.isSuccess(enabled.exit), enabled.stderr);
      assert.deepInclude(json(enabled.stdout), {
        sourceEnvironmentId: SOURCE,
        enabled: true,
        pollIntervalSeconds: 120,
      });
      assert.deepStrictEqual(t.requested[0], [AuthAccessWriteScope, AuthOrchestrationReadScope]);

      const disabled = yield* t.run(["subscribe", "--source", SOURCE, "--disable", "--json"]);
      assert.deepInclude(json(disabled.stdout), { enabled: false, pollIntervalSeconds: 120 });

      const listed = yield* t.run(["subscriptions", "--json"]);
      assert.deepStrictEqual(
        json(listed.stdout).subscriptions.map((row: { sourceEnvironmentId: string }) => [
          row.sourceEnvironmentId,
        ]),
        [[SOURCE]],
      );
      const text = yield* t.run(["subscriptions"]);
      assert.include(text.stdout, `Laptop (${SOURCE})  disabled`);
    }).pipe(Effect.scoped),
  );

  it.live("subscribe fails closed on an ambiguous or unknown source", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const ambiguous = yield* t.run(["subscribe", "--source", "Twin", "--enable"]);
      const error = cliError(ambiguous.exit);
      assert.strictEqual(error.code, "ambiguous");
      assert.include(error.message, TWIN_A);
      assert.include(error.message, TWIN_B);
      const unknown = yield* t.run(["subscribe", "--source", "Nowhere", "--enable"]);
      assert.strictEqual(cliError(unknown.exit).code, "not_found");
      const noState = yield* t.run(["subscribe", "--source", "Laptop"]);
      assert.strictEqual(cliError(noState.exit).code, "usage");
      const tooSmall = yield* t.run([
        "subscribe",
        "--source",
        "Laptop",
        "--enable",
        "--max-bytes",
        "1",
      ]);
      assert.strictEqual(cliError(tooSmall.exit).code, "usage");
      assert.deepStrictEqual(json((yield* t.run(["subscriptions", "--json"])).stdout), {
        subscriptions: [],
      });
    }).pipe(Effect.scoped),
  );

  it.live("sync-now runs a burst and prints the subscription", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      yield* t.run(["subscribe", "--source", "Laptop", "--enable"]);
      const synced = yield* t.run(["sync-now", "--source", "Laptop", "--json"]);
      assert.isTrue(Exit.isSuccess(synced.exit), synced.stderr);
      const body = json(synced.stdout);
      assert.strictEqual(body.sourceEnvironmentId, SOURCE);
      assert.isNotNull(body.lastAttemptAt);
      const text = yield* t.run(["sync-now", "--source", SOURCE]);
      assert.include(text.stdout, "Mirror synced:");
      // The synthetic peer never answers, and the figures say so.
      const status = yield* t.run(["status"]);
      assert.include(status.stdout, "last sync:");
      assert.include(status.stdout, "0 threads (0 unchanged, 0 refetched)");
    }).pipe(Effect.scoped),
  );

  it.live("purge requires --yes and then deletes the replica", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const unconfirmed = yield* t.run(["purge", "--source", "Laptop", "--json"]);
      assert.strictEqual(cliError(unconfirmed.exit).code, "confirmation_required");
      assert.include(json(unconfirmed.stderr).error.message, "--yes");
      assert.strictEqual(t.requested.length, 0);

      yield* t.run(["subscribe", "--source", "Laptop", "--enable"]);
      const purged = yield* t.run(["purge", "--source", "Laptop", "--yes", "--json"]);
      assert.isTrue(Exit.isSuccess(purged.exit), purged.stderr);
      const body = json(purged.stdout);
      assert.strictEqual(body.sourceEnvironmentId, SOURCE);
      assert.isBoolean(body.purged);
    }).pipe(Effect.scoped),
  );

  it.live("route sets, lists and clears an offline mirror route", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const set = yield* t.run(["route", "--source", "Laptop", "--mirror", "Mac mini", "--json"]);
      assert.isTrue(Exit.isSuccess(set.exit), set.stderr);
      assert.deepInclude(json(set.stdout).route, {
        sourceEnvironmentId: SOURCE,
        mirrorEnvironmentId: MIRROR,
        enabled: true,
      });

      const disabled = yield* t.run([
        "route",
        "--source",
        SOURCE,
        "--mirror",
        MIRROR,
        "--disable",
        "--json",
      ]);
      assert.strictEqual(json(disabled.stdout).route.enabled, false);

      const listed = yield* t.run(["routes"]);
      assert.include(listed.stdout, `Laptop (${SOURCE}) → Mac mini (${MIRROR})  disabled`);
      assert.deepStrictEqual(t.requested.at(-1), [AuthOrchestrationReadScope]);

      const cleared = yield* t.run(["route", "--source", "Laptop", "--clear"]);
      assert.isTrue(Exit.isSuccess(cleared.exit), cleared.stderr);
      assert.include(cleared.stdout, "Cleared the offline mirror route");
      assert.deepStrictEqual(json((yield* t.run(["routes", "--json"])).stdout), { routes: [] });

      const both = yield* t.run(["route", "--source", "Laptop", "--clear", "--mirror", "x"]);
      assert.strictEqual(cliError(both.exit).code, "usage");
      const neither = yield* t.run(["route", "--source", "Laptop"]);
      assert.strictEqual(cliError(neither.exit).code, "usage");
      const self = yield* t.run(["route", "--source", "Laptop", "--mirror", "Laptop"]);
      assert.strictEqual(cliError(self.exit).code, "invalid_request");
    }).pipe(Effect.scoped),
  );

  it.live("a write without access:write fails with a clear refusal", () =>
    Effect.gen(function* () {
      const t = yield* harness();
      const sessionId = yield* seedPeerSession(t.server, "Mac mini");
      t.limitScopes([AuthAccessReadScope, AuthOrchestrationReadScope]);

      const subscribe = yield* t.run(["subscribe", "--source", "Laptop", "--enable", "--json"]);
      const error = cliError(subscribe.exit);
      assert.strictEqual(error.code, "denied");
      assert.strictEqual(error.requiredScope, AuthAccessWriteScope);
      assert.deepStrictEqual(json(subscribe.stderr), {
        error: {
          code: "denied",
          message: `The server refused the request: The authenticated token is missing required scope: ${AuthAccessWriteScope}.`,
          requiredScope: AuthAccessWriteScope,
        },
      });

      const grant = yield* t.run(["grant", "--session-id", sessionId, "--sync"]);
      assert.strictEqual(cliError(grant.exit).code, "denied");
      assert.include(grant.stderr, `missing required scope: ${AuthAccessWriteScope}`);

      t.limitScopes(undefined);
      const [unchanged] = json((yield* t.run(["grants", "--json"])).stdout).grants;
      assert.strictEqual(unchanged.revision, 0);
    }).pipe(Effect.scoped),
  );
});

// The routing CLI reuses this /ws server to prove its owner-only billing scopes.
describe("t3 routing billing attestation over /ws", () => {
  it.live("issues attest and revoke through /ws with exactly the two owner scopes", () =>
    Effect.gen(function* () {
      const updates: AccountRoutingUpdateInput[] = [];
      let requested: readonly AuthEnvironmentScope[] = [];
      let grantManage = true;
      const server = yield* serveHistoryMirrorWs({
        mirror: false,
        scopes: () => (grantManage ? requested : [AuthSettingsWriteScope]),
        routingUpdate: (input) =>
          Effect.sync(() => {
            updates.push(input);
            return {
              family: input.family,
              revision: input.expectedRevision + 1,
              epoch: 1,
              activeRule: null,
              policy: null,
              latches: [],
            };
          }),
      });
      const command = makeRoutingCommand((_flags, scopes, identity) =>
        Effect.gen(function* () {
          assert.equal(identity.subject, "jones-routing-cli");
          requested = scopes;
          return { origin: server.origin, client: yield* openRpcClient(server.rpcUrl) };
        }),
      );
      const run = Command.runWith(command, { version: "0.0.0" });
      const expiresAt = "2026-12-30T00:00:00Z";
      yield* run([
        "attest",
        "claudeAgent",
        "digest",
        "--project",
        "p",
        "--model",
        "claude-opus",
        "--expires-at",
        expiresAt,
        "--expected-revision",
        "2",
      ]);
      assert.deepEqual(requested, [AuthSettingsWriteScope, AuthProvidersManageScope]);
      const revoke = ["revoke-attestation", "claudeAgent", "digest", "--expected-revision", "3"];
      yield* run(revoke);
      assert.deepEqual(requested, [AuthSettingsWriteScope, AuthProvidersManageScope]);
      grantManage = false;
      yield* Effect.flip(run(revoke));
      assert.deepEqual(updates, [
        {
          family: "claudeAgent",
          expectedRevision: 2,
          context: { projectId: ProjectId.make("p"), model: "claude-opus" },
          action: { type: "attest", accountKey: "digest", expiresAt },
        },
        {
          family: "claudeAgent",
          expectedRevision: 3,
          action: { type: "revokeAttestation", accountKey: "digest" },
        },
      ]);
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
      Effect.scoped,
    ),
  );
});
