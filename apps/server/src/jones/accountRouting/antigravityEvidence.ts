import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { AccountObservation } from "./accountObservation.ts";

export const antigravityProfileIdentity = Effect.fn("AccountRouting.antigravityProfileIdentity")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const canonical = yield* fs.realPath(profileDirectory);
    if ((yield* fs.stat(canonical)).type !== "Directory") return undefined;
    return canonical;
  },
  Effect.orElseSucceed(() => undefined),
);

/** The isolated, signed-in ACP profile is the routing key until native account IDs are exposed. */
export const observeAntigravityAccount = Effect.fn("AccountRouting.observeAntigravityAccount")(
  function* (profileDirectory: string, snapshot: ServerProvider) {
    if (
      !snapshot.installed ||
      snapshot.status !== "ready" ||
      snapshot.auth.status !== "authenticated" ||
      (snapshot.auth.type !== "oauth-personal" && snapshot.auth.type !== "oauth-business")
    )
      return undefined;
    const accountIdentity = yield* antigravityProfileIdentity(profileDirectory);
    if (accountIdentity === undefined) return undefined;
    return {
      accountIdentity,
      models: snapshot.models,
      allowance: () => ({ status: "unknown" }),
    } satisfies AccountObservation;
  },
);
