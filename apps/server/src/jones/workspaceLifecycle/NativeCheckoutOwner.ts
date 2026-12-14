import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { Target } from "../ordinaryCheckout/CheckoutProtocol.ts";
import type { LifecycleError } from "./Protocol.ts";
import type { NativeTransition } from "./WorkspaceLifecycle.ts";

export interface NativeOwnerEvidence {
  readonly id: string;
  readonly generation: string;
  readonly provenance?: readonly { readonly id: string; readonly kind: string }[];
}
export class NativeCheckoutOwner extends Context.Service<
  NativeCheckoutOwner,
  {
    readonly verify: (
      input: NativeTransition,
      target: Target,
      birth: { readonly eventId: string; readonly sequence: number },
    ) => Effect.Effect<NativeOwnerEvidence, LifecycleError>;
    /** Native SQL validation only; EventSink invokes this within its transaction. */
    readonly validate: (
      input: NativeTransition,
      evidence: NativeOwnerEvidence,
    ) => Effect.Effect<void, LifecycleError>;
  }
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- Preserve the pre-extraction service key for compatibility.
>()("t3/jones/workspaceLifecycle/NativeSource/NativeCheckoutOwner") {}
