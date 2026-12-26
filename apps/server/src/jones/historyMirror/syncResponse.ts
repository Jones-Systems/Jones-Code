import {
  HistoryMirrorSyncResponse,
  HistoryMirrorThread,
  HistoryMirrorThreadDelta,
} from "@t3tools/contracts/jones/historyMirror";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SyncMeter } from "./syncMeter.ts";

/**
 * A full turn of the event loop, so timers, sockets and other requests run. An Effect yield alone
 * is not one under every scheduler.
 */
export const nodeTurn = Effect.callback<void>((resume) => {
  const immediate = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(immediate));
});

const DECODE_SLICE_MS = 20;

const Envelope = Schema.fromJsonString(
  Schema.Struct({
    ...HistoryMirrorSyncResponse.fields,
    threads: Schema.Array(Schema.Unknown),
    threadDeltas: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
);
const decodeEnvelope = Schema.decodeOption(Envelope);
const decodeThread = Schema.decodeUnknownOption(HistoryMirrorThread);
const decodeDelta = Schema.decodeUnknownOption(HistoryMirrorThreadDelta);

/** Decodes threads one at a time and pauses between them. None if any does not decode. */
const decodeEach = Effect.fnUntraced(function* <A>(
  values: ReadonlyArray<unknown>,
  decode: (value: unknown) => Option.Option<A>,
  meter: SyncMeter,
) {
  const decoded: Array<A> = [];
  while (decoded.length < values.length) {
    const complete = meter.block(() =>
      meter.step("decode", () => {
        const endsAt = performance.now() + DECODE_SLICE_MS;
        do {
          const value = decode(values[decoded.length]);
          if (value._tag === "None") return false;
          decoded.push(value.value);
        } while (decoded.length < values.length && performance.now() < endsAt);
        return true;
      }),
    );
    if (!complete) return Option.none<ReadonlyArray<A>>();
    yield* nodeTurn;
  }
  return Option.some<ReadonlyArray<A>>(decoded);
});

/** Decodes one sync answer in slices; parsing its JSON is the one step that cannot be split. */
export const decodeSyncResponse = Effect.fnUntraced(function* (text: string, meter: SyncMeter) {
  const none = Option.none<HistoryMirrorSyncResponse>();
  const envelope = meter.block(() => meter.step("decode", () => decodeEnvelope(text)));
  if (envelope._tag === "None") return none;
  yield* nodeTurn;
  const threads = yield* decodeEach(envelope.value.threads, decodeThread, meter);
  const deltas = yield* decodeEach(envelope.value.threadDeltas ?? [], decodeDelta, meter);
  if (threads._tag === "None" || deltas._tag === "None") return none;
  return Option.some<HistoryMirrorSyncResponse>({
    ...envelope.value,
    threads: threads.value,
    threadDeltas: deltas.value,
  });
});
