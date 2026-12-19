import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { collectProviderUpdateCandidates } from "@t3tools/client-runtime/jones/provider-updates";
import {
  getProviderUpdateRunOutcome,
  type ProviderUpdateRun,
} from "~/components/ProviderUpdateLaunchNotification.logic";
import { jonesMachineProviderFailure, jonesProviderRunOutcomes } from "./providerRunOutcomes";
import {
  createProviderUpdateController,
  PROVIDER_UPDATE_CLIENT_TIMEOUT_MS,
  providerUpdatePresentationAttempt,
  type ProviderUpdateMachine,
} from "./providerUpdateController";
import { buildProviderUpdateSidebarPillSnapshot } from "./providerUpdatePillView";
import type { ProviderUpdateGroups, ProviderUpdateIssue } from "./providerUpdateObservation";

const environmentId = EnvironmentId.make("provider-controller");
function provider(
  id = "personal",
  status?: "succeeded" | "unchanged" | "failed" | "running",
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: status === "succeeded" ? "2.0.0" : "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-26T01:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      updateCommand: "npm install -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-10-26T01:00:00.000Z",
      message: "Update available.",
    },
    ...(status
      ? {
          updateState: {
            status,
            startedAt: "2026-10-26T01:00:00.000Z",
            finishedAt: status === "running" ? null : "2026-10-26T01:01:00.000Z",
            message: status === "unchanged" ? "Installed version could not be verified." : status,
            output: null,
          },
        }
      : {}),
  };
}
const machine = (providers = [provider()]): ProviderUpdateMachine => ({
  environmentId,
  label: "WSL",
  candidates: collectProviderUpdateCandidates(providers),
});
const success = (providers = [provider("personal", "succeeded")]) =>
  AsyncResult.success({ providers });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
afterEach(() => vi.useRealTimers());

describe("provider update controller", () => {
  it("keeps captured active targets and only supersedes terminal feedback for a new semantic basis", async () => {
    let providers = [provider()];
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers }),
    });
    const remaining = deferred<ReturnType<typeof success>>();
    const pending = controller.start(machine(providers), () => remaining.promise);
    const active = controller.getSnapshot().get(environmentId)!;
    providers = [provider("work")];
    expect(providerUpdatePresentationAttempt(active, machine(providers).candidates)).toBe(active);
    remaining.resolve(success());
    await pending;
    const terminal = controller.getSnapshot().get(environmentId)!;
    expect(providerUpdatePresentationAttempt(terminal, [])).toBe(terminal);
    expect(
      providerUpdatePresentationAttempt(
        terminal,
        machine([{ ...provider(), checkedAt: "2026-10-26T02:00:00.000Z" }]).candidates,
      ),
    ).toBe(terminal);
    expect(
      providerUpdatePresentationAttempt(terminal, machine(providers).candidates),
    ).toBeUndefined();
    const newer = {
      ...provider(),
      versionAdvisory: { ...provider().versionAdvisory!, latestVersion: "3.0.0" },
    };
    expect(
      providerUpdatePresentationAttempt(terminal, machine([newer]).candidates),
    ).toBeUndefined();
    const dispatch = vi.fn(async () => success([provider("work", "succeeded")]));
    await controller.start(machine(providers), dispatch);
    expect(dispatch).toHaveBeenCalledWith({
      environmentId,
      input: { provider: "codex", instanceId: "work" },
    });
    expect(controller.getSnapshot().get(environmentId)?.generation).toBe(2);
  });

  it.each(["connection", "permission", "eligibility", "running"])(
    "rechecks %s after offering, including the primary environment",
    async (lost) => {
      let current = { connected: true, permitted: true, providers: [provider()] };
      const controller = createProviderUpdateController({ readCurrent: () => current });
      const offered = machine();
      current = {
        connected: lost !== "connection",
        permitted: lost !== "permission",
        providers:
          lost === "eligibility"
            ? [{ ...provider(), enabled: false }]
            : lost === "running"
              ? [provider("personal", "running")]
              : [provider()],
      };
      const update = vi.fn(async () => success());
      const runs = await controller.start(offered, update);
      expect(update).not.toHaveBeenCalled();
      expect(runs).toHaveLength(1);
      expect(getProviderUpdateRunOutcome(runs[0]!)).toMatchObject({ status: "failed" });
      expect(controller.getSnapshot().get(environmentId)?.phase).toBe("failed");
    },
  );

  it("selects the freshest duplicate before eligibility without suppressing an eligible sibling", async () => {
    const old = provider();
    const newest = { ...old, checkedAt: "2026-10-26T01:02:00.000Z", enabled: false };
    const sibling = provider("work");
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: [newest, sibling, old] }),
    });
    const update = vi.fn(async (_input: { input: { instanceId: string } }) =>
      success([provider("work", "succeeded")]),
    );
    const runs = await controller.start(machine([old, sibling]), update);
    expect(update.mock.calls.map(([input]) => input.input.instanceId)).toEqual(["work"]);
    expect(runs.map((run) => getProviderUpdateRunOutcome(run).status)).toEqual([
      "failed",
      "updated",
    ]);
    expect(controller.getSnapshot().get(environmentId)?.phase).toBe("failed");
  });

  it("coalesces duplicate clicks and reports partial progress without declaring success", async () => {
    const providers = [provider(), provider("work")];
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers }),
    });
    const remaining = deferred<ReturnType<typeof success>>();
    const update = vi.fn(async ({ input }: { input: { instanceId: string } }) =>
      input.instanceId === "work" ? remaining.promise : success(),
    );
    const first = controller.start(machine(providers), update);
    expect(controller.start(machine(providers), update)).toBe(first);
    await flush();
    expect(update).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      phase: "running",
      runs: [expect.objectContaining({ instanceId: "personal" })],
    });
    remaining.resolve(success([provider("work", "succeeded")]));
    const runs = await first;
    expect(runs).toHaveLength(2);
    expect(controller.getSnapshot().get(environmentId)?.phase).toBe("succeeded");
  });

  it.each(["missing", "running"])("never treats a %s result as success", async (kind) => {
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: [provider()] }),
    });
    const runs = await controller.start(machine(), async () =>
      success(kind === "missing" ? [] : [provider("personal", "running")]),
    );
    expect(getProviderUpdateRunOutcome(runs[0]!)).toMatchObject({ status: "failed" });
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      phase: "failed",
      message: expect.stringContaining(
        kind === "missing" ? "Provider update did not finish." : "running",
      ),
    });
  });

  it("retains an unverified warning and every mixed failure", async () => {
    const providers = [provider(), provider("work")];
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers }),
    });
    const runs = await controller.start(machine(providers), async ({ input }) =>
      success([provider(input.instanceId, input.instanceId === "work" ? "failed" : "unchanged")]),
    );
    expect(runs.map((run) => getProviderUpdateRunOutcome(run).status)).toEqual([
      "unchanged",
      "failed",
    ]);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("Installed version could not be verified."),
    });
    const retried = await controller.start(machine(), async () =>
      success([provider("personal", "unchanged")]),
    );
    expect(retried).toHaveLength(1);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      phase: "unchanged",
      message: expect.stringContaining("could not be verified"),
    });
  });

  it("exposes interruption and permits a per-environment retry", async () => {
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: [provider()] }),
    });
    await controller.start(machine(), async () => AsyncResult.failure(Cause.interrupt()));
    expect(controller.getSnapshot().get(environmentId)?.phase).toBe("interrupted");
    await controller.start(machine(), async () => success());
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      generation: 2,
      phase: "succeeded",
    });
  });

  it("bounds pending recovery and ignores a stale completion after retry", async () => {
    vi.useFakeTimers();
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: [provider()] }),
      timeoutMs: 100,
    });
    const stale = deferred<ReturnType<typeof success>>();
    const first = controller.start(machine(), () => stale.promise);
    await vi.advanceTimersByTimeAsync(100);
    const timedOut = await first;
    expect(timedOut).toHaveLength(1);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("may still be running"),
    });
    await controller.start(machine(), async () => success());
    stale.resolve(success([provider("personal", "failed")]));
    await flush();
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      generation: 2,
      phase: "succeeded",
    });
  });

  it("accepts a result that arrives after six minutes and bounds the wait above the server's 30 minutes", async () => {
    vi.useFakeTimers();
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: [provider()] }),
    });
    const slow = deferred<ReturnType<typeof success>>();
    const started = controller.start(machine(), () => slow.promise);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({ phase: "running" });
    // A second click joins the running attempt instead of starting another.
    expect(controller.start(machine(), async () => success())).toBe(started);
    slow.resolve(success());
    expect(await started).toHaveLength(1);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      generation: 1,
      phase: "succeeded",
    });

    const never = deferred<ReturnType<typeof success>>();
    const stuck = controller.start(machine(), () => never.promise);
    await vi.advanceTimersByTimeAsync(PROVIDER_UPDATE_CLIENT_TIMEOUT_MS - 1);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({ phase: "running" });
    await vi.advanceTimersByTimeAsync(1);
    await stuck;
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      generation: 2,
      phase: "failed",
      message: expect.stringContaining("may still be running"),
    });
    expect(PROVIDER_UPDATE_CLIENT_TIMEOUT_MS).toBeGreaterThan(30 * 60_000);
  });

  it("turns read and dispatch exceptions into target failures", async () => {
    const read = vi.fn(() => {
      throw new Error("Snapshot unavailable");
    });
    const controller = createProviderUpdateController({ readCurrent: read });
    const runs = await controller.start(machine(), async () => success());
    expect(getProviderUpdateRunOutcome(runs[0]!)).toMatchObject({
      status: "failed",
      line: expect.stringContaining("Snapshot unavailable"),
    });
    const healthy = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: [provider()] }),
    });
    const rejected = await healthy.start(machine(), async () => {
      throw new Error("Connection lost");
    });
    expect(getProviderUpdateRunOutcome(rejected[0]!)).toMatchObject({
      status: "failed",
      line: expect.stringContaining("Connection lost"),
    });
  });

  it("serializes same-driver updates and reuses mirrored server results for shared installations", async () => {
    const ids = ["codex", "codex_jace_codex", "codex_malcolm_codex", "codex_steven_codex"];
    let currentProviders = ids.map((id) => provider(id));
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers: currentProviders }),
    });
    let inFlight = false;
    const update = vi.fn(
      async ({
        input,
      }: {
        input: { instanceId: string };
      }): Promise<ProviderUpdateRun["result"]> => {
        if (inFlight) {
          return AsyncResult.failure(
            Cause.die(
              new Error(
                `Provider update failed for ${input.instanceId}: An update is already running for this provider.`,
              ),
            ),
          );
        }
        inFlight = true;
        await Promise.resolve();
        inFlight = false;
        const updated = ids.map((id) => ({
          ...provider(id, "succeeded"),
          versionAdvisory: {
            ...provider(id).versionAdvisory!,
            status: "current" as const,
            currentVersion: "2.0.0",
          },
        }));
        // Simulate server push updating client state to current before the RPC promise settles.
        currentProviders = updated;
        return AsyncResult.success({ providers: updated });
      },
    );

    const runs = await controller.start(machine(currentProviders), update);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      environmentId,
      input: { provider: "codex", instanceId: "codex" },
    });
    expect(runs.map((run) => [run.instanceId, getProviderUpdateRunOutcome(run).status])).toEqual([
      ["codex", "updated"],
      ["codex_jace_codex", "updated"],
      ["codex_malcolm_codex", "updated"],
      ["codex_steven_codex", "updated"],
    ]);
    expect(controller.getSnapshot().get(environmentId)).toMatchObject({
      phase: "succeeded",
      message: "Providers updated. New sessions will use the updated providers.",
    });
  });

  it("still updates distinct installations of the same driver sequentially while running other drivers concurrently", async () => {
    const npmCodex = provider("codex_npm");
    const bunCodex: ServerProvider = {
      ...provider("codex_bun"),
      versionAdvisory: {
        ...provider("codex_bun").versionAdvisory!,
        updateCommand: "bun add -g @openai/codex@latest",
      },
    };
    const claude: ServerProvider = {
      ...provider("claude"),
      driver: ProviderDriverKind.make("claude"),
      versionAdvisory: {
        ...provider("claude").versionAdvisory!,
        updateCommand: "claude update",
      },
    };
    const providers = [npmCodex, bunCodex, claude];
    const controller = createProviderUpdateController({
      readCurrent: () => ({ connected: true, permitted: true, providers }),
    });
    const npmDeferred = deferred<ReturnType<typeof success>>();
    const claudeDeferred = deferred<ReturnType<typeof success>>();
    const dispatched: string[] = [];
    const update = vi.fn(
      async ({
        input,
      }: {
        input: { instanceId: string };
      }): Promise<ProviderUpdateRun["result"]> => {
        dispatched.push(input.instanceId);
        if (input.instanceId === "codex_npm") return npmDeferred.promise;
        if (input.instanceId === "claude") return claudeDeferred.promise;
        return success([provider("codex_bun", "succeeded")]);
      },
    );

    const pending = controller.start(machine(providers), update);
    await flush();
    // Different drivers start concurrently; same-driver sibling waits for the first to finish.
    expect(dispatched).toEqual(["codex_npm", "claude"]);

    npmDeferred.resolve(success([provider("codex_npm", "succeeded"), bunCodex]));
    await flush();
    expect(dispatched).toEqual(["codex_npm", "claude", "codex_bun"]);

    claudeDeferred.resolve(
      success([{ ...provider("claude", "succeeded"), driver: ProviderDriverKind.make("claude") }]),
    );
    const runs = await pending;
    expect(runs.map((run) => [run.instanceId, getProviderUpdateRunOutcome(run).status])).toEqual([
      ["codex_npm", "updated"],
      ["codex_bun", "updated"],
      ["claude", "updated"],
    ]);
    expect(controller.getSnapshot().get(environmentId)?.phase).toBe("succeeded");
  });
});

describe("buildProviderUpdateSidebarPillSnapshot", () => {
  const mini = EnvironmentId.make("env-mini");
  const laptop = EnvironmentId.make("env-laptop");

  function makePillProvider(
    driver: "claudeAgent" | "codex",
    instanceId: string,
    overrides: Partial<ServerProvider> = {},
  ): ServerProvider {
    return {
      ...provider(instanceId),
      driver: ProviderDriverKind.make(driver),
      version: "2.1.346",
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "2.1.346",
        latestVersion: "2.1.347",
        updateCommand: "claude update",
        canUpdate: true,
        checkedAt: "2026-12-14T20:00:00.000Z",
        message: "Update available.",
      },
      ...overrides,
    };
  }

  function makeGroup(
    envId: EnvironmentId,
    label: string,
    providers: ServerProvider[],
  ): ProviderUpdateGroups[number] {
    const candidates = collectProviderUpdateCandidates(providers);
    return {
      environmentId: envId,
      label,
      isPrimary: envId === laptop,
      isSettling: false,
      candidates,
      allCandidates: candidates,
      availableCandidates: candidates,
      providers,
      attempt: undefined,
      canManage: true,
      connected: true,
    };
  }

  it("formats loading, green success, attention, and available sidebar pill snapshots", () => {
    const running = makePillProvider("claudeAgent", "claudeAgent", {
      updateState: {
        updateId: "u1",
        status: "running",
        startedAt: "2026-12-14T20:00:00.000Z",
        finishedAt: null,
        message: "Running claude update",
        output: null,
      },
    });
    const loadingPill = buildProviderUpdateSidebarPillSnapshot({
      phase: "installing",
      key: "installing:1",
      activeCount: 2,
      completed: 0,
      completedProviders: [],
      groups: [
        makeGroup(mini, "MJones's Mac mini (2)", [running]),
        makeGroup(laptop, "Malcolm's MacBook Pro", [running]),
      ],
      visibleIssues: [],
      successDismissMs: 3_000,
    });
    expect(loadingPill).toMatchObject({
      phase: "installing",
      tone: "loading",
      title: "Updating Claude",
      dismissible: false,
    });
    expect(loadingPill.description).toContain("MJones's Mac mini (2)");
    expect(loadingPill.description).toContain("Malcolm's MacBook Pro");

    const successPill = buildProviderUpdateSidebarPillSnapshot({
      phase: "success",
      key: "success:1",
      activeCount: 0,
      completed: 1,
      completedProviders: [{ driver: ProviderDriverKind.make("claudeAgent"), version: "2.1.347" }],
      groups: [],
      visibleIssues: [],
      successDismissMs: 3_000,
    });
    expect(successPill).toEqual({
      key: "success:1",
      phase: "success",
      tone: "success",
      title: "Claude updated: v2.1.347",
      description: "New sessions will use the updated provider. Click for details.",
      dismissible: false,
      dismissAfterVisibleMs: 3_000,
    });

    const claudeIssue: ProviderUpdateIssue = {
      key: "k1",
      dismissalPrefix: "k1=",
      latestVersion: "2.1.347",
      environmentId: mini,
      label: "MJones's Mac mini (2)",
      provider: {
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
      },
      kind: "unchanged",
      message: "Update command completed, but the provider cannot start.",
    };
    expect(
      buildProviderUpdateSidebarPillSnapshot({
        phase: "attention",
        key: "attention:1",
        activeCount: 0,
        completed: 0,
        completedProviders: [],
        groups: [],
        visibleIssues: [claudeIssue],
        successDismissMs: 3_000,
      }),
    ).toMatchObject({
      tone: "warning",
      title: "Claude update could not be verified",
      dismissible: true,
    });

    expect(
      buildProviderUpdateSidebarPillSnapshot({
        phase: "attention",
        key: "attention:2",
        activeCount: 0,
        completed: 0,
        completedProviders: [],
        groups: [],
        visibleIssues: [
          claudeIssue,
          {
            ...claudeIssue,
            key: "k2",
            provider: {
              driver: ProviderDriverKind.make("codex"),
              instanceId: ProviderInstanceId.make("codex"),
            },
            kind: "failed",
          },
        ],
        successDismissMs: 3_000,
      }),
    ).toMatchObject({
      tone: "error",
      title: "Provider updates need attention",
      dismissible: true,
    });

    const codexGroup = makeGroup(laptop, "Laptop", [makePillProvider("codex", "codex")]);
    expect(
      buildProviderUpdateSidebarPillSnapshot({
        phase: "available",
        key: "avail:1",
        activeCount: 0,
        completed: 0,
        completedProviders: [],
        groups: [codexGroup],
        visibleIssues: [],
        successDismissMs: 3_000,
      }),
    ).toMatchObject({
      tone: "available",
      title: "Codex update available",
      dismissible: true,
    });

    const claudeGroup = makeGroup(mini, "Mini", [makePillProvider("claudeAgent", "claudeAgent")]);
    expect(
      buildProviderUpdateSidebarPillSnapshot({
        phase: "available",
        key: "avail:2",
        activeCount: 0,
        completed: 0,
        completedProviders: [],
        groups: [codexGroup, claudeGroup],
        visibleIssues: [],
        successDismissMs: 3_000,
      }),
    ).toMatchObject({
      tone: "available",
      title: "Provider updates available",
      dismissible: true,
    });
  });
});

function outcomeRun(
  instanceId: string,
  result: ProviderUpdateRun["result"],
  driver = "codex",
): ProviderUpdateRun {
  return {
    environmentId: EnvironmentId.make("mini"),
    machineLabel: "Mini",
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(instanceId),
    result,
  };
}

function finishedRun(instanceId: string, status: "succeeded" | "unchanged", driver = "codex") {
  return outcomeRun(
    instanceId,
    AsyncResult.success({
      providers: [
        {
          instanceId: ProviderInstanceId.make(instanceId),
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-18T00:00:00.000Z",
          models: [],
          skills: [],
          slashCommands: [],
          updateState: {
            status,
            startedAt: "2026-12-18T00:00:00.000Z",
            finishedAt: "2026-12-18T00:01:00.000Z",
            message: status === "unchanged" ? "Version did not change." : null,
            output: null,
          },
        },
      ],
    }),
    driver,
  );
}

describe("Jones Update everything provider outcomes", () => {
  it("reports unverified and interrupted installs as failures with every line", () => {
    const outcomes = jonesProviderRunOutcomes([
      finishedRun("personal", "succeeded"),
      finishedRun("work", "unchanged", "claudeAgent"),
      outcomeRun("team", AsyncResult.failure(Cause.interrupt())),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["updated", "failed", "failed"]);
    const failure = jonesMachineProviderFailure(outcomes)?.split("\n");
    expect(failure).toHaveLength(2);
    expect(failure?.[0]).toContain("Version did not change.");
    expect(failure?.[1]).toBe("Mini · team: Provider update interrupted");
  });

  it("has no failure when every provider updated", () => {
    expect(
      jonesMachineProviderFailure(jonesProviderRunOutcomes([finishedRun("a", "succeeded")])),
    ).toBe(null);
  });
});
