import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NetService from "@t3tools/shared/Net";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
  type AccountRoutingUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";
import { serveHistoryMirrorWs } from "../historyMirror/wsServer.testkit.ts";
import { makeRoutingCommand } from "./accountRouting.ts";
import { openRpcClient } from "./ownerRpc.ts";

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
