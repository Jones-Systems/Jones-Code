import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { ThreadId } from "../baseSchemas.ts";
import { PreviewError, PreviewTabId } from "../preview.ts";

/**
 * Starts or ends private sign-in on a server browser tab. Only a person's client calls this. An
 * agent can start it through `preview_private_sign_in`, but nothing an agent calls ends it.
 */
export const PrivateSignInInput = Schema.Struct({
  threadId: ThreadId,
  tabId: PreviewTabId,
  private: Schema.Boolean,
  afterSeq: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type PrivateSignInInput = typeof PrivateSignInInput.Type;

export const SetPrivateSignInRpc = Rpc.make("preview.setPrivateSignIn", {
  payload: PrivateSignInInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});
