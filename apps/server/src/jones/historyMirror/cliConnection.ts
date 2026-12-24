import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { connectOwnerRpc, isOwnerServerNotRunning, type WsClient } from "../cli/ownerRpc.ts";

/** Every failure the CLI reports. `code` is stable for `--json` callers. */
export const HistoryMirrorCliErrorCode = Schema.Literals([
  "usage",
  "confirmation_required",
  "server_not_running",
  "unreachable",
  "timeout",
  "denied",
  "not_found",
  "ambiguous",
  "unexpected",
  "unavailable",
  "conflict",
  "inactive_link",
  "invalid_request",
]);
export type HistoryMirrorCliErrorCode = typeof HistoryMirrorCliErrorCode.Type;

export class HistoryMirrorCliError extends Schema.TaggedError<HistoryMirrorCliError>()(
  "HistoryMirrorCliError",
  {
    code: HistoryMirrorCliErrorCode,
    detail: Schema.String,
    requiredScope: Schema.optional(Schema.String),
  },
) {
  // The command prints the one-line message itself, so the runtime does not log a stack.
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export const isHistoryMirrorCliError = Schema.is(HistoryMirrorCliError);

/** The RPCs the CLI calls: the eight mirror controls and the linked environments' names. */
export type HistoryMirrorRpcClient = Pick<
  WsClient,
  | "jones.historyMirror.listGrants"
  | "jones.historyMirror.setGrant"
  | "jones.historyMirror.listSubscriptions"
  | "jones.historyMirror.setSubscription"
  | "jones.historyMirror.syncNow"
  | "jones.historyMirror.purgeMirror"
  | "jones.historyMirror.listRoutes"
  | "jones.historyMirror.setRoute"
  | "peerLinks.names"
>;

export interface HistoryMirrorConnection {
  readonly origin: string;
  readonly client: HistoryMirrorRpcClient;
}

export interface HistoryMirrorConnectionFlags {
  readonly baseDir: Option.Option<string>;
}

/**
 * Connects to the running server of this data directory as a session holding `scopes`. The
 * session and socket live until the caller's scope closes.
 */
export const connectLocalServer = (
  flags: HistoryMirrorConnectionFlags,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) =>
  connectOwnerRpc(flags, scopes, {
    subject: "jones-history-mirror-cli",
    label: "Jones Code history mirror CLI",
  }).pipe(
    Effect.mapError((cause) =>
      isOwnerServerNotRunning(cause)
        ? new HistoryMirrorCliError({ code: "server_not_running", detail: cause.detail })
        : new HistoryMirrorCliError({
            code: "unavailable",
            detail:
              "Could not sign in to the local server: " +
              (Predicate.hasProperty(cause, "message") ? String(cause.message) : String(cause)),
          }),
    ),
  );
