import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

// Jones list filters affect navigation only. Keep Live Activities global.
export const liveActivityEnvironmentAtom = Atom.make<EnvironmentId | null>(null);
