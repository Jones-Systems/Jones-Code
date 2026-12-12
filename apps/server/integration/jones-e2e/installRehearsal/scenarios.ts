// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off preferSchemaOverJson:off -- Synthetic Laptop manifests in test-owned homes; receipt polling waits on a plain timer.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type {
  JonesInstallPlan,
  JonesInstallPlanDevice,
} from "@t3tools/contracts/jones/installPlan";
import type { FleetPlanDirectiveInput } from "@t3tools/contracts/jones/fleet-updates";
import { runInstallCloseout } from "../../../src/jones/updates/installCloseoutCli.ts";
import { followerClient } from "./driver.ts";
import { FLEET, type FollowerProfile } from "./fleet.ts";
import { expectOk, LAPTOP, startFleet, type Fleet } from "./rehearsal.ts";
import {
  activeThreadContinuation,
  prepareRefusalReleasesLatch,
  repeatedRollbackSlotBound,
} from "./seams.ts";
import { RehearsalStepError, type TraceRecorder } from "./trace.ts";

type Label = FollowerProfile["label"];

export interface ScenarioContext {
  readonly trace: TraceRecorder;
  /** Reports scratch bytes held at a point in the scenario; the run keeps the peak. */
  readonly sample: (bytes: number) => void;
}

export interface Scenario {
  readonly id: string;
  /** The incident or pull request whose behavior the scenario pins. */
  readonly issue: string;
  readonly run: (context: ScenarioContext) => Promise<void>;
}

const check = (condition: boolean, message: string, operationId?: string) => {
  if (!condition) throw new RehearsalStepError(message, operationId);
};

const stepOf = (device: JonesInstallPlanDevice | undefined, step: string) =>
  device?.operations.filter((operation) => operation.step === step) ?? [];

const deviceIn = (plan: JonesInstallPlan, fleet: Fleet, label: Label) =>
  plan.devices.find((d) => d.environmentId === fleet.endpoint(label).host.environmentId);

const phaseOf = (plan: JonesInstallPlan, fleet: Fleet, label: Label, step: string) =>
  stepOf(deviceIn(plan, fleet, label), step).at(-1)?.receipt?.phase;

const directiveApplied = (fleet: Fleet, labels: ReadonlyArray<Label>) => (plan: JonesInstallPlan) =>
  labels.every(
    (label) =>
      stepOf(deviceIn(plan, fleet, label), "directive").at(-1)?.directive?.kind === "applied",
  );

const downloaded = (fleet: Fleet, labels: ReadonlyArray<Label>) => (plan: JonesInstallPlan) =>
  labels.every((label) => phaseOf(plan, fleet, label, "download") === "completed");

/** Runs a fleet scenario and always records the journal and closes every process it opened. */
async function withFleet(
  context: ScenarioContext,
  labels: ReadonlyArray<Label>,
  work: (fleet: Fleet) => Promise<void>,
) {
  const fleet = await startFleet(labels);
  try {
    await work(fleet);
  } finally {
    context.sample(await fleet.scratchBytes());
    context.trace.summarize(await fleet.summary().catch(() => emptySummary));
    await fleet.close();
  }
}

const emptySummary = { current: null, last: null, devices: [], dispositions: [] };

/** Opens a plan and commits the Laptop; follower work waits for the verified Laptop gate. */
async function openGate(trace: TraceRecorder, fleet: Fleet, labels: ReadonlyArray<Label>) {
  const plan = await trace.phase(
    "start-plan",
    () => fleet.startPlan(labels),
    (opened) => ({ operationId: opened.planId }),
  );
  await trace.phase(
    "laptop-commit-opens-gate",
    () => fleet.commitLaptop(),
    (opened) => ({ detail: opened.laptop.gate?.basis ?? "closed" }),
  );
  return plan;
}

/** Rolls out the Laptop and stages the target on each label through the shared runner. */
async function stageFleet(trace: TraceRecorder, fleet: Fleet, labels: ReadonlyArray<Label>) {
  await openGate(trace, fleet, labels);
  await trace.phase("directives-applied", () =>
    fleet.pumpUntil("follower directives", directiveApplied(fleet, labels)),
  );
  await trace.phase("followers-staged", () =>
    fleet.pumpUntil("follower downloads", downloaded(fleet, labels)),
  );
}

/** Claims one follower's plan directive and sends it through its proxy, as a window would. */
async function claimDirective(fleet: Fleet, label: Label) {
  const { host, client } = fleet.endpoint(label);
  const plan = await fleet.plan();
  const status = await client.status();
  const claimed = expectOk(
    await fleet.send({
      type: "claim",
      planId: plan.planId,
      environmentId: host.environmentId,
      claimant: "rehearsal-window",
      step: "directive",
      explicit: false,
      enrollmentId: host.enrollment.enrollmentId,
      expectedDirectiveId: status.follower?.planDirective?.directiveId ?? null,
    }),
    `${label} directive claim`,
  );
  const grant = claimed.grant;
  if (grant?.request.kind !== "plan-directive")
    throw new RehearsalStepError(`${label} directive claim granted no directive.`);
  return { planId: plan.planId, operationId: grant.operationId, input: grant.request.input };
}

/**
 * Sends a captured directive whose reply the proxy drops after the host committed it, then
 * proves the commit through the host's own route, bypassing the proxy.
 */
async function dropDirectiveReply(fleet: Fleet, label: Label, input: FleetPlanDirectiveInput) {
  const { host, client, proxy } = fleet.endpoint(label);
  proxy.inject({ kind: "drop-after-commit", path: "/plan-directive", method: "PUT" });
  const lost = await client.fleet("planDirective", input).then(
    () => false,
    () => true,
  );
  check(lost, "The proxy did not drop the directive reply.", input.directiveId);
  const direct = await followerClient(host.directUrl).status();
  check(
    direct.follower?.planDirective?.directiveId === input.directiveId,
    `${label} did not commit the directive behind the dropped reply.`,
    input.directiveId,
  );
}

/** Closes the plan with its directive outcome unknown, then reopens the Laptop process. */
async function cancelAndReload(fleet: Fleet) {
  const plan = await fleet.plan();
  expectOk(
    await fleet.send({
      type: "cancel-plan",
      planId: plan.planId,
      expectedRevision: plan.revision,
      environmentId: LAPTOP,
    }),
    "Cancel plan",
  );
  await fleet.laptop.restart();
  return (await fleet.send({ type: "read" })).state;
}

/** Fences a captured directive from history: claim, send through the proxy, report the proof. */
async function fenceDirective(
  fleet: Fleet,
  label: Label,
  captured: { readonly planId: string; readonly operationId: string },
  options: { readonly dropFirstReply?: boolean } = {},
) {
  const { host, client, proxy } = fleet.endpoint(label);
  const last = (await fleet.send({ type: "read" })).state.last;
  check(last?.planId === captured.planId, "The captured plan is not the last plan.");
  const fence = {
    type: "claim",
    planId: captured.planId,
    environmentId: host.environmentId,
    claimant: "rehearsal-owner",
    step: "fence",
    explicit: true,
    operationId: captured.operationId,
    enrollmentId: host.enrollment.enrollmentId,
    expectedRevision: last!.revision,
  } as const;
  const issued = expectOk(await fleet.send(fence), `${label} fence claim`, captured.operationId);
  const grant = issued.grant;
  if (grant?.request.kind !== "plan-directive-fence")
    throw new RehearsalStepError(
      "The fence claim issued no directive fence.",
      captured.operationId,
    );
  if (options.dropFirstReply === true) {
    proxy.inject({ kind: "drop-after-commit", path: "/plan-directive/fence", method: "POST" });
    const lost = await client.fleet("fenceDirective", grant.request.input).then(
      () => false,
      () => true,
    );
    check(lost, "The proxy did not drop the fence reply.", captured.operationId);
  }
  // The fence is idempotent on the host: a retry returns the same committed proof.
  const status = await client.fleet("fenceDirective", grant.request.input);
  const proof = status.directiveFence;
  if (proof === undefined)
    throw new RehearsalStepError("The host returned no fence proof.", captured.operationId);
  return { proof, expectedRevision: grant.request.expectedRevision };
}

const reportFence = (
  fleet: Fleet,
  label: Label,
  captured: { readonly planId: string; readonly operationId: string },
  expectedRevision: number,
  proof: NonNullable<Awaited<ReturnType<typeof fenceDirective>>>["proof"],
) =>
  fleet.send({
    type: "report",
    planId: captured.planId,
    environmentId: fleet.endpoint(label).host.environmentId,
    operationId: captured.operationId,
    evidence: { kind: "directive-fence", expectedRevision, proof },
  });

const uuid = () => NodeCrypto.randomUUID();

const happyFleetRollout: Scenario = {
  id: "happy-fleet-rollout",
  issue: "baseline",
  run: (context) =>
    withFleet(context, ["Mini", "Test", "VPS"], async (fleet) => {
      const { trace } = context;
      await stageFleet(trace, fleet, ["Mini", "Test", "VPS"]);
      for (const label of ["Mini", "Test", "VPS"] as const)
        await trace.phase(
          `install-${label.toLowerCase()}`,
          () => fleet.installFollower(label),
          (r) => ({
            operationId: r.operationId,
          }),
        );
      await trace.phase("fleet-on-target", async () => {
        for (const { host } of fleet.endpoints) {
          check(
            (await host.installed()) === FLEET.target.sourceSha,
            `${host.profile.label} is not on the target.`,
          );
          check(
            (await host.installCount()) === 1,
            `${host.profile.label} installed more than once.`,
          );
        }
      });
      await trace.phase("plan-complete-dismissed", async () => {
        const state = (await fleet.send({ type: "read" })).state;
        check(state.view.complete, "The plan did not report complete.");
        const plan = state.current!;
        const dismissed = expectOk(
          await fleet.send({
            type: "dismiss",
            planId: plan.planId,
            expectedRevision: plan.revision,
          }),
          "Dismiss",
        );
        check(dismissed.state.current === null, "Dismiss left the plan open.");
      });
    }),
};

const activeThread: Scenario = {
  id: "active-thread-continuation",
  issue: "#1380",
  run: ({ trace, sample }) => activeThreadContinuation(trace, sample),
};

const commitThenDroppedReply: Scenario = {
  id: "commit-then-dropped-reply-fence",
  issue: "#1383",
  run: (context) =>
    withFleet(context, ["VPS"], async (fleet) => {
      const { trace } = context;
      await openGate(trace, fleet, ["VPS"]);
      const captured = await trace.phase(
        "directive-reply-dropped",
        async () => {
          const claimed = await claimDirective(fleet, "VPS");
          await dropDirectiveReply(fleet, "VPS", claimed.input);
          return claimed;
        },
        (c) => ({ operationId: c.operationId }),
      );
      await trace.phase("cancel-and-reload-keeps-recovery", async () => {
        const state = await cancelAndReload(fleet);
        const pending = state.recoveryHistory?.find((row) => row.planId === captured.planId);
        check(
          pending?.pendingDevices.some((d) => d.label === "VPS") === true,
          "The unknown VPS directive left no recovery obligation.",
          captured.operationId,
        );
      });
      const fenced = await trace.phase("fence-retry-after-dropped-reply", () =>
        fenceDirective(fleet, "VPS", captured, { dropFirstReply: true }),
      );
      await trace.phase("mismatched-proof-refused", async () => {
        const forged = {
          ...fenced.proof,
          input: { ...fenced.proof.input, expectedDirectiveId: uuid() },
        };
        const refused = await reportFence(fleet, "VPS", captured, fenced.expectedRevision, forged);
        check(
          refused.refused?.code === "invalid-evidence",
          `A mismatched fence proof was not refused: ${refused.refused?.code ?? "accepted"}.`,
          captured.operationId,
        );
      });
      await trace.phase(
        "exact-proof-clears-recovery",
        async () => {
          const saved = expectOk(
            await reportFence(fleet, "VPS", captured, fenced.expectedRevision, fenced.proof),
            "Fence report",
            captured.operationId,
          );
          const operation = saved.state.last?.devices[0]?.operations[0];
          check(
            operation?.operationId === captured.operationId,
            "The fence changed the operation ID.",
          );
          check(
            (saved.state.recoveryHistory ?? []).every((row) => row.planId !== captured.planId),
            "The fenced plan still shows recovery work.",
            captured.operationId,
          );
          return fenced.proof.outcome;
        },
        (outcome) => ({ operationId: captured.operationId, detail: outcome }),
      );
    }),
};

const followerAheadStaleReport: Scenario = {
  id: "follower-ahead-stale-report",
  issue: "#1383",
  run: (context) =>
    withFleet(context, ["VPS"], async (fleet) => {
      const { trace } = context;
      const { host, client } = fleet.endpoint("VPS");
      await openGate(trace, fleet, ["VPS"]);
      await trace.phase("directive-applied", () =>
        fleet.pumpUntil("VPS directive", directiveApplied(fleet, ["VPS"])),
      );
      await trace.phase("stale-leader-report", () =>
        client.fleet("leader", {
          enrollmentId: host.enrollment.enrollmentId,
          environmentId: host.environmentId,
          repository: FLEET.repository,
          committedSource: FLEET.target.sourceSha,
          committedTree: FLEET.target.sourceTree,
        }),
      );
      await trace.phase("follower-installed-newer", async () => {
        await host.setInstalled(FLEET.newer.sourceSha);
        await host.restart();
      });
      await trace.phase(
        "stale-hold-expires",
        async () => {
          // The restarted host's follow loop wakes once and proves ancestry against the hold.
          await host.follow();
          const follower = (await client.status()).follower;
          check(
            follower?.state === "waiting-for-leader" &&
              follower.planDirective === undefined &&
              (follower.reason ?? "").includes("older than the build running here"),
            `The stale plan still holds the newer follower: ${follower?.state} ${follower?.reason ?? ""}.`,
          );
          return follower!.state;
        },
        (state) => ({ detail: state }),
      );
      await trace.phase(
        "older-exact-download-refused",
        async () => {
          const operationId = uuid();
          let receipt = await client.start({
            operationId,
            environmentId: host.environmentId,
            expectedInstalledSource: FLEET.newer.sourceSha,
            action: { kind: "download-exact", targetSource: FLEET.target.sourceSha },
          });
          for (
            let read = 0;
            read < 50 && !["refused", "failed", "completed"].includes(receipt.phase);
            read += 1
          ) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            receipt =
              (
                await client.read({
                  environmentId: host.environmentId,
                  operationIds: [operationId],
                })
              ).receipts[0]?.receipt ?? receipt;
          }
          check(
            receipt.phase !== "completed" &&
              `${receipt.code ?? ""} ${receipt.message ?? ""}`.includes("older"),
            `An exact download older than the running build was not refused: ${receipt.phase} ${receipt.code ?? ""} ${receipt.message ?? ""}.`,
            operationId,
          );
          return receipt;
        },
        (r) => ({ operationId: r.operationId, detail: `${r.phase}:${r.code ?? ""}` }),
      );
    }),
};

const legacySupervisorSkew: Scenario = {
  id: "legacy-supervisor-capability-skew",
  issue: "#1383",
  run: (context) =>
    withFleet(context, ["Mini", "Test"], async (fleet) => {
      const { trace } = context;
      await stageFleet(trace, fleet, ["Mini", "Test"]);
      await trace.phase(
        "legacy-clone-or-copy-uses-native-default",
        async () => {
          const receipt = await fleet.installFollower("Mini", {
            recovery: { policy: "clone-or-copy", preflightId: uuid() },
          });
          check(
            (receipt.message ?? "").includes("native clone-or-copy default applies"),
            `The legacy install did not name its native default: ${receipt.message ?? "no message"}.`,
            receipt.operationId,
          );
          return receipt;
        },
        (r) => ({ operationId: r.operationId, detail: r.phase }),
      );
      await trace.phase(
        "wire-skew-cannot-force-clone-required",
        async () => {
          const { proxy } = fleet.endpoint("Test");
          // A skewed reply claims policy support; the host still decides from its own launcher.
          proxy.inject({
            kind: "override-capabilities",
            path: "/api/jones-updates",
            method: "GET",
            capability: { recoveryPolicy: 1 },
            times: 4,
          });
          const receipt = await fleet.installFollower("Test", {
            recovery: { policy: "clone-required", preflightId: uuid() },
            expect: "refused",
          });
          check(
            receipt.code === "recovery-unsupported",
            `Clone-required on a legacy launcher was not refused as unsupported: ${receipt.code ?? ""}.`,
            receipt.operationId,
          );
          check(
            proxy.hits.some((hit) => hit.kind === "override-capabilities"),
            "The capability skew was never served.",
          );
          check((await fleet.endpoint("Test").host.installCount()) === 0, "Test installed anyway.");
          return receipt;
        },
        (r) => ({ operationId: r.operationId, detail: `${r.phase}:${r.code ?? ""}` }),
      );
    }),
};

const heldVpsDoesNotBlockLaptop: Scenario = {
  id: "held-vps-does-not-block-laptop",
  issue: "#1353",
  run: (context) =>
    withFleet(context, ["Mini", "Test", "VPS"], async (fleet) => {
      const { trace } = context;
      await openGate(trace, fleet, ["VPS"]);
      const captured = await trace.phase(
        "vps-directive-unknown",
        async () => {
          const claimed = await claimDirective(fleet, "VPS");
          await dropDirectiveReply(fleet, "VPS", claimed.input);
          await cancelAndReload(fleet);
          return claimed;
        },
        (c) => ({ operationId: c.operationId }),
      );
      await trace.phase(
        "new-plan-skips-held-vps",
        async () => {
          const started = expectOk(
            await fleet.send(fleet.startRequest(["Mini", "Test", "VPS"])),
            "Start plan B",
          );
          const vps = started.applied?.find(
            (a) => a.environmentId === fleet.endpoint("VPS").host.environmentId,
          );
          check(
            vps?.result === "not-selectable" && (vps.reason ?? "").includes("needs recovery"),
            `The held VPS was not skipped: ${JSON.stringify(vps)}.`,
            captured.operationId,
          );
          // The Laptop already runs the verified target, so plan B opens its gate without a reinstall.
          check(
            started.state.current?.laptop.gate?.basis === "prior-verified",
            "The verified Laptop did not open plan B's gate.",
          );
          return started.state.current!;
        },
        (plan) => ({ operationId: plan.planId, detail: "vps:not-selectable" }),
      );
      await trace.phase("directives-applied", () =>
        fleet.pumpUntil("follower directives", directiveApplied(fleet, ["Mini", "Test"])),
      );
      await trace.phase("followers-staged", () =>
        fleet.pumpUntil("follower downloads", downloaded(fleet, ["Mini", "Test"])),
      );
      for (const label of ["Mini", "Test"] as const)
        await trace.phase(
          `install-${label.toLowerCase()}`,
          () => fleet.installFollower(label),
          (r) => ({
            operationId: r.operationId,
          }),
        );
      await trace.phase("vps-hold-retained", async () => {
        const state = (await fleet.send({ type: "read" })).state;
        check(
          state.recoveryHistory?.some(
            (row) =>
              row.planId === captured.planId && row.pendingDevices.some((d) => d.label === "VPS"),
          ) === true,
          "The held VPS obligation was dropped by the unrelated rollout.",
          captured.operationId,
        );
        check(
          (await fleet.endpoint("VPS").host.installCount()) === 0,
          "The held VPS installed without review.",
        );
      });
    }),
};

const prepareRefusal: Scenario = {
  id: "prepare-refusal-releases-latch",
  issue: "#1273",
  run: ({ trace }) => prepareRefusalReleasesLatch(trace),
};

const manualInstallCloseout: Scenario = {
  id: "manual-install-mid-plan-closeout",
  issue: "#1383",
  run: (context) =>
    withFleet(context, ["VPS"], async (fleet) => {
      const { trace } = context;
      const plan = await openGate(trace, fleet, ["VPS"]);
      await trace.phase(
        "vps-directive-unknown",
        async () => {
          const claimed = await claimDirective(fleet, "VPS");
          await dropDirectiveReply(fleet, "VPS", claimed.input);
          return claimed;
        },
        (c) => ({ operationId: c.operationId }),
      );
      const home = fleet.laptop.home;
      const generation = "8".repeat(64);
      await trace.phase("manual-install-of-newer-build", () =>
        writeManualInstall(home, generation, {
          environmentId: LAPTOP,
          version: FLEET.newer.version,
          sourceSha: FLEET.newer.sourceSha,
          sourceTree: FLEET.newer.sourceTree,
        }),
      );
      let sequence = 0;
      const closeout = () =>
        runInstallCloseout({
          home,
          now: () => fleet.laptop.now(),
          uuid: () => `${String(++sequence).padStart(8, "0")}-6666-4666-8666-666666666666`,
          attachedImages: async () => [],
          freeBytes: async () => 100 * 1024 ** 3,
        });
      const first = await trace.phase(
        "closeout-supersedes-plan",
        async () => {
          const report = await closeout();
          check(
            report.changes.includes("superseded-current"),
            `Closeout did not supersede the open plan: ${report.changes.join(", ") || "no changes"}.`,
          );
          check(
            report.recoveryRows.some(
              (row) => row.host === fleet.endpoint("VPS").host.environmentId,
            ),
            "Closeout dropped the VPS directive obligation.",
          );
          return report;
        },
        (r) => ({ detail: r.changes.join("+") }),
      );
      const written = await fleet.laptop.journalBytes();
      await trace.phase("coordinator-reload-agrees", async () => {
        await fleet.laptop.restart();
        const state = (await fleet.send({ type: "read" })).state;
        check(state.current === null, "The reloaded coordinator reopened the superseded plan.");
        check(
          state.last?.planId === plan.planId && state.last.manualClosure !== undefined,
          "The superseded plan lost its manual closure record.",
        );
        check(
          state.recoveryHistory?.some((row) => row.planId === plan.planId) === true,
          "The reloaded coordinator lost the VPS obligation.",
        );
      });
      await trace.phase(
        "second-closeout-is-idempotent",
        async () => {
          const second = await closeout();
          check(
            second.changes.length === 0,
            `The second closeout changed ${second.changes.join(", ")}.`,
          );
          const after = await fleet.laptop.journalBytes();
          check(
            after.plan === written.plan && after.dispositions === written.dispositions,
            "The journal bytes changed after reload and a second closeout.",
          );
          return first.recoveryRows.length;
        },
        (rows) => ({ detail: `${rows} recovery row(s) kept` }),
      );
    }),
};

async function writeManualInstall(
  home: string,
  generation: string,
  running: { environmentId: string; version: string; sourceSha: string; sourceTree: string },
) {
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

const crashStepSweep: Scenario = {
  id: "crash-step-sweep",
  issue: "#854",
  run: (context) =>
    withFleet(context, ["Mini", "VPS"], async (fleet) => {
      const { trace } = context;
      const crash = async () => {
        await fleet.laptop.restart();
        for (const { host } of fleet.endpoints) await host.restart();
      };
      await trace.phase("start-plan-then-crash", async () => {
        await fleet.startPlan(["Mini", "VPS"]);
        await crash();
      });
      await trace.phase("laptop-commit-then-crash", async () => {
        await fleet.commitLaptop();
        await crash();
      });
      await trace.phase("directives-after-crash", async () => {
        await fleet.pumpUntil("directives", directiveApplied(fleet, ["Mini", "VPS"]));
        await crash();
      });
      // Mini: the start never reached the host. VPS: the host committed it and the reply was lost.
      fleet.endpoint("Mini").proxy.inject({
        kind: "transient-read-error",
        path: "/operations/v2/start",
        method: "POST",
      });
      fleet.endpoint("VPS").proxy.inject({
        kind: "drop-after-commit",
        path: "/operations/v2/start",
        method: "POST",
      });
      const reserved = await trace.phase("dispatch-interrupted", async () => {
        await fleet.pass();
        const plan = await fleet.plan();
        const ids = (["Mini", "VPS"] as const).map((label) => {
          const ops = stepOf(deviceIn(plan, fleet, label), "download");
          check(ops.length === 1, `${label} has ${ops.length} download reservations.`);
          return ops[0]!.operationId;
        });
        // The Laptop crashes after VPS committed the download but before the reply reached it.
        const vps = fleet.endpoint("VPS");
        const direct = followerClient(vps.host.directUrl);
        let phase: string | undefined;
        for (let read = 0; read < 100 && phase !== "completed"; read += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          phase = (
            await direct.read({ environmentId: vps.host.environmentId, operationIds: [ids[1]!] })
          ).receipts[0]?.receipt?.phase;
        }
        check(phase === "completed", `VPS never committed its download: ${phase}.`, ids[1]);
        await crash();
        return ids;
      });
      await trace.phase(
        "replay-keeps-operation-ids",
        async () => {
          const plan = await fleet.pumpUntil("downloads", downloaded(fleet, ["Mini", "VPS"]));
          (["Mini", "VPS"] as const).forEach((label, index) => {
            const ops = stepOf(deviceIn(plan, fleet, label), "download");
            check(
              ops.length === 1 && ops[0]!.operationId === reserved[index],
              `${label} replay created a new download operation.`,
              reserved[index],
            );
          });
          return reserved.join(",");
        },
        (ids) => ({ detail: ids }),
      );
      for (const label of ["Mini", "VPS"] as const)
        await trace.phase(
          `install-${label.toLowerCase()}-then-crash`,
          async () => {
            const receipt = await fleet.installFollower(label);
            await crash();
            check(
              (await fleet.endpoint(label).host.installCount()) === 1,
              `${label} installed twice.`,
            );
            return receipt;
          },
          (r) => ({ operationId: r.operationId }),
        );
    }),
};

const repeatedRollback: Scenario = {
  id: "repeated-rollback-slot-bound",
  issue: "#1241/#1267",
  run: ({ trace, sample }) => repeatedRollbackSlotBound(trace, sample),
};

const transientReadRecovery: Scenario = {
  id: "transient-read-polling-recovery",
  issue: "polling",
  run: (context) =>
    withFleet(context, ["VPS"], async (fleet) => {
      const { trace } = context;
      const { proxy } = fleet.endpoint("VPS");
      await openGate(trace, fleet, ["VPS"]);
      await trace.phase("directive-applied", () =>
        fleet.pumpUntil("VPS directive", directiveApplied(fleet, ["VPS"])),
      );
      proxy.inject({
        kind: "transient-read-error",
        path: "/api/jones-updates",
        method: "GET",
        times: 2,
      });
      proxy.inject({
        kind: "delay",
        path: "/api/jones-fleet-updates",
        method: "GET",
        ms: 25,
        times: 2,
      });
      await trace.phase(
        "download-survives-read-errors",
        async () => {
          await fleet.pumpUntil("VPS download", downloaded(fleet, ["VPS"]));
          const errors = proxy.hits.filter((hit) => hit.kind === "transient-read-error").length;
          check(errors === 2, `Expected two transient read errors, saw ${errors}.`);
          return errors;
        },
        (errors) => ({ detail: `${errors} transient errors absorbed` }),
      );
      await trace.phase(
        "install-vps",
        () => fleet.installFollower("VPS"),
        (r) => ({ operationId: r.operationId }),
      );
    }),
};

const swappedDigest: Scenario = {
  id: "swapped-digest-same-artifact-id",
  issue: "provenance",
  run: (context) =>
    withFleet(context, ["VPS"], async (fleet) => {
      const { trace } = context;
      const { host, client } = fleet.endpoint("VPS");
      await openGate(trace, fleet, ["VPS"]);
      await trace.phase("directive-applied", () =>
        fleet.pumpUntil("VPS directive", directiveApplied(fleet, ["VPS"])),
      );
      host.mutateNextDigest();
      await trace.phase(
        "swapped-artifact-refused",
        async () => {
          const plan = await fleet.pumpUntil("VPS download", (p) => {
            const phase = phaseOf(p, fleet, "VPS", "download");
            return phase === "failed" || phase === "refused" || phase === "completed";
          });
          const receipt = stepOf(deviceIn(plan, fleet, "VPS"), "download").at(-1)!.receipt!;
          check(
            receipt.phase !== "completed",
            "A build whose digest differs from its candidate was staged.",
            receipt.operationId,
          );
          // The receipt stays generic; the host names the production provenance gate.
          const state = await client.state();
          check(
            (state?.message ?? "").includes("does not carry the selected candidate's provenance"),
            `The host did not refuse through the provenance gate: ${state?.phase} ${state?.message ?? ""}.`,
            receipt.operationId,
          );
          return receipt;
        },
        (r) => ({ operationId: r.operationId, detail: `${r.phase}:${r.code ?? ""}` }),
      );
      await trace.phase("nothing-staged-or-installed", async () => {
        const state = await client.state();
        check(state?.stagedHandle === undefined, "The refused artifact left a staged handle.");
        check((await host.installCount()) === 0, "The refused artifact was installed.");
      });
    }),
};

export const SCENARIOS: ReadonlyArray<Scenario> = [
  happyFleetRollout,
  activeThread,
  commitThenDroppedReply,
  followerAheadStaleReport,
  legacySupervisorSkew,
  heldVpsDoesNotBlockLaptop,
  prepareRefusal,
  manualInstallCloseout,
  crashStepSweep,
  repeatedRollback,
  transientReadRecovery,
  swappedDigest,
];
