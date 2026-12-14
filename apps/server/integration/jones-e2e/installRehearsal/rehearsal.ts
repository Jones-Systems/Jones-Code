// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Scenario scaffolding over test-owned homes and loopback ports; receipt polling waits on a plain timer.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type {
  JonesInstallPlan,
  JonesInstallPlanDevice,
  JonesInstallPlanRequest,
  JonesInstallPlanResult,
  JonesInstallPlanReview,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import { startFaultProxy } from "./faultProxy.ts";
import { FLEET, PROFILES, type FollowerProfile } from "./fleet.ts";
import { startFollower } from "./follower.ts";
import { followerClient, loadClientModules, planDriver, type FleetEndpoint } from "./driver.ts";
import {
  LAPTOP,
  LAPTOP_TRANSACTION,
  loadCoordinatorModule,
  PREVIOUS_LAPTOP_GENERATION,
  startLaptop,
  type LaptopHost,
} from "./laptop.ts";
import { RehearsalStepError, type RehearsalJournalSummary } from "./trace.ts";

type Modules = {
  readonly coordinator: Awaited<ReturnType<typeof loadCoordinatorModule>>;
  readonly client: Awaited<ReturnType<typeof loadClientModules>>;
};
let modules: Promise<Modules> | undefined;
const loadModules = () =>
  (modules ??= Promise.all([loadCoordinatorModule(), loadClientModules()]).then(
    ([coordinator, client]) => ({ coordinator, client }),
  ));

/** Bytes under a directory, without following links. */
export async function directoryBytes(path: string): Promise<number> {
  const info = await NodeFSP.lstat(path).catch(() => undefined);
  if (info === undefined) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await NodeFSP.readdir(path))
    total += await directoryBytes(NodePath.join(path, name));
  return total;
}

const LAPTOP_REVIEW: JonesInstallPlanReview = {
  stagedHandle: "laptop-stage",
  targetSource: FLEET.target.sourceSha,
  currentVersion: FLEET.old.version,
  expectedInstalledSource: FLEET.old.sourceSha,
  reviewedAt: "2026-12-01T00:00:00.000Z",
};

export interface Fleet {
  readonly laptop: LaptopHost;
  readonly endpoints: ReadonlyArray<FleetEndpoint>;
  endpoint(label: FollowerProfile["label"]): FleetEndpoint;
  send(request: JonesInstallPlanRequest): Promise<JonesInstallPlanResult>;
  /** One client window's pass over every selected device. */
  pass(): Promise<void>;
  plan(): Promise<JonesInstallPlan>;
  device(label: FollowerProfile["label"]): Promise<JonesInstallPlanDevice>;
  /** Passes until `done` holds, failing with the last observed state otherwise. */
  pumpUntil(
    what: string,
    done: (plan: JonesInstallPlan) => boolean,
    passes?: number,
  ): Promise<JonesInstallPlan>;
  /** The Update-button start request for these followers, with a Laptop download. */
  startRequest(labels: ReadonlyArray<FollowerProfile["label"]>): JonesInstallPlanRequest;
  startPlan(labels: ReadonlyArray<FollowerProfile["label"]>): Promise<JonesInstallPlan>;
  commitLaptop(): Promise<JonesInstallPlan>;
  /**
   * Reviews and installs the follower's staged build through a plan claim. A completed install
   * restarts the follower, as the launcher would; any other phase fails unless it is expected.
   */
  installFollower(
    label: FollowerProfile["label"],
    options?: {
      readonly recovery?: {
        readonly policy: "clone-or-copy" | "clone-required";
        readonly preflightId: string;
      };
      readonly expect?: JonesOperationReceipt["phase"];
    },
  ): Promise<JonesOperationReceipt>;
  /** Journal summary for the trace. */
  summary(): Promise<RehearsalJournalSummary>;
  scratchBytes(): Promise<number>;
  close(): Promise<void>;
}

export const expectOk = (result: JonesInstallPlanResult, what: string, operationId?: string) => {
  if (result.refused !== undefined)
    throw new RehearsalStepError(
      `${what} refused: ${result.refused.code}: ${result.refused.message}`,
      operationId,
    );
  return result;
};

/** The Laptop and the three follower profiles, each follower behind its own fault proxy. */
export async function startFleet(
  labels: ReadonlyArray<FollowerProfile["label"]> = ["Mini", "Test", "VPS"],
): Promise<Fleet> {
  const loaded = await loadModules();
  const laptop = await startLaptop(loaded.coordinator);
  const endpoints: FleetEndpoint[] = [];
  try {
    for (const profile of PROFILES.filter((p) => labels.includes(p.label))) {
      const host = await startFollower(profile);
      const proxy = await startFaultProxy(host.directUrl);
      endpoints.push({ host, proxy, client: followerClient(proxy.url) });
    }
  } catch (cause) {
    // Proxies first, so no request is in flight when a host quiesces its writers and goes.
    await Promise.all(endpoints.map((e) => e.proxy.close()));
    await Promise.all(endpoints.map((e) => e.host.close()));
    await laptop.close();
    throw cause;
  }
  const send = (request: JonesInstallPlanRequest) => laptop.coordinator().request(request);
  const driver = () =>
    planDriver({ modules: loaded.client, desktop: send, endpoints, now: laptop.now });
  const endpoint = (label: FollowerProfile["label"]) => {
    const found = endpoints.find((e) => e.host.profile.label === label);
    if (found === undefined) throw new Error(`No ${label} follower in this fleet.`);
    return found;
  };
  const plan = async () => {
    const current = (await send({ type: "read" })).state.current;
    if (current === null) throw new RehearsalStepError("No open plan.");
    return current;
  };
  const device = async (label: FollowerProfile["label"]) => {
    const id = endpoint(label).host.environmentId;
    const found = (await plan()).devices.find((d) => d.environmentId === id);
    if (found === undefined) throw new RehearsalStepError(`${label} is not in the plan.`);
    return found;
  };
  const fleet: Fleet = {
    laptop,
    endpoints,
    endpoint,
    send,
    pass: () => driver().pass(),
    plan,
    device,
    pumpUntil: async (what, done, passes = 12) => {
      let last: JonesInstallPlan | undefined;
      for (let pass = 0; pass < passes; pass += 1) {
        last = await plan();
        if (done(last)) return last;
        await driver().pass();
      }
      last = await plan();
      if (done(last)) return last;
      throw new RehearsalStepError(
        `${what} did not settle: ${JSON.stringify(
          last.devices.map((d) => ({
            id: d.environmentId,
            ops: d.operations.map(
              (o) => `${o.step}:${o.receipt?.phase ?? o.directive?.kind ?? "pending"}`,
            ),
          })),
        )}`,
      );
    },
    startRequest: (selected) => ({
      type: "start",
      origin: "update-button",
      target: {
        repository: FLEET.repository,
        sourceSha: FLEET.target.sourceSha,
        sourceTree: FLEET.target.sourceTree,
        version: FLEET.target.version,
      },
      select: selected.map((label) => {
        const { host } = endpoint(label);
        return {
          environmentId: host.environmentId,
          label,
          route: "follower-operations" as const,
          enrollmentId: host.enrollment.enrollmentId,
        };
      }),
      laptop: { action: "download" },
    }),
    startPlan: async (selected) =>
      expectOk(await send(fleet.startRequest(selected)), "Start plan").state.current!,
    commitLaptop: async () => {
      const current = await plan();
      const coordinator = laptop.coordinator();
      let bound: string | undefined;
      // The native helper binds its transaction while the install call is still in flight.
      laptop.onNativeInstall(async (operationId) => {
        bound = operationId;
        await coordinator.bindLaptopInstall({
          operationId,
          stagedHandle: LAPTOP_REVIEW.stagedHandle,
          targetSource: FLEET.target.sourceSha,
          targetTree: FLEET.target.sourceTree,
          transactionId: LAPTOP_TRANSACTION,
          fromGeneration: PREVIOUS_LAPTOP_GENERATION,
        });
      });
      expectOk(
        await send({
          type: "laptop",
          planId: current.planId,
          action: "install",
          review: LAPTOP_REVIEW,
        }),
        "Laptop install",
      );
      if (bound === undefined)
        throw new RehearsalStepError("The Laptop install never reached native.");
      await coordinator.recordLaptopOutcome({
        transactionId: LAPTOP_TRANSACTION,
        status: "committed",
        activeGeneration: LAPTOP_TRANSACTION,
        activeSource: FLEET.target.sourceSha,
        activeTree: FLEET.target.sourceTree,
      });
      laptop.setEvidence({
        activeVersion: FLEET.target.version,
        activeGeneration: LAPTOP_TRANSACTION,
        activeSource: FLEET.target.sourceSha,
        activeTree: FLEET.target.sourceTree,
        committedTransactionId: LAPTOP_TRANSACTION,
      });
      const opened = await plan();
      if (opened.laptop.gate === undefined)
        throw new RehearsalStepError("The Laptop rollout gate did not open.", bound);
      return opened;
    },
    installFollower: async (label, options = {}) => {
      const { host, client } = endpoint(label);
      const current = await plan();
      const state = await client.state();
      if (state?.stagedHandle === undefined)
        throw new RehearsalStepError(
          `${label} has no staged build to install (${state?.phase ?? "no state"}: ${state?.message ?? ""}).`,
        );
      const action = {
        kind: "install" as const,
        stagedHandle: state.stagedHandle,
        currentVersion: state.currentVersion!,
        targetSource: FLEET.target.sourceSha,
        ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
      };
      const claimed = expectOk(
        await send({
          type: "claim",
          planId: current.planId,
          environmentId: host.environmentId,
          claimant: "rehearsal-window",
          step: "install",
          explicit: true,
          action,
          expectedInstalledSource: FLEET.old.sourceSha,
          boundAdmission: 1,
          review: {
            stagedHandle: action.stagedHandle,
            currentVersion: action.currentVersion,
            targetSource: FLEET.target.sourceSha,
            expectedInstalledSource: FLEET.old.sourceSha,
            reviewedAt: new Date(laptop.now()).toISOString(),
            ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
          },
        }),
        `${label} install claim`,
      );
      const grant = claimed.grant;
      if (grant?.request.kind !== "operation-start")
        throw new RehearsalStepError(`${label} install claim granted no operation.`);
      let receipt = await client.start(grant.request.input);
      for (
        let read = 0;
        read < 50 && !["completed", "refused", "failed"].includes(receipt.phase);
        read += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const result = await client.read({
          environmentId: host.environmentId,
          operationIds: [grant.operationId],
        });
        receipt = result.receipts[0]?.receipt ?? receipt;
      }
      expectOk(
        await send({
          type: "report",
          planId: current.planId,
          environmentId: host.environmentId,
          operationId: grant.operationId,
          evidence: { kind: "receipt", receipt },
        }),
        `${label} install report`,
        grant.operationId,
      );
      if (receipt.phase !== (options.expect ?? "completed"))
        throw new RehearsalStepError(
          `${label} install ended ${receipt.phase}: ${receipt.code ?? ""} ${receipt.message ?? ""}`,
          grant.operationId,
        );
      // The launcher replaced the server; the next process reads its outcome from disk.
      if (receipt.phase === "completed") await host.restart();
      return receipt;
    },
    summary: async () => {
      const result = await send({ type: "read" });
      const snapshot = await laptop.store.transact(async (s) => ({ ...s, result: s }));
      const shown = result.state.current ?? result.state.last;
      return {
        current: result.state.current?.planId ?? null,
        last: result.state.last?.planId ?? null,
        ...(shown === null ? {} : { revision: shown.revision }),
        devices: (shown?.devices ?? []).map((d) => ({
          environmentId: d.environmentId,
          operations: d.operations.map(
            (o) =>
              `${o.step}:${o.receipt?.phase ?? o.directive?.kind ?? (o.fence ? "fenced" : "pending")}`,
          ),
        })),
        dispositions: snapshot.dispositions.targets.map(
          (t) =>
            `${t.targetSource.slice(0, 7)}:${Object.keys(t)
              .filter((k) => k !== "targetSource")
              .sort()
              .join("+")}`,
        ),
      };
    },
    scratchBytes: async () =>
      (await directoryBytes(laptop.home)) +
      (await Promise.all(endpoints.map((e) => directoryBytes(e.host.home.root)))).reduce(
        (a, b) => a + b,
        0,
      ),
    close: async () => {
      // Proxies first, so no request is in flight when a host quiesces its writers and goes.
      await Promise.all(endpoints.map((e) => e.proxy.close()));
      await Promise.all(endpoints.map((e) => e.host.close()));
      await laptop.close();
    },
  };
  return fleet;
}

export { LAPTOP };
