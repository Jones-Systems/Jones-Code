import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesignRequestBinding } from "@t3tools/contracts/jones/designRequests";
import {
  createDesignRequestGateway,
  resolveDesignRequestRoute,
  type DesignRequestGateway,
  type DesignRequestResolvedRoute,
  type DesignRequestThreadCandidate,
} from "@t3tools/client-runtime/jones/design-requests";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { PrimaryEnvironmentHttpClient } from "../../environments/primary/httpClient";
import { runPrimaryHttp } from "../../lib/runtime";
import { useQuietThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { loadDesignRequestRegistry, type DesignRequestRegistrySnapshot } from "./registry";

const LOADING: DesignRequestRegistrySnapshot = { status: "loading", data: null, placements: null };

const designRequestThreadCandidates = (
  threads: readonly EnvironmentThreadShell[],
): DesignRequestThreadCandidate[] =>
  threads.map((thread) => ({
    environmentId: thread.environmentId,
    id: thread.id,
    title: thread.title,
    archivedAt: thread.archivedAt,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
  }));

const threadRefsAsRegistryInput = (refs: readonly ScopedThreadRef[]) =>
  refs.map((ref) => ({ environmentId: ref.environmentId, id: ref.threadId }));

export interface DesignRequestRouter {
  readonly registry: DesignRequestRegistrySnapshot;
  readonly route: DesignRequestResolvedRoute;
  readonly refresh: () => void;
  readonly gateway: DesignRequestGateway;
}

/**
 * Routes through confirmed personal assignments and thread shells, and queues through the
 * shipped `startThreadTurn` command. Submit re-reads controller state before dispatching.
 */
export function useDesignRequestRouter(binding: DesignRequestBinding | null): DesignRequestRouter {
  const atomRegistry = useContext(RegistryContext);
  // Track thread identity changes via threadRefsAtom so streaming ticks never re-render this route.
  const threadRefs = useAtomValue(environmentThreadShells.threadRefsAtom);
  const personal = usePersonalWorkstreams();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(Date.now);
  const threadIdentityKey = JSON.stringify(
    threadRefs.map((ref) => [ref.environmentId, ref.threadId]).toSorted(),
  );
  const boundWorkstreamId = binding?.workstreamId ?? null;
  const registryKey = JSON.stringify([
    revision,
    threadIdentityKey,
    boundWorkstreamId,
    personal.state.workstreams,
    [...personal.state.assignmentsByThreadKey],
    personal.state.environments,
  ]);
  const [observation, setObservation] = useState({ key: registryKey, snapshot: LOADING });
  const registry = observation.key === registryKey ? observation.snapshot : LOADING;
  const matchingPlacements =
    binding === null || registry.placements === null
      ? []
      : registry.placements.items.filter((item) => item.workstreamId === binding.workstreamId);
  const candidatePlacement = matchingPlacements.length === 1 ? matchingPlacements[0] : undefined;
  const targetRef: ScopedThreadRef | null =
    candidatePlacement !== undefined &&
    primaryEnvironmentId !== null &&
    candidatePlacement.environmentId === primaryEnvironmentId
      ? {
          environmentId: EnvironmentId.make(candidatePlacement.environmentId),
          threadId: ThreadId.make(candidatePlacement.threadId),
        }
      : null;
  const targetShell = useQuietThreadShell(targetRef);
  const latest = useRef({
    atomRegistry,
    threadRefs,
    primaryEnvironmentId,
    binding,
    startTurn,
    registryKey,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish committed design-request routing inputs to asynchronous gallery submissions.
  useLayoutEffect(() => {
    latest.current = {
      atomRegistry,
      threadRefs,
      primaryEnvironmentId,
      binding,
      startTurn,
      registryKey,
    };
  });
  const loadRegistry = useEffectEvent((signal: AbortSignal) =>
    loadDesignRequestRegistry(threadRefsAsRegistryInput(threadRefs), signal, boundWorkstreamId),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the current design registry and abort its response when its routing identity changes.
  useEffect(() => {
    const controller = new AbortController();
    loadRegistry(controller.signal).then(
      (snapshot) => {
        if (!controller.signal.aborted) {
          setNow(Date.now());
          setObservation({ key: registryKey, snapshot });
        }
      },
      () => {
        if (!controller.signal.aborted)
          setObservation({
            key: registryKey,
            snapshot: { status: "error", data: null, placements: null },
          });
      },
    );
    return () => controller.abort();
  }, [registryKey]);

  const route = resolveDesignRequestRoute({
    binding,
    registry: registry.status,
    data: registry.data,
    placements: registry.placements,
    primaryEnvironmentId,
    threads: targetShell === null ? [] : designRequestThreadCandidates([targetShell]),
    now,
  });

  const gatewayRef = useRef<DesignRequestGateway | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Create the mounted submission gateway once so effect replay retains in-flight submission identities.
  useLayoutEffect(() => {
    // Keep the in-flight submission map when React replays effect setup.
    if (gatewayRef.current !== null) return;
    gatewayRef.current = createDesignRequestGateway({
      jonesOrigin: window.location.origin,
      resolveRoute: async () => {
        const current = latest.current;
        const freshShells = current.atomRegistry.get(environmentThreadShells.threadShellsAtom);
        const snapshot = await loadDesignRequestRegistry(
          freshShells,
          undefined,
          current.binding?.workstreamId ?? null,
        );
        setNow(Date.now());
        setObservation({ key: current.registryKey, snapshot });
        const latestShells = latest.current.atomRegistry.get(
          environmentThreadShells.threadShellsAtom,
        );
        return resolveDesignRequestRoute({
          binding: latest.current.binding,
          registry: snapshot.status,
          data: snapshot.data,
          placements: snapshot.placements,
          primaryEnvironmentId: latest.current.primaryEnvironmentId,
          threads: designRequestThreadCandidates(latestShells),
          now: Date.now(),
        });
      },
      observe: (input) =>
        runPrimaryHttp(
          PrimaryEnvironmentHttpClient.pipe(
            Effect.flatMap((client) =>
              client.orchestration.commandObservation({
                headers: {},
                params: {
                  threadId: ThreadId.make(input.threadId),
                  commandId: CommandId.make(input.commandId),
                },
                query: { messageId: MessageId.make(input.messageId) },
              }),
            ),
          ),
        ),
      dispatch: async (input) => {
        const { primaryEnvironmentId: environmentId, startTurn: run } = latest.current;
        if (environmentId === null) return { kind: "failed", message: "No primary environment." };
        const result = await run({ environmentId, input });
        if (result._tag !== "Failure") return { kind: "dispatched" };
        const error = squashAtomCommandFailure(result);
        return {
          kind: "failed",
          message: error instanceof Error ? error.message : String(error),
        };
      },
      isReadableThread: (threadId) =>
        latest.current.threadRefs.some(
          (ref) =>
            ref.environmentId === latest.current.primaryEnvironmentId && ref.threadId === threadId,
        ),
    });
  }, []);
  const [gateway] = useState<DesignRequestGateway>(() => ({
    submit: async (input) => {
      const current = gatewayRef.current;
      if (current === null) throw new Error("Design request router is not mounted.");
      return current.submit(input);
    },
    reconcile: async (input) => {
      const current = gatewayRef.current;
      if (current === null) throw new Error("Design request router is not mounted.");
      return current.reconcile(input);
    },
  }));

  const refresh = () => setRevision((value) => value + 1);
  return { registry, route, refresh, gateway };
}
