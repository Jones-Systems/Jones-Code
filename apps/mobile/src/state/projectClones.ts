import { useAtomValue } from "@effect/atom-react";
import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import { sourceControlEnvironment } from "./sourceControl";

/** pending means the clone stream has not loaded; treating it as absent would briefly enable Start. */
export type ProjectCloneState = ProjectCloneSnapshot | "pending" | null;

const EMPTY_CLONES: ReadonlyArray<ProjectCloneSnapshot> = [];
const EMPTY_CLONE_ATOM = Atom.make<ProjectCloneState>(null).pipe(
  Atom.withLabel("mobile-project-clone:empty"),
);

const environmentProjectClonesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> | "pending" => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (!config) return EMPTY_CLONES;
    const result = get(sourceControlEnvironment.projectClones({ environmentId, input: {} }));
    // On subscription failure, let server dispatch guards decide rather than blocking Start until reconnect.
    if (result._tag === "Failure") return EMPTY_CLONES;
    return AsyncResult.getOrElse(result, () => "pending" as const);
  }).pipe(Atom.withLabel(`mobile-project-clones:${environmentId}`)),
);

export const environmentProjectCloneListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> => {
    const clones = get(environmentProjectClonesAtom(environmentId));
    return clones === "pending" ? EMPTY_CLONES : clones;
  }).pipe(Atom.withLabel(`mobile-project-clone-list:${environmentId}`)),
);

const projectCloneAtom = Atom.family((key: string) => {
  const ref = parseScopedProjectKey(key);
  return Atom.make((get): ProjectCloneState => {
    if (ref === null) return null;
    const clones = get(environmentProjectClonesAtom(ref.environmentId));
    if (clones === "pending") return "pending";
    return clones.find((clone) => clone.projectId === ref.projectId) ?? null;
  }).pipe(Atom.withLabel(`mobile-project-clone:${key}`));
});

export function useProjectClone(ref: ScopedProjectRef | null): ProjectCloneState {
  return useAtomValue(ref === null ? EMPTY_CLONE_ATOM : projectCloneAtom(scopedProjectKey(ref)));
}

/**
 * Resolves with the handed-off clone once it leaves `running`, or null once a fresh snapshot
 * lacks it, the subscription fails, or `signal` aborts.
 */
export function waitForHandoffClone(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  options: { readonly signal?: AbortSignal } = {},
) {
  return waitForFreshCloneSettlement(
    appAtomRegistry,
    sourceControlEnvironment.projectClones({ environmentId, input: {} }),
    projectId,
    options.signal,
  );
}

/** The clone stream stays open, so each snapshot it delivers is `waiting`; settle on its contents. */
export function waitForFreshCloneSettlement<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<ProjectCloneSnapshot>, E>>,
  projectId: ProjectId,
  signal?: AbortSignal,
) {
  return new Promise<ProjectCloneSnapshot | null>((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    let unsubscribe: (() => void) | undefined;
    let settled = false;
    const finish = (clone: ProjectCloneSnapshot | null) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      signal?.removeEventListener("abort", abort);
      resolve(clone);
    };
    const abort = () => finish(null);
    // The start reply follows server registration, but the cached value can predate it, so
    // restart the stream and wait for the snapshot that restart delivers.
    const cached = registry.get(atom);
    const cachedValue = AsyncResult.isSuccess(cached) ? cached.value : undefined;
    registry.refresh(atom);
    const check = (result: AsyncResult.AsyncResult<ReadonlyArray<ProjectCloneSnapshot>, E>) => {
      if (settled || result === cached || AsyncResult.isInitial(result)) return;
      if (AsyncResult.isFailure(result)) {
        // A waiting failure is the restart still pending; a settled one ends the wait.
        if (!result.waiting) finish(null);
        return;
      }
      // Until the restart delivers, the result still carries the cached snapshot.
      if (result.value === cachedValue) return;
      const clone = result.value.find((candidate) => candidate.projectId === projectId);
      if (clone?.phase === "running") return;
      finish(clone ?? null);
    };
    unsubscribe = registry.subscribe(atom, check);
    signal?.addEventListener("abort", abort, { once: true });
    if (!settled) check(registry.get(atom));
  });
}
