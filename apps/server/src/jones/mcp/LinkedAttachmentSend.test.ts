/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as ServerConfig from "../../config.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as Linked from "./LinkedAttachmentSend.ts";

const environmentId = EnvironmentId.make("linked:older-version");
const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;

it.effect("a peer without v1 support refuses attachment forwarding before staging or SEND", () =>
  Effect.gen(function* () {
    const linked = yield* Linked.LinkedAttachmentSend;
    const error = yield* linked.checkCapability(environmentId, limits).pipe(Effect.flip);
    assert.instanceOf(error, OrchestratorMcpFailure);
    assert.equal(error.code, "capability_denied");
    assert.include(error.message, "Update it before sending screenshots");
  }).pipe(
    Effect.provide(
      Linked.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Peers.PeerMcpClient)({
              call: ({ tool }) =>
                tool === "orchestrator_capabilities"
                  ? Effect.succeed({ features: {} } as never)
                  : Effect.die(`Unexpected peer call: ${tool}`),
            }),
            Layer.mock(PeerLinks.PeerLinks)({}),
            Layer.mock(Threads.ThreadManagementService)({}),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Unexpected upload")),
            ),
            ServerConfig.layerTest(process.cwd(), { prefix: "jones-linked-attachment-test-" }),
          ),
        ),
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
