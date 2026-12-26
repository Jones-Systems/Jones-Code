import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { NonNegativeInt } from "../baseSchemas.ts";

/**
 * Database copies saved by updates and installs, as the desktop app's last cleanup check on this
 * machine left them. Reading it never inspects, approves or removes anything.
 */
export const InstallCopiesStatus = Schema.Struct({
  checkedAt: Schema.String,
  /** `clean`, `proposed`, `retired`, `held` or `unavailable`; show an unknown value as unavailable. */
  status: Schema.String,
  /** What the last complete plan found; absent while cleanup is held. */
  copies: Schema.optionalKey(
    Schema.Struct({
      offered: NonNegativeInt,
      offeredBytes: NonNegativeInt,
      /** The copy that undoes the running version; 0 when it could not be proved. */
      keptBytes: NonNegativeInt,
      /** State set aside by rolled-back updates, which cleanup leaves alone. */
      uncovered: NonNegativeInt,
      uncoveredBytes: NonNegativeInt,
    }),
  ),
  removed: NonNegativeInt,
  removedBytes: NonNegativeInt,
  /** The helper's own words for a hold; clients explain it and show it as detail. */
  reason: Schema.optionalKey(Schema.String),
  heldSince: Schema.optionalKey(Schema.String),
  heldBytes: Schema.optionalKey(NonNegativeInt),
  /** An interrupted cleanup that the owner's approval alone can finish. */
  resumable: Schema.optionalKey(Schema.Boolean),
});
export type InstallCopiesStatus = typeof InstallCopiesStatus.Type;

export const INSTALL_COPIES_RPC_METHODS = {
  serverGetInstallCopies: "server.getInstallCopies",
} as const;

/** Null when no desktop app on this machine has checked its saved copies. */
export const GetInstallCopiesRpc = Rpc.make(INSTALL_COPIES_RPC_METHODS.serverGetInstallCopies, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(InstallCopiesStatus),
  error: EnvironmentAuthorizationError,
});
