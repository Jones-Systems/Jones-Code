import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentShellState } from "../state/shell.ts";

// Upstream's shell list reads each environment's live state and thread family.
// Jones thread-shell harnesses run with a live shell and no family read.
export const liveShellStateAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<Pick<EnvironmentShellState, "status" | "removedAt">>({
    status: "live",
    removedAt: new Map(),
  }),
);

const initialFamilyAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(AsyncResult.initial()),
);

export const initialThreadFamilyAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  initialFamilyAtom(JSON.stringify([environmentId, threadId]));
