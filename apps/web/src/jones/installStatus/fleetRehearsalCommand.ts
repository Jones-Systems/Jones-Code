// oxlint-disable effecttsgo/node-builtin-import -- A Vitest browser command in the test runner's Node process over test-owned fleet homes.
/**
 * Node side of the Install status UI rehearsal: one Vitest browser command owns one L1 fleet
 * (real plan coordinator and store, follower stacks behind fault proxies), loaded by URL so the
 * web program never absorbs the server's type graph. The interfaces cover only what it calls.
 */
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type {
  JonesInstallPlanRequest,
  JonesInstallPlanResult,
  JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";

export type RehearsalLabel = "Mini" | "Test" | "VPS";

interface FollowerClient {
  state(): Promise<JonesUpdateState | null>;
  status(operationId?: string): Promise<FleetHostStatus>;
  start(input: unknown): Promise<JonesOperationReceipt>;
  fence(input: unknown): Promise<JonesOperationReceipt>;
  read(input: unknown): Promise<unknown>;
  recoveryPreflight(input: unknown): Promise<unknown>;
  fleet(
    action: "planDirective" | "fenceDirective" | "releaseDirective" | "leader",
    input: unknown,
  ): Promise<FleetHostStatus>;
}

interface FaultProxy {
  readonly hits: ReadonlyArray<{ readonly kind: string }>;
  inject(rule: unknown): void;
}

interface FleetEndpoint {
  readonly host: {
    readonly environmentId: EnvironmentId;
    readonly directUrl: string;
    readonly profile: { readonly label: RehearsalLabel };
    readonly enrollment: { readonly enrollmentId: string };
    installed(): Promise<string>;
    setInstalled(sourceSha: string): Promise<void>;
    installCount(): Promise<number>;
    restart(): Promise<void>;
    mutateNextDigest(): void;
    follow(): Promise<void>;
  };
  readonly proxy: FaultProxy;
  readonly client: FollowerClient;
}

interface LaptopHost {
  readonly home: string;
  coordinator(): {
    readonly bindLaptopInstall: (binding: Record<string, string>) => Promise<void>;
    readonly recordLaptopOutcome: (outcome: Record<string, string>) => Promise<void>;
  };
  restart(): Promise<unknown>;
  setEvidence(patch: Record<string, unknown>): void;
  evidence(): { readonly activeSource?: string };
  setStaged(value: boolean): void;
  onNativeInstall(hook: (operationId: string) => Promise<void>): void;
  advance(ms: number): void;
  journalBytes(): Promise<{ readonly plan: string; readonly dispositions: string }>;
  now(): number;
}

interface Fleet {
  readonly laptop: LaptopHost;
  readonly endpoints: ReadonlyArray<FleetEndpoint>;
  endpoint(label: RehearsalLabel): FleetEndpoint;
  send(request: JonesInstallPlanRequest): Promise<JonesInstallPlanResult>;
  startPlan(labels: ReadonlyArray<RehearsalLabel>): Promise<unknown>;
  commitLaptop(): Promise<unknown>;
  close(): Promise<void>;
}

interface Source {
  readonly sourceSha: string;
  readonly sourceTree: string;
  readonly version: string;
}

interface FleetModules {
  readonly rehearsal: {
    readonly startFleet: (labels: ReadonlyArray<RehearsalLabel>) => Promise<Fleet>;
  };
  readonly fleet: {
    readonly FLEET: {
      readonly repository: string;
      readonly old: Source;
      readonly target: Source;
      readonly newer: Source;
    };
  };
  readonly laptop: {
    readonly LAPTOP_TRANSACTION: string;
    readonly PREVIOUS_LAPTOP_GENERATION: string;
  };
  readonly closeout: {
    readonly runInstallCloseout: (options: {
      readonly home: string;
      readonly now: () => number;
      readonly uuid: () => string;
      readonly attachedImages: () => Promise<ReadonlyArray<string>>;
      readonly freeBytes: () => Promise<number>;
    }) => Promise<{ readonly changes: ReadonlyArray<string> }>;
  };
}

const rehearsalDirectory = NodeURL.fileURLToPath(
  new URL("../../../../server/integration/jones-e2e/installRehearsal/", import.meta.url),
);
const closeoutModule = NodeURL.fileURLToPath(
  new URL("../../../../server/src/jones/updates/installCloseoutCli.ts", import.meta.url),
);

let loaded: Promise<FleetModules> | undefined;
const load = () =>
  (loaded ??= (async () => {
    if (!NodeFS.existsSync(rehearsalDirectory))
      throw new Error(`The L1 fleet rehearsal is missing at ${rehearsalDirectory}.`);
    const from = (file: string) =>
      import(/* @vite-ignore */ NodeURL.pathToFileURL(`${rehearsalDirectory}${file}`).href);
    const [rehearsal, fleet, laptop, closeout] = await Promise.all([
      from("rehearsal.ts"),
      from("fleet.ts"),
      from("laptop.ts"),
      import(/* @vite-ignore */ NodeURL.pathToFileURL(closeoutModule).href),
    ]);
    return { rehearsal, fleet, laptop, closeout } as FleetModules;
  })());

/** What the Chromium side needs to build the Laptop's DesktopUpdateState. */
export interface RehearsalLaptopView {
  readonly now: number;
  readonly staged: boolean;
  readonly runningSource: string;
  readonly runningVersion: string;
}

export interface RehearsalFollowerView {
  readonly environmentId: EnvironmentId;
  readonly label: RehearsalLabel;
  readonly state: JonesUpdateState | null;
  readonly fleetStatus: FleetHostStatus | null;
  /** When the follower answered, on the wall clock the rehearsal coordinator follows. */
  readonly heardAt: number;
}

const JONES_REPOSITORY = "Jones-Systems/Jones-Code";

export interface RehearsalStart {
  readonly repository: typeof JONES_REPOSITORY;
  readonly old: Source;
  readonly target: Source;
  readonly newer: Source;
  readonly laptopEnvironmentId: EnvironmentId;
  readonly stagedHandle: string;
  readonly followers: ReadonlyArray<RehearsalFollowerView>;
  readonly laptop: RehearsalLaptopView;
}

/** Faults and out-of-band effects the journeys inject; each is something a real fleet sees. */
export type RehearsalEffect =
  /** Programs this follower's fault proxy; the next matching requests meet the fault. */
  | { readonly kind: "fault"; readonly label: RehearsalLabel; readonly rule: RehearsalFaultRule }
  /** The next Actions check for this follower serves a different digest for the same artifact. */
  | { readonly kind: "swap-next-digest"; readonly label: RehearsalLabel }
  /** Claims this follower's plan directive and loses the reply after the host committed it. */
  | { readonly kind: "lose-directive-reply"; readonly label: RehearsalLabel }
  /** Cancels the open plan and restarts the Laptop coordinator over the same journal. */
  | { readonly kind: "cancel-and-reload" }
  /** Installs a newer build on the Laptop outside any plan, then runs the manual-install closeout. */
  | { readonly kind: "manual-install-closeout" }
  /**
   * Arms L1's ahead-follower transition just before the next operation start reaches that host.
   */
  | { readonly kind: "arm-follower-runs-newer"; readonly label: RehearsalLabel };

/** The L1 fault proxy's rules, as `faultProxy.ts` defines them. */
export type RehearsalFaultRule = {
  readonly path: string;
  readonly method?: "GET" | "POST" | "PUT";
  readonly times?: number;
} & (
  | { readonly kind: "drop-after-commit" }
  | { readonly kind: "transient-read-error"; readonly status?: number }
  | { readonly kind: "override-capabilities"; readonly capability: Record<string, unknown> }
);

export type RehearsalOp =
  | {
      readonly op: "start";
      readonly labels: ReadonlyArray<RehearsalLabel>;
      /**
       * History written before any window opens, exactly as L1's held-VPS scenario writes it:
       * plan A rolls out the Laptop for VPS, VPS commits its directive behind a lost reply, and
       * plan A is cancelled with that outcome unknown before the Laptop coordinator reloads.
       * The Laptop then returns to its previous build, so a new plan downloads on it again.
       */
      readonly history?: "vps-directive-unknown";
    }
  | { readonly op: "desktop"; readonly request: JonesInstallPlanRequest }
  | { readonly op: "laptop" }
  | { readonly op: "observe"; readonly environmentId: EnvironmentId }
  | {
      readonly op: "operation";
      readonly environmentId: EnvironmentId;
      readonly action: "operationStart" | "operationFence" | "operationRead" | "recoveryPreflight";
      readonly input: unknown;
    }
  | {
      readonly op: "host";
      readonly environmentId: EnvironmentId;
      readonly action: string;
      readonly input?: unknown;
      readonly operationId?: string;
    }
  | { readonly op: "effect"; readonly effect: RehearsalEffect }
  | { readonly op: "evidence"; readonly label: RehearsalLabel }
  | { readonly op: "close" };

export interface RehearsalFollowerEvidence {
  readonly installed: string;
  readonly installCount: number;
  /** Fault kinds this follower's proxy actually served. */
  readonly faultHits: ReadonlyArray<string>;
}

let active:
  | {
      readonly fleet: Fleet;
      readonly modules: FleetModules;
      laptopStaged: boolean;
      laptopQueue: Promise<unknown>;
      followerRunsNewerOnStart?: RehearsalLabel;
    }
  | undefined;

const requireFleet = () => {
  if (active === undefined) throw new Error("No install rehearsal fleet is running.");
  return active;
};

function laptopStep<A>(current: NonNullable<typeof active>, work: () => Promise<A>) {
  // The manual closeout uses a separate store instance with a nonwaiting journal lock.
  // Model the desktop being offline during that closeout, including background reads.
  const result = current.laptopQueue.then(work);
  current.laptopQueue = result.catch(() => undefined);
  return result;
}

const endpointFor = (fleet: Fleet, environmentId: EnvironmentId) => {
  const found = fleet.endpoints.find((e) => e.host.environmentId === environmentId);
  if (found === undefined) throw new Error(`No rehearsal follower ${environmentId}.`);
  return found;
};

/** The rehearsal Laptop always reports its environment; a missing ID is a harness fault. */
const laptopEnvironmentId = async (fleet: Fleet) => {
  const environmentId = (await fleet.send({ type: "read" })).state.laptop.environmentId;
  if (environmentId === undefined) throw new Error("The rehearsal Laptop has no environment ID.");
  return environmentId;
};

const laptopView = (current: NonNullable<typeof active>): RehearsalLaptopView => {
  const { fleet, modules } = current;
  const running = fleet.laptop.evidence().activeSource ?? modules.fleet.FLEET.old.sourceSha;
  const source =
    [modules.fleet.FLEET.old, modules.fleet.FLEET.target, modules.fleet.FLEET.newer].find(
      (s) => s.sourceSha === running,
    ) ?? modules.fleet.FLEET.old;
  return {
    now: fleet.laptop.now(),
    staged: current.laptopStaged,
    runningSource: source.sourceSha,
    runningVersion: source.version,
  };
};

/** The follower HTTP client an L1 endpoint carries. */
const followerOf = (endpoint: FleetEndpoint) =>
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- L1 names its loopback follower HTTP test client `client`; no app RPC client is reached.
  endpoint.client;

const followerView = async (endpoint: FleetEndpoint): Promise<RehearsalFollowerView> => ({
  environmentId: endpoint.host.environmentId,
  label: endpoint.host.profile.label,
  state: await followerOf(endpoint).state(),
  fleetStatus: await followerOf(endpoint).status(),
  heardAt: Date.now(),
});

/** Forwards one Laptop request; a Laptop install runs the synthetic native commit, as L1 does. */
async function desktop(current: NonNullable<typeof active>, request: JonesInstallPlanRequest) {
  const { fleet, modules } = current;
  if (request.type !== "laptop" || request.action !== "install") {
    const result = await fleet.send(request);
    // The synthetic desktop controller stages on any accepted Laptop download.
    const downloads =
      (request.type === "start" && request.laptop?.action === "download") ||
      (request.type === "laptop" && request.action === "download");
    if (downloads && result.refused === undefined) current.laptopStaged = true;
    return result;
  }
  const coordinator = fleet.laptop.coordinator();
  const { FLEET } = modules.fleet;
  let bound: string | undefined;
  // The native helper binds its transaction while the install call is still in flight.
  fleet.laptop.onNativeInstall(async (operationId) => {
    bound = operationId;
    await coordinator.bindLaptopInstall({
      operationId,
      stagedHandle: "laptop-stage",
      targetSource: FLEET.target.sourceSha,
      targetTree: FLEET.target.sourceTree,
      transactionId: modules.laptop.LAPTOP_TRANSACTION,
      fromGeneration: modules.laptop.PREVIOUS_LAPTOP_GENERATION,
    });
  });
  const result = await fleet.send(request);
  if (bound === undefined) return result;
  await coordinator.recordLaptopOutcome({
    transactionId: modules.laptop.LAPTOP_TRANSACTION,
    status: "committed",
    activeGeneration: modules.laptop.LAPTOP_TRANSACTION,
    activeSource: FLEET.target.sourceSha,
    activeTree: FLEET.target.sourceTree,
  });
  fleet.laptop.setEvidence({
    activeVersion: FLEET.target.version,
    activeGeneration: modules.laptop.LAPTOP_TRANSACTION,
    activeSource: FLEET.target.sourceSha,
    activeTree: FLEET.target.sourceTree,
    committedTransactionId: modules.laptop.LAPTOP_TRANSACTION,
  });
  fleet.laptop.setStaged(false);
  current.laptopStaged = false;
  return fleet.send({ type: "read" });
}

async function applyEffect(current: NonNullable<typeof active>, effect: RehearsalEffect) {
  const { fleet, modules } = current;
  const { FLEET } = modules.fleet;
  switch (effect.kind) {
    case "fault":
      fleet.endpoint(effect.label).proxy.inject(effect.rule);
      return;
    case "swap-next-digest":
      fleet.endpoint(effect.label).host.mutateNextDigest();
      return;
    case "lose-directive-reply": {
      const endpoint = fleet.endpoint(effect.label);
      const { host, proxy } = endpoint;
      const follower = followerOf(endpoint);
      const plan = (await fleet.send({ type: "read" })).state.current;
      if (plan === null) throw new Error("No open plan to claim a directive from.");
      const status = await follower.status();
      const claimed = await fleet.send({
        type: "claim",
        planId: plan.planId,
        environmentId: host.environmentId,
        claimant: "rehearsal-window",
        step: "directive",
        explicit: false,
        enrollmentId: host.enrollment.enrollmentId,
        expectedDirectiveId: status.follower?.planDirective?.directiveId ?? null,
      });
      const grant = claimed.grant;
      if (grant?.request.kind !== "plan-directive")
        throw new Error(`${effect.label} directive claim granted no directive.`);
      proxy.inject({ kind: "drop-after-commit", path: "/plan-directive", method: "PUT" });
      const lost = await follower.fleet("planDirective", grant.request.input).then(
        () => false,
        () => true,
      );
      if (!lost) throw new Error("The proxy did not drop the directive reply.");
      return;
    }
    case "cancel-and-reload": {
      const plan = (await fleet.send({ type: "read" })).state.current;
      if (plan === null) throw new Error("No open plan to cancel.");
      const cancelled = await fleet.send({
        type: "cancel-plan",
        planId: plan.planId,
        expectedRevision: plan.revision,
        environmentId: await laptopEnvironmentId(fleet),
      });
      if (cancelled.refused !== undefined)
        throw new Error(`Cancel refused: ${cancelled.refused.message}`);
      await fleet.laptop.restart();
      return;
    }
    case "manual-install-closeout": {
      const home = fleet.laptop.home;
      const generation = "8".repeat(64);
      const environmentId = await laptopEnvironmentId(fleet);
      await writeManualInstall(home, generation, {
        environmentId,
        version: FLEET.newer.version,
        sourceSha: FLEET.newer.sourceSha,
        sourceTree: FLEET.newer.sourceTree,
      });
      let sequence = 0;
      const report = await modules.closeout.runInstallCloseout({
        home,
        now: () => fleet.laptop.now(),
        uuid: () => `${String(++sequence).padStart(8, "0")}-6666-4666-8666-666666666666`,
        attachedImages: async () => [],
        freeBytes: async () => 100 * 1024 ** 3,
      });
      if (!report.changes.includes("superseded-current"))
        throw new Error(`Closeout did not supersede the plan: ${report.changes.join(", ")}.`);
      // The desktop reads the closed-out journal and its new running build after relaunch.
      fleet.laptop.setEvidence({
        activeVersion: FLEET.newer.version,
        activeGeneration: generation,
        activeSource: FLEET.newer.sourceSha,
        activeTree: FLEET.newer.sourceTree,
      });
      fleet.laptop.setStaged(false);
      current.laptopStaged = false;
      await fleet.laptop.restart();
      return;
    }
    case "arm-follower-runs-newer":
      current.followerRunsNewerOnStart = effect.label;
      return;
  }
}

async function writeManualInstall(
  home: string,
  generation: string,
  running: { environmentId: string; version: string; sourceSha: string; sourceTree: string },
) {
  const NodeFSP = await import("node:fs/promises");
  const NodePath = await import("node:path");
  const write = async (file: string, value: unknown) => {
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  };
  const runtime = NodePath.join(home, "runtime");
  const executablePath = NodePath.join(home, "Jones Code.app", "Contents", "MacOS", "Jones Code");
  await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
  await NodeFSP.writeFile(executablePath, "");
  const manifest = {
    protocol: 1,
    owner: "desktop",
    generation,
    transactionId: `manual-${generation}`,
    home,
    profile: "",
    executablePath,
    ...running,
  };
  await write(NodePath.join(runtime, "jones-active-install.json"), manifest);
  await write(NodePath.join(runtime, "jones-manual-installs", generation, "receipt.json"), {
    protocol: 1,
    operation: "manual-install",
    phase: "launched",
    transactionId: generation,
    nextActive: manifest,
    candidate: {
      version: running.version,
      sourceSha: running.sourceSha,
      sourceTree: running.sourceTree,
    },
  });
}

const syncClock = (fleet: Fleet) => {
  const behind = Date.now() - fleet.laptop.now();
  if (behind > 0) fleet.laptop.advance(behind);
  // A running desktop observes its own install continuously; restamp the synthetic evidence.
  fleet.laptop.setEvidence({});
};

/** One fleet at a time; `start` replaces a fleet a failed test left open. */
export async function installRehearsalCommand(
  _context: unknown,
  operation: RehearsalOp,
): Promise<unknown> {
  // The L1 Laptop clock starts at a fixed date and moves only when advanced. The panel reads
  // wall-clock time, so each call first brings the coordinator's clock up to it.
  if (active !== undefined) syncClock(active.fleet);
  switch (operation.op) {
    case "start": {
      if (active !== undefined) {
        await active.laptopQueue;
        await active.fleet.close().catch(() => {});
      }
      active = undefined;
      const modules = await load();
      const fleet = await modules.rehearsal.startFleet(operation.labels);
      active = { fleet, modules, laptopStaged: false, laptopQueue: Promise.resolve() };
      try {
        // L1's own steps on L1's own clock; its Laptop review is dated at that clock's start.
        if (operation.history === "vps-directive-unknown") {
          await fleet.startPlan(["VPS"]);
          await fleet.commitLaptop();
          await applyEffect(active, { kind: "lose-directive-reply", label: "VPS" });
          await applyEffect(active, { kind: "cancel-and-reload" });
          // The Laptop later returned to its previous build, so the next plan downloads again.
          const { FLEET } = modules.fleet;
          fleet.laptop.setEvidence({
            activeVersion: FLEET.old.version,
            activeGeneration: modules.laptop.PREVIOUS_LAPTOP_GENERATION,
            activeSource: FLEET.old.sourceSha,
            activeTree: FLEET.old.sourceTree,
            committedTransactionId: undefined,
          });
        }
      } catch (cause) {
        active = undefined;
        await fleet.close();
        throw cause;
      }
      syncClock(fleet);
      const { FLEET } = modules.fleet;
      if (FLEET.repository !== JONES_REPOSITORY)
        throw new Error(`The rehearsal fleet publishes ${FLEET.repository}.`);
      return {
        repository: JONES_REPOSITORY,
        old: FLEET.old,
        target: FLEET.target,
        newer: FLEET.newer,
        laptopEnvironmentId: await laptopEnvironmentId(fleet),
        stagedHandle: "laptop-stage",
        followers: await Promise.all(fleet.endpoints.map(followerView)),
        laptop: laptopView(active),
      } satisfies RehearsalStart;
    }
    case "desktop": {
      const current = requireFleet();
      return laptopStep(current, () => desktop(current, operation.request));
    }
    case "laptop":
      return laptopView(requireFleet());
    case "observe":
      return followerView(endpointFor(requireFleet().fleet, operation.environmentId));
    case "operation": {
      const current = requireFleet();
      const endpoint = endpointFor(current.fleet, operation.environmentId);
      const follower = followerOf(endpoint);
      switch (operation.action) {
        case "operationStart": {
          const { host } = endpoint;
          if (current.followerRunsNewerOnStart === host.profile.label) {
            delete current.followerRunsNewerOnStart;
            const { FLEET } = current.modules.fleet;
            // The browser has passed beforeSend. Expire the stale hold before the host
            // receives the queued download, while the host still has no work in flight.
            await follower.fleet("leader", {
              enrollmentId: host.enrollment.enrollmentId,
              environmentId: host.environmentId,
              repository: FLEET.repository,
              committedSource: FLEET.target.sourceSha,
              committedTree: FLEET.target.sourceTree,
            });
            await host.setInstalled(FLEET.newer.sourceSha);
            await host.restart();
            await host.follow();
          }
          return follower.start(operation.input);
        }
        case "operationFence":
          return follower.fence(operation.input);
        case "operationRead":
          return follower.read(operation.input);
        case "recoveryPreflight":
          return follower.recoveryPreflight(operation.input);
      }
      throw new Error("Unsupported rehearsal operation.");
    }
    case "host": {
      const follower = followerOf(endpointFor(requireFleet().fleet, operation.environmentId));
      if (operation.action === "status") return follower.status(operation.operationId);
      if (
        operation.action === "planDirective" ||
        operation.action === "fenceDirective" ||
        operation.action === "releaseDirective" ||
        operation.action === "leader"
      )
        return follower.fleet(operation.action, operation.input);
      throw new Error(`The rehearsal follower does not serve ${operation.action}.`);
    }
    case "effect": {
      const current = requireFleet();
      return laptopStep(current, async () => {
        await applyEffect(current, operation.effect);
        const read = await current.fleet.send({ type: "read" });
        if (read.refused !== undefined) throw new Error(read.refused.message);
        return {
          state: read.state satisfies JonesInstallPlanState,
          laptop: laptopView(current),
        };
      });
    }
    case "evidence": {
      const { host, proxy } = requireFleet().fleet.endpoint(operation.label);
      return {
        installed: await host.installed(),
        installCount: await host.installCount(),
        faultHits: proxy.hits.map((hit) => hit.kind),
      } satisfies RehearsalFollowerEvidence;
    }
    case "close": {
      const current = active;
      active = undefined;
      await current?.laptopQueue;
      await current?.fleet.close();
      return null;
    }
  }
}
