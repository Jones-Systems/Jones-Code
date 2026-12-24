import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { fetchEnvironmentHostStatus } from "@t3tools/client-runtime/jones/host-status/http";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStatusSnapshot } from "@t3tools/contracts/hostStatus";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- Jones boundary error with an established tag and field contract; migrating it is outside this upstream sync.
class HostStatusEnvironmentUnavailable extends Data.TaggedError(
  "HostStatusEnvironmentUnavailable",
) {}

const request = Effect.gen(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) return yield* new HostStatusEnvironmentUnavailable();
  return yield* fetchEnvironmentHostStatus(prepared.value);
});

const HOST_STATUS_FETCH_TIMEOUT_MS = 12_000;

export async function fetchHostStatus(
  environmentId: EnvironmentId,
  signal: AbortSignal,
): Promise<HostStatusSnapshot> {
  const attempt = new AbortController();
  const onAbort = () => attempt.abort(signal.reason);
  if (signal.aborted) {
    attempt.abort(signal.reason);
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  let timedOut = false;
  // Bound atom runtime initialization and supervisor lookup as well as HTTP so a stall
  // outside the inner 8s HTTP timeout cannot leave the poll loop permanently pending.
  const timeout = setTimeout(() => {
    timedOut = true;
    attempt.abort(new Error("Host status request timed out."));
  }, HOST_STATUS_FETCH_TIMEOUT_MS);
  try {
    const atom = connectionAtomRuntime.atom(
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        return yield* registry.run(environmentId, request);
      }),
    );
    const result = await executeAtomQuery(appAtomRegistry, atom, {
      signal: attempt.signal,
      reportFailure: false,
      reportDefect: false,
    });
    if (result._tag === "Failure") {
      if (timedOut) throw new Error("Host status request timed out.");
      throw squashAtomCommandFailure(result);
    }
    return result.value;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}
