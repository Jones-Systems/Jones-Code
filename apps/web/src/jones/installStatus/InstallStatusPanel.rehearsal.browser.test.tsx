import "./testing/reactOwnerStacks";
import "../../index.css";
// oxlint-disable-next-line t3code/require-disposable-render -- Reuses a mounted root shell across rehearsal journeys and disposes it when the file finishes.
import { afterAll, afterEach, describe, expect, it } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  JonesInstallPlanResult,
  JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import { isSettledOperationReceipt } from "@t3tools/client-runtime/jones/install-plan";
import { JonesOperationNotSentError } from "@t3tools/client-runtime/jones/updates";
import { render, type Screen } from "../../../test/render";
import { InstallStatusPanel } from "./InstallStatusPanel";
import { startInstallPlanController } from "./InstallPlanController";
import { createInstallStatusStore, type InstallStatusDevice } from "./panelUi";
import { chooseRecoveryPolicy, RecoveryReview } from "./recoveryReview";
import type { InstallPlanServices } from "./services";
import type {
  RehearsalEffect,
  RehearsalFollowerEvidence,
  RehearsalFollowerView,
  RehearsalLabel,
  RehearsalLaptopView,
  RehearsalOp,
  RehearsalStart,
} from "./fleetRehearsalCommand";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts: drives the L1 fleet in the test runner's Node process. */
    installRehearsal: (operation: RehearsalOp) => Promise<unknown>;
  }
}

const fleetCall = <A,>(operation: RehearsalOp) =>
  commands.installRehearsal(operation) as Promise<A>;

let noMotionStyle: HTMLStyleElement | null = null;
function ensureNoMotionStyle() {
  if (noMotionStyle) return;
  noMotionStyle = document.createElement("style");
  noMotionStyle.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.append(noMotionStyle);
}

let sharedScreen: Screen | null = null;
let sharedGeneration = 0;

async function disposeSharedScreen() {
  const current = sharedScreen;
  sharedScreen = null;
  if (!current) return;
  await current[Symbol.asyncDispose]();
}

// oxlint-disable-next-line t3code/require-disposable-render -- Invalidates the reused root if a test fails mid-way so state cannot leak.
afterEach(async (ctx) => {
  if (ctx.task.result?.state === "fail") {
    await disposeSharedScreen();
  }
});

// oxlint-disable-next-line t3code/require-disposable-render -- Tears down the shared root and style tag when the file finishes.
afterAll(async () => {
  try {
    await disposeSharedScreen();
  } finally {
    noMotionStyle?.remove();
    noMotionStyle = null;
  }
});

function desktopState(start: RehearsalStart, laptop: RehearsalLaptopView): DesktopUpdateState {
  const onTarget = laptop.runningSource === start.target.sourceSha;
  // A Laptop on a newer build than the fleet target has nothing newer to offer.
  const ahead = laptop.runningSource === start.newer.sourceSha;
  const tree =
    [start.old, start.target, start.newer].find((s) => s.sourceSha === laptop.runningSource)
      ?.sourceTree ?? start.old.sourceTree;
  return {
    enabled: true,
    status: onTarget || ahead ? "up-to-date" : laptop.staged ? "downloaded" : "available",
    channel: "latest",
    currentVersion: laptop.runningVersion,
    availableVersion: ahead ? null : start.target.version,
    downloadedVersion: laptop.staged ? start.target.version : null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    jones: {
      source: "jones-actions",
      channel: "jones-main",
      phase: ahead ? "no-new" : onTarget ? "committed" : laptop.staged ? "staged" : "available",
      currentVersion: laptop.runningVersion,
      environmentId: start.laptopEnvironmentId,
      capability: { check: true, download: true, install: true, operations: 1 },
      installedSource: { repository: start.repository, sha: laptop.runningSource, tree },
      ...(laptop.staged ? { stagedHandle: start.stagedHandle } : {}),
      ...(ahead
        ? {}
        : {
            provenance: {
              repository: "Jones-Systems/Jones-Code",
              sourceSha: start.target.sourceSha,
              sourceTree: start.target.sourceTree,
              version: start.target.version,
              workflow: "rehearsal",
              runId: 101,
              runAttempt: 2,
              artifactId: 301,
              artifactDigest: "d".repeat(64),
              platform: "darwin",
              architecture: "arm64",
            },
          }),
    },
  };
}

/**
 * The production panel and plan controller over services that forward every Laptop request to
 * the real coordinator and every follower request to that follower's real HTTP routes.
 */
async function rehearse(labels: ReadonlyArray<RehearsalLabel>, history?: "vps-directive-unknown") {
  const start = await fleetCall<RehearsalStart>({
    op: "start",
    labels,
    ...(history === undefined ? {} : { history }),
  });
  let laptop = start.laptop;
  const planListeners = new Set<(state: JonesInstallPlanState) => void>();
  const updateListeners = new Set<(state: DesktopUpdateState) => void>();
  const confirmations: string[] = [];
  /** Every request the panel sent, with its failure, for a failing journey's report. */
  const sent: string[] = [];
  const traced = async <A,>(what: string, work: () => Promise<A>) => {
    try {
      const result = await work();
      const refused = (result as { refused?: { code: string } } | null)?.refused?.code;
      const phase = (result as { phase?: string } | null)?.phase;
      sent.push(`${what}${refused ? ` refused:${refused}` : ""}${phase ? ` ${phase}` : ""}`);
      return result;
    } catch (error) {
      sent.push(`${what} threw: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  };
  const store = createInstallStatusStore();
  const toDevice = (view: RehearsalFollowerView): InstallStatusDevice => ({
    environmentId: view.environmentId,
    label: view.label,
    observation: { state: view.state, freshness: "fresh", heardAt: view.heardAt },
    fleetStatus: view.fleetStatus,
    canOperate: true,
  });
  let devices = start.followers.map(toDevice);
  const publishPlan = (state: JonesInstallPlanState) => {
    for (const listener of planListeners) listener(state);
  };
  const refreshLaptop = async (next?: RehearsalLaptopView) => {
    laptop = next ?? (await fleetCall<RehearsalLaptopView>({ op: "laptop" }));
    const state = desktopState(start, laptop);
    for (const listener of updateListeners) listener(state);
  };
  const services: InstallPlanServices = {
    bridge: {
      installPlan: async (request) => {
        const result = await traced(`desktop ${request.type}`, () =>
          fleetCall<JonesInstallPlanResult>({ op: "desktop", request }),
        );
        // The desktop broadcasts each accepted state to every window, as its IPC does.
        publishPlan(result.state);
        if (request.type === "laptop" || request.type === "start") await refreshLaptop();
        return result;
      },
      onInstallPlan: (listener) => {
        planListeners.add(listener);
        return () => planListeners.delete(listener);
      },
      getUpdateState: async () => desktopState(start, laptop),
      onUpdateState: (listener) => {
        updateListeners.add(listener);
        return () => updateListeners.delete(listener);
      },
    },
    devices: () => devices,
    observe: async (environmentId) => {
      const view = await fleetCall<RehearsalFollowerView>({ op: "observe", environmentId });
      const device = toDevice(view);
      devices = devices.map((d) => (d.environmentId === environmentId ? device : d));
      return device;
    },
    readStatus: async (environmentId) =>
      (await fleetCall<RehearsalFollowerView>({ op: "observe", environmentId })).state,
    legacy: async () => {
      throw new Error("Rehearsal followers take operations only.");
    },
    operation: async (environmentId, command) => {
      if (
        (command.action === "operationStart" ||
          command.action === "operationFence" ||
          command.action === "operationRead") &&
        command.beforeSend !== undefined &&
        !(await command.beforeSend())
      )
        throw new JonesOperationNotSentError({});
      if (
        command.action !== "operationStart" &&
        command.action !== "operationFence" &&
        command.action !== "operationRead" &&
        command.action !== "recoveryPreflight"
      )
        throw new Error(`The rehearsal does not send ${command.action}.`);
      const action = command.action;
      return traced(`${environmentId} ${action}`, () =>
        fleetCall({ op: "operation", environmentId, action, input: command.input }),
      );
    },
    stop: async () => {
      throw new Error("The rehearsal journeys do not stop operations.");
    },
    host: async (environmentId, request) => {
      if ("beforeSend" in request && request.beforeSend !== undefined)
        if (!(await request.beforeSend())) throw new JonesOperationNotSentError({});
      const call = {
        op: "host",
        environmentId,
        action: request.action,
        ...("input" in request ? { input: request.input } : {}),
        ...("operationId" in request && request.operationId !== undefined
          ? { operationId: request.operationId }
          : {}),
      } as const;
      return request.action === "status"
        ? fleetCall(call)
        : traced(`${environmentId} ${request.action}`, () => fleetCall(call));
    },
    confirm: async (message) => {
      confirmations.push(message);
      return true;
    },
    chooseRecovery: chooseRecoveryPolicy,
    now: Date.now,
  };
  ensureNoMotionStyle();
  const controller = startInstallPlanController(services, store);
  store.open();
  const key = ++sharedGeneration;
  const content = (
    <div
      key={key}
      className="flex h-[720px] w-96 flex-col bg-sidebar text-sidebar-foreground"
      data-shell
    >
      <footer className="flex shrink-0 flex-col gap-2 p-2">
        <InstallStatusPanel store={store} />
      </footer>
      <RecoveryReview />
    </div>
  );
  let screen: Screen;
  try {
    if (!sharedScreen) {
      sharedScreen = await render(content, { router: false });
    } else {
      await sharedScreen.rerender(content);
    }
    screen = sharedScreen;
    await expect.poll(() => store.get().native, { interval: 5 }).not.toBeNull();
  } catch (cause) {
    // A window that never opened must not leave the fleet's follower servers running.
    controller.close();
    await fleetCall({ op: "close" });
    throw cause;
  }
  return {
    start,
    store,
    screen,
    confirmations,
    sent,
    controller,
    /** Applies an out-of-band effect on the fleet and delivers what the desktop would publish. */
    effect: async (effect: RehearsalEffect) => {
      const result = await fleetCall<{
        state: JonesInstallPlanState;
        laptop: RehearsalLaptopView;
      }>({ op: "effect", effect });
      publishPlan(result.state);
      await refreshLaptop(result.laptop);
      controller.wake();
    },
    evidence: (label: RehearsalLabel) =>
      fleetCall<RehearsalFollowerEvidence>({ op: "evidence", label }),
    /** Wakes the plan runner, as a status push would, until the condition holds. */
    until: async (what: string, condition: () => boolean, timeout = 10_000) => {
      await expect
        .poll(
          () => {
            if (!condition()) controller.wake();
            return condition();
          },
          { timeout, interval: 5, message: what },
        )
        .toBe(true);
    },
    async [Symbol.asyncDispose]() {
      controller.close();
      if (sharedScreen === screen) {
        await sharedScreen.rerender(null);
      } else {
        await screen[Symbol.asyncDispose]();
      }
      await fleetCall({ op: "close" });
    },
  };
}

const text = (screen: Screen) => (screen.container as HTMLElement).innerText;
type World = Awaited<ReturnType<typeof rehearse>>;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const rowStatus = (world: World, label: string) =>
  world.screen.container
    .querySelector(`[data-device-card="${label}"] [data-row-status]`)
    ?.textContent?.trim();
const rowText = (world: World, label: string) =>
  world.screen.container
    .querySelector(`[data-device-card="${label}"] [data-row-text]`)
    ?.textContent?.trim();
const buttonNames = (world: World) =>
  [...world.screen.container.querySelectorAll("button")]
    .map((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim())
    .join(" | ");
const click = (world: World, name: string) =>
  world.screen.getByRole("button", { name, exact: true }).click();
const plan = (world: World) => world.store.get().native?.current ?? null;
const device = (world: World, label: string) => plan(world)?.devices.find((d) => d.label === label);
const receiptOf = (world: World, label: string, step: string) =>
  device(world, label)
    ?.operations.filter((o) => o.step === step)
    .at(-1)?.receipt;
const phaseOf = (world: World, label: string, step: string) => receiptOf(world, label, step)?.phase;

const aheadFollowerSettled = (world: World) =>
  world.until("Test expires the stale hold and refuses the download", () => {
    const test = world.store.get().devices.find((d) => d.label === "Test");
    const follower = test?.fleetStatus?.follower;
    const receipt = receiptOf(world, "Test", "download");
    const target = world.start.target.sourceSha.slice(0, 7);
    return (
      test?.observation.state?.installedSource?.sha === world.start.newer.sourceSha &&
      follower?.state === "waiting-for-leader" &&
      follower.planDirective === undefined &&
      follower.reason ===
        `The Laptop's update plan for ${target} is older than the build running here, so its hold expired.` &&
      receipt?.phase === "refused" &&
      receipt.code === "admission-route-changed"
    );
  });

/** Fails with what the reader saw: the panel text, its buttons and the plan's step ledger. */
async function journey(world: World, work: () => Promise<void>) {
  try {
    await work();
  } catch (error) {
    const ledger = (plan(world)?.devices ?? []).map(
      (d) =>
        `${d.label}: ${d.operations.map((o) => `${o.step}:${o.receipt?.phase ?? o.directive?.kind ?? "pending"}`).join(",")}`,
    );
    throw new Error(
      [
        String(error instanceof Error ? error.message : error),
        "--- panel ---",
        text(world.screen),
        "--- buttons ---",
        buttonNames(world),
        "--- ledger ---",
        ...ledger,
        `error: ${world.store.get().error}`,
        "--- sent ---",
        ...world.sent.filter((line) => line !== "desktop read").slice(-25),
      ].join("\n"),
      { cause: error },
    );
  }
}

/**
 * Confirms in the panel. The box opens only after several fleet requests in a row, which can
 * outlast the default one-second poll on a busy runner. A refused action fails with its message.
 */
async function confirmInline(world: World) {
  await expect
    .poll(
      () =>
        world.screen.container.querySelector("[data-inline-confirm]") !== null
          ? "open"
          : (world.store.get().error ?? "waiting"),
      { timeout: 10_000, interval: 5, message: "the confirmation opens" },
    )
    .toBe("open");
  await click(world, "Confirm");
}

/** Selects followers, downloads and installs on the Laptop, and waits for the verified gate. */
async function rollOutLaptop(world: World, labels: ReadonlyArray<string>) {
  await click(world, "Edit");
  for (const label of labels)
    await world.screen.getByRole("checkbox", { name: `Include ${label}` }).click();
  await click(world, "Done");
  await click(world, "Download on Laptop");
  await world.until(
    "the Laptop download is staged",
    () => rowStatus(world, "Laptop") === "Downloaded",
  );
  await click(world, "Install on Laptop");
  await confirmInline(world);
  await world.until(
    "the verified Laptop opens the rollout gate",
    () => plan(world)?.laptop.gate !== undefined && rowStatus(world, "Laptop") === "Updated",
  );
}

const followersStaged = (world: World, labels: ReadonlyArray<string>) =>
  world.until(`${labels.join(", ")} download the target`, () =>
    labels.every(
      (label) =>
        phaseOf(world, label, "download") === "completed" &&
        rowStatus(world, label) === "Downloaded",
    ),
  );

async function installFollower(world: World, label: string, recovery?: "Clone") {
  await click(world, `${label} update details`);
  await click(world, `Install on ${label}`);
  await confirmInline(world);
  // A follower that reports its recovery policy asks the reader to choose one.
  if (recovery !== undefined)
    await world.screen.getByRole("button", { name: recovery, exact: true }).click();
  await world.until(`${label} installs the target`, () => {
    const receipt = receiptOf(world, label, "install");
    return receipt !== undefined && isSettledOperationReceipt(receipt);
  });
  await click(world, "Back to all devices");
}

describe("Install status rehearsal over the L1 fleet", () => {
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- One end-to-end budget for the Laptop and both followers through closeout, with each milestone bounded separately.
  it("rolls out the fleet from button clicks in plain English (#1376)", async () => {
    await using world = await rehearse(["VPS", "Mini"]);
    await journey(world, async () => {
      expect(rowStatus(world, "Laptop")).toBe("Lagging behind");
      await rollOutLaptop(world, ["VPS", "Mini"]);
      expect(rowText(world, "Laptop")).toBe("Verified on this build");
      expect(world.confirmations).toHaveLength(0);
      await followersStaged(world, ["VPS", "Mini"]);
      expect(rowText(world, "Mini")).toBe("Install when ready");
      await installFollower(world, "Mini");
      await installFollower(world, "VPS", "Clone");
      await world.until("both followers report the target", () =>
        ["Mini", "VPS"].every((label) => rowStatus(world, label) === "Updated"),
      );
      for (const label of ["Mini", "VPS"] as const)
        expect(await world.evidence(label)).toMatchObject({
          installed: world.start.target.sourceSha,
          installCount: 1,
        });
      expect(text(world.screen)).toContain("Update plan finished");
      expect(text(world.screen)).not.toMatch(UUID);
      await click(world, "Done with update plan");
      await world.until("Done closes the finished plan", () => plan(world) === null);
      expect(
        world.store
          .get()
          .native?.last?.devices.map((d) => d.label)
          .sort(),
      ).toEqual(["Mini", "VPS"]);
    });
  }, 30_000);

  it("skips a held VPS visibly while the Laptop download and Mini proceed (#1353)", async () => {
    await using world = await rehearse(["VPS", "Mini"], "vps-directive-unknown");
    await journey(world, async () => {
      await world.until(
        "the earlier plan's VPS hold is shown",
        () => rowStatus(world, "VPS") === "Needs review",
      );
      expect(rowText(world, "VPS")).toBe(
        "Review an older update in Recovery history before joining",
      );
      expect(
        world.store.get().native?.recoveryHistory?.[0]?.pendingDevices.map((d) => d.label),
      ).toEqual(["VPS"]);
      await click(world, "Edit");
      expect(
        world.screen
          .getByRole("checkbox", { name: "Include VPS" })
          .element()
          .getAttribute("aria-disabled"),
      ).toBe("true");
      expect(text(world.screen)).toContain("Review this device in Recovery history first.");
      await click(world, "Cancel");
      await rollOutLaptop(world, ["Mini"]);
      expect(plan(world)?.devices.map((d) => d.label)).toEqual(["Mini"]);
      await followersStaged(world, ["Mini"]);
      expect(rowStatus(world, "VPS")).toBe("Needs review");
      expect(await world.evidence("VPS")).toMatchObject({
        installCount: 0,
        installed: world.start.old.sourceSha,
      });
      expect(
        world.store.get().native?.recoveryHistory?.[0]?.pendingDevices.map((d) => d.label),
      ).toEqual(["VPS"]);
      expect(world.store.get().error).toBeNull();
      expect(text(world.screen)).not.toMatch(UUID);
    });
  });

  it("releases a refused follower prepare and retries cleanly (#1273)", async () => {
    await using world = await rehearse(["VPS"]);
    await journey(world, async () => {
      // The next Actions check serves another digest for the same artifact ID; the follower's
      // production provenance gate refuses to adopt the prepared stage.
      await world.effect({ kind: "swap-next-digest", label: "VPS" });
      await rollOutLaptop(world, ["VPS"]);
      await world.until(
        "the plan records the failed prepare and the row shows the failed step",
        () =>
          phaseOf(world, "VPS", "download") === "failed" &&
          rowText(world, "VPS") === "Download failed at step 1 of 2",
      );
      expect(rowStatus(world, "VPS")).toBe("Didn't update");
      expect(rowText(world, "VPS")).toBe("Download failed at step 1 of 2");
      await click(world, "VPS update details");
      expect(text(world.screen)).toContain(
        "The selected source was not staged. Nothing was installed.",
      );
      await click(world, "Retry download");
      await world.until(
        "the retried download stages",
        () => phaseOf(world, "VPS", "download") === "completed",
      );
      expect(
        device(world, "VPS")
          ?.operations.filter((o) => o.step === "download")
          .map((o) => o.receipt?.phase),
      ).toEqual(["failed", "completed"]);
      await click(world, "Back to all devices");
      await world.until(
        "the row shows the retried download",
        () => rowStatus(world, "VPS") === "Downloaded",
      );
      expect(text(world.screen)).not.toContain("Didn't update");
      await installFollower(world, "VPS", "Clone");
      await world.until("VPS reports the target", () => rowStatus(world, "VPS") === "Updated");
      expect(await world.evidence("VPS")).toMatchObject({
        installed: world.start.target.sourceSha,
        installCount: 1,
      });
      expect(world.store.get().error).toBeNull();
    });
  });

  it("refreshes to the verified manual install with no stale error (#1383, #1376)", async () => {
    await using world = await rehearse(["VPS"]);
    await journey(world, async () => {
      await rollOutLaptop(world, ["VPS"]);
      await followersStaged(world, ["VPS"]);
      const superseded = plan(world)!.planId;
      // A newer build is installed on the Laptop by hand; the headless closeout archives the
      // stale plan in plan.json under the journal lock, and the desktop reloads it.
      await world.effect({ kind: "manual-install-closeout" });
      await world.until("the panel shows the closed plan", () =>
        text(world.screen).includes("Closed after manual install"),
      );
      const native = world.store.get().native!;
      expect(native.current).toBeNull();
      expect(native.last?.planId).toBe(superseded);
      expect(native.last?.manualClosure?.laptop.sourceSha).toBe(world.start.newer.sourceSha);
      expect(native.laptop.activeSource).toBe(world.start.newer.sourceSha);
      const shown = text(world.screen);
      expect(shown).toContain(
        `Laptop: ${world.start.newer.version} (${world.start.newer.sourceSha.slice(0, 7)})`,
      );
      expect(shown).toContain("Scheduling for this plan is closed");
      expect(rowStatus(world, "VPS")).toBe("Downloaded");
      expect(rowText(world, "VPS")).toBe("Staged files kept");
      for (const stale of ["Didn't update", "Install failed", "Blocked", "Status unknown"])
        expect(shown).not.toContain(stale);
      expect(world.store.get().error).toBeNull();
      expect(world.store.get().nativeRefusal).toBeNull();
      expect(shown).not.toMatch(UUID);
      expect(await world.evidence("VPS")).toMatchObject({ installCount: 0 });
    });
  });

  it("installs a legacy follower without a policy and keeps an ahead follower waiting (#1383)", async () => {
    await using world = await rehearse(["Mini", "Test"]);
    await journey(world, async () => {
      await world.effect({ kind: "arm-follower-runs-newer", label: "Test" });
      await rollOutLaptop(world, ["Mini", "Test"]);
      await world.until("both directives apply", () =>
        ["Mini", "Test"].every((label) =>
          device(world, label)?.operations.some((o) => o.directive?.kind === "applied"),
        ),
      );
      await aheadFollowerSettled(world);
      await followersStaged(world, ["Mini"]);
      // Mini keeps the October 22 launcher: no recovery choice is offered or sent, and its
      // native clone-or-copy default applies.
      await installFollower(world, "Mini");
      expect(world.screen.container.ownerDocument.body.textContent).not.toContain(
        "Not enough space for a full backup copy",
      );
      await world.until("Mini reports the target", () => rowStatus(world, "Mini") === "Updated");
      const install = device(world, "Mini")?.operations.find((o) => o.step === "install");
      expect(install?.receipt?.phase).toBe("completed");
      expect(install?.review?.recovery).toBeUndefined();
      expect(await world.evidence("Mini")).toMatchObject({
        installed: world.start.target.sourceSha,
        installCount: 1,
      });
      // The ahead host waits; it is not blocked, and nothing is installed over its newer build.
      const test = world.store.get().devices.find((d) => d.label === "Test")!;
      expect(test.fleetStatus?.follower?.reason).toContain("older than the build running here");
      expect(test.observation.state?.phase).not.toBe("blocked");
      expect(test.observation.state?.installedSource?.sha).toBe(world.start.newer.sourceSha);
      expect(rowStatus(world, "Test")).not.toBe("Blocked");
      expect(await world.evidence("Test")).toMatchObject({
        installed: world.start.newer.sourceSha,
        installCount: 0,
      });
      expect(world.store.get().error).toBeNull();
      expect(text(world.screen)).not.toMatch(UUID);
    });
  });

  // The host refuses the plan's older download with `admission-route-changed`. That is correct
  // waiting, not a failure to retry.
  it("renders an ahead follower in a plan as waiting, not as a failed download", async () => {
    await using world = await rehearse(["Test"]);
    await world.effect({ kind: "arm-follower-runs-newer", label: "Test" });
    await rollOutLaptop(world, ["Test"]);
    await world.until(
      "the directive applies",
      () => device(world, "Test")?.operations.some((o) => o.directive?.kind === "applied") === true,
    );
    await aheadFollowerSettled(world);
    expect(rowStatus(world, "Test")).toBe("Waiting");
    expect(rowText(world, "Test")).toBe("Already on a newer build than this plan");
    expect(buttonNames(world)).not.toContain("Retry download");
  });
});
