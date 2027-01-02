import { assert, it } from "@effect/vitest";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { ProviderSessionOpenError } from "../../orchestration-v2/ProviderSessionManager.ts";
import { RuntimeUseError } from "../cleanup/RuntimeUseProtocol.ts";
import {
  startFailureCauseMessage,
  UNCONFIRMED_START_MESSAGE,
  unstartedFailure,
} from "./startFailureMessage.ts";

const openError = (cause?: unknown) =>
  new ProviderSessionOpenError({
    instanceId: ProviderInstanceId.make("codex_example"),
    providerSessionId: ProviderSessionId.make("provider-session:example"),
    ...(cause === undefined ? {} : { cause }),
  });

const OPEN_MESSAGE =
  "Failed to open provider instance codex_example session provider-session:example.";

it("reports blank runtime-use refusals using bounded messages", () => {
  for (const [reason, expected] of [
    ["runtime_use_unavailable", "The provider could not verify that the workspace is safe to use."],
    [
      "runtime_use_workspace_alias",
      "The provider cannot open the workspace through a symbolic link.",
    ],
    ["runtime_use_conflicting_deletion", "Workspace deletion is in progress or still unresolved."],
    [
      "runtime_use_original_scope_changed",
      "A runtime safety check blocked provider startup (runtime_use_original_scope_changed).",
    ],
    [
      "runtime_use_PRIVATE",
      "A runtime safety check blocked provider startup (runtime_use_unclassified).",
    ],
  ] as const) {
    const cause = new RuntimeUseError({ reason, cause: new Error("PRIVATE") });
    assert.equal(cause.message, "");
    const error = openError(cause);
    const message = startFailureCauseMessage(error, error.cause);
    assert.equal(message, expected);
    assert.equal(makeProviderFailure({ cause: error, message }).message, expected);
  }
});

it("prefers a nonblank nested error or string reason", () => {
  const nested = new Error("The previous native writer has not finished retiring.");
  assert.equal(startFailureCauseMessage(openError(nested), nested), nested.message);
  const reason = "The native session changed before opening.";
  assert.equal(startFailureCauseMessage(openError(reason), reason), reason);
});

it("falls back to the start error for blank, missing or non-error causes", () => {
  for (const cause of [undefined, "", "   ", new Error("  "), { reason: "opaque" }]) {
    assert.equal(startFailureCauseMessage(openError(), cause), OPEN_MESSAGE);
  }
});

it("gives up with the known reason, or says the start was not confirmed", () => {
  assert.equal(unstartedFailure(undefined, undefined).message, UNCONFIRMED_START_MESSAGE);
  assert.equal(
    unstartedFailure("The sign-in expired.", new Error("PRIVATE")).message,
    "The sign-in expired.",
  );
  assert.notInclude(UNCONFIRMED_START_MESSAGE, "try again");
});
