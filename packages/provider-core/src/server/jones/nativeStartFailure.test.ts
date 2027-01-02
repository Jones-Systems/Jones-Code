import { assert, it } from "@effect/vitest";
import { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { knownProviderFailureMessage, makeProviderFailure } from "../failure.ts";
import { ProviderAdapterTurnStartError, ProviderRuntimeBindingError } from "../ProviderAdapter.ts";

const driver = ProviderDriverKind.make("codex");
const secret = "PRIVATE_native_reply";
const startError = (detail: string) =>
  new ProviderAdapterTurnStartError({
    driver,
    threadId: ThreadId.make("thread"),
    providerThreadId: ProviderThreadId.make("provider-thread"),
    runId: RunId.make("run"),
    cause: new ProviderRuntimeBindingError({ driver, detail, cause: new Error(secret) }),
  });

const unconfirmed = startError(
  "Codex startup has an unconfirmed native effect for this conversation; another admission is not safe.",
);
const refused = startError("Codex cannot admit a thread while a native start is unconfirmed.");

it("tells an unconfirmed start apart from one refused because of an earlier start", () => {
  const first = makeProviderFailure({ cause: unconfirmed });
  assert.equal(first.code, "provider_runtime_binding_native_start_unconfirmed");
  assert.include(first.message, "the message may have reached it");
  assert.include(first.message, "before you do anything else");

  const second = makeProviderFailure({ cause: refused });
  assert.equal(second.code, "provider_runtime_binding_earlier_native_start_unconfirmed");
  assert.include(second.message, "Nothing from this turn was sent. Send the message again.");

  for (const [cause, failure] of [
    [unconfirmed, first],
    [refused, second],
  ] as const) {
    // The turn-start service reads this message before it falls back to the raw cause.
    assert.equal(knownProviderFailureMessage(cause), failure.message);
    assert.notInclude(JSON.stringify(failure), secret);
    assert.isNull(failure.retryable);
  }
});

it("leaves other binding failures with their existing message", () => {
  const other = startError("The launch reservation was lost.");
  assert.isUndefined(knownProviderFailureMessage(other));
});
