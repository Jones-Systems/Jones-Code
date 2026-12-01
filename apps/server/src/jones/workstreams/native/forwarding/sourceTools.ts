import * as Peer from "../../../../peer/PeerMcpClient.ts";
import { targetOf } from "./guard.ts";
import * as BindingStore from "../store/bindingStore.ts";
import * as Wire from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Mcp from "../../../../mcp/McpInvocationContext.ts";
import * as Source from "../providers/localAttestation.ts";
import * as Settlement from "../providers/localSettlement.ts";
import { NativeHome } from "../mode/authorityMode.ts";
import { PeerLinkAuthContext, assertTarget } from "./guard.ts";
import { currentBinding, bindingTarget } from "./bindingState.ts";
export class SourceTools extends Context.Service<
  SourceTools,
  {
    readonly context: () => Effect.Effect<
      Wire.WorkstreamsNativeContextResponseV2,
      Source.ProviderError
    >;
    readonly attest: (
      request: Wire.WorkstreamsNativeAttestationRequest,
    ) => Effect.Effect<Wire.WorkstreamsNativeAttestationResponseV2, Source.ProviderError>;
    readonly settle: (
      request: Wire.WorkstreamsNativeSettlementRequest,
    ) => Effect.Effect<Wire.WorkstreamsNativeSettlementResponseV2, Source.ProviderError>;
    readonly lookup: (
      request: Wire.WorkstreamsNativeSettlementRequest,
    ) => Effect.Effect<Wire.WorkstreamsNativeSettlementResponseV2, Source.ProviderError>;
  }
>()("t3/jones/workstreams/native/forwarding/sourceTools") {}
const denied = () => new Source.ProviderError({ code: "not_granted" });
export const layer = Layer.effect(
  SourceTools,
  Effect.gen(function* () {
    const bindings = yield* BindingStore.BindingStore;
    const readBinding = currentBinding.pipe(
      Effect.provideService(BindingStore.BindingStore, bindings),
    );
    const source = yield* Source.SourceAttestation,
      settlement = yield* Settlement.SourceSettlement,
      home = yield* NativeHome;
    const authorize = Effect.fn("NativeSourceTools.authorize")(function* (
      write: boolean,
      request?: Wire.WorkstreamsNativeAttestationRequest | Wire.WorkstreamsNativeSettlementRequest,
    ) {
      const binding = yield* readBinding.pipe(Effect.mapError(denied));
      const auth = yield* Effect.serviceOption(PeerLinkAuthContext),
        scope = yield* Effect.serviceOption(Mcp.McpInvocationContext);
      if (Option.isNone(auth) || Option.isNone(scope)) return yield* denied();
      const client = scope.value.client;
      if (
        scope.value.thread ||
        scope.value.environmentId !== home.served_by_environment_id ||
        !scope.value.capabilities.has("orchestration") ||
        !client?.linked ||
        client.sessionId !== auth.value.session_id ||
        auth.value.environment_id !== binding.home_environment_id ||
        (write &&
          (client.access === "read-only" ||
            Mcp.clientModeCeiling(client).interactionMode === "plan"))
      )
        return yield* denied();
      yield* assertTarget(auth.value.expected_home, bindingTarget(binding)).pipe(
        Effect.mapError(() => new Source.ProviderError({ code: "generation_mismatch" })),
      );
      if (
        request &&
        (request.owner_id !== binding.owner_id ||
          request.principal_id !== binding.principal_id ||
          request.identity.source_instance_id !== home.served_by_environment_id)
      )
        return yield* denied();
      return bindingTarget(binding);
    });
    return SourceTools.of({
      context: Effect.fn("sourceTools.context")(() =>
        Effect.gen(function* () {
          return yield* source.context({ expected_home: yield* authorize(false) });
        }),
      ),
      attest: Effect.fn("sourceTools.attest")((request) =>
        Effect.gen(function* () {
          const valid = yield* decodeWorkstreamsNativeAttestationRequest(request).pipe(
            Effect.mapError(denied),
          );
          return yield* source.attest({
            expected_home: yield* authorize(false, valid),
            request: valid,
          });
        }),
      ),
      settle: Effect.fn("sourceTools.settle")((request) =>
        Effect.gen(function* () {
          const valid = yield* decodeWorkstreamsNativeSettlementRequest(request).pipe(
            Effect.mapError(denied),
          );
          return yield* settlement.settle({
            expected_home: yield* authorize(true, valid),
            request: valid,
          });
        }),
      ),
      lookup: Effect.fn("sourceTools.lookup")((request) =>
        Effect.gen(function* () {
          const valid = yield* decodeWorkstreamsNativeSettlementLookupRequest(request).pipe(
            Effect.mapError(denied),
          );
          return yield* settlement.lookup({
            expected_home: yield* authorize(false, valid),
            request: valid,
          });
        }),
      ),
    });
  }),
);

/** Home effect-runner adapter. PeerMcpClient owns transport retry; these calls never relay onward. */
export class SourcePeerClient extends Context.Service<
  SourcePeerClient,
  {
    readonly attestation: (environmentId: string) => Source.SourceAttestation["Service"];
    readonly settlement: Settlement.SourceSettlement["Service"];
  }
>()("t3/jones/workstreams/native/forwarding/sourceTools/SourcePeerClient") {}
export const peerClientLayer = Layer.effect(
  SourcePeerClient,
  Effect.gen(function* () {
    const peer = yield* Peer.PeerMcpClient,
      home = yield* NativeHome;
    const call = Effect.fn("sourceTools.call")(
      <S extends Schema.Decoder<unknown>>(
        environmentId: string,
        tool: string,
        body: Record<string, unknown>,
        success: S,
        expected: Source.SourceCall["expected_home"],
      ) =>
        Effect.gen(function* () {
          if (
            home.served_by_environment_id !== home.home_environment_id ||
            environmentId === home.served_by_environment_id
          )
            return yield* new Source.ProviderError({ code: "provider_mismatch" });
          yield* assertTarget(expected, targetOf(home)).pipe(
            Effect.mapError(() => new Source.ProviderError({ code: "generation_mismatch" })),
          );
          return yield* peer
            .call({
              environmentId: Wire.EnvironmentId.make(environmentId),
              tool: `jones_workstreams_source_${tool}`,
              arguments: body,
              success,
              limits: { runtimeMode: "approval-required", interactionMode: "default" },
            })
            .pipe(
              Effect.mapError(
                (cause) => new Source.ProviderError({ code: "provider_unavailable", cause }),
              ),
            );
        }),
    );
    return SourcePeerClient.of({
      attestation: (environmentId) => ({
        context: (input) =>
          call(
            environmentId,
            "context",
            {},
            Wire.WorkstreamsNativeContextResponseV2,
            input.expected_home,
          ),
        attest: (input) =>
          call(
            environmentId,
            "attest",
            { ...input.request },
            Wire.WorkstreamsNativeAttestationResponseV2,
            input.expected_home,
          ),
      }),
      settlement: {
        settle: (input) =>
          call(
            input.request.identity.source_instance_id,
            "settle",
            { ...input.request },
            Wire.WorkstreamsNativeSettlementResponseV2,
            input.expected_home,
          ),
        lookup: (input) =>
          call(
            input.request.identity.source_instance_id,
            "settle_lookup",
            { ...input.request },
            Wire.WorkstreamsNativeSettlementResponseV2,
            input.expected_home,
          ),
      },
    });
  }),
);

const decodeWorkstreamsNativeAttestationRequest = Schema.decodeUnknownEffect(
  Wire.WorkstreamsNativeAttestationRequest,
);
const decodeWorkstreamsNativeSettlementRequest = Schema.decodeUnknownEffect(
  Wire.WorkstreamsNativeSettlementRequest,
);
const decodeWorkstreamsNativeSettlementLookupRequest = Schema.decodeUnknownEffect(
  Wire.WorkstreamsNativeSettlementLookupRequest,
);
