import * as Layer from "effect/Layer";

import * as HistoryMirror from "./HistoryMirror.ts";
import * as Signals from "./signals.ts";

/** Peer-link events; provided to PeerLinks and the mirror from one memoized instance. */
export const signalsLayer = Signals.layer;

/** The mirror service plus its sync and reader-ticket workers. */
export const layer = Layer.merge(
  HistoryMirror.layer,
  HistoryMirror.workerLayer.pipe(Layer.provide(HistoryMirror.layer)),
);
