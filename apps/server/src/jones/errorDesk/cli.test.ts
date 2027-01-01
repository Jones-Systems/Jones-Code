import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ErrorDeskRequest } from "@t3tools/contracts/jones/errorDesk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { makeErrorsCommand } from "./cli.ts";

const incidentId = "err-0123456789ab-1";

it.effect("each command sends one request, and a report names the thread it came from", () =>
  Effect.gen(function* () {
    const sent: ErrorDeskRequest[] = [];
    const run = Command.runWith(
      makeErrorsCommand((_flags, request) =>
        Effect.sync(() => {
          sent.push(request);
          return {};
        }),
      ),
      { version: "0.0.0" },
    );
    const prUrl = "https://github.com/a/b/pull/1";
    yield* run(["list", "--all", "--limit", "5"]);
    yield* run(["show", incidentId]);
    yield* run(["report", "It froze", "--code", "sidebar_freezes", "--request-id", "one"]);
    yield* run(["link-pr", incidentId, prUrl]);
    yield* run(["dismiss", incidentId]);
    yield* run(["status", "--json"]);
    assert.deepEqual(sent, [
      { action: "list", includeDismissed: true, limit: 5 },
      { action: "show", incidentId },
      {
        action: "report",
        requestId: "one",
        summary: "It froze",
        code: "sidebar_freezes",
        threadId: "thread:me",
      },
      { action: "link-pr", incidentId, prUrl },
      { action: "dismiss", incidentId },
      { action: "status" },
    ]);
    yield* Effect.flip(run(["show", "not-an-incident"]));
    assert.lengthOf(sent, 6);
  }).pipe(
    Effect.provideService(HostProcess.Environment, { T3CODE_THREAD_ID: "thread:me" }),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  ),
);
