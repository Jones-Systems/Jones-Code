import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  canonicalPersonalWorkstream,
  WorkstreamsPersonalError,
} from "@t3tools/contracts/jones/workstreamsPersonal";
import type { ManagePersonalWorkstreamFleetInput } from "@t3tools/contracts/jones/workstreamsPersonalRpc";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type * as P from "@t3tools/contracts/jones/workstreamsPersonal";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as Protocol from "./fleetProtocol.ts";
import type {
  StoredWorkstreamOperation,
  WorkstreamDeliveryRow,
  WorkstreamFleetMember,
} from "./fleetStore.ts";
import { PersonalWorkstreams } from "./service.ts";
import { bootWorkerStarted } from "../../composition/BootWorkers.ts";

export class WorkstreamFleetWorker extends Context.Service<
  WorkstreamFleetWorker,
  {
    readonly manage: (
      input: ManagePersonalWorkstreamFleetInput,
    ) => Effect.Effect<P.PersonalWorkstreamFleet, WorkstreamsPersonalError>;
    readonly reconcile: Effect.Effect<void, WorkstreamsPersonalError>;
  }
>()("t3/jones/workstreams/personal/fleetWorker/WorkstreamFleetWorker") {}

const limits: PeerMcpClient.PeerCallLimits = {
  runtimeMode: "approval-required",
  interactionMode: "default",
};
const peerFailure = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied"
    ? "peer_access_required"
    : error.code === "invalid_request"
      ? "peer_update_required"
      : "peer_unavailable";

const activeMs = 5_000;
const ownerWaitMs = 30_000;
const maxDelayMs = 120_000;
const monotonicMs = Clock.monotonicTimeNanos.pipe(Effect.map((ns) => Number(ns / 1_000_000n)));
const peerKey = ({ environmentId, linkGeneration }: WorkstreamFleetMember) =>
  JSON.stringify([environmentId, linkGeneration]);
type Retry = {
  readonly kind: "unavailable" | "owner";
  readonly environmentId: EnvironmentId;
  readonly delay: number;
  readonly due: number;
  readonly revision: number;
  readonly ordinal: number;
};
const waitsForOwner = (reason: string | null) =>
  reason === "peer_access_required" ||
  reason === "peer_update_required" ||
  reason === "approval_required" ||
  reason === "different_authority";

// Only enrollment needs a descriptor gate before dispatch. Give its immediately
// following call that same result, never a cached answer for a later call.
const enrollmentLink = Context.Reference<(() => PeerLinks.ResolvedPeerLink) | undefined>(
  "t3/jones/workstreams/personal/enrollmentLink",
  { defaultValue: () => undefined },
);
const fleetClient = Layer.fresh(PeerMcpClient.layer).pipe(
  Layer.provide(
    Layer.effect(
      PeerLinks.PeerLinks,
      Effect.gen(function* () {
        const links = yield* PeerLinks.PeerLinks;
        return PeerLinks.PeerLinks.of({
          ...links,
          resolve: Effect.fn("WorkstreamFleet.resolve")(function* (
            ...[id, options]: Parameters<PeerLinks.PeerLinks["Service"]["resolve"]>
          ) {
            const verified = (yield* enrollmentLink)?.();
            if (verified?.link.environmentId === id) return verified;
            return yield* links.resolve(id, options);
          }),
        });
      }),
    ),
  ),
);

export const make = Effect.gen(function* () {
  const workstreams = yield* PersonalWorkstreams;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const getGeneration = (id: EnvironmentId) =>
    links
      .currentGeneration(id)
      // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
      .pipe(Effect.mapError(() => new WorkstreamsPersonalError({ code: "storage_unavailable" })));
  const requireMember = Effect.fn("WorkstreamFleet.requireMember")(function* (
    environmentId: EnvironmentId,
  ) {
    const generation = yield* getGeneration(environmentId);
    if (Option.isNone(generation))
      return yield* new WorkstreamsPersonalError({ code: "precondition_failed" });
    return { environmentId, linkGeneration: generation.value };
  });
  const manage = Effect.fn("WorkstreamFleet.manage")(function* (
    input: ManagePersonalWorkstreamFleetInput,
  ) {
    if (input.kind === "designate") {
      const members = yield* Effect.forEach(new Set(input.peerEnvironmentIds), requireMember);
      return yield* workstreams.designateFleet(members);
    }
    if (input.kind === "follow")
      return yield* workstreams.approveFollower(input.authorityEnvironmentId, input.sessionId);
    if (input.kind === "remove")
      return yield* workstreams.changeRoster(
        input.environmentId,
        input.expectedRosterRevision,
        null,
      );
    const member = yield* requireMember(input.environmentId);
    return yield* workstreams.changeRoster(
      input.environmentId,
      input.expectedRosterRevision,
      member.linkGeneration,
    );
  });
  const checkPeer = Effect.fn("WorkstreamFleet.checkPeer")(function* (
    authorityId: EnvironmentId,
    member: WorkstreamFleetMember,
  ) {
    const generation = yield* getGeneration(member.environmentId);
    if (Option.isNone(generation)) return "peer_link_required";
    if (generation.value !== member.linkGeneration) return "peer_link_changed";
    const link = yield* links.resolve(member.environmentId).pipe(Effect.result);
    if (link._tag === "Failure") {
      if (link.failure.reason === "expired") return "peer_link_expired";
      return link.failure.reason === "incompatible" ? "peer_update_required" : "peer_unavailable";
    }
    if (link.success.generation !== member.linkGeneration) return "peer_link_changed";
    if (link.success.link.environmentId !== member.environmentId) return "peer_identity_changed";
    if (link.success.link.access === "read-only") return "peer_access_required";
    if (link.success.capabilities.workstreamsPersonalFleet?.version !== 1)
      return "peer_update_required";
    return yield* peers
      .call({
        environmentId: member.environmentId,
        expectedGeneration: member.linkGeneration,
        tool: "t3_workstream_fleet_enroll",
        arguments: { authorityEnvironmentId: authorityId },
        success: Protocol.FleetPeerEnrollment,
        limits,
      })
      .pipe(
        Effect.provideService(enrollmentLink, () => link.success),
        Effect.match({
          onFailure: peerFailure,
          onSuccess: (response) => {
            if (response.environmentId !== member.environmentId) return "peer_identity_changed";
            return response.state === "approved" ? null : response.state;
          },
        }),
      );
  });
  const readLeg = Effect.fn("WorkstreamFleet.readLeg")(function* (
    authorityId: EnvironmentId,
    operation: StoredWorkstreamOperation,
    leg: WorkstreamDeliveryRow,
    blockedBy: string | null | undefined,
    failed: Set<string>,
    waiting: Set<string>,
  ) {
    if (operation.kind !== "close" && leg.state === "delivered")
      return { kind: "delivered" } as const;
    // A deferred leg is not a new observation. Preserve its receipt (including
    // unknown writes) and keep the all-peer close barrier in force.
    if (blockedBy === undefined || (blockedBy === null && failed.has(peerKey(leg))))
      return { kind: "blocked" } as const;
    if (blockedBy) {
      yield* workstreams.recordDelivery(leg, "blocked", blockedBy);
      return { kind: "blocked" } as const;
    }
    const response = yield* peers
      .call({
        environmentId: leg.environmentId,
        expectedGeneration: leg.linkGeneration,
        tool: "t3_workstream_definition_read",
        arguments: { authorityEnvironmentId: authorityId, workstreamId: operation.workstreamId },
        success: Protocol.FleetPeerDefinition,
        limits,
      })
      .pipe(Effect.result);
    if (response._tag === "Failure") {
      const reason = peerFailure(response.failure);
      if (reason === "peer_unavailable") failed.add(peerKey(leg));
      if (waitsForOwner(reason)) waiting.add(peerKey(leg));
      yield* workstreams.recordDelivery(leg, "blocked", reason);
      return { kind: "blocked" } as const;
    }
    const { workstream, lastRequestId, lastOrdinal, supportsDescriptions } = response.success;
    // Older peers drop additive fields before their CAS and receipt write.
    // Wait for an upgrade before claiming delivery of a description or clear.
    if (
      !supportsDescriptions &&
      (operation.candidate.description !== undefined || operation.base?.description !== undefined)
    ) {
      waiting.add(peerKey(leg));
      yield* workstreams.recordDelivery(leg, "blocked", "peer_update_required");
      return { kind: "blocked" } as const;
    }
    if (operation.kind === "recovery") {
      const partialClose =
        workstream !== null &&
        operation.base !== null &&
        canonicalPersonalWorkstream(workstream) === canonicalPersonalWorkstream(operation.base);
      if (lastOrdinal !== null && lastOrdinal >= operation.ordinal && !partialClose) {
        yield* workstreams.recordDelivery(leg, "delivered", null);
        return { kind: "delivered" } as const;
      }
      // Fence the older in-flight request even if the receiver still has an
      // unchanged or missing definition. Only its exact partial close is restored.
      return {
        kind: "ready",
        leg,
        expected: workstream,
        candidate: partialClose ? operation.candidate : workstream,
      } as const;
    }
    if (
      lastRequestId === operation.requestId &&
      workstream !== null &&
      canonicalPersonalWorkstream(workstream) === canonicalPersonalWorkstream(operation.candidate)
    ) {
      yield* workstreams.recordDelivery(leg, "delivered", null);
      return { kind: "delivered" } as const;
    }
    if (!(yield* workstreams.knownPeerBase(operation, leg, workstream))) {
      waiting.add(peerKey(leg));
      yield* workstreams.recordDelivery(leg, "conflict", "different_definition", workstream);
      return { kind: "blocked" } as const;
    }
    return { kind: "ready", leg, expected: workstream, candidate: operation.candidate } as const;
  });
  const deliver = Effect.fn("WorkstreamFleet.deliver")(function* (
    authorityId: EnvironmentId,
    operation: StoredWorkstreamOperation,
    {
      leg,
      expected,
      candidate,
    }: {
      leg: WorkstreamDeliveryRow;
      expected: P.PersonalWorkstream | null;
      candidate: P.PersonalWorkstream | null;
    },
    failed: Set<string>,
    waiting: Set<string>,
  ) {
    if (!(yield* workstreams.beginDelivery(leg))) return false;
    const result = yield* peers
      .call({
        environmentId: leg.environmentId,
        expectedGeneration: leg.linkGeneration,
        tool: "t3_workstream_definition_apply",
        arguments: {
          authorityEnvironmentId: authorityId,
          requestId: operation.requestId,
          workstreamId: operation.workstreamId,
          ordinal: operation.ordinal,
          closing: operation.kind === "close",
          candidate,
          expected,
        } satisfies Protocol.FleetPeerApplyDefinition,
        success: Protocol.FleetPeerApplyResult,
        limits,
      })
      .pipe(Effect.result);
    if (result._tag === "Failure") {
      const reason = peerFailure(result.failure);
      if (reason === "peer_unavailable") failed.add(peerKey(leg));
      if (waitsForOwner(reason)) waiting.add(peerKey(leg));
      yield* workstreams.recordDelivery(leg, "unknown", reason);
      return false;
    }
    if (result.success.state === "conflict" || waitsForOwner(result.success.reason))
      waiting.add(peerKey(leg));
    yield* workstreams.recordDelivery(
      leg,
      result.success.state,
      result.success.reason,
      result.success.state === "conflict" ? expected : null,
    );
    return result.success.state === "delivered";
  });
  const pass = Effect.fn("WorkstreamFleet.reconcile")(function* (retries: Map<string, Retry>) {
    const fleet = yield* workstreams.currentFleetMembers;
    if (!fleet) {
      retries.clear();
      return null;
    }
    const operations = yield* workstreams.pendingOperations;
    const targets = new Map<string, WorkstreamFleetMember>(
      fleet.members
        .filter((member) => !member.discovered)
        .map((member) => [peerKey(member), member]),
    );
    const newest = new Map<string, number>();
    for (const operation of operations) {
      for (const leg of operation.peers) {
        // Only a close must revalidate every peer together before committing locally.
        if (operation.kind !== "close" && leg.state === "delivered") continue;
        const key = peerKey(leg);
        targets.set(key, leg);
        newest.set(key, Math.max(newest.get(key) ?? 0, operation.ordinal));
      }
    }
    for (const [key, retry] of retries) {
      if (
        !targets.has(key) ||
        retry.revision !== fleet.revision ||
        (newest.get(key) ?? 0) > retry.ordinal
      )
        retries.delete(key);
    }
    if (!targets.size && !operations.length) return null;
    const now = yield* monotonicMs;
    const failed = new Set<string>();
    const waiting = new Set<string>();
    const checked = new Map(
      yield* Effect.forEach(
        [...targets].filter(([key]) => (retries.get(key)?.due ?? 0) <= now),
        ([key, member]) =>
          checkPeer(fleet.authorityId, member).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Workstream fleet peer check failed", { code: error.code }).pipe(
                Effect.as("peer_unavailable" as const),
              ),
            ),
            Effect.map((block) => {
              if (block === "peer_unavailable") failed.add(key);
              if (waitsForOwner(block)) waiting.add(key);
              return [key, block] as const;
            }),
          ),
        { concurrency: 4 },
      ),
    );
    yield* Effect.forEach(
      fleet.members,
      (member) =>
        Effect.gen(function* () {
          const key = peerKey(member);
          if (member.discovered || checked.get(key) !== null) return;
          const response = yield* peers
            .call({
              environmentId: member.environmentId,
              expectedGeneration: member.linkGeneration,
              tool: "t3_workstream_definitions_list",
              arguments: { authorityEnvironmentId: fleet.authorityId },
              success: Protocol.FleetPeerDefinitions,
              limits,
            })
            .pipe(Effect.result);
          if (response._tag === "Success")
            yield* workstreams.recordPeerDiscovery(
              member,
              fleet.revision,
              response.success.workstreams,
            );
          else {
            const reason = peerFailure(response.failure);
            if (reason === "peer_unavailable") failed.add(key);
            if (waitsForOwner(reason)) waiting.add(key);
          }
        }),
      { concurrency: 4, discard: true },
    );
    yield* Effect.forEach(
      operations,
      (operation) =>
        Effect.gen(function* () {
          const legs = yield* Effect.forEach(
            operation.peers,
            (leg) =>
              readLeg(
                fleet.authorityId,
                operation,
                leg,
                checked.get(peerKey(leg)),
                failed,
                waiting,
              ),
            { concurrency: 4 },
          );
          if (operation.kind === "close" && legs.some((leg) => leg.kind === "blocked")) return;
          // Serialize writes within one close so a known rejection stops later writes.
          for (const leg of legs) {
            if (leg.kind !== "ready") continue;
            const delivered = yield* deliver(fleet.authorityId, operation, leg, failed, waiting);
            if (!delivered && operation.kind === "close") return;
          }
          yield* workstreams.finalizeOperation(operation.requestId);
        }),
      { discard: true },
    );
    const finished = yield* monotonicMs;
    for (const key of checked.keys()) {
      if (failed.has(key) || waiting.has(key)) {
        const previous = retries.get(key);
        const kind = failed.has(key) ? "unavailable" : "owner";
        const delay =
          kind === "owner"
            ? ownerWaitMs
            : Math.min(maxDelayMs, previous?.kind === kind ? previous.delay * 2 : activeMs);
        retries.set(key, {
          kind,
          environmentId: targets.get(key)!.environmentId,
          delay,
          due: finished + delay,
          revision: fleet.revision,
          ordinal: newest.get(key) ?? 0,
        });
      } else {
        retries.delete(key);
      }
    }
    let next = !targets.size || retries.size < targets.size ? activeMs : maxDelayMs;
    for (const retry of retries.values()) next = Math.min(next, retry.due - finished);
    return Math.max(0, next);
  });

  const run = Effect.gen(function* () {
    const wake = yield* workstreams.subscribeFleetWork;
    const linkChanged = yield* links.subscribeChanges ?? Effect.succeed(Effect.never);
    const retries = new Map<string, Retry>();
    let idleMs = activeMs;
    while (true) {
      const delay = yield* pass(retries).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Workstream fleet reconciliation failed", { code: error.code }).pipe(
            Effect.as(activeMs),
          ),
        ),
      );
      const signal = yield* Effect.race(wake.pipe(Effect.as(null)), linkChanged).pipe(
        Effect.timeoutOption(delay ?? idleMs),
      );
      if (Option.isSome(signal)) {
        for (const [key, retry] of retries)
          if (
            signal.value === retry.environmentId ||
            (signal.value === null && retry.kind === "owner")
          )
            retries.delete(key);
      }
      idleMs =
        delay === null && Option.isNone(signal) ? Math.min(maxDelayMs, idleMs * 2) : activeMs;
    }
  });
  const reconcile = Effect.suspend(() => pass(new Map())).pipe(Effect.asVoid);
  return { manage, reconcile, run };
});

export const workerLayer = Layer.effect(
  WorkstreamFleetWorker,
  Effect.gen(function* () {
    const worker = yield* make;
    yield* bootWorkerStarted("workstream-fleet");
    yield* Effect.forkScoped(worker.run);
    return WorkstreamFleetWorker.of(worker);
  }),
).pipe(Layer.provide(fleetClient));
