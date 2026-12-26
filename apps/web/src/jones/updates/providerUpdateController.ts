import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  canOneClickUpdateProviderCandidate,
  type ProviderUpdateCandidate,
} from "@t3tools/client-runtime/jones/provider-updates";
import type { ProviderUpdateRun } from "@t3tools/client-runtime/provider-update-all";
import { getJonesProviderUpdateRunOutcome } from "./providerRunOutcomes";

export interface ProviderUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly candidates: ReadonlyArray<ProviderUpdateCandidate>;
}
export interface ProviderUpdateAttempt {
  readonly generation: number;
  readonly startedAt?: number;
  readonly machine: ProviderUpdateMachine;
  readonly phase: "running" | "succeeded" | "failed" | "unchanged" | "interrupted";
  readonly runs: ReadonlyArray<ProviderUpdateRun>;
  readonly message: string;
}

// Keep captured progress until an attempt finishes. A new target or advertised
// version then supersedes terminal feedback, while refresh/reorder/removal of
// completed targets preserves it.
export function providerUpdatePresentationAttempt(
  attempt: ProviderUpdateAttempt | undefined,
  candidates: ReadonlyArray<ProviderUpdateCandidate>,
): ProviderUpdateAttempt | undefined {
  if (!attempt || attempt.phase === "running") return attempt;
  const basis = (candidate: ProviderUpdateCandidate) =>
    JSON.stringify([
      candidate.driver,
      candidate.instanceId,
      candidate.versionAdvisory.latestVersion,
      candidate.versionAdvisory.updateCommand,
      candidate.versionAdvisory.canUpdate,
    ]);
  const captured = new Set(attempt.machine.candidates.map(basis));
  return candidates.some(
    (candidate) => candidate.versionAdvisory.canUpdate && !captured.has(basis(candidate)),
  )
    ? undefined
    : attempt;
}

// The server bounds one provider update at 30 minutes (5 minutes before the upstream
// import). This client bound only recovers from a lost response, so it must stay above
// the server bound: otherwise a still-running update is declared failed and its real
// result discarded as stale. It is a recovery bound, not a progress estimate.
export const PROVIDER_UPDATE_CLIENT_TIMEOUT_MS = 35 * 60_000;

type Update = (input: {
  environmentId: EnvironmentId;
  input: { provider: ServerProvider["driver"]; instanceId: ServerProvider["instanceId"] };
}) => Promise<ProviderUpdateRun["result"]>;

const failed = (
  machine: ProviderUpdateMachine,
  target: ProviderUpdateCandidate,
  message: string,
): ProviderUpdateRun => ({
  environmentId: machine.environmentId,
  machineLabel: machine.label,
  driver: target.driver,
  instanceId: target.instanceId,
  result: AsyncResult.failure(Cause.die(new Error(message))),
});

function freshestProviderByInstanceId(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ServerProvider["instanceId"],
): ServerProvider | undefined {
  let latest: ServerProvider | undefined;
  for (const provider of providers) {
    if (provider.instanceId !== instanceId) continue;
    if (!latest || provider.checkedAt.localeCompare(latest.checkedAt) >= 0) {
      latest = provider;
    }
  }
  return latest;
}

function isTerminalUpdateState(
  state: ServerProvider["updateState"],
): state is NonNullable<ServerProvider["updateState"]> {
  return (
    state !== undefined &&
    (state.status === "succeeded" || state.status === "unchanged" || state.status === "failed") &&
    (state.startedAt !== null || state.finishedAt !== null)
  );
}

// When sibling instances share an installation, the server mirrors the finished
// updateState onto every enabled sibling in the returned provider snapshot.
// Reusing that settled result avoids redundant updates and prevents failing the
// post-update eligibility recheck once the shared binary is already current.
function findSharedInstallationSettledResult(
  priorRuns: ReadonlyArray<ProviderUpdateRun>,
  candidate: ProviderUpdateCandidate,
): ProviderUpdateRun["result"] | null {
  for (const priorRun of priorRuns) {
    if (priorRun.result._tag !== "Success") continue;
    const providers = priorRun.result.value.providers;
    const priorProvider = freshestProviderByInstanceId(providers, priorRun.instanceId);
    const siblingProvider = freshestProviderByInstanceId(providers, candidate.instanceId);
    if (!priorProvider || !siblingProvider) continue;
    const priorState = priorProvider.updateState;
    const siblingState = siblingProvider.updateState;
    if (!isTerminalUpdateState(priorState) || !isTerminalUpdateState(siblingState)) continue;
    if (
      siblingState.status === priorState.status &&
      siblingState.startedAt === priorState.startedAt &&
      siblingState.finishedAt === priorState.finishedAt &&
      siblingState.message === priorState.message
    ) {
      return priorRun.result;
    }
  }
  return null;
}

export function createProviderUpdateController(deps: {
  readonly readCurrent: (environmentId: EnvironmentId) => {
    readonly connected: boolean;
    readonly permitted: boolean;
    readonly providers: ReadonlyArray<ServerProvider>;
  };
  readonly timeoutMs?: number;
}) {
  let snapshot: ReadonlyMap<EnvironmentId, ProviderUpdateAttempt> = new Map();
  const listeners = new Set<() => void>();
  const pending = new Map<EnvironmentId, Promise<ReadonlyArray<ProviderUpdateRun>>>();
  const publish = (environmentId: EnvironmentId, attempt: ProviderUpdateAttempt) => {
    snapshot = new Map(snapshot).set(environmentId, attempt);
    for (const listener of listeners) listener();
  };
  const start = (
    machine: ProviderUpdateMachine,
    update: Update,
  ): Promise<ReadonlyArray<ProviderUpdateRun>> => {
    const existing = pending.get(machine.environmentId);
    if (existing) return existing;
    const generation = (snapshot.get(machine.environmentId)?.generation ?? 0) + 1;
    const attempt: ProviderUpdateAttempt = {
      generation,
      startedAt: Date.now(),
      machine,
      phase: "running",
      runs: [],
      message: "Updating providers…",
    };
    let resolve!: (runs: ReadonlyArray<ProviderUpdateRun>) => void;
    const promise = new Promise<ReadonlyArray<ProviderUpdateRun>>((done) => {
      resolve = done;
    });
    pending.set(machine.environmentId, promise);
    publish(machine.environmentId, attempt);
    const isCurrent = () => {
      const current = snapshot.get(machine.environmentId);
      return current?.generation === generation && current.phase === "running";
    };
    const finish = (runs: ReadonlyArray<ProviderUpdateRun>, timedOut = false) => {
      if (!isCurrent()) return;
      const outcomes = runs.map((run) => getJonesProviderUpdateRunOutcome(run));
      const errors = outcomes.flatMap((outcome) =>
        outcome.status === "failed" || outcome.status === "unchanged" ? [outcome.line] : [],
      );
      const phase =
        timedOut || outcomes.some((outcome) => outcome.status === "failed")
          ? "failed"
          : outcomes.some((outcome) => outcome.status === "unchanged")
            ? "unchanged"
            : outcomes.some((outcome) => outcome.status === "interrupted")
              ? "interrupted"
              : runs.length === machine.candidates.length &&
                  runs.length > 0 &&
                  outcomes.every((outcome) => outcome.status === "updated")
                ? "succeeded"
                : "failed";
      const message = timedOut
        ? "Update timed out. Work may still be running; refresh provider settings before retrying."
        : phase === "unchanged"
          ? `Provider update could not be verified. ${errors.join("\n")}`
          : phase === "interrupted"
            ? "Provider update interrupted. Refresh provider settings before retrying."
            : phase === "succeeded"
              ? "Providers updated. New sessions will use the updated providers."
              : errors.join("\n") || "Provider update did not finish.";
      pending.delete(machine.environmentId);
      publish(machine.environmentId, { ...attempt, phase, runs, message });
      resolve(runs);
    };
    const timeout = setTimeout(() => {
      if (!isCurrent()) return;
      const completed = snapshot.get(machine.environmentId)?.runs ?? [];
      const done = new Set(completed.map((run) => run.instanceId));
      finish(
        [
          ...completed,
          ...machine.candidates
            .filter((candidate) => !done.has(candidate.instanceId))
            .map((candidate) =>
              failed(machine, candidate, "Provider update timed out; its result is unknown."),
            ),
        ],
        true,
      );
    }, deps.timeoutMs ?? PROVIDER_UPDATE_CLIENT_TIMEOUT_MS);
    const byDriver = new Map<
      ServerProvider["driver"],
      Array<{ index: number; candidate: ProviderUpdateCandidate }>
    >();
    for (const [index, candidate] of machine.candidates.entries()) {
      const group = byDriver.get(candidate.driver);
      if (group) group.push({ index, candidate });
      else byDriver.set(candidate.driver, [{ index, candidate }]);
    }
    const orderedRuns: Array<ProviderUpdateRun | undefined> = Array.from(
      { length: machine.candidates.length },
      () => undefined,
    );
    void Promise.all(
      [...byDriver.values()].map(async (group) => {
        const driverRuns: ProviderUpdateRun[] = [];
        for (const { index, candidate } of group) {
          if (!isCurrent()) break;
          let run: ProviderUpdateRun;
          const settledResult = findSharedInstallationSettledResult(driverRuns, candidate);
          if (settledResult !== null) {
            run = {
              environmentId: machine.environmentId,
              machineLabel: machine.label,
              driver: candidate.driver,
              instanceId: candidate.instanceId,
              result: settledResult,
            };
          } else {
            try {
              const current = deps.readCurrent(machine.environmentId);
              const reason = !current.connected
                ? "Connect this environment before updating providers."
                : !current.permitted
                  ? "This connection cannot manage provider accounts."
                  : !canOneClickUpdateProviderCandidate(candidate, current.providers)
                    ? "This provider update is no longer available. Refresh provider settings."
                    : null;
              run =
                reason === null
                  ? {
                      environmentId: machine.environmentId,
                      machineLabel: machine.label,
                      driver: candidate.driver,
                      instanceId: candidate.instanceId,
                      result: await update({
                        environmentId: machine.environmentId,
                        input: { provider: candidate.driver, instanceId: candidate.instanceId },
                      }),
                    }
                  : failed(machine, candidate, reason);
            } catch (error) {
              run = failed(
                machine,
                candidate,
                error instanceof Error ? error.message : "Provider update failed.",
              );
            }
          }
          driverRuns.push(run);
          orderedRuns[index] = run;
          if (isCurrent()) {
            const prior = snapshot.get(machine.environmentId)!;
            publish(machine.environmentId, { ...prior, runs: [...prior.runs, run] });
          }
        }
      }),
    ).then(() => {
      clearTimeout(timeout);
      finish(orderedRuns.filter((run): run is ProviderUpdateRun => run !== undefined));
    });
    return promise;
  };
  return {
    start,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
