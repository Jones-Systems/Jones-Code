import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ERROR_DESK_ROUTE, type ErrorDeskResponse } from "@t3tools/contracts/jones/errorDesk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { layerEnvironmentAuth } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ErrorDesk from "./ErrorDesk.ts";
import * as ErrorDeskHttp from "./http.ts";

const desk = ErrorDesk.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      ServerSettings.layerTest(),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
      }),
    ),
  ),
);

it.live("reads need read access, changes need operate access, and bad input is refused", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const reader = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
    const operator = yield* auth.issueSession({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          ErrorDeskHttp.routeLayer.pipe(
            Layer.provide(desk),
            Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
            Layer.provideMerge(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const post = (token: string | null, body: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost${ERROR_DESK_ROUTE}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            },
            body: JSON.stringify(body),
          }),
        );
        return { status: response.status, body: (await response.json()) as ErrorDeskResponse };
      });

    const report = { action: "report", requestId: "one", summary: "Lost /home/jane/plan.md" };
    assert.equal((yield* post(null, { action: "status" })).status, 401);
    assert.equal((yield* post(reader.token, report)).status, 403);
    assert.equal((yield* post(operator.token, { action: "auto" })).status, 400);

    const first = yield* post(operator.token, report);
    assert.equal(first.status, 200);
    assert.deepEqual((yield* post(operator.token, report)).body, first.body);
    const { incidentId } = first.body.incident!;
    const shown = yield* post(reader.token, { action: "show", incidentId });
    assert.equal(shown.body.occurrences![0]!.summary, "Lost [path]");
    assert.equal(shown.body.incident!.verdict, "unknown");

    const link = { action: "link-pr", incidentId, prUrl: "https://github.com/a/b/pull/1" };
    assert.equal(
      (yield* post(operator.token, { ...link, prUrl: "https://example.com/a/b/pull/1" })).status,
      400,
    );
    assert.equal((yield* post(operator.token, link)).body.incident!.state, "pr_open");
    assert.equal((yield* post(operator.token, { action: "dismiss", incidentId })).status, 200);
    assert.equal((yield* post(operator.token, link)).status, 409);
    const missing = { action: "dismiss", incidentId: "err-000000000000-1" };
    assert.equal((yield* post(operator.token, missing)).status, 404);
  }).pipe(Effect.provide(layerEnvironmentAuth("error-desk-auth-")), Effect.scoped),
);
