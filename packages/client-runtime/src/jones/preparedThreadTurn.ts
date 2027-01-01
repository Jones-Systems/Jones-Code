import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import type { PreparedThreadTurn } from "../operations/commands.ts";
import { freezePreparedTurnRequest } from "../operations/jonesPreparedTurn.ts";
import { currentSession } from "../rpc/client.ts";

const PreparedThreadTurnSource = Schema.Union([
  Schema.Struct({
    method: Schema.Literal(ORCHESTRATION_V2_WS_METHODS.launchThread),
    payload: OrchestrationV2ThreadLaunchInput,
  }),
  Schema.Struct({
    method: Schema.Literal(ORCHESTRATION_V2_WS_METHODS.dispatchCommand),
    payload: OrchestrationV2Command,
  }),
]);
const PreparedThreadTurnValue = PreparedThreadTurnSource.pipe(
  Schema.refine<typeof PreparedThreadTurnSource, PreparedThreadTurn>(
    (value): value is PreparedThreadTurn =>
      value.method === ORCHESTRATION_V2_WS_METHODS.launchThread
        ? value.payload.threadId !== undefined &&
          value.payload.creationSource !== undefined &&
          value.payload.generateTitle !== undefined &&
          value.payload.initialMessage?.messageId !== undefined
        : value.payload.type === "message.dispatch" &&
          value.payload.createdBy === "user" &&
          value.payload.dispatchMode.type !== "defer_start",
  ),
);

// Reuse the existing prepared-operation owner. Decoding never prepares again,
// consults capabilities/catalogs, generates IDs, uploads, or captures a session.
// Derive JSON before freezing; a structural target would rebuild mutable values.
export const PreparedThreadTurnJson = Schema.toCodecJson(PreparedThreadTurnValue).pipe(
  Schema.decodeTo(
    Schema.declare<PreparedThreadTurn>(Schema.is(PreparedThreadTurnValue)),
    SchemaTransformation.transform<PreparedThreadTurn, PreparedThreadTurn>({
      decode: (prepared) => freezePreparedTurnRequest(prepared),
      encode: (prepared) => prepared,
    }),
  ),
);
const encodePreparedThreadTurnJson = Schema.encodeSync(PreparedThreadTurnJson);

export function encodePreparedThreadTurn(prepared: PreparedThreadTurn): unknown {
  return encodePreparedThreadTurnJson(prepared);
}
const decodePreparedThreadTurnJson = Schema.decodeUnknownSync(PreparedThreadTurnJson);

export function decodePreparedThreadTurn(value: unknown): PreparedThreadTurn {
  return decodePreparedThreadTurnJson(value);
}

export interface IssuingObserver {
  /**
   * Called with a connection in hand, right before the request can leave this device. A command
   * that waits for its turn, or finds no connection, has not been issued.
   */
  readonly onIssuing?: () => void;
}

export function observeIssuing<A, E, R>(
  { onIssuing }: IssuingObserver,
  send: Effect.Effect<A, E, R>,
) {
  if (onIssuing === undefined) return send;
  return currentSession().pipe(Effect.andThen(Effect.sync(onIssuing)), Effect.andThen(send));
}
