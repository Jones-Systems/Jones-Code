import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { OwnerRequestEdit } from "@t3tools/contracts/jones/requestManagement";
import * as NetService from "@t3tools/shared/Net";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeRequestsCommand } from "./requestManagementCli.ts";

it.effect("dismiss forwards acknowledgement only when explicitly requested", () =>
  Effect.gen(function* () {
    const submitted: unknown[] = [];
    const run = Command.runWith(
      makeRequestsCommand((_flags, input) => Effect.sync(() => void submitted.push(input))),
      { version: "0.0.0" },
    );
    const expected = {
      action: "dismiss",
      id: "request-id",
      receiverEnvironmentId: EnvironmentId.make("receiver"),
      expectedRevision: "a".repeat(64),
    } satisfies OwnerRequestEdit;
    const args = [
      "dismiss",
      expected.id,
      "--environment",
      expected.receiverEnvironmentId,
      "--revision",
      expected.expectedRevision,
    ];
    yield* run(args);
    yield* run([...args, "--acknowledge-unknown"]);
    expect(submitted).toEqual([expected, { ...expected, acknowledgeUnknown: true }]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))),
);
