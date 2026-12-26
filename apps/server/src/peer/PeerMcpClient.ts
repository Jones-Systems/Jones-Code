import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LinkedRequestContext } from "@t3tools/contracts/jones/remoteAdmission";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as PeerMcpTransport from "../jones/peerTransport/PeerMcpTransport.ts";
import type { LinkedMessageOrigin } from "../jones/peerTransport/LinkedMessageOrigin.ts";
export {
  isPeerTransportFailure,
  lookupSendReceipt,
  PeerTransportFailure,
  type SendReceiptLookupInput,
} from "../jones/peerTransport/PeerMcpTransport.ts";
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly expectedGeneration?: string;
      /** Evidence reads can leave persisted reachability and label metadata untouched. */
      readonly recordLinkMetadata?: false;
      readonly origin?: LinkedMessageOrigin;
      readonly context?: LinkedRequestContext;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      readonly questionCursor?: string | undefined;
      /**
       * Jones: reuse the last reply while the current link generation's live MCP session lasts
       * (checked with or without `expectedGeneration`). Positive fast-path only: re-probe live
       * before refusing on missing features.
       */
      readonly reuseForSession?: true;
      /** The thread here the call is made for, sent as `T3-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      readonly success: S;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerMcpClient") {}

export const layer = Layer.effect(PeerMcpClient, PeerMcpTransport.make);
