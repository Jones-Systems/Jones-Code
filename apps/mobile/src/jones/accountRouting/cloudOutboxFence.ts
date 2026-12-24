import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";

export interface ArchivedOutboxRow {
  readonly message: QueuedThreadMessage;
  readonly revision: number;
}

export const cloudOutboxArchiveFencesAtom = Atom.make<
  ReadonlyMap<EnvironmentId, ReadonlyArray<ArchivedOutboxRow>>
>(new Map()).pipe(Atom.keepAlive);
