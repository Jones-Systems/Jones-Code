/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render, stubGlobal, type Screen } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Cause from "effect/Cause";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import type { JonesInstallPlanState } from "@t3tools/contracts/jones/installPlan";
import type {
  JonesOperationReceipt,
  JonesOperationStartInput,
  JonesRecoveryPolicy,
  JonesRecoveryPreflight,
} from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import {
  JonesOperationNotSentError,
  type JonesStopCommand,
  type JonesUpdateObservation,
  type JonesOperationCommand,
} from "@t3tools/client-runtime/jones/updates";
import { JONES_ACTION_JOURNAL_KEY } from "@t3tools/client-runtime/jones/updates/action-journal";
import "../../index.css";

const h = vi.hoisted(() => ({
  observations: new Map<string, JonesUpdateObservation>(),
  permissions: new Map<string, boolean>(),
  canRead: new Set<string>(),
  checking: new Set<string>(),
  confirmations: [] as Array<(value: boolean) => void>,
  recoveries: [] as Array<(policy: JonesRecoveryPolicy | null) => void>,
  disk: new Map<string, string>(),
  sequence: 1,
  lock: Promise.resolve(),
  legacy: vi.fn(),
  operation: vi.fn(),
  stop: vi.fn(),
  native: vi.fn(),
}));
vi.mock("@t3tools/client-runtime/jones/updates/action-journal", async (original) => {
  const actual =
    await original<typeof import("@t3tools/client-runtime/jones/updates/action-journal")>();
  return {
    ...actual,
    createJonesActionJournal: () =>
      actual.createJonesActionJournal({
        getItem: (key) => h.disk.get(key) ?? null,
        setItem: (key, value) => {
          h.disk.set(key, value);
        },
        withLock: (work) => {
          const next = h.lock.then(work);
          h.lock = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        },
      }),
  };
});
vi.mock("./jonesUpdates", () => ({
  jonesUpdates: {
    observation: (env: string) => ({ kind: "observation", env }),
    action: "action",
    operation: "operation",
    stop: "stop",
  },
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (env: string) => ({ kind: "session", env }) },
  readEnvironmentScopeAccess: (env: string, scope: string) => ({
    status:
      scope === AuthOrchestrationReadScope && h.canRead.has(env) ? "granted" : "scope_missing",
  }),
}));
vi.mock("@effect/atom-react", async (original) => {
  const actual = await original<typeof import("@effect/atom-react")>();
  const { AsyncResult } = await import("effect/reactivity");
  return {
    ...actual,
    useAtomRefresh: () => () => {},
    useAtomValue: (atom: { kind?: string; env?: string }) =>
      atom.kind === "observation"
        ? h.observations.get(atom.env!)
        : atom.kind === "session"
          ? AsyncResult.success({
              authenticated: true,
              permissions: h.permissions.get(atom.env!) ? ["orchestration:operate"] : [],
            })
          : AsyncResult.success(undefined),
  };
});
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: { kind: string; env: string }) =>
      atom.kind === "observation"
        ? h.observations.get(atom.env)
        : {
            _tag: "Success",
            waiting: h.checking.has(atom.env),
            value: {
              authenticated: true,
              permissions: h.permissions.get(atom.env) ? ["orchestration:operate"] : [],
            },
          },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "stop" ? h.stop : h.legacy),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (_registry: unknown, _atom: unknown, input: unknown) => h.operation(input),
}));
vi.mock("../../confirmDialog", () => ({
  requestConfirmDialog: () =>
    new Promise<boolean>((resolve) => {
      h.confirmations.push(resolve);
    }),
}));
vi.mock("../installStatus/recoveryReview", () => ({
  chooseRecoveryPolicy: () =>
    new Promise<JonesRecoveryPolicy | null>((resolve) => {
      h.recoveries.push(resolve);
    }),
}));
// These controls do not request a laptop comparison. Avoid activating the real catalog
// behind that unused fixture input; controls, executor and native gates remain real.
vi.mock("../../connection/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Layer = await import("effect/Layer");
  return { connectionAtomRuntime: Atom.runtime(Layer.empty) };
});
vi.mock("../../state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { primaryEnvironmentIdAtom: Atom.make(null) };
});
vi.mock("../../env", async (original) => ({
  ...(await original<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("../../branding", async (original) => ({
  ...(await original<typeof import("../../branding")>()),
  APP_VERSION: "0.1.14-preview.20261209.2.1",
  APP_SOURCE_SHA: "a".repeat(40),
}));
vi.mock("../../lib/utils", async (original) => ({
  ...(await original<typeof import("../../lib/utils")>()),
  randomUUID: () => `${String(h.sequence++).padStart(8, "0")}-1111-4111-8111-111111111111`,
}));
import { JonesUpdateControls } from "./JonesUpdateControls";
import { useClientUpdateBanners } from "./clientUpdateBanner";
import { ProductionExactSourceUpdateAction } from "./ProductionExactSourceUpdateAction";

import { webJonesJournal } from "../installStatus/executionJournal";
import { bindInstallPlanServices, type InstallPlanServices } from "../installStatus/services";
import { createInstallStatusStore } from "../installStatus/panelUi";

let root: Screen, container: HTMLElement;
let count = 0;
const source = "a".repeat(40),
  old = "b".repeat(40);
const success = (value: unknown) => ({ _tag: "Success", value });
function state(environmentId: EnvironmentId, modern: boolean, recovery = false): JonesUpdateState {
  return {
    source: "jones-actions",
    channel: "jones-main",
    environmentId,
    phase: "staged",
    currentVersion: "old",
    stagedHandle: "stage",
    capability: {
      check: true,
      download: true,
      install: true,
      ...(modern ? { operations: 1 } : {}),
      ...(recovery ? { recoveryPolicy: 1 } : {}),
    },
    ...(modern
      ? { installedSource: { repository: "Jones-Systems/Jones-Code", sha: old, tree: old } }
      : {}),
    provenance: {
      repository: "Jones-Systems/Jones-Code",
      sourceSha: source,
      sourceTree: source,
      workflow: "synthetic",
      runId: 1,
      runAttempt: 1,
      artifactId: 1,
      artifactDigest: "c".repeat(64),
      platform: "linux",
      architecture: "x64",
    },
  };
}
const draw = (control: "connections" | "exact", env: EnvironmentId, targetSource = source) =>
  root.rerender(
    control === "connections" ? (
      <JonesUpdateControls environmentId={env} />
    ) : (
      <ProductionExactSourceUpdateAction
        environmentId={env}
        label="host"
        targetSource={targetSource}
      />
    ),
  );
async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  expect(button, container.textContent ?? "").toBeDefined();
  await act(async () => button!.click());
}
function hosts(modern = true, recovery = false) {
  const a = EnvironmentId.make(`production-review-a-${++count}`),
    b = EnvironmentId.make(`production-review-b-${count}`);
  for (const env of [a, b]) {
    h.observations.set(env, { state: state(env, modern, recovery), freshness: "fresh" });
    h.permissions.set(env, true);
  }
  return { a, b };
}
async function fixture() {
  const stack = new AsyncDisposableStack();
  stack.use(stubGlobal("desktopBridge", undefined));
  root = stack.use(await render(null, { router: false }));
  container = root.container;
  await act(() => webJonesJournal.load());
  h.confirmations.length = 0;
  h.recoveries.length = 0;
  h.native.mockReset();
  h.stop.mockReset();
  h.legacy.mockReset().mockImplementation(async ({ environmentId }) => {
    const next = { ...h.observations.get(environmentId)!.state!, phase: "installing" as const };
    h.observations.set(environmentId, { state: next, freshness: "fresh" });
    return success(next);
  });
  h.operation
    .mockReset()
    .mockImplementation(async ({ input }: { input: JonesOperationCommand }) => {
      if (input.action === "recoveryPreflight") {
        const at = Date.now();
        return success({
          protocol: 1,
          preflightId: "99999999-1111-4111-8111-111111111111",
          binding: input.input,
          measuredAt: new Date(at).toISOString(),
          expiresAt: new Date(at + 300_000).toISOString(),
          firstInstall: false,
          stateBytes: 5,
          volumes: [
            { role: "state", availableBytes: 4, copyRequiredBytes: 9, cloneRequiredBytes: 4 },
          ],
          clone: { status: "proved" },
          policies: { cloneOrCopy: { admissible: false }, cloneRequired: { admissible: true } },
        } satisfies JonesRecoveryPreflight);
      }
      if (input.action === "operationStart")
        return success({
          protocol: 1,
          ...input.input,
          phase: "running",
          acceptedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      return success({ receipts: [] });
    });
  stack.defer(async () => {
    await h.lock;
  });
  return stack;
}

function nativeFixture(environmentId: EnvironmentId, now = Date.now) {
  h.native.mockResolvedValue({
    state: {
      schema: 1,
      current: null,
      last: null,
      clientCommands: 1,
      laptop: {
        environmentId,
        observedAt: new Date(now()).toISOString(),
        activationBlocked: false,
      },
      view: { complete: false },
    },
  });
  const unavailable = async (): Promise<never> => {
    throw new Error("Unexpected fixture port call");
  };
  const services: InstallPlanServices = {
    bridge: {
      installPlan: h.native,
      onInstallPlan: () => () => {},
      getUpdateState: unavailable,
      onUpdateState: () => () => {},
    },
    devices: () => [],
    observe: unavailable,
    legacy: unavailable,
    operation: unavailable,
    stop: unavailable,
    host: unavailable,
    confirm: async () => true,
    chooseRecovery: async () => null,
    now,
  };
  const store = createInstallStatusStore();
  const release = bindInstallPlanServices(services, store);
  const bridge = stubGlobal("desktopBridge", services.bridge);
  return {
    store,
    [Symbol.dispose]() {
      release();
      bridge[Symbol.dispose]();
    },
  };
}

function MismatchNotice({ environmentId }: { environmentId: EnvironmentId }) {
  const notices = useClientUpdateBanners({
    activeEnvironment: {
      environmentId,
      label: "Server",
      serverConfig: {
        environment: {
          environmentId,
          label: "Server",
          platform: { os: "linux", arch: "x64" },
          capabilities: { repositoryIdentity: true },
          serverVersion: "0.1.14-preview.20261209.1.1",
          jonesSource: { repository: "Jones-Systems/Jones-Code", sha: old, tree: old },
        },
      },
    },
    automaticEnvironment: false,
    eligibleEnvironments: [],
  });
  return <>{notices[0]?.actions}</>;
}

describe("production web review authority", () => {
  it.each([
    "verified",
    "changed generation",
    "changed laptop",
    "different source",
    "stale",
    "follower",
  ] as const)(
    "limits mismatch notice replacement to the exact running Laptop with no saved plan (%s)",
    async (mode) => {
      await using _fixture = await fixture();
      const { a, b } = hosts();
      const observedAt = "2026-12-09T12:00:00.000Z";
      using native = nativeFixture(b, () => Date.parse(observedAt));
      const generation = "c".repeat(64);
      const plan: JonesInstallPlanState = {
        schema: 1,
        current: null,
        last: null,
        clientCommands: 1,
        view: { complete: false, matchRunningLaptop: 1 },
        laptop: {
          environmentId: b,
          observedAt,
          activationBlocked: false,
          committedTransactionId: "committed",
          activeGeneration: generation,
          activeSource: source,
          activeTree: "e".repeat(40),
          activeVersion: "0.1.14-preview.20261209.2.1",
        },
      };
      native.store.update({
        native: {
          ...plan,
          laptop: {
            ...plan.laptop,
            ...(mode === "different source" ? { activeSource: source.slice(0, -1) + "d" } : {}),
            ...(mode === "stale" ? { observedAt: "2000-01-01T00:00:00Z" } : {}),
          },
        },
      });
      h.native.mockResolvedValue({ state: plan });
      const installed = state(a, true);
      const staged = source.slice(0, -1) + "f";
      h.observations.set(a, {
        freshness: "fresh",
        state: {
          ...installed,
          capability: { ...installed.capability, exactSource: true, replaceStaged: true },
          provenance: { ...installed.provenance!, sourceSha: staged },
          ...(mode === "follower" ? { policy: { role: "follower", leaderSource: old } } : {}),
        },
      });
      h.legacy.mockResolvedValue(success(installed));
      await root.rerender(<MismatchNotice environmentId={a} />);
      expect(h.native).not.toHaveBeenCalled();
      expect(h.legacy).not.toHaveBeenCalled();
      if (mode === "follower") {
        expect(container.textContent).toContain("follows its laptop");
        expect(container.querySelector("button")).toBeNull();
      } else {
        await click("Replace with aaaaaaa");
        expect(h.legacy).not.toHaveBeenCalled();
        const review = mode !== "different source" && mode !== "stale";
        expect(h.confirmations, container.textContent ?? "").toHaveLength(review ? 1 : 0);
        if (mode === "changed laptop")
          native.store.update({
            native: {
              ...plan,
              laptop: { ...plan.laptop, environmentId: EnvironmentId.make("other-laptop") },
            },
          });
        if (mode === "changed generation")
          h.native.mockResolvedValue({
            state: {
              ...plan,
              laptop: { ...plan.laptop, activeGeneration: generation.slice(0, -1) + "d" },
            },
          });
        if (review) await act(async () => h.confirmations[0]!(true));
      }
      if (mode === "verified") {
        expect(h.legacy).toHaveBeenCalledExactlyOnceWith({
          environmentId: a,
          input: {
            action: "downloadExact",
            input: {
              targetSource: source,
              replace: {
                environmentId: a,
                currentVersion: installed.currentVersion,
                expectedInstalledSource: old,
                sourceSha: staged,
                stagedHandle: installed.stagedHandle,
                operationId: expect.any(String),
              },
            },
          },
        });
      } else expect(h.legacy).not.toHaveBeenCalled();
      expect(h.operation).not.toHaveBeenCalled();
      expect(h.native.mock.calls.every(([request]) => request.type === "read")).toBe(true);
    },
  );

  it("revokes an exact-source control when its target changes within the same fresh environment", async () => {
    await using _fixture = await fixture();
    const { a } = hosts();
    await draw("exact", a);
    await click("Install aaaaaaa");
    await draw("exact", a, old);
    await act(async () => h.confirmations[0]!(true));
    expect(h.operation).not.toHaveBeenCalled();
    expect(h.legacy).not.toHaveBeenCalled();
    expect(h.native).not.toHaveBeenCalled();
  });
  it("dates a Connections failure by its check, then clears stale failure after a successful recheck", async () => {
    await using _fixture = await fixture();
    const { a } = hosts();
    const failed = {
      ...h.observations.get(a)!.state!,
      phase: "no-new" as const,
      checkClassification: { kind: "failure" as const, checkedAt: "2026-11-10T15:00:00Z" },
      lastCheck: { outcome: "failed" as const, at: "2026-11-10T15:05:00Z" },
    };
    h.observations.set(a, { state: failed, freshness: "fresh" });
    await draw("connections", a);
    expect(container.textContent).toContain(
      "The update check failed. Check the connection or authentication. Checked Nov 10, 2026, 10:05 AM EST.",
    );
    h.observations.set(a, {
      state: { ...failed, lastCheck: { outcome: "succeeded", at: "2026-11-10T15:10:00Z" } },
      freshness: "fresh",
    });
    await draw("connections", a);
    await click("Details");
    expect(container.textContent).not.toContain("The update check failed.");
    const { lastCheck: _lastCheck, ...oldHost } = failed;
    h.observations.set(a, { state: oldHost, freshness: "fresh" });
    await draw("connections", a);
    expect(container.textContent).toContain(
      "The update check failed. Check the connection or authentication. Checked Nov 10, 2026, 10:00 AM EST.",
    );
  });
  it("does not open Connections confirmation for an already-running stage", async () => {
    await using _fixture = await fixture();
    const { a } = hosts();
    const observed = h.observations.get(a)!;
    h.observations.set(a, {
      ...observed,
      state: { ...observed.state!, stagedAlreadyRunning: true },
    });
    await draw("connections", a);
    const install = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Install",
    )!;
    expect(install.disabled).toBe(true);
    await click("Install");
    expect(h.confirmations).toHaveLength(0);
    expect(h.operation).not.toHaveBeenCalled();
    expect(h.legacy).not.toHaveBeenCalled();
  });
  it.each(
    (["connections", "exact"] as const).flatMap((control) =>
      [true, false].flatMap((modern) =>
        (["retarget", "unmount", "permission", "already-running"] as const).map((transition) => ({
          control,
          modern,
          transition,
        })),
      ),
    ),
  )(
    "$control modern=$modern: revokes $transition while A remains fresh",
    async ({ control, modern, transition }) => {
      await using _fixture = await fixture();
      const { a, b } = hosts(modern);
      using _native = nativeFixture(a);
      await draw(control, a);
      await click(control === "connections" ? "Install" : "Install aaaaaaa");
      expect(h.confirmations).toHaveLength(1);
      if (transition === "retarget") await draw(control, b);
      else if (transition === "unmount") await root.rerender(null);
      else if (transition === "already-running") {
        const observed = h.observations.get(a)!;
        h.observations.set(a, {
          ...observed,
          state: { ...observed.state!, stagedAlreadyRunning: true },
        });
        await draw(control, a);
      } else {
        h.permissions.set(a, false);
        await draw(control, a);
      }
      expect(h.observations.get(a)?.freshness).toBe("fresh");
      await act(async () => h.confirmations[0]!(true));
      expect(h.legacy).not.toHaveBeenCalled();
      expect(h.operation).not.toHaveBeenCalled();
      expect(h.native).not.toHaveBeenCalled();
    },
  );
  it.each(
    (["connections", "exact"] as const).flatMap((control) =>
      [true, false].map((modern) => ({ control, modern })),
    ),
  )("$control modern=$modern: unchanged review sends once", async ({ control, modern }) => {
    await using _fixture = await fixture();
    const { a } = hosts(modern);
    await draw(control, a);
    await click(control === "connections" ? "Install" : "Install aaaaaaa");
    await draw(control, a);
    await act(async () => h.confirmations[0]!(true));
    if (modern) expect(h.operation).toHaveBeenCalledTimes(1);
    else expect(h.legacy).toHaveBeenCalledTimes(1);
    const button = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.startsWith("Install"),
    );
    if (button !== undefined)
      await act(async () => {
        button.click();
        button.focus();
      });
    await userEvent.keyboard("{Enter} ");
    expect(h.confirmations).toHaveLength(1);
  });
  it.each(
    (["connections", "exact"] as const).flatMap((control) =>
      (["retarget", "unmount", "permission"] as const).map((transition) => ({
        control,
        transition,
      })),
    ),
  )("$control: revokes pending recovery on $transition", async ({ control, transition }) => {
    await using _fixture = await fixture();
    const { a, b } = hosts(true, true);
    await draw(control, a);
    await click(control === "connections" ? "Install" : "Install aaaaaaa");
    await act(async () => h.confirmations[0]!(true));
    expect(h.recoveries).toHaveLength(1);
    if (transition === "retarget") await draw(control, b);
    else if (transition === "unmount") await root.rerender(null);
    else {
      h.permissions.set(a, false);
      await draw(control, a);
    }
    await act(async () => h.recoveries[0]!("clone-required"));
    expect(
      h.operation.mock.calls.filter(([request]) => request.input.action === "operationStart"),
    ).toEqual([]);
    expect(h.legacy).not.toHaveBeenCalled();
    expect(h.native).not.toHaveBeenCalled();
  });

  it("alarms about a request that failed, not about accepted or cancelled ones", async () => {
    await using _fixture = await fixture();
    const { a, b } = hosts();
    const alerts = () =>
      [...container.querySelectorAll('[role="alert"]')].map((node) => node.textContent);
    await draw("connections", b);
    await click("Install");
    await act(async () => h.confirmations[0]!(false));
    expect(container.textContent).toContain("Nothing was sent.");
    expect(alerts()).toEqual([]);

    const { stagedHandle: _stage, ...unstaged } = state(a, true);
    h.observations.set(a, { state: { ...unstaged, phase: "available" }, freshness: "fresh" });
    const operation = h.operation.getMockImplementation()!;
    h.operation.mockImplementationOnce(async (request) => {
      const result = await operation(request);
      if (request.input.action === "operationStart" && result._tag === "Success")
        h.observations.set(a, { state: { ...unstaged, phase: "downloading" }, freshness: "fresh" });
      return result;
    });
    await draw("connections", a);
    await click("Download");
    expect(h.operation).toHaveBeenCalledOnce();
    const { operationId } = h.operation.mock.calls[0]![0].input.input as JonesOperationStartInput;
    await draw("connections", a);
    expect(alerts()).toEqual([]);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("downloading");

    const unavailable = ["The exact outcome is unavailable. Nothing will be resent."];
    await click("Read operation status");
    expect(alerts()).toEqual(unavailable);
    h.canRead.add(a);
    h.operation.mockResolvedValue({ _tag: "Failure", cause: Cause.fail(new Error("offline")) });
    await click("Read operation status");
    expect(alerts()).toEqual(unavailable);
    h.operation.mockResolvedValue(success({ receipts: [{ operationId, receipt: null }] }));
    await click("Read operation status");
    expect(alerts()).toEqual(unavailable);
    const { receipt } = webJonesJournal.getSnapshot().duties.find((d) => d.id === operationId)!;
    h.operation.mockResolvedValue(success({ receipts: [{ operationId, receipt }] }));
    await click("Read operation status");
    expect(alerts()).toEqual([]);

    h.observations.set(a, { state: { ...unstaged, phase: "available" }, freshness: "fresh" });
    await draw("connections", a);
    h.stop.mockImplementation(async ({ input }) => {
      await input.beforeSend?.();
      const stop = { stopId: input.input.stopId, requestedAt: receipt!.updatedAt };
      return success({ ...receipt, phase: "stopped", stop: { ...stop, result: "stopped" } });
    });
    await click("Stop download");
    expect(container.textContent).toContain("Download stopped. Nothing was installed.");
    expect(alerts()).toEqual([]);
  });

  it.each(["running", "already settled"] as const)(
    "reconciles legacy unsupported in Connections with a %s download",
    async (outcome) => {
      await using _fixture = await fixture();
      const { a } = hosts();
      const ordinal = outcome === "running" ? "7777777" : "7777778";
      const operationId = `${ordinal}7-1111-4111-8111-111111111111`;
      const request: JonesOperationStartInput = {
        operationId,
        environmentId: a,
        expectedInstalledSource: old,
        action: { kind: "download-exact", targetSource: source },
      };
      const updatedAt = "2026-10-27T04:00:00Z";
      const running: JonesOperationReceipt = {
        ...request,
        protocol: 1,
        phase: "running",
        acceptedAt: updatedAt,
        updatedAt,
      };
      const otherId = `${ordinal}6-1111-4111-8111-111111111111`;
      const otherRequest = { ...request, operationId: otherId };
      const { duties, history } = webJonesJournal.getSnapshot();
      h.disk.set(
        JONES_ACTION_JOURNAL_KEY,
        JSON.stringify({
          schema: 1,
          duties,
          history: [
            ...history,
            {
              kind: "operation",
              action: "download-exact",
              id: otherId,
              operationId: otherId,
              environmentId: a,
              targetSource: source,
              request: otherRequest,
              receipt: {
                ...otherRequest,
                protocol: 1,
                phase: "refused",
                code: "unsupported",
                updatedAt,
              },
            },
            {
              kind: "operation",
              action: "download-exact",
              id: operationId,
              operationId,
              environmentId: a,
              targetSource: source,
              request,
              receipt: {
                ...request,
                protocol: 1,
                phase: "refused",
                code: "unsupported",
                updatedAt,
              },
            },
          ],
        }),
      );
      await act(() => webJonesJournal.notSent(operationId));
      const stopped: JonesOperationReceipt = {
        ...running,
        phase: "stopped",
        updatedAt: "2026-10-27T04:01:00Z",
      };
      h.observations.set(a, {
        state: {
          ...state(a, true),
          phase: outcome === "running" ? "downloading" : "available",
          operation: outcome === "running" ? running : stopped,
        },
        freshness: "fresh",
      });
      h.canRead.add(a);
      h.operation.mockResolvedValue(success({ receipts: [{ operationId, receipt: running }] }));

      await draw("connections", a);
      expect(container.textContent).not.toContain("Stop download");
      h.operation.mockResolvedValueOnce(
        success({
          receipts: [{ operationId, receipt: { ...running, operationId: otherId } }],
        }),
      );
      await click("Read operation status");
      expect(webJonesJournal.getSnapshot().duties.filter((d) => d.environmentId === a)).toEqual([]);
      expect(container.textContent).not.toContain("Stop download");
      h.operation.mockClear();
      await click("Read operation status");
      expect(h.operation).toHaveBeenCalledExactlyOnceWith({
        environmentId: a,
        input: {
          action: "operationRead",
          input: { environmentId: a, operationIds: [operationId] },
          beforeSend: expect.any(Function),
        },
      });
      if (outcome === "already settled") {
        expect(container.textContent).not.toContain("Stop download");
        expect(
          webJonesJournal.getSnapshot().history.find((d) => d.id === operationId)?.receipt,
        ).toEqual(stopped);
        return;
      }
      expect(
        webJonesJournal.getSnapshot().duties.find((d) => d.id === operationId)?.receipt,
      ).toEqual(running);

      const send = vi.fn();
      h.stop.mockImplementation(async ({ input }: { input: JonesStopCommand }) => {
        h.checking.add(a);
        if (!(await input.beforeSend?.())) {
          return { _tag: "Failure", cause: Cause.fail(new JonesOperationNotSentError({})) };
        }
        send(input.input);
        return { _tag: "Failure", cause: Cause.fail(new Error("Stop reply lost")) };
      });
      await click("Stop download");
      expect(h.stop).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(
        webJonesJournal.getSnapshot().duties.filter((d) => d.environmentId === a),
      ).toMatchObject([{ id: operationId, receipt: running }]);
      h.checking.delete(a);
    },
  );

  it.each(["unannotated", "unreadable", "batch timeout", "singleton timeout"] as const)(
    "reads archived Stop results with %s",
    async (scenario) => {
      await using _fixture = await fixture();
      const { a } = hosts();
      const updatedAt = "2026-10-27T04:00:00Z";
      const count = scenario === "unreadable" ? 3 : 2;
      const scenarioDigit = {
        unannotated: 1,
        unreadable: 2,
        "batch timeout": 3,
        "singleton timeout": 4,
      }[scenario];
      const operationIds = Array.from(
        { length: count },
        (_, index) => `1${scenarioDigit}00000${index + 1}-1111-4111-8111-111111111111`,
      );
      const stopIds = Array.from(
        { length: count },
        (_, index) => `2${scenarioDigit}00000${index + 1}-1111-4111-8111-111111111111`,
      );
      const completed = new Map<string, JonesOperationReceipt>();
      await act(async () => {
        for (const [index, operationId] of operationIds.entries()) {
          const stopId = stopIds[index]!;
          const running: JonesOperationReceipt = {
            protocol: 1,
            operationId,
            environmentId: a,
            expectedInstalledSource: old,
            action: { kind: "download-exact", targetSource: source },
            phase: "running",
            acceptedAt: updatedAt,
            updatedAt,
          };
          await webJonesJournal.reserve({
            id: stopId,
            environmentId: a,
            kind: "stop",
            action: "stop",
            targetSource: source,
            operationId,
            stopId,
            receipt: running,
          });
          const terminal: JonesOperationReceipt = {
            ...running,
            phase: "completed",
            updatedAt: "2026-10-27T04:01:00Z",
            staged: { stagedHandle: "prepared", sourceSha: source, sourceTree: old, artifactId: 1 },
          };
          if (index !== 2) await webJonesJournal.reconcileReceipt(terminal, { ledgerRead: true });
          completed.set(
            operationId,
            index !== 1
              ? {
                  ...terminal,
                  updatedAt: "2026-10-27T04:02:00Z",
                  stop: { stopId, requestedAt: terminal.updatedAt, result: "too-late" },
                }
              : terminal,
          );
        }
      });
      h.canRead.add(a);
      h.operation.mockImplementation(async ({ input }: { input: JonesOperationCommand }) => {
        if (input.action !== "operationRead") throw new Error("Unexpected operation");
        const ids = input.input.operationIds;
        if (scenario === "batch timeout" || (scenario === "singleton timeout" && ids.length === 1))
          return {
            _tag: "Failure",
            cause: Cause.fail({ _tag: "RemoteEnvironmentAuthTimeoutError", timeoutMs: 60_000 }),
          };
        if (
          (scenario === "unreadable" || scenario === "singleton timeout") &&
          ids.includes(operationIds[1]!)
        )
          return {
            _tag: "Failure",
            cause: Cause.fail(
              new EnvironmentInternalError({
                code: "internal_error",
                reason: "internal_error",
                traceId: "fixture",
              }),
            ),
          };
        return success({
          receipts: ids.map((operationId) => ({
            operationId,
            receipt: completed.get(operationId) ?? null,
          })),
        });
      });
      await draw("connections", a);
      if (scenario === "batch timeout" || scenario === "singleton timeout") {
        await click("Check");
        expect(h.operation).toHaveBeenCalledTimes(scenario === "batch timeout" ? 1 : 2);
        expect(h.legacy).toHaveBeenCalledExactlyOnceWith({
          environmentId: a,
          input: { action: "check" },
        });
        expect(container.textContent).toContain("Read operation status");
        expect(h.stop).not.toHaveBeenCalled();
        return;
      }
      await click("Read operation status");
      expect(webJonesJournal.getSnapshot().duties.filter((d) => d.environmentId === a)).toEqual([]);
      const stopped = webJonesJournal.getSnapshot().history.filter((d) => d.environmentId === a);
      expect(stopped.find((d) => d.operationId === operationIds[0])?.receipt?.stop).toMatchObject({
        stopId: stopIds[0],
        result: "too-late",
      });
      expect(stopped.find((d) => d.operationId === operationIds[1])?.receipt?.stop).toBeUndefined();
      if (scenario === "unreadable") {
        expect(stopped.find((d) => d.operationId === operationIds[2])?.receipt?.stop).toMatchObject(
          {
            stopId: stopIds[2],
            result: "too-late",
          },
        );
      }
      expect(container.textContent).toContain("Read operation status");
      expect(h.stop).not.toHaveBeenCalled();
    },
  );

  it.each(["remount", "own-late", "foreign-late"] as const)(
    "keeps one Stop through exact reads with %s",
    async (scenario) => {
      await using _fixture = await fixture();
      const { a } = hosts();
      const { stagedHandle: _stage, ...unstaged } = state(a, true);
      const initial = { ...unstaged, phase: "available" as const };
      h.observations.set(a, { state: initial, freshness: "fresh" });
      let start!: JonesOperationStartInput, finish!: (value: unknown) => void;
      h.operation.mockImplementation(async ({ input }: { input: JonesOperationCommand }) => {
        if (input.action === "operationStart") {
          start = input.input;
          return new Promise((resolve) => {
            finish = resolve;
          });
        }
        return success({ receipts: [] });
      });
      await draw("connections", a);
      await click("Download");
      const running: JonesOperationReceipt = {
        protocol: 1,
        ...start,
        phase: "running",
        acceptedAt: "2026-10-27T04:00:00Z",
        updatedAt: "2026-10-27T04:00:00Z",
      };
      h.observations.set(a, { state: { ...initial, operation: running }, freshness: "fresh" });
      await draw("connections", a);
      h.stop.mockResolvedValue({ _tag: "Failure" });
      await click("Stop download");
      await click("Stop download");
      const stopId = h.stop.mock.calls[0]![0].input.input.stopId as string;
      if (scenario === "remount") {
        await root.rerender(null);
        await draw("connections", a);
      } else {
        expect(container.textContent).toContain("Stop is not confirmed");
      }
      await click("Stop download");
      await userEvent.keyboard("{Enter} ");
      expect(h.stop).toHaveBeenCalledTimes(1);
      let answer: JonesOperationReceipt = running;
      h.operation.mockImplementation(async () =>
        success({ receipts: [{ operationId: running.operationId, receipt: answer }] }),
      );
      const callsBeforeRead = h.operation.mock.calls.length;
      await click("Read operation status");
      expect(h.operation.mock.calls).toHaveLength(callsBeforeRead);
      h.canRead.add(a);
      await click("Read operation status");
      expect(container.textContent).toContain("Read operation status");
      answer = {
        ...running,
        operationId: "88888888-1111-4111-8111-111111111111",
        phase: "stopped",
      };
      await click("Read operation status");
      expect(container.textContent).toContain("Read operation status");
      const stoppedReceipt = { ...running, phase: "stopped" } as const;
      const annotation = { stopId, requestedAt: running.updatedAt, result: "stopped" } as const;
      const completed: JonesOperationReceipt = {
        ...running,
        phase: "completed",
        staged: {
          stagedHandle: "prepared",
          sourceSha: source,
          sourceTree: "c".repeat(40),
          artifactId: 1,
        },
      };
      answer = scenario === "remount" ? { ...stoppedReceipt, stop: annotation } : completed;
      const exact = success({ receipts: [{ operationId: running.operationId, receipt: answer }] });
      const readReply = Promise.withResolvers<typeof exact>();
      h.operation.mockImplementationOnce(() => readReply.promise);
      await click("Read operation status");
      h.canRead.delete(a);
      await act(async () => readReply.resolve(exact));
      expect(webJonesJournal.getSnapshot().duties.some((d) => d.id === stopId)).toBe(true);
      h.canRead.add(a);
      await click("Read operation status");
      expect(webJonesJournal.getSnapshot().duties.filter((d) => d.environmentId === a)).toEqual([]);
      const stopped = () =>
        webJonesJournal
          .getSnapshot()
          .history.find((d) => d.environmentId === a && d.kind === "stop")?.receipt;
      expect(stopped()).toEqual(answer);
      await act(async () => finish(success(running)));
      expect(stopped()).toEqual(answer);
      if (scenario !== "remount") {
        expect(container.textContent).toContain("Read operation status");
        answer = {
          ...completed,
          stop: {
            ...annotation,
            stopId: scenario === "own-late" ? stopId : "77777777-1111-4111-8111-111111111111",
            result: "too-late",
          },
        };
        await click("Read operation status");
        expect(stopped()).toEqual(answer);
      }
      expect(container.textContent).not.toContain("Read operation status");
      expect(container.textContent).not.toContain("Stop is not confirmed");
      if (scenario === "remount") expect(container.textContent).toContain("stopped");
      expect(h.stop).toHaveBeenCalledTimes(1);
    },
  );
});
