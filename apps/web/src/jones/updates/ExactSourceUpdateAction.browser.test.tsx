/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { useSyncExternalStore } from "react";
import { act, render as renderScreen, type Screen } from "../../../test/render";
import type { JonesAction } from "@t3tools/client-runtime/jones/updates";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  JonesInstallPlanRequest,
  JonesInstallPlanResult,
} from "@t3tools/contracts/jones/installPlan";
import type {
  JonesUpdateProvenance,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import {
  ExactSourceUpdateAction,
  performExactSourceStep,
  performConfirmedInstall,
  type ExactSourceHost,
  type ExactSourceTarget,
} from "./ExactSourceUpdateAction";

// The real journal persists across controls and remounts in this suite. Its synthetic
// storage port serializes admission without depending on a browser task's Web Lock timing.
const journalStorage = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  lock: Promise.resolve(),
}));
vi.mock("@t3tools/client-runtime/jones/updates/action-journal", async (original) => {
  const actual =
    await original<typeof import("@t3tools/client-runtime/jones/updates/action-journal")>();
  return {
    ...actual,
    createJonesActionJournal: () =>
      actual.createJonesActionJournal({
        getItem: (key) => journalStorage.disk.get(key) ?? null,
        setItem: (key, value) => {
          journalStorage.disk.set(key, value);
        },
        withLock: (work) => {
          const next = journalStorage.lock.then(work);
          journalStorage.lock = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        },
      }),
  };
});
import { webJonesJournal } from "../installStatus/executionJournal";
import { bindInstallPlanServices } from "../installStatus/services";
import { createInstallStatusStore, type InstallStatusDevice } from "../installStatus/panelUi";
import { startPlan } from "@t3tools/client-runtime/jones/install-plan";

let environmentId = EnvironmentId.make("exact-source-host");
let sequence = 0;
const target = "a".repeat(40);
const other = "b".repeat(40);
const currentVersion = "0.1.0-preview.20261019.39341000929.1";

const build = (sourceSha: string, artifactId = 7): JonesUpdateProvenance => ({
  repository: "Jones-Systems/Jones-Code",
  sourceSha,
  sourceTree: sourceSha,
  workflow: ".github/workflows/artifact-cli-linux.yml",
  runId: 1,
  runAttempt: 1,
  artifactId,
  artifactDigest: "d".repeat(64),
  platform: "linux",
  architecture: "x64",
  version: "0.1.0-preview.20261019.39341000901.1",
});
const hostState = (overrides: Partial<JonesUpdateState> = {}): JonesUpdateState => ({
  source: "jones-actions",
  channel: "jones-main",
  phase: "available",
  revision: 1,
  capability: { check: true, download: true, install: true, exactSource: true },
  currentVersion,
  environmentId,
  installedSource: {
    repository: "Jones-Systems/Jones-Code",
    sha: "e".repeat(40),
    tree: "f".repeat(40),
  },
  provenance: build(other),
  ...overrides,
});
const stagedTarget = (revision = 2) =>
  hostState({ phase: "staged", revision, stagedHandle: "handle-1", provenance: build(target) });

/** A host whose state only changes through the requests the action sends or the test applies. */
function createHost(initial: JonesUpdateState | null) {
  let state = initial;
  let freshness: "fresh" | "stale" = "fresh";
  const requests: JonesAction[] = [];
  const dialogs: string[] = [];
  const handlers = {
    run: (_request: JonesAction): Promise<AtomCommandResult<JonesUpdateState | null, unknown>> =>
      Promise.reject(new Error("No handler for this request.")),
    dialog: async () => true,
  };
  let view: ExactSourceHost["snapshot"] = { observation: { state, freshness }, canOperate: true };
  const listeners = new Set<() => void>();
  const snapshot = () => view;
  const host: ExactSourceHost = {
    get snapshot() {
      return snapshot();
    },
    readLatest: snapshot,
    run: (request) => {
      requests.push(request);
      return handlers.run(request);
    },
    confirm: async (message) => {
      dialogs.push(message);
      return handlers.dialog();
    },
  };
  return {
    host,
    requests,
    dialogs,
    handlers,
    set: (next: JonesUpdateState | null, nextFreshness: "fresh" | "stale" = "fresh") => {
      state = next;
      freshness = nextFreshness;
      view = { observation: { state, freshness }, canOperate: true };
      for (const listener of listeners) listener();
      return Promise.resolve();
    },
    snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let container: HTMLDivElement;
let root: Screen;
let renderDisposables: AsyncDisposableStack;
async function setupFixture1() {
  environmentId = EnvironmentId.make(`exact-source-host-${++sequence}`);
  const stack = new AsyncDisposableStack();
  renderDisposables = stack;
  stack.defer(async () => {
    await journalStorage.lock;
    vi.unstubAllGlobals();
  });
  try {
    container = document.createElement("div");
    document.body.append(container);
    root = renderDisposables.use(await renderScreen(null, { container, router: false }));
    await act(() => webJonesJournal.load());

    return stack;
  } catch (error) {
    await stack.disposeAsync();
    throw error;
  }
}

function FixtureAction({
  world,
  targetProps,
}: {
  readonly world: ReturnType<typeof createHost>;
  readonly targetProps: Partial<ExactSourceTarget>;
}) {
  const snapshot = useSyncExternalStore(world.subscribe, world.snapshot, world.snapshot);
  return (
    <ExactSourceUpdateAction
      environmentId={environmentId}
      label="Mac Mini"
      targetSource={target}
      host={{ ...world.host, snapshot }}
      {...targetProps}
    />
  );
}
async function mount(world: ReturnType<typeof createHost>, props: Partial<ExactSourceTarget> = {}) {
  await root.rerender(<FixtureAction world={world} targetProps={props} />);
}
const buttons = () => [...container.querySelectorAll("button")].map((node) => node.textContent);
const click = async (name: string) => {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === name,
  );
  expect(button, `button ${name} in ${container.textContent}`).toBeDefined();
  await act(async () => button!.click());
};
const status = () => container.querySelector('[role="status"]')?.textContent ?? null;

describe("exact-source action", () => {
  it("uses the generic offer resolver and refuses offer or handle changes after confirmation", async () => {
    await using _fixture = await setupFixture1();
    const offer = {
      provenance: build(target),
      checkedAt: "2026-10-29T00:00:00Z",
      expiresAt: "2099-01-01T00:00:00Z",
    };
    const retained = hostState({
      phase: "staged",
      stagedHandle: "old-handle",
      capability: {
        check: true,
        download: true,
        install: true,
        exactSource: true,
        replaceStaged: true,
      },
      alternativeCandidate: offer,
    });
    const world = createHost(retained);
    world.handlers.dialog = async () => {
      await world.set({
        ...retained,
        alternativeCandidate: { ...offer, provenance: build(target, 99) },
      });
      return true;
    };
    await mount(world, {
      alternative: offer,
      buttonLabel: "Replace download",
      allowInstall: false,
    });
    await click("Replace download");
    expect(world.requests).toEqual([]);
    expect(status()).toContain("changed while this was pending");
    await world.set(retained);
    world.handlers.dialog = async () => {
      await world.set({ ...retained, stagedHandle: "another-client" });
      return true;
    };
    await click("Replace download");
    expect(world.requests).toEqual([]);
  });

  it("downloads by source, then installs only after a confirmation bound to the staged handle", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(hostState());
    world.handlers.run = async () => {
      await world.set(stagedTarget());
      return AsyncResult.success(stagedTarget());
    };
    await mount(world);
    // The host's own offer (another source) never changes the label or the target.
    expect(buttons()).toEqual(["Download aaaaaaa"]);
    await click("Download aaaaaaa");
    expect(world.requests).toEqual([{ action: "downloadExact", input: { targetSource: target } }]);
    // Download never installs by itself.
    expect(buttons()).toEqual(["Install aaaaaaa"]);
    expect(world.dialogs).toEqual([]);

    world.handlers.dialog = async () => false;
    await click("Install aaaaaaa");
    expect(world.dialogs).toHaveLength(1);
    expect(world.dialogs[0]).toContain("aaaaaaa");
    expect(world.dialogs[0]).toContain("Mac Mini");
    expect(world.requests).toHaveLength(1);
    expect(buttons()).toEqual(["Install aaaaaaa"]);

    world.handlers.dialog = async () => true;
    world.handlers.run = async () =>
      AsyncResult.success(hostState({ phase: "installing", revision: 3 }));
    await click("Install aaaaaaa");
    expect(world.requests[1]).toEqual({
      action: "install",
      input: { stagedHandle: "handle-1", environmentId, currentVersion },
    });
  });

  it("keeps live bytes out of the status role on both the downloading and watching clients", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(hostState());
    const acknowledge = Promise.withResolvers<void>();
    world.handlers.run = async (request) => {
      expect(request).toEqual({ action: "downloadExact", input: { targetSource: target } });
      const { capability } = hostState();
      const downloading = hostState({
        phase: "downloading",
        provenance: build(target),
        capability: { ...capability, downloadProgress: 1 },
        downloadProgress: {
          receivedBytes: 142 * 1024 ** 2,
          totalBytes: 269 * 1024 ** 2,
          bytesPerSecond: 768 * 1024,
          stalled: false,
        },
      });
      await world.set(downloading);
      await acknowledge.promise;
      return AsyncResult.success(downloading);
    };
    await root.rerender(
      <>
        <section aria-label="Starting client">
          <FixtureAction world={world} targetProps={{}} />
        </section>
        <section aria-label="Watching client">
          <FixtureAction world={world} targetProps={{}} />
        </section>
      </>,
    );
    try {
      const start = container.querySelector<HTMLButtonElement>(
        '[aria-label="Starting client"] button',
      )!;
      expect(start.textContent).toBe("Download aaaaaaa");
      await act(async () => start.click());
      expect(world.requests).toHaveLength(1);
      const liveReadout = "142 MB of 269 MB, 768 KB/s";
      for (const client of ["Starting client", "Watching client"]) {
        if (client === "Watching client") await act(async () => acknowledge.resolve());
        const section = container.querySelector(`[aria-label="${client}"]`)!;
        await vi.waitFor(() => expect(section.textContent).toContain(liveReadout));
        expect(
          [...section.querySelectorAll('[role="status"], [aria-live]')]
            .map((node) => node.textContent)
            .join(" "),
        ).not.toContain(liveReadout);
      }
    } finally {
      await act(async () => acknowledge.resolve());
    }
  });

  it("refuses an install when the host changed while the dialog was open", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(stagedTarget());
    world.handlers.dialog = async () => {
      // Another client staged a different build behind this dialog.
      await world.set(
        hostState({
          phase: "staged",
          revision: 3,
          stagedHandle: "handle-2",
          provenance: build(other),
        }),
      );
      return true;
    };
    await mount(world);
    await click("Install aaaaaaa");
    expect(world.requests).toEqual([]);
    expect(buttons()).toEqual([]);
    expect(status()).toContain("changed");
  });

  it("does not resend an install whose response was lost when source or revision moves", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(stagedTarget());
    world.handlers.run = async () => AsyncResult.failure(Cause.fail(new Error("socket closed")));
    await mount(world);
    await click("Install aaaaaaa");
    expect(world.requests).toHaveLength(1);
    expect(container.querySelectorAll("button:not([aria-disabled=true])")).toHaveLength(0);
    expect(status()).toContain("may have been accepted");
    await act(() => container.querySelector("button")!.focus());
    await expect
      .element(page.getByRole("tooltip"))
      .toHaveTextContent(
        "The request may have been accepted. Its effect is unknown. This host cannot provide a bound receipt; nothing will be resent.",
      );
    await userEvent.keyboard("{Enter} ");
    expect(world.requests).toHaveLength(1);
    expect(world.dialogs).toHaveLength(1);
    // The same staged state is not evidence that the install failed.
    await world.set(stagedTarget(2));
    expect(container.querySelectorAll("button:not([aria-disabled=true])")).toHaveLength(0);
    // Source equality and revision movement cannot prove the original operation outcome.
    await world.set(
      hostState({
        phase: "committed",
        revision: 5,
        installedSource: { repository: "Jones-Systems/Jones-Code", sha: target, tree: target },
      }),
    );
    expect(buttons()).toEqual([]);
    expect(status()).toContain("may have been accepted");
    expect(world.requests).toHaveLength(1);
    expect(world.dialogs).toHaveLength(1);
    await root.rerender(null);
    await mount(world);
    await world.set(stagedTarget(6));
    expect(container.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
    await click("Install aaaaaaa");
    expect(status()).toContain("may have been accepted");
    expect(world.requests).toHaveLength(1);
  });

  it("stays in the notice with the host's progress while a download transitions", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(hostState());
    let finish: (result: AtomCommandResult<JonesUpdateState | null, unknown>) => void = () => {};
    world.handlers.run = () => new Promise((resolve) => (finish = resolve));
    await mount(world);
    await click("Download aaaaaaa");
    // A second click while the request is outstanding must not send another.
    expect(buttons()).toEqual(["Downloading…"]);
    expect(container.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
    await click("Downloading…");
    expect(world.requests).toHaveLength(1);
    const downloading = hostState({
      phase: "downloading",
      revision: 2,
      message: "Downloading build",
      capability: { ...hostState().capability, downloadProgress: 1 },
      downloadProgress: {
        receivedBytes: 512,
        totalBytes: 1024,
        bytesPerSecond: 256,
        stalled: false,
      },
    });
    await world.set(downloading);
    expect(container.textContent).not.toContain("512 B");
    await world.set({ ...downloading, provenance: build(target) });
    expect(buttons()).toEqual(["Downloading…"]);
    expect(container.textContent).toContain("512 B of 1.0 KB, 256 B/s");
    await act(async () => {
      await world.set(stagedTarget(3));
      finish(AsyncResult.success(stagedTarget(3)));
    });
    expect(buttons()).toEqual(["Install aaaaaaa"]);
    await world.set(
      hostState({
        phase: "checking",
        revision: 4,
        stagedHandle: "handle-1",
        provenance: build(target),
      }),
    );
    expect(buttons()).toEqual([]);
    expect(status()).toBe("checking");
  });

  it("shows the refusal when a download stages another source than the target", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(hostState());
    world.handlers.run = async () => {
      const wrong = hostState({
        phase: "staged",
        revision: 2,
        stagedHandle: "handle-9",
        provenance: build(other),
      });
      await world.set(wrong);
      return AsyncResult.success(wrong);
    };
    await mount(world);
    await click("Download aaaaaaa");
    expect(status()).toContain("did not confirm the selected download");
    expect(buttons()).toEqual([]);
  });

  it("reports a host refusal and a failed download without installing anything", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(hostState());
    world.handlers.run = async () =>
      AsyncResult.success(
        hostState({ phase: "blocked", message: "Candidate is not newer than installed." }),
      );
    await mount(world);
    await click("Download aaaaaaa");
    expect(status()).toBe("Candidate is not newer than installed.");
    world.handlers.run = async () => AsyncResult.failure(Cause.fail(new Error("timeout")));
    await click("Download aaaaaaa");
    expect(status()).toContain("may have been accepted");
    expect(world.requests.every((request) => request.action === "downloadExact")).toBe(true);
  });

  it("lets an older host download only an offer that already is the target", async () => {
    await using _fixture = await setupFixture1();
    const legacy = { check: true, download: true, install: true };
    const mismatch = createHost(hostState({ capability: legacy }));
    await mount(mismatch);
    expect(buttons()).toEqual([]);
    expect(status()).toContain("bbbbbbb");
    expect(mismatch.requests).toEqual([]);
    await act(async () => root.unmount());
    root = renderDisposables.use(await renderScreen(null, { container, router: false }));

    const match = createHost(hostState({ capability: legacy, provenance: build(target, 42) }));
    match.handlers.run = async () => AsyncResult.success(hostState({ phase: "downloading" }));
    await mount(match);
    await click("Download aaaaaaa");
    expect(match.requests).toEqual([
      { action: "download", input: { artifactId: 42, sourceSha: target } },
    ]);
  });

  it("confirms replacement once and holds a lost response across selection changes", async () => {
    await using _fixture = await setupFixture1();
    const staged = hostState({
      environmentId,
      phase: "staged",
      stagedHandle: "old-handle",
      capability: {
        check: true,
        download: true,
        install: true,
        exactSource: true,
        replaceStaged: true,
      },
    });
    const world = createHost(staged);
    await mount(world, { allowReplace: true, allowInstall: false, buttonLabel: "Match laptop" });
    world.handlers.dialog = async () => false;
    await click("Match laptop");
    expect(world.requests).toEqual([]);
    world.handlers.dialog = async () => true;
    world.handlers.run = async () => AsyncResult.failure(Cause.fail(new Error("response lost")));
    await click("Match laptop");
    expect(status()).toContain("effect is unknown");
    expect(world.requests).toHaveLength(1);
    expect(world.dialogs.at(-1)).toContain("Nothing installs until you choose Install");
    await click("Match laptop");
    expect(world.requests).toHaveLength(1);
    expect(container.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
    await act(() => container.querySelector("button")!.focus());
    await expect
      .element(page.getByRole("tooltip"))
      .toHaveTextContent(
        "The request may have been accepted. Its effect is unknown. This host cannot provide a bound receipt; nothing will be resent.",
      );
    expect(container.querySelector("button")?.getAttribute("aria-describedby")).toBe(
      page.getByRole("tooltip").element().id,
    );
    await userEvent.keyboard("{Enter} ");
    expect(world.requests).toHaveLength(1);
    expect(world.dialogs).toHaveLength(2);
    expect(world.requests[0]).toMatchObject({
      action: "downloadExact",
      input: {
        targetSource: target,
        replace: {
          environmentId,
          currentVersion,
          expectedInstalledSource: staged.installedSource!.sha,
          stagedHandle: "old-handle",
          sourceSha: other,
          operationId: expect.any(String),
        },
      },
    });
    const replacement = world.requests[0];
    if (replacement?.action !== "downloadExact") throw new Error("Expected exact download");
    expect(replacement.input.replace?.operationId).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    await world.set({ ...staged, stagedHandle: "new-handle" });
    await click("Match laptop");
    expect(world.requests).toHaveLength(1);
    expect(world.requests.every((request) => request.action === "downloadExact")).toBe(true);
    await root.rerender(null);
    await mount(world, {
      targetSource: "c".repeat(40),
      allowReplace: true,
      allowInstall: false,
      buttonLabel: "Match laptop",
    });
    expect(container.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
    await click("Match laptop");
    expect(world.requests).toHaveLength(1);
    expect(world.dialogs).toHaveLength(2);
  });

  it("refuses replacement if the laptop target or selected host binding changes during confirmation", async () => {
    await using _fixture = await setupFixture1();
    const staged = hostState({
      environmentId,
      phase: "staged",
      stagedHandle: "old-handle",
      capability: {
        check: true,
        download: true,
        install: true,
        exactSource: true,
        replaceStaged: true,
      },
    });
    const world = createHost(staged);
    let laptopSource: string | undefined = target;
    await mount(world, {
      allowReplace: true,
      readTargetSource: () => laptopSource,
      buttonLabel: "Match laptop",
    });
    world.handlers.dialog = async () => {
      laptopSource = undefined;
      return true;
    };
    await click("Match laptop");
    expect(status()).toContain("laptop's verified installed build changed");
    expect(world.requests).toEqual([]);
    laptopSource = target;
    world.handlers.dialog = async () => {
      await world.set({ ...staged, currentVersion: "changed" });
      return true;
    };
    await click("Match laptop");
    expect(status()).toContain("changed while this was pending");
    expect(world.requests).toEqual([]);
  });

  it.each(["read-only", "refused", "replaced", "revised"] as const)(
    "refuses exact-source replacement with a %s native plan despite a matching Laptop gate",
    async (mode) => {
      await using _fixture = await setupFixture1();
      const laptop = EnvironmentId.make("replacement-laptop");
      const now = "2026-11-19T14:00:00.000Z";
      const current = startPlan({
        planId: "11111111-1111-4111-8111-111111111111",
        target: {
          repository: "Jones-Systems/Jones-Code",
          sourceSha: target,
          sourceTree: target,
          version: currentVersion,
        },
        origin: "connections",
        from: { version: currentVersion },
        laptopEnvironmentId: laptop,
        select: [],
        now,
      });
      const evidence = {
        environmentId: laptop,
        observedAt: now,
        activationBlocked: false,
        committedTransactionId: "committed",
        activeGeneration: "generation",
        activeSource: target,
        activeTree: target,
      };
      const message =
        mode === "read-only"
          ? "Saved plans are read-only."
          : mode === "refused"
            ? "Reading saved plans was refused."
            : "The verified Laptop plan changed.";
      const result: JonesInstallPlanResult = {
        state: {
          schema: 1,
          documentRevision: 1,
          last: null,
          view: { complete: false },
          current: {
            ...current,
            laptop: {
              ...current.laptop,
              gate: {
                openedAt: now,
                basis: "plan-install",
                transactionId: "committed",
                activeGeneration: "generation",
                activeSource: target,
                activeTree: target,
              },
            },
          },
          laptop: evidence,
          ...(mode === "read-only" ? { readOnly: { code: "invalid", message } } : {}),
        },
        ...(mode === "refused" ? { refused: { code: "storage", message } } : {}),
      };
      const unreachable = vi.fn(async () => {
        throw new Error("Unexpected mutation.");
      });
      let latest = result;
      const installPlan = vi.fn(async () => latest);
      const bridge = { installPlan, getUpdateState: unreachable, onUpdateState: () => () => {} };
      vi.stubGlobal("desktopBridge", bridge);
      const unbind = bindInstallPlanServices(
        {
          bridge,
          devices: () => [],
          observe: unreachable,
          legacy: unreachable,
          operation: unreachable,
          stop: unreachable,
          host: unreachable,
          confirm: unreachable,
          chooseRecovery: unreachable,
          now: Date.now,
        },
        createInstallStatusStore(),
      );
      try {
        const world = createHost(
          hostState({
            environmentId,
            phase: "staged",
            stagedHandle: "old-handle",
            capability: {
              check: true,
              download: true,
              install: true,
              exactSource: true,
              replaceStaged: true,
            },
          }),
        );
        await mount(world, {
          allowReplace: true,
          allowInstall: false,
          buttonLabel: "Match laptop",
        });
        world.handlers.dialog = async () => {
          if (mode !== "replaced" && mode !== "revised") return true;
          const reviewed = result.state.current!;
          latest = {
            state: {
              ...result.state,
              documentRevision: 2,
              current:
                mode === "replaced"
                  ? { ...reviewed, planId: "22222222-2222-4222-8222-222222222222" }
                  : { ...reviewed, revision: reviewed.revision + 1 },
            },
          };
          return true;
        };
        await click("Match laptop");
        await expect.poll(status).toContain(message);
        const changesDuringReview = mode === "replaced" || mode === "revised";
        expect(world.dialogs).toHaveLength(changesDuringReview ? 1 : 0);
        expect(installPlan.mock.calls).toHaveLength(changesDuringReview ? 2 : 1);
        expect(world.requests).toEqual([]);
        expect(unreachable).not.toHaveBeenCalled();
      } finally {
        unbind();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    "replace",
    "running-changed",
    "follower",
    "follower-staged",
    "no-directive",
    "ordinary-follower",
  ] as const)("uses verified Match laptop authority with no current plan (%s)", async (mode) => {
    await using _fixture = await setupFixture1();
    const laptop = EnvironmentId.make("match-laptop");
    const now = "2026-11-26T17:00:00.000Z";
    const generation = "a".repeat(64);
    const enrollmentId = "11111111-1111-4111-8111-111111111111";
    const enrolled =
      mode === "follower" ||
      mode === "follower-staged" ||
      mode === "no-directive" ||
      mode === "ordinary-follower";
    const result: JonesInstallPlanResult = {
      state: {
        schema: 1,
        current: null,
        last: null,
        clientCommands: 1,
        view: { complete: false, matchRunningLaptop: 1 },
        laptop: {
          environmentId: laptop,
          observedAt: now,
          activationBlocked: false,
          committedTransactionId: "committed",
          activeGeneration: generation,
          activeSource: target,
          activeTree: target,
          activeVersion: currentVersion,
        },
      },
    };
    let changeGeneration = false;
    const installPlan = vi.fn(
      async (_request: JonesInstallPlanRequest): Promise<JonesInstallPlanResult> =>
        changeGeneration
          ? {
              state: {
                ...result.state,
                laptop: { ...result.state.laptop, activeGeneration: "b".repeat(64) },
              },
            }
          : result,
    );
    const unexpected = vi.fn(async () => {
      throw new Error("Unexpected direct host dispatch");
    });
    const world = createHost(
      hostState({
        capability: {
          check: true,
          download: true,
          install: true,
          exactSource: true,
          replaceStaged: true,
          operations: 1,
        },
        ...(mode !== "follower" && mode !== "no-directive"
          ? { phase: "staged", stagedHandle: "old-handle" }
          : {}),
        ...(enrolled ? { policy: { role: "follower", leaderSource: other } } : {}),
      }),
    );
    const device: InstallStatusDevice = {
      ...world.host.snapshot,
      environmentId,
      label: "Server",
      fleetStatus: enrolled
        ? {
            environmentId,
            operationProtocol: 1 as const,
            ...(mode === "no-directive" ? {} : { planDirectiveProtocol: 1 as const }),
            operation: null,
            update: world.host.snapshot.observation.state,
            enrollment: {
              environmentId,
              enrollmentId,
              enabled: true,
              continueRunningThreads: false,
            },
          }
        : null,
    };
    const bridge = { installPlan, getUpdateState: unexpected, onUpdateState: () => () => {} };
    vi.stubGlobal("desktopBridge", bridge);
    const unbind = bindInstallPlanServices(
      {
        bridge,
        devices: () => [device],
        observe: async () => device,
        legacy: unexpected,
        operation: unexpected,
        stop: unexpected,
        host: unexpected,
        confirm: unexpected,
        chooseRecovery: unexpected,
        now: () => Date.parse(now),
      },
      createInstallStatusStore(),
    );
    try {
      await mount(world, {
        allowReplace: true,
        allowInstall: false,
        buttonLabel: "Match laptop",
        ...(mode === "ordinary-follower" ? {} : { matchRunningGeneration: generation }),
      });
      world.handlers.dialog = async () => {
        changeGeneration = mode === "running-changed";
        return true;
      };
      world.handlers.run = async () => AsyncResult.success(stagedTarget());
      await click("Match laptop");
      const mutations = installPlan.mock.calls
        .map(([request]) => request)
        .filter((r) => r.type !== "read");
      if (mode === "replace") {
        expect(world.dialogs).toHaveLength(1);
        expect(world.requests).toEqual([
          {
            action: "downloadExact",
            input: {
              targetSource: target,
              replace: {
                stagedHandle: "old-handle",
                sourceSha: other,
                environmentId,
                currentVersion,
                expectedInstalledSource: "e".repeat(40),
                operationId: expect.any(String),
              },
            },
          },
        ]);
        expect(mutations).toEqual([]);
      } else {
        expect(world.requests).toEqual([]);
        expect(world.dialogs).toHaveLength(mode === "running-changed" ? 1 : 0);
        if (mode === "follower" || mode === "follower-staged") {
          expect(mutations).toEqual([
            expect.objectContaining({
              type: "start",
              expectedRunningGeneration: generation,
              target: {
                repository: "Jones-Systems/Jones-Code",
                sourceSha: target,
                sourceTree: target,
                version: currentVersion,
              },
              select: [
                { environmentId, label: "Server", route: "follower-operations", enrollmentId },
              ],
            }),
          ]);
        } else {
          expect(mutations).toEqual([]);
          await expect
            .poll(status)
            .toContain(
              mode === "ordinary-follower"
                ? "follows its laptop"
                : mode === "no-directive"
                  ? "needs plan directive support"
                  : "verified running build changed",
            );
        }
      }
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      unbind();
      vi.unstubAllGlobals();
    }
  });

  it("keeps Match laptop visible and guards activation when state or replacement capability is unavailable", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(null);
    await mount(world, {
      allowReplace: true,
      allowInstall: false,
      buttonLabel: "Match laptop",
      compact: true,
    });
    expect(buttons()).toEqual(["Match laptop"]);
    expect(container.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
    await click("Match laptop");
    await world.set(hostState({ environmentId, phase: "staged", stagedHandle: "old-handle" }));
    await click("Match laptop");
    expect(container.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
    expect(world.requests).toEqual([]);
  });

  it("offers nothing while the host observation is stale or the host has no updater", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(hostState());
    await mount(world);
    await world.set(hostState(), "stale");
    expect(buttons()).toEqual([]);
    expect(status()).toContain("Waiting");
    await world.set(null);
    expect(status()).toContain("does not support Jones updates");
    expect(world.requests).toEqual([]);
  });
});

describe("performExactSourceStep", () => {
  it("keeps interruption after possible dispatch unknown", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(stagedTarget());
    world.handlers.run = async () => AsyncResult.failure(Cause.interrupt());
    const outcome = await performExactSourceStep({
      environmentId,
      label: "Mac Mini",
      targetSource: target,
      step: {
        kind: "install",
        input: { stagedHandle: "handle-1", environmentId, currentVersion },
      },
      host: world.host,
    });
    expect(outcome).toMatchObject({ kind: "unknown" });
  });

  it("records the revision an unknown install was sent against", async () => {
    await using _fixture = await setupFixture1();
    const world = createHost(stagedTarget(6));
    world.handlers.run = () => Promise.reject(new Error("connection reset"));
    const outcome = await performExactSourceStep({
      environmentId,
      label: "Mac Mini",
      targetSource: target,
      step: {
        kind: "install",
        input: { stagedHandle: "handle-1", environmentId, currentVersion },
      },
      host: world.host,
    });
    expect(outcome).toMatchObject({
      kind: "unknown",
      unresolvedInstall: { stagedHandle: "handle-1", revision: 6 },
    });
  });
});

describe("Connections install confirmation", () => {
  it("cancels without sending and rechecks the selection and permission after confirmation", async () => {
    environmentId = EnvironmentId.make(`exact-source-host-${++sequence}`);
    const staged = { ...stagedTarget(), environmentId };
    const world = createHost(staged);
    const input = { environmentId, currentVersion, stagedHandle: "handle-1" };
    world.handlers.dialog = async () => false;
    expect(
      await performConfirmedInstall({ input, host: world.host, label: "Mac Mini" }),
    ).toBeNull();
    expect(world.requests).toEqual([]);
    world.handlers.dialog = async () => {
      await world.set({ ...staged, stagedHandle: "changed" });
      return true;
    };
    expect(await performConfirmedInstall({ input, host: world.host, label: "Mac Mini" })).toContain(
      "Nothing was sent",
    );
    expect(world.requests).toEqual([]);
    await world.set(staged);
    world.handlers.dialog = async () => true;
    world.handlers.run = async () => AsyncResult.success({ ...staged, phase: "installing" });
    expect(
      await performConfirmedInstall({ input, host: world.host, label: "Mac Mini" }),
    ).toBeNull();
    expect(world.requests).toEqual([{ action: "install", input }]);
  });
});
