// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- A synthetic Laptop home; no desktop profile or live state is read.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  JonesInstallPlanLaptopEvidence,
  JonesInstallPlanRequest,
  JonesInstallPlanResult,
  JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import {
  createInstallPlanStore,
  type InstallPlanStore,
} from "@t3tools/shared/jones/installPlanStore";
import { FLEET } from "./fleet.ts";

/** The coordinator surface the rehearsal drives; the module itself is the desktop's own. */
export interface InstallPlanCoordinator {
  readonly request: (request: JonesInstallPlanRequest) => Promise<JonesInstallPlanResult>;
  readonly dispose: () => void;
  readonly bindLaptopInstall: (binding: {
    readonly operationId: string;
    readonly stagedHandle: string;
    readonly targetSource: string;
    readonly targetTree: string;
    readonly transactionId: string;
    readonly fromGeneration: string;
  }) => Promise<void>;
  readonly recordLaptopOutcome: (outcome: {
    readonly transactionId: string;
    readonly status: "committed" | "rolled-back";
    readonly activeGeneration: string;
    readonly activeSource: string;
    readonly activeTree: string;
  }) => Promise<void>;
}

interface CoordinatorModule {
  readonly createInstallPlanCoordinator: (options: {
    readonly store: InstallPlanStore;
    readonly controller: unknown;
    readonly localEnvironmentId: () => EnvironmentId | undefined;
    readonly track: <A>(work: () => Promise<A>) => Promise<A>;
    readonly broadcast: (state: JonesInstallPlanState) => void;
    readonly now: () => number;
    readonly uuid: () => string;
    readonly workerAbsent?: () => boolean;
  }) => InstallPlanCoordinator;
}

/**
 * The desktop coordinator is loaded by URL. Its type graph includes the Electron shell, which the
 * server program must not absorb; at runtime it imports only the coordinator, its journal and
 * the shared store. The interface above covers exactly what the rehearsal calls.
 */
export const loadCoordinatorModule = async (): Promise<CoordinatorModule> =>
  (await import(
    /* @vite-ignore */ new URL(
      "../../../../desktop/src/jones/installPlan/coordinator.ts",
      import.meta.url,
    ).href
  )) as CoordinatorModule;

export const LAPTOP = EnvironmentId.make("rehearsal-laptop");
export const LAPTOP_TRANSACTION = "7".repeat(64);
const PREVIOUS_GENERATION = "6".repeat(64);

export interface LaptopHost {
  readonly home: string;
  readonly store: InstallPlanStore;
  coordinator(): InstallPlanCoordinator;
  /** Disposes the coordinator and opens a new one over the same on-disk journal. */
  restart(): Promise<InstallPlanCoordinator>;
  setEvidence(patch: Partial<JonesInstallPlanLaptopEvidence>): void;
  evidence(): JonesInstallPlanLaptopEvidence;
  setStaged(value: boolean): void;
  /** Runs inside the next native install call, as the desktop's native helper would. */
  onNativeInstall(hook: (operationId: string) => Promise<void>): void;
  /** Exact journal bytes, for idempotence checks across coordinator reload and closeout. */
  journalBytes(): Promise<{ readonly plan: string; readonly dispositions: string }>;
  advance(ms: number): void;
  now(): number;
  close(): Promise<void>;
}

/**
 * The Laptop: the real desktop coordinator over the real shared plan store on disk. The desktop
 * controller below is synthetic; it reports native evidence the scenarios set explicitly.
 */
export async function startLaptop(module: CoordinatorModule): Promise<LaptopHost> {
  const home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-rehearsal-laptop-")),
  );
  const store = createInstallPlanStore({ home, profile: "" });
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  let sequence = 0;
  let staged = false;
  let nativeInstall: ((operationId: string) => Promise<void>) | undefined;
  let evidence: JonesInstallPlanLaptopEvidence = {
    observedAt: new Date(clock).toISOString(),
    environmentId: LAPTOP,
    activeVersion: FLEET.old.version,
    activeGeneration: PREVIOUS_GENERATION,
    activeSource: FLEET.old.sourceSha,
    activeTree: FLEET.old.sourceTree,
    activationBlocked: false,
  };
  const controller = {
    get state(): DesktopUpdateState {
      return {
        currentVersion: FLEET.old.version,
        jones: {
          source: "jones-actions",
          channel: "jones-main",
          phase: staged ? "staged" : "available",
          environmentId: LAPTOP,
          capability: { check: true, download: true, install: true },
          installedSource: {
            repository: FLEET.repository,
            sha: FLEET.old.sourceSha,
            tree: FLEET.old.sourceTree,
          },
          provenance: {
            repository: FLEET.repository,
            sourceSha: FLEET.target.sourceSha,
            sourceTree: FLEET.target.sourceTree,
            artifactId: 301,
            version: FLEET.target.version,
          },
        },
      } as DesktopUpdateState;
    },
    busy: null,
    get stagedBuild() {
      return staged
        ? { handle: "laptop-stage", source: FLEET.target.sourceSha, version: FLEET.target.version }
        : undefined;
    },
    recoveryPreflight: async () => {
      throw new Error("The rehearsal Laptop does not review recovery policy.");
    },
    validateRecoveryReview: async () => {},
    laptopEvidence: async () => evidence,
    retiredLaptopInstall: async () => false,
    discard: async () => ({ accepted: true, completed: true }),
    laptopStageSelectionName: async () => "selection.json",
    isLaptopStageAbsent: async () => !staged,
    isStaged: () => staged,
    download: async () => {
      staged = true;
      return { accepted: true, completed: true };
    },
    stopDownload: async () => "stopped" as const,
    install: async (
      _handle?: string,
      _campaign?: string,
      plan?: { readonly operationId: string },
    ) => {
      const hook = nativeInstall;
      nativeInstall = undefined;
      if (hook !== undefined && plan !== undefined) await hook(plan.operationId);
      return { accepted: true, completed: false, failed: false };
    },
  };
  const open = () =>
    module.createInstallPlanCoordinator({
      store,
      controller,
      localEnvironmentId: () => LAPTOP,
      track: (work) => work(),
      broadcast: () => {},
      now: () => clock,
      uuid: () => `${String(++sequence).padStart(8, "0")}-5555-4555-8555-555555555555`,
      workerAbsent: () => false,
    });
  let coordinator = open();
  // The store's documented location: one journal per desktop profile, here the empty profile.
  const journal = NodePath.join(
    home,
    "runtime",
    "jones-install-plan",
    `desktop-${NodeCrypto.createHash("sha256").update("").digest("hex")}`,
  );
  const bytes = (name: string) =>
    NodeFSP.readFile(NodePath.join(journal, name), "utf8").catch(() => "");
  return {
    home,
    store,
    coordinator: () => coordinator,
    restart: async () => {
      coordinator.dispose();
      coordinator = open();
      return coordinator;
    },
    setEvidence: (patch) => {
      evidence = Object.fromEntries(
        Object.entries({ ...evidence, ...patch, observedAt: new Date(clock).toISOString() }).filter(
          ([, value]) => value !== undefined,
        ),
      ) as JonesInstallPlanLaptopEvidence;
    },
    evidence: () => evidence,
    setStaged: (value) => {
      staged = value;
    },
    onNativeInstall: (hook) => {
      nativeInstall = hook;
    },
    journalBytes: async () => ({
      plan: await bytes("plan.json"),
      dispositions: await bytes("dispositions.json"),
    }),
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
    close: async () => {
      coordinator.dispose();
      await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

export const PREVIOUS_LAPTOP_GENERATION = PREVIOUS_GENERATION;
