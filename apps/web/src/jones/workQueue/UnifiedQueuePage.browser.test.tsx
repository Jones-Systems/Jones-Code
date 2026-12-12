/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, fakeTimers, render as renderScreen, type Screen } from "../../../test/render";
import { useEffect, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";
import {
  EnvironmentId,
  ThreadId,
  type VoiceReviewDraft,
  type VoiceReviewRecentEntry,
  type WorkQueueMetadataResult,
  type VoiceReviewRecentList,
} from "@t3tools/contracts";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import {
  newPersonalWorkstream,
  WorkstreamsPersonalError,
  type AssignPersonalWorkstreamInput,
  type AssignResult,
  type PersonalWorkstreamsSnapshot,
} from "@t3tools/contracts/jones/workstreamsPersonal";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { toastManager } from "../../components/ui/toast";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import {
  bindPersonalWorkstreams,
  personalWorkstreamsController,
} from "../../state/workstreamsPersonal";

// These fixtures supply their own sources. Local discovery would retry on the prompt clock.
vi.mock(import("~/localEnvironment"), () => ({ isLocalEnvironmentDisabled: () => true }));

const fixture = vi.hoisted(() => ({
  environments: [
    {
      environmentId: "alpha",
      label: "Alpha",
      entry: { enabled: true },
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { workQueueMetadata: true } } },
    },
    {
      environmentId: "beta",
      label: "Beta",
      entry: { enabled: true },
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { workQueueMetadata: true } } },
    },
  ],
  voiceList: vi.fn(),
  holdRead: vi.fn(),
  holdUpdate: vi.fn(),
  voiceGet: vi.fn(),
  voiceMutation: vi.fn(),
  selfIdentity: vi.fn(),
  recent: null as VoiceReviewRecentList | null,
  mounts: new Map<string, number>(),
  blockerOptions: null as null | {
    shouldBlockFn: () => boolean;
    enableBeforeUnload: () => boolean;
  },
  blockerStatus: "idle" as "idle" | "blocked",
  reset: vi.fn(),
  proceed: vi.fn(),
  load: vi.fn<() => Promise<WorkQueueMetadataResult>>(),
  recentRead: vi.fn<() => Promise<VoiceReviewRecentList>>(),
  registryRead: vi.fn<() => Promise<unknown>>(),
  workstreamsRead: vi.fn<() => Promise<unknown>>(),
  // Render the real Pending stage instead of the stand-in below.
  realPending: false,
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: fixture.environments }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useBlocker: (options: NonNullable<typeof fixture.blockerOptions>) => {
    fixture.blockerOptions = options;
    return { status: fixture.blockerStatus, reset: fixture.reset, proceed: fixture.proceed };
  },
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: false,
}));
vi.mock("../../components/ui/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/ui/sidebar")>()),
  SidebarInset: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("./useWorkQueueMetadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useWorkQueueMetadata")>()),
  useWorkQueueMetadata: () => fixture.load,
}));
vi.mock("../../components/voiceReview/useVoiceReview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/voiceReview/useVoiceReview")>()),
  useVoiceReviewHoldSettings: () => ({ read: fixture.holdRead, update: fixture.holdUpdate }),
  useVoiceReview: () => ({
    fetchList: fixture.voiceList,
    fetchSelfIdentity: fixture.selfIdentity,
    transport: {
      get: fixture.voiceGet,
      mutate: fixture.voiceMutation,
      sendOptions: async () => null,
      sendReviewed: vi.fn(),
    },
    review: {
      recent: () => fixture.recentRead(),
      registry: () => fixture.registryRead(),
      workstreams: () => fixture.workstreamsRead(),
      diagnostics: vi.fn(),
      correctAssociation: vi.fn(),
    },
  }),
}));
vi.mock("../../components/voiceReview/VoiceReviewPage", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../components/voiceReview/VoiceReviewPage")>();
  type Props = Parameters<typeof actual.EnvironmentVoiceReview>[0];
  const StandIn = ({ environmentId, pane, unavailable, onDirtyChange, onReleased }: Props) => {
    const [text, setText] = useState("");
    const [uncertain, setUncertain] = useState(false);
    useEffect(() => {
      fixture.mounts.set(environmentId, (fixture.mounts.get(environmentId) ?? 0) + 1);
    }, [environmentId]);
    useEffect(() => {
      onDirtyChange?.(text !== "" || uncertain);
      return () => onDirtyChange?.(false);
    }, [onDirtyChange, text, uncertain]);
    return (
      <div hidden={pane !== "pending"}>
        <textarea
          aria-label={`Edit ${environmentId}`}
          value={text}
          disabled={unavailable}
          onChange={(event) => setText(event.target.value)}
        />
        <button type="button" onClick={() => setText("")}>
          Clean {environmentId}
        </button>
        <button type="button" onClick={() => setUncertain(true)}>
          Uncertain {environmentId}
        </button>
        <button type="button" onClick={() => onReleased?.()}>
          Release {environmentId}
        </button>
        {uncertain ? <p>Action outcome unknown for {environmentId}</p> : null}
      </div>
    );
  };
  return {
    ...actual,
    EnvironmentVoiceReview: (props: Props) =>
      fixture.realPending ? <actual.EnvironmentVoiceReview {...props} /> : <StandIn {...props} />,
  };
});

import {
  threadRegistrySnapshotFixture,
  threadRegistryWorkstreamsFixture,
  voiceReviewRecentFixture,
} from "@t3tools/client-runtime/voice-review/fixtures";
import { UnifiedQueuePage } from "./UnifiedQueuePage";

describe("Prompts environment composition", () => {
  let root: Screen;
  let renderDisposables: AsyncDisposableStack;
  let container: HTMLDivElement;
  let originals: typeof fixture.environments;

  async function setupFixture1() {
    const { classList } = document.body;
    const alreadyDisabled = classList.contains("no-transitions");
    classList.add("no-transitions");
    const stack = new AsyncDisposableStack();
    renderDisposables = stack;
    stack.defer(async () => {
      await act(async () => root.unmount());
      container.remove();
      fixture.environments = originals;
      vi.unstubAllGlobals();
      if (!alreadyDisabled) classList.remove("no-transitions");
    });
    try {
      originals = structuredClone(fixture.environments);
      fixture.mounts.clear();
      fixture.recent = null;
      fixture.realPending = false;
      fixture.recentRead.mockReset().mockImplementation(async () => {
        if (fixture.recent === null) throw new Error("Recent prompts unavailable");
        return fixture.recent;
      });
      fixture.registryRead
        .mockReset()
        .mockResolvedValue({ threads: [], partial: false, unavailable: [] });
      fixture.workstreamsRead.mockReset().mockResolvedValue({ workstreams: [] });
      fixture.selfIdentity.mockReset();
      fixture.voiceList.mockReset().mockResolvedValue({ drafts: [] });
      fixture.holdRead.mockReset().mockResolvedValue(null);
      fixture.holdUpdate.mockReset();
      fixture.voiceGet.mockReset();
      fixture.voiceMutation.mockReset();
      fixture.blockerStatus = "idle";
      fixture.blockerOptions = null;
      fixture.load
        .mockReset()
        .mockResolvedValue({ status: "unconfigured", reason: "not_configured" });
      fixture.reset.mockReset().mockImplementation(async () => {
        fixture.blockerStatus = "idle";
        await root.rerender(<UnifiedQueuePage />);
      });
      fixture.proceed.mockReset().mockImplementation(() => root.rerender(<p>Destination</p>));
      container = document.createElement("div");
      document.body.append(container);
      root = renderDisposables.use(await renderScreen(null, { container, router: false }));

      return stack;
    } catch (error) {
      await stack.disposeAsync();
      throw error;
    }
  }

  function sentAssignmentFixture(conflict = false) {
    const alpha = EnvironmentId.make("alpha");
    const beta = EnvironmentId.make("beta");
    const threadId = ThreadId.make("unassigned-thread");
    const timestamp = "2026-11-17T00:00:00.000Z";
    const workstream = (id: string, name: string) =>
      newPersonalWorkstream({ id, name, orderKey: "n", now: timestamp, origin: "test" });
    const local = workstream("local", "Local Workstream");
    const winner = workstream("winner", "Manual winner");
    const remote = workstream("remote", "Other environment");
    const unassigned = { threadId, workstreamId: null, revision: 2, updatedAt: timestamp };
    const current: PersonalWorkstreamsSnapshot = {
      environmentId: alpha,
      sequence: 2,
      importIssue: null,
      workstreams: [local, winner],
      assignments: [
        unassigned,
        { ...unassigned, threadId: ThreadId.make("assigned-thread"), workstreamId: winner.id },
      ],
    };
    const other: PersonalWorkstreamsSnapshot = {
      environmentId: beta,
      sequence: 1,
      importIssue: null,
      workstreams: [remote],
      assignments: [{ ...unassigned, workstreamId: remote.id }],
    };
    const assign = vi.fn((input: AssignPersonalWorkstreamInput) => {
      const assignment = {
        ...unassigned,
        workstreamId: conflict ? winner.id : (input.workstream?.id ?? null),
        revision: 3,
      };
      if (conflict) {
        return Effect.fail(
          new WorkstreamsPersonalError({
            code: "precondition_failed",
            currentAssignment: assignment,
          }),
        );
      }
      // Leave the subscription one revision behind so the test exercises immediate RPC readback.
      return Effect.succeed<AssignResult>({
        outcome: "applied",
        sequence: 3,
        assignment,
        workstream: input.workstream,
      });
    });
    const connections = [alpha, beta].map((environmentId) => ({
      environmentId,
      generation: 1,
      connected: true,
      capable: true,
      writable: environmentId === alpha,
    }));
    // Keep the other host's definition there while its replication is pending.
    let finishReplication!: () => void;
    const replication = new Promise<void>((resolve) => {
      finishReplication = resolve;
    });
    const unmountWorkstreams = appAtomRegistry.mount(personalWorkstreamsController.state);
    bindPersonalWorkstreams(
      connections,
      ({ environmentId }) =>
        ({
          "workstreamsPersonal.subscribe": () =>
            Stream.concat(Stream.succeed(environmentId === alpha ? current : other), Stream.never),
          "workstreamsPersonal.assign": assign,
          "workstreamsPersonal.put": ({ workstream }: { workstream: typeof local }) =>
            Effect.promise(() => replication).pipe(
              Effect.as({ outcome: "applied", sequence: 4, workstream }),
            ),
        }) as unknown as WsRpcProtocolClient,
    );
    fixture.environments = fixture.environments.map((environment) => ({
      ...environment,
      serverConfig: {
        environment: {
          environmentId: environment.environmentId,
          capabilities: { workQueueMetadata: true },
        },
      },
    }));
    const observedAt = Date.parse(timestamp);
    vi.setSystemTime(observedAt);
    fixture.load.mockResolvedValue({
      status: "partial",
      expires_at_ms: observedAt + 60_000,
      snapshot: {
        schema: "codex.t3-work-queue-metadata/v2",
        source: {
          queue_id: "queue",
          host_id: "alpha-host",
          environment_ref: alpha,
          exporter_instance_id: "exporter",
        },
        observed_at_ms: observedAt,
        snapshot_token: "a".repeat(64),
        coverage: "partial",
        authority_effect: "none",
        items: ["unassigned-thread", "assigned-thread", "foreign-thread", "unconfirmed-thread"].map(
          (id) => ({
            request_id: id,
            workstream_id: local.id,
            canonical_binding: null,
            entry_kind: "ordinary",
            request_kind: "initial",
            lane: "normal",
            queue_state: "waiting_remote",
            submitted_at_ms: null,
            target: {
              host_id: id === "foreign-thread" ? "different-host" : "alpha-host",
              environment_ref: alpha,
              thread_id: id,
            },
            dispatch_status: "accepted",
            native_command_status: "accepted",
            finish_line: "not_tracked",
            payload_sha256: "b".repeat(64),
            native_handoff:
              id === "unconfirmed-thread"
                ? null
                : {
                    command_id: `command-${id}`,
                    message_id: `message-${id}`,
                    command_status: "accepted",
                    correlation_status: "exact",
                    receipt_sequence: 0,
                    turn_id: `turn-${id}`,
                    turn_state: "pending",
                    observed_at_ms: observedAt - 1,
                  },
          }),
        ),
      },
    });
    return {
      assign,
      local,
      threadId,
      [Symbol.dispose]() {
        vi.useRealTimers();
        bindPersonalWorkstreams([], () => undefined);
        unmountWorkstreams();
        finishReplication();
        for (const id of [alpha, beta]) {
          localStorage.removeItem(`jones.personal-workstreams.snapshot.v1:${id}`);
        }
        localStorage.removeItem("jones.prompts.list.sent.v1");
      },
    };
  }

  async function renderSent() {
    await root.rerender(
      <AppAtomRegistryProvider>
        <UnifiedQueuePage defaultView="sent" />
      </AppAtomRegistryProvider>,
    );
    await scope("Alpha");
  }

  async function selectUnassignedThread() {
    await renderSent();
    const filter = root.getByRole("button", { name: "Unassigned", exact: true });
    const row = root.getByRole("button", { name: /unassigned-thread/ });
    for (const target of [filter, row]) {
      await expect.element(target).toBeVisible();
      await expect.element(target).toBeEnabled();
      await act(() => (target.element() as HTMLButtonElement).click());
    }
  }

  it("filters on live receipt membership and confirms assignment in the selected detail", async () => {
    await using _fixture = await setupFixture1();
    using workstreams = sentAssignmentFixture();
    await renderSent();
    await root.getByRole("button", { name: "Unassigned", exact: true }).click();
    const list = root.getByRole("group", { name: "Sent prompts list" });
    await expect
      .element(list.getByRole("list", { name: "Sent prompts list: Unassigned" }))
      .toBeVisible();
    const row = list.getByRole("button", { name: /unassigned-thread/ });
    await expect.element(row).toBeVisible();
    await expect
      .element(list.getByRole("button", { name: /foreign-thread/ }))
      .not.toBeInTheDocument();
    await expect
      .element(list.getByRole("button", { name: /unconfirmed-thread/ }))
      .not.toBeInTheDocument();
    await expect
      .element(list.getByRole("list", { name: "Sent prompts list: Manual winner" }))
      .not.toBeInTheDocument();
    await row.click();
    await root.getByRole("button", { name: "Assign Workstream" }).click();
    await expect
      .element(page.getByRole("menuitem", { name: "Other environment" }))
      .not.toBeInTheDocument();
    await page.getByRole("menuitem", { name: "Local Workstream" }).click();
    await expect
      .element(root.getByText("This prompt is assigned and has left Unassigned."))
      .toBeVisible();
    expect(workstreams.assign).toHaveBeenCalledExactlyOnceWith({
      threadId: workstreams.threadId,
      workstream: workstreams.local,
      expectedRevision: 2,
    });
    await root.getByRole("button", { name: "All", exact: true }).click();
    await expect
      .element(list.getByRole("list", { name: "Sent prompts list: Local Workstream" }))
      .toBeVisible();
    await expect
      .element(root.getByRole("button", { name: "Assign Workstream" }))
      .not.toBeInTheDocument();
  });

  it.each(["wall", "monotonic"] as const)(
    "refuses an assignment click after the %s deadline, before a throttled timer runs",
    async (clock) => {
      await using _fixture = await setupFixture1();
      using workstreams = sentAssignmentFixture();
      await selectUnassignedThread();
      await root.getByRole("button", { name: "Assign Workstream" }).click();
      const option = page.getByRole("menuitem", { name: "Local Workstream" });
      await expect.element(option).toBeVisible();
      using _clockOverride =
        clock === "monotonic"
          ? vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60_000)
          : undefined;
      if (clock === "wall") vi.setSystemTime(Date.now() + 60_000);
      await act(() => (option.element() as HTMLElement).click());
      expect(workstreams.assign).not.toHaveBeenCalled();
    },
  );

  it("refuses an assignment click when a clock correction expires the open menu's sample", async () => {
    await using _fixture = await setupFixture1();
    using workstreams = sentAssignmentFixture();
    const alpha = EnvironmentId.make("alpha");
    const now = vi.getMockedSystemTime()!.getTime();
    const bounds = { requestedAtMs: now, receivedAtMs: now };
    recordServerClock(alpha, { ...bounds, serverTimeMs: now });
    try {
      await selectUnassignedThread();
      await root.getByRole("button", { name: "Assign Workstream" }).click();
      const option = page.getByRole("menuitem", { name: "Local Workstream" });
      await expect.element(option).toBeVisible();
      recordServerClock(alpha, { ...bounds, serverTimeMs: now + 60_001 });
      await act(() => (option.element() as HTMLElement).click());
      expect(workstreams.assign).not.toHaveBeenCalled();
    } finally {
      recordServerClock(alpha, { ...bounds, serverTimeMs: undefined });
    }
  });

  it("keeps a concurrent manual winner without replaying the assignment", async () => {
    await using _fixture = await setupFixture1();
    using workstreams = sentAssignmentFixture(true);
    await selectUnassignedThread();
    await root.getByRole("button", { name: "Assign Workstream" }).click();
    await page.getByRole("menuitem", { name: "Local Workstream" }).click();
    await expect
      .element(root.getByText("This prompt is assigned and has left Unassigned."))
      .toBeVisible();
    expect(root.getByText("Manual winner", { exact: true }).elements()).toHaveLength(1);
    expect(workstreams.assign).toHaveBeenCalledOnce();
  });

  it("allows another explicit assignment after the controller throws before writing", async () => {
    await using _fixture = await setupFixture1();
    using workstreams = sentAssignmentFixture();
    using toast = vi.spyOn(toastManager, "add");
    using assign = vi.spyOn(personalWorkstreamsController, "assign").mockImplementationOnce(() => {
      throw new Error("Assignment could not start");
    });
    await selectUnassignedThread();
    const trigger = root.getByRole("button", { name: "Assign Workstream" });
    await trigger.click();
    await page.getByRole("menuitem", { name: "Local Workstream" }).click();
    expect(assign).toHaveBeenCalledOnce();
    expect(workstreams.assign).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith({
      type: "error",
      title: "Couldn’t confirm the assignment. Check the destination thread.",
    });
    await expect.element(trigger).not.toHaveAttribute("aria-disabled");
    await trigger.click();
    await page.getByRole("menuitem", { name: "Local Workstream" }).click();
    await expect
      .element(root.getByText("This prompt is assigned and has left Unassigned."))
      .toBeVisible();
    expect(workstreams.assign).toHaveBeenCalledOnce();
  });

  function setConnection(environmentId: string, phase: string) {
    fixture.environments = fixture.environments.map((environment) =>
      environment.environmentId === environmentId
        ? { ...environment, connection: { ...environment.connection, phase } }
        : environment,
    );
  }
  async function render() {
    await act(async () => root.rerender(<UnifiedQueuePage />));
  }
  function editor(id: string) {
    return container.querySelector<HTMLTextAreaElement>(`[aria-label="Edit ${id}"]`)!;
  }
  async function edit(id: string, value: string) {
    await act(async () => {
      const element = editor(id);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        element,
        value,
      );
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function click(text: string) {
    // Stage tabs gain a count suffix ("Queued · 1") once their sources report.
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === text || item.textContent?.startsWith(`${text} · `),
    );
    if (!button) throw new Error(`Missing button: ${text}`);
    await act(async () => button.click());
  }
  async function scope(label: string) {
    const trigger = container.querySelector<HTMLButtonElement>(
      '[aria-label="Prompts environment"]',
    )!;
    await act(async () => trigger.click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    const option = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
      (item) => item.textContent === label,
    );
    if (!option) throw new Error(`Missing environment: ${label}`);
    await act(async () => option.click());
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  }
  /** Opens the Sources summary and returns its per-server details. */
  async function sourceDetails() {
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label^="Prompt sources:"]');
    if (!trigger) throw new Error("Missing Sources summary");
    await act(async () => trigger.click());
    const popup = await vi.waitFor(() => {
      const element = document.querySelector('[aria-label="Prompt sources"]');
      expect(element).not.toBeNull();
      return element!;
    });
    const text = popup.textContent ?? "";
    await act(async () => trigger.click());
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="Prompt sources"]')).toBeNull(),
    );
    return text;
  }
  function groups() {
    return [...container.querySelectorAll('section[aria-label$=" prompts"]')].map((element) =>
      element.getAttribute("aria-label"),
    );
  }
  async function navigate() {
    await act(async () => {
      if (fixture.blockerOptions!.shouldBlockFn()) {
        fixture.blockerStatus = "blocked";
        await root.rerender(<UnifiedQueuePage />);
      } else {
        await fixture.proceed();
      }
    });
  }

  it("shows one configured source across all stages without offering unconfigured servers", async () => {
    await using _fixture = await setupFixture1();
    fixture.environments[0]!.label = "VPS";
    fixture.environments[1]!.label = "Mac Mini";
    fixture.voiceList
      .mockResolvedValueOnce({ drafts: [] })
      .mockRejectedValueOnce({ _tag: "VoiceReviewNotConfiguredError" });
    await render();
    expect(groups()).toEqual(["VPS prompts"]);
    expect(container.querySelector('[aria-label="Prompts environment"]')).toBeNull();
    expect(container.querySelector('[aria-label="Mac Mini prompts"]')).toBeNull();
    for (const stage of ["Queued", "Sent", "Pending"]) {
      await click(stage);
      expect(groups()).toEqual(["VPS prompts"]);
      expect(container.querySelector('[aria-label="Mac Mini prompts"]')).toBeNull();
    }
  });

  it("defaults to All and groups environments across All → single → All without remounting the retained editor", async () => {
    await using _fixture = await setupFixture1();
    await render();
    expect(groups()).toEqual(["Alpha prompts", "Beta prompts"]);
    expect(container.querySelector("header")!.textContent).toContain(
      "Prompts/All prompt sourcesPendingQueuedSent",
    );
    expect(
      container.querySelector('header [data-slot="toggle-group"]')?.getAttribute("data-size"),
    ).toBe("segmented");
    const alpha = editor("alpha");
    await scope("Alpha");
    expect(groups()).toEqual(["Alpha prompts"]);
    expect(editor("alpha")).toBe(alpha);
    await scope("All prompt sources");
    expect(groups()).toEqual(["Alpha prompts", "Beta prompts"]);
    expect(editor("alpha")).toBe(alpha);
    expect(fixture.mounts.get("alpha")).toBe(1);
    expect(fixture.mounts.get("beta")).toBe(2);
  });

  it("allows narrowing around a dirty retained environment and preserves its guard when All returns", async () => {
    await using _fixture = await setupFixture1();
    await render();
    await edit("alpha", "Keep Alpha text");
    await scope("Alpha");
    expect(container.textContent).not.toContain("Leave Prompts?");
    expect(editor("alpha").value).toBe("Keep Alpha text");
    expect(fixture.blockerOptions!.enableBeforeUnload()).toBe(true);
    await scope("All prompt sources");
    expect(editor("alpha").value).toBe("Keep Alpha text");
    expect(fixture.blockerOptions!.shouldBlockFn()).toBe(true);
  });

  it("cancels a scope change without losing text, then discards only the removed environment", async () => {
    await using _fixture = await setupFixture1();
    await render();
    await edit("alpha", "Alpha draft");
    await edit("beta", "Beta draft");
    const alpha = editor("alpha");
    await scope("Alpha");
    expect(container.textContent).toContain("Leave Prompts?");
    expect(groups()).toHaveLength(2);
    await click("Keep reviewing");
    expect(editor("beta").value).toBe("Beta draft");
    await scope("Alpha");
    await click("Leave Prompts");
    expect(groups()).toEqual(["Alpha prompts"]);
    expect(editor("alpha")).toBe(alpha);
    expect(editor("alpha").value).toBe("Alpha draft");
    expect(fixture.blockerOptions!.shouldBlockFn()).toBe(true);
    await scope("All prompt sources");
    expect(editor("beta").value).toBe("");
    expect(editor("alpha").value).toBe("Alpha draft");
  });

  it("keeps the second environment dirty when the first is cleaned", async () => {
    await using _fixture = await setupFixture1();
    await render();
    await edit("alpha", "Alpha draft");
    await edit("beta", "Beta draft");
    await click("Clean alpha");
    expect(fixture.blockerOptions!.shouldBlockFn()).toBe(true);
    await scope("Alpha");
    expect(container.textContent).toContain("Leave Prompts?");
    await click("Keep reviewing");
    await click("Clean beta");
    expect(fixture.blockerOptions!.shouldBlockFn()).toBe(false);
    expect(fixture.blockerOptions!.enableBeforeUnload()).toBe(false);
    await scope("Alpha");
    expect(groups()).toEqual(["Alpha prompts"]);
  });

  it("protects dirty navigation and preserves uncertain child state across every pane", async () => {
    await using _fixture = await setupFixture1();
    await render();
    await edit("beta", "Beta navigation draft");
    await click("Uncertain alpha");
    const alpha = editor("alpha");
    const beta = editor("beta");
    for (const label of ["Queued", "Sent", "Pending"]) await click(label);
    expect(editor("alpha")).toBe(alpha);
    expect(editor("beta")).toBe(beta);
    expect(container.textContent).toContain("Action outcome unknown for alpha");
    await navigate();
    expect(container.textContent).toContain("Leave Prompts?");
    await click("Keep reviewing");
    expect(fixture.reset).toHaveBeenCalledOnce();
    expect(editor("beta").value).toBe("Beta navigation draft");
    expect(fixture.blockerOptions!.shouldBlockFn()).toBe(true);
    await navigate();
    await click("Leave Prompts");
    expect(fixture.proceed).toHaveBeenCalledOnce();
    expect(container.textContent).toBe("Destination");
  });

  it("moves only a proved linked delivery from Queued to one Sent row", async () => {
    await using _fixture = await setupFixture1();
    fixture.environments = [
      {
        ...fixture.environments[0]!,
        serverConfig: {
          environment: { environmentId: "alpha", capabilities: { workQueueMetadata: true } },
        },
      } as (typeof fixture.environments)[number],
    ];
    fixture.recent = {
      ...voiceReviewRecentFixture,
      entries: [
        {
          ...voiceReviewRecentFixture.entries[0]!,
          text: "Linked prompt text",
          queue_delivery_links: {
            status: "ready",
            reason: null,
            unlinked_delivery_count: 0,
            deliveries: [
              {
                delivery_id: "delivery",
                queue_request_id: "request",
                payload_sha256: "b".repeat(64),
                destination: {
                  backend: "t3",
                  instance: "opaque-instance",
                  thread_id: "thread",
                  project_id: null,
                },
              },
            ],
          },
        },
      ],
    };
    fixture.load.mockResolvedValue({
      status: "partial",
      expires_at_ms: Date.now() + 60000,
      snapshot: {
        schema: "codex.t3-work-queue-metadata/v2",
        source: {
          queue_id: "queue",
          host_id: "host",
          environment_ref: "alpha",
          exporter_instance_id: "exporter",
        },
        observed_at_ms: Date.now(),
        snapshot_token: "a".repeat(64),
        coverage: "partial",
        authority_effect: "none",
        items: [
          {
            request_id: "request",
            workstream_id: "workstream",
            canonical_binding: null,
            entry_kind: "ordinary",
            request_kind: "initial",
            lane: "normal",
            queue_state: "waiting_remote",
            submitted_at_ms: null,
            target: { host_id: "host", environment_ref: "alpha", thread_id: "thread" },
            dispatch_status: "accepted",
            native_command_status: "accepted",
            finish_line: "not_tracked",
            payload_sha256: "b".repeat(64),
            native_handoff: {
              command_id: "command",
              message_id: "message",
              command_status: "accepted",
              correlation_status: "exact",
              receipt_sequence: 0,
              turn_id: "turn",
              turn_state: "pending",
              observed_at_ms: Date.now() - 1000,
            },
          },
        ],
      },
    });
    await render();
    await click("Queued");
    expect(container.querySelector('[aria-label="Queued prompts"] li')).toBeNull();
    expect(container.textContent).not.toContain("Linked prompt text");
    expect(container.querySelector("#queue-queued-tab")!.getAttribute("aria-label")).toBe(
      "Queued, at least 0 prompts",
    );
    await click("Sent");
    const rows = container.querySelectorAll('section[aria-label="Sent prompts"] li');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Linked prompt text");
    expect(rows[0]!.textContent).toContain("Handed off · Turn not started");
    expect(container.textContent).toContain("Coverage: partial");
    // Stage descriptions are no longer repeated above every list.
    expect(container.textContent).not.toContain("Handoff to a thread is confirmed.");
    await act(async () => rows[0]!.querySelector<HTMLButtonElement>("button")!.click());
    const detail = container.querySelector('section[aria-label="Sent prompts"] section')!;
    expect(detail.textContent).toContain("Handed to thread");
    expect(detail.textContent).toContain("Not tracked");
    expect(detail.textContent).toContain("workstream");
    expect(detail.textContent).toContain("queue ID");
    expect(container.querySelector("#queue-sent-tab")?.getAttribute("aria-label")).toBeNull();

    const replace = vi.fn();
    await act(() =>
      root.rerender(
        <UnifiedQueuePage
          navigation={{
            search: { source: "alpha", stage: "sent", prompt: "queue:missing" },
            replace,
          }}
        />,
      ),
    );
    expect(container.textContent).toContain("This prompt is not in the current sample.");
    await act(() =>
      root.rerender(
        <UnifiedQueuePage
          navigation={{
            search: {
              source: "alpha",
              stage: "sent",
              prompt: `voice:${fixture.recent?.entries[0]?.draft.id}`,
            },
            replace,
          }}
        />,
      ),
    );
    expect(container.textContent).not.toContain("This prompt is not in the current sample.");
    expect(
      container.querySelector('[aria-label="Sent prompts list"] button[aria-current]')?.textContent,
    ).toContain("Linked prompt text");

    const input = container.querySelector<HTMLInputElement>('[aria-label="Search prompts"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "no-matching-text",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("No prompts match.");
    await click("Clear filters");
    expect(input.value).toBe("");
    expect(container.textContent).not.toContain("No prompts match.");
  });

  it("keeps an active edit and its guard when the draft drops out of a capped poll", async () => {
    await using _fixture = await setupFixture1();
    const { EnvironmentVoiceReview } = await vi.importActual<
      typeof import("../../components/voiceReview/VoiceReviewPage")
    >("../../components/voiceReview/VoiceReviewPage");
    const draft = {
      ...voiceReviewRecentFixture.entries[1]!.draft,
      routing_target: "Review fixture",
    };
    const editing = { ...draft, state: "editing", revision: draft.revision + 1 } as const;
    const onDirtyChange = vi.fn<(dirty: boolean) => void>();
    fixture.voiceList.mockResolvedValue({ drafts: [draft] });
    fixture.voiceMutation
      .mockResolvedValueOnce({ draft: editing, edit_handle: "synthetic-edit" })
      .mockResolvedValueOnce({
        draft: { ...editing, state: "paused", revision: editing.revision + 1, text: "Local copy" },
        edit_handle: null,
      });
    using _timers = fakeTimers();
    await act(() =>
      root.rerender(
        <EnvironmentVoiceReview
          environmentId={EnvironmentId.make("alpha")}
          onDirtyChange={onDirtyChange}
          linkedKey={`voice:${draft.id}`}
        />,
      ),
    );
    const action = (label: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const textarea = () =>
      container.querySelector<HTMLTextAreaElement>('[aria-label="Prompt text to Review fixture"]')!;
    expect(textarea().value).toBe(draft.text);
    await act(() => textarea().focus());
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(fixture.voiceMutation).not.toHaveBeenCalled();
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea(),
        "Local copy",
      );
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(fixture.voiceMutation).toHaveBeenCalledExactlyOnceWith(draft.id, "edit-begin", {
      expected_revision: draft.revision,
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    const others = Array.from({ length: 50 }, (_, i) => ({ ...draft, id: `new-${i}` }));
    fixture.voiceList.mockResolvedValue({ drafts: others });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(textarea().value).toBe("Local copy");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain("Outside the latest Pending sample");

    fixture.voiceList.mockResolvedValue({ drafts: [editing, ...others.slice(1)] });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(textarea().value).toBe("Local copy");
    await act(() => action("Save prompt to Review fixture and stay paused").click());
    expect(fixture.voiceMutation).toHaveBeenNthCalledWith(2, draft.id, "edit-save", {
      expected_revision: editing.revision,
      edit_handle: "synthetic-edit",
      text: "Local copy",
    });
    expect(fixture.voiceMutation).toHaveBeenCalledTimes(2);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("supports arrow, Home and End tab navigation with panel labelling and retained children", async () => {
    await using _fixture = await setupFixture1();
    await render();
    const alpha = editor("alpha");
    const transitions = [
      ["pending", "ArrowRight", "queued"],
      ["queued", "End", "sent"],
      ["sent", "Home", "pending"],
      ["pending", "ArrowLeft", "sent"],
    ] as const;
    for (const [from, key, to] of transitions) {
      await act(async () =>
        container
          .querySelector(`#queue-${from}-tab`)!
          .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })),
      );
      const active = container.querySelector(`#queue-${to}-tab`)!;
      expect(active.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(active);
      expect(container.querySelector('[role="tabpanel"]')!.getAttribute("aria-labelledby")).toBe(
        active.id,
      );
      expect(editor("alpha")).toBe(alpha);
    }
    expect(container.textContent).toContain("Sent history is unavailable");
  });

  it("keeps a discovered source visible and its editor disabled after disconnect", async () => {
    await using _fixture = await setupFixture1();
    await render();
    setConnection("beta", "disconnected");
    await render();
    expect(editor("alpha").disabled).toBe(false);
    expect(editor("beta").disabled).toBe(true);
    expect(container.querySelector('[aria-label="Beta prompts"]')!.textContent).toContain(
      "This environment is disconnected",
    );
  });

  it("keeps the breadcrumb and stage tabs separate at 320 pixels", async () => {
    await using _fixture = await setupFixture1();
    const { innerWidth, innerHeight } = window;
    try {
      await page.viewport(320, 740);
      await render();
      const breadcrumb = container.querySelector('[aria-label="Prompts breadcrumb"]')!;
      const tabs = container.querySelector('[role="tablist"][aria-label="Prompt views"]')!;
      expect(breadcrumb.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        tabs.getBoundingClientRect().top,
      );
      expect(tabs.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    } finally {
      await page.viewport(innerWidth, innerHeight);
    }
  });

  it.each(["VoiceReviewForbiddenError", "VoiceReviewNotConfiguredError"])(
    "qualifies the all-sources zero when an environment is offline and voice discovery reports %s",
    async (_tag) => {
      await using _fixture = await setupFixture1();
      setConnection("beta", "disconnected");
      fixture.voiceList.mockRejectedValue({ _tag });
      fixture.load.mockResolvedValue({
        status: "ready",
        expires_at_ms: Date.now() + 60_000,
        snapshot: {
          schema: "codex.t3-work-queue-metadata/v2",
          source: {
            queue_id: "queue",
            host_id: "host",
            environment_ref: "alpha",
            exporter_instance_id: "exporter",
          },
          observed_at_ms: Date.now(),
          snapshot_token: "a".repeat(64),
          coverage: "complete",
          authority_effect: "none",
          items: [],
        },
      });
      await render();
      await click("Queued");
      expect(
        container.querySelector('[aria-label="Queued, 0 prompts, some sources unknown"]'),
      ).not.toBeNull();
      if (_tag === "VoiceReviewForbiddenError") {
        expect(container.textContent).toContain("No items in this sample.");
        expect(container.textContent).not.toContain("Nothing in the queue.");
      }
    },
  );

  it("retains read failures as unknown and allows retry to discover a configured source", async () => {
    await using _fixture = await setupFixture1();
    fixture.voiceList.mockRejectedValue({ _tag: "VoiceReviewForbiddenError" });
    fixture.load.mockRejectedValue(new Error("Offline"));
    await render();
    expect(groups()).toEqual([]);
    // One empty state carries the actionable failure; nothing claims the sources are absent.
    expect(container.textContent).toContain("Prompt sources could not be checked");
    expect(container.textContent).toContain("The work queue on Alpha could not be checked.");
    expect(container.textContent).not.toContain("Prompt review isn't set up");
    fixture.voiceList.mockResolvedValue({ drafts: [] });
    await click("Check again");
    expect(groups()).toEqual(["Alpha prompts", "Beta prompts"]);
  });

  it("shows an empty state only after every source explicitly reports absence", async () => {
    await using _fixture = await setupFixture1();
    fixture.voiceList.mockRejectedValue({ _tag: "VoiceReviewNotConfiguredError" });
    await render();
    expect(groups()).toEqual([]);
    expect(container.textContent).toContain("Prompt review isn't set up");
    expect(container.textContent).toContain("connected to Alpha, Beta.");
    // Status is summarized once, not repeated per server.
    expect(container.textContent).not.toContain("is not set up on");
    expect(await sourceDetails()).toContain("AlphaPrompt reviewNot set upWork queueNot set up");
    expect(container.querySelector('[aria-label="Alpha prompts"]')).toBeNull();
    expect(container.querySelector('[aria-label="Prompts environment"]')).toBeNull();
  });

  it("keeps a configured queue visible when its sample cannot be read", async () => {
    await using _fixture = await setupFixture1();
    fixture.voiceList.mockRejectedValue({ _tag: "VoiceReviewNotConfiguredError" });
    fixture.load.mockResolvedValue({ status: "unavailable", reason: "source_unavailable" });
    await render();
    expect(groups()).toEqual(["Alpha prompts", "Beta prompts"]);
    await click("Queued");
    expect(container.textContent).toContain("the source cannot be read");
  });

  it("does not mistake an undiscovered disconnected server for an absent source", async () => {
    await using _fixture = await setupFixture1();
    setConnection("beta", "disconnected");
    await render();
    expect(groups()).toEqual(["Alpha prompts"]);
    expect(await sourceDetails()).toContain("BetaPrompt reviewServer disconnected");
    // An offline server is not raised as a failure on the page.
    expect(container.textContent).not.toContain("need attention");
    expect(container.textContent).not.toContain("could not be checked");
    expect(fixture.voiceList).toHaveBeenCalledTimes(1);
    setConnection("beta", "connected");
    await render();
    expect(groups()).toEqual(["Alpha prompts", "Beta prompts"]);
  });

  it("allows review on a connected source while its queue check waits and another server is offline", async () => {
    await using _fixture = await setupFixture1();
    setConnection("beta", "disconnected");
    fixture.load.mockImplementation(() => new Promise(() => {}));
    await render();
    expect(groups()).toEqual(["Alpha prompts"]);
    expect(editor("alpha").disabled).toBe(false);
    await act(async () => {
      const textarea = editor("alpha");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "Review while another source is offline",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(editor("alpha").value).toBe("Review while another source is offline");
    expect(await sourceDetails()).toContain("BetaPrompt reviewServer disconnected");
    expect(fixture.load).toHaveBeenCalledTimes(1);
  });

  it("shows a connected queue before its voice check settles with another server offline", async () => {
    await using _fixture = await setupFixture1();
    setConnection("beta", "disconnected");
    fixture.voiceList.mockImplementation(() => new Promise(() => {}));
    fixture.load.mockResolvedValue({ status: "unavailable", reason: "source_unavailable" });
    await render();
    expect(groups()).toEqual(["Alpha prompts"]);
    await click("Queued");
    expect(container.textContent).toContain("the source cannot be read");
    expect(await sourceDetails()).toContain("BetaPrompt reviewServer disconnected");
    expect(fixture.voiceList).toHaveBeenCalledTimes(1);
  });

  it("explains that connected servers have no sources without blaming the offline server", async () => {
    await using _fixture = await setupFixture1();
    setConnection("beta", "disconnected");
    fixture.voiceList.mockRejectedValue({ _tag: "VoiceReviewNotConfiguredError" });
    await render();
    expect(container.textContent).toContain("Prompt review isn't set up");
    expect(container.textContent).toContain("connected to Alpha.");
    expect(container.textContent).not.toContain("offline");
    expect(container.textContent).not.toContain("Prompt sources have not all been checked.");
  });

  it.each(["VoiceReviewForbiddenError", "VoiceReviewNotConfiguredError"])(
    "keeps %s discovery honest without device setup or identity reads",
    async (_tag) => {
      await using _fixture = await setupFixture1();
      setConnection("beta", "disconnected");
      fixture.voiceList.mockRejectedValue({ _tag });
      await render();
      expect(container.textContent).not.toContain("Set up this device");
      expect(container.querySelector('[aria-label$="device setup"]')).toBeNull();
      expect(fixture.selfIdentity).not.toHaveBeenCalled();
      // A server without the advertised routes may predate prompt review: not a failure.
      expect(container.textContent).toContain("Prompt review isn't set up");
      expect(await sourceDetails()).toContain(
        _tag === "VoiceReviewNotConfiguredError"
          ? "AlphaPrompt reviewNot set up"
          : "AlphaPrompt reviewNot available on this server version",
      );
    },
  );

  it("ignores a superseded source check after disconnect and retry", async () => {
    await using _fixture = await setupFixture1();
    setConnection("beta", "disconnected");
    let rejectOld!: (error: unknown) => void;
    fixture.voiceList.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        }),
    );
    await render();
    setConnection("alpha", "disconnected");
    await render();
    setConnection("alpha", "connected");
    await render();
    expect(groups()).toEqual(["Alpha prompts"]);
    await act(async () => rejectOld({ _tag: "VoiceReviewNotConfiguredError" }));
    expect(groups()).toEqual(["Alpha prompts"]);
    expect(editor("alpha").disabled).toBe(false);
  });

  it("distinguishes an empty environment catalog from an unavailable connection", async () => {
    await using _fixture = await setupFixture1();
    fixture.environments = [];
    await render();
    expect(container.textContent).toContain("Prompt review isn't set up");
    expect(container.querySelector('[aria-label^="Prompt sources:"]')).toBeNull();
    expect(groups()).toEqual([]);
    expect(fixture.load).not.toHaveBeenCalled();
  });

  function alphaOnly() {
    fixture.environments = [
      {
        ...fixture.environments[0]!,
        serverConfig: {
          environment: { environmentId: "alpha", capabilities: { workQueueMetadata: true } },
        },
      } as (typeof fixture.environments)[number],
    ];
  }
  const linkedDelivery = {
    delivery_id: "delivery",
    queue_request_id: "request",
    payload_sha256: "b".repeat(64),
    destination: {
      backend: "t3",
      instance: "opaque-instance",
      thread_id: "thread",
      project_id: null,
    },
  };
  function releasedEntry(overrides: Partial<VoiceReviewRecentEntry> = {}): VoiceReviewRecentEntry {
    return {
      ...voiceReviewRecentFixture.entries[0]!,
      text: "Linked prompt text",
      queue_delivery_links: {
        status: "ready",
        reason: null,
        unlinked_delivery_count: 0,
        deliveries: [linkedDelivery],
      },
      ...overrides,
    };
  }
  function recentList(entries: VoiceReviewRecentEntry[]): VoiceReviewRecentList {
    return { ...voiceReviewRecentFixture, entries };
  }
  /** A queue sample read now, under fake timers; `request` is absent, waiting, or handed off. */
  function queueSample(request: "absent" | "waiting" | "confirmed"): WorkQueueMetadataResult {
    const now = vi.getMockedSystemTime()!.getTime();
    return {
      status: "ready",
      expires_at_ms: now + 60_000,
      snapshot: {
        schema: "codex.t3-work-queue-metadata/v2",
        source: {
          queue_id: "queue",
          host_id: "host",
          environment_ref: "alpha",
          exporter_instance_id: "exporter",
        },
        observed_at_ms: now,
        snapshot_token: "a".repeat(64),
        coverage: "complete",
        authority_effect: "none",
        items:
          request === "absent"
            ? []
            : [
                {
                  request_id: "request",
                  workstream_id: "workstream",
                  canonical_binding: null,
                  entry_kind: "ordinary",
                  request_kind: "initial",
                  lane: "normal",
                  queue_state: "waiting_remote",
                  submitted_at_ms: now,
                  target: { host_id: "host", environment_ref: "alpha", thread_id: "thread" },
                  dispatch_status: "accepted",
                  native_command_status: "accepted",
                  finish_line: "not_tracked",
                  payload_sha256: "b".repeat(64),
                  native_handoff:
                    request === "confirmed"
                      ? {
                          command_id: "command",
                          message_id: "message",
                          command_status: "accepted",
                          correlation_status: "exact",
                          receipt_sequence: 0,
                          turn_id: "turn",
                          turn_state: "pending",
                          observed_at_ms: now - 1,
                        }
                      : null,
                },
              ],
      },
    };
  }
  function tabCount(stage: "pending" | "queued") {
    const text = container.querySelector(`#queue-${stage}-tab`)?.textContent ?? "";
    const match = / · (\d+)/.exec(text);
    return match ? Number(match[1]) : null;
  }
  function rowsIn(list: "Pending prompts" | "Queued prompts" | "Sent prompts list") {
    return [...container.querySelectorAll(`ul[aria-label^="${list}:"] li`)];
  }
  async function advance(ms: number) {
    // Let each second's reads settle before the next tick without nesting browser timers.
    for (let remaining = ms; remaining > 0; remaining -= 1_000) {
      await act(() => vi.advanceTimersByTimeAsync(Math.min(1_000, remaining)));
    }
  }

  it("withdraws text and original transcript when an unsuccessful poll spans retention", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    const entry = releasedEntry({ original_source_text: "Original retained transcript" });
    fixture.recent = recentList([
      {
        ...entry,
        draft: {
          ...entry.draft,
          expires_at: new Date(Date.parse(entry.draft.server_now) + 15_000).toISOString(),
        },
      },
    ]);
    await render();
    await click("Queued");
    expect(container.textContent).toContain("Linked prompt text");
    const row = rowsIn("Queued prompts")[0]!.querySelector("button")!;
    await act(() => row.click());
    expect(container.textContent).toContain("Original retained transcript");
    await act(() => row.focus());
    fixture.recent = null;
    await advance(10_000);
    expect(container.textContent).toContain("Linked prompt text");
    await advance(5_000);
    expect(container.textContent).not.toContain("Linked prompt text");
    expect(container.textContent).not.toContain("Original retained transcript");
    await expect
      .element(page.elementLocator(row))
      .toHaveAccessibleName("Moved · refresh for current state");
  });

  it("withdraws a previous recent sample when its source refuses the next read", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    fixture.recent = recentList([releasedEntry()]);
    await render();
    await click("Queued");
    expect(container.textContent).toContain("Linked prompt text");
    fixture.recentRead.mockRejectedValue({ _tag: "VoiceReviewForbiddenError" });
    await advance(10_000);
    expect(container.textContent).not.toContain("Linked prompt text");
  });

  it("moves a released prompt from Queued to Sent on the next automatic queue read", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    fixture.recent = recentList([releasedEntry()]);
    let request: "waiting" | "confirmed" = "waiting";
    fixture.load.mockImplementation(async () => queueSample(request));
    await render();
    await click("Queued");
    expect(rowsIn("Queued prompts").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Linked prompt text"),
    ]);
    expect(tabCount("queued")).toBe(1);
    const reads = fixture.load.mock.calls.length;
    request = "confirmed";
    await advance(60_000);
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    expect(rowsIn("Queued prompts")).toHaveLength(0);
    expect(tabCount("queued")).toBe(0);
    await click("Sent");
    expect(rowsIn("Sent prompts list").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Linked prompt text"),
    ]);
  });

  it("shows a direct Dispatcher acceptance in Sent without a queue sample", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    fixture.recent = recentList([
      releasedEntry({
        queue_delivery_links: null,
        direct_delivery_receipts: [
          {
            environmentId: "beta",
            threadId: "dispatcher:beta",
            commandId: "native-send",
            messageId: "native-message",
            acceptedSequence: 9,
          },
        ],
      }),
    ]);
    await render();
    await click("Sent");
    const [row] = rowsIn("Sent prompts list");
    expect(row?.textContent).toContain("Dispatcher accepted");
    await act(() => row!.querySelector("button")!.click());
    await expect
      .element(page.getByRole("link", { name: "Open Dispatcher thread" }))
      .toHaveAttribute("href", "/beta/dispatcher%3Abeta");
  });

  it("keeps a handed-off prompt under Sent when the queue sample drops its request", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    fixture.recent = recentList([releasedEntry()]);
    let read: () => WorkQueueMetadataResult = () => queueSample("confirmed");
    fixture.load.mockImplementation(async () => read());
    await render();
    await click("Sent");
    expect(rowsIn("Sent prompts list").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Handed off · Turn not started"),
    ]);
    expect(tabCount("queued")).toBe(0);

    // A fresh, complete sample no longer lists the request: the row stays in Sent, remembered.
    read = () => queueSample("absent");
    await advance(60_000);
    expect(tabCount("queued")).toBe(0);
    const rows = rowsIn("Sent prompts list");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain(
      "Handed off · confirmed earlier, no longer in the queue sample",
    );
    expect(rows[0]!.textContent).not.toContain("Turn not started");
    const frame = container.querySelector('section[aria-label="Sent prompts"]')!;
    // Not counted as confirmed in this sample.
    expect(frame.textContent).toContain("No confirmed handoffs in this sample");
    expect(frame.textContent).toContain(
      "1 prompt was confirmed handed off earlier and is no longer in the queue sample.",
    );
    await click("Queued");
    expect(rowsIn("Queued prompts")).toHaveLength(0);

    // A partial sample cannot say the request left the queue: the strict rule applies again.
    read = () => {
      const sample = queueSample("absent") as Extract<
        WorkQueueMetadataResult,
        { snapshot: unknown }
      >;
      return {
        ...sample,
        status: "partial",
        snapshot: { ...sample.snapshot, coverage: "partial" },
      };
    };
    await advance(60_000);
    expect(rowsIn("Queued prompts").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Linked prompt text"),
    ]);
    expect(tabCount("queued")).toBe(1);
  });

  /**
   * A remembered Sent row whose scheduled refresh before expiry is held open. The first sample
   * (t=0) lists the handed-off request; the read at t=55s drops it (fresh for another 60s); the
   * read due at t=110s is held until `release`.
   */
  async function rememberedRowWithHeldRefresh() {
    alphaOnly();
    fixture.recent = recentList([releasedEntry()]);
    let read: () => WorkQueueMetadataResult = () => queueSample("confirmed");
    let hold: Promise<void> = Promise.resolve();
    fixture.load.mockImplementation(async () => {
      await hold;
      return read();
    });
    await render();
    await click("Sent");
    read = () => queueSample("absent");
    await advance(55_000);
    expect(rowsIn("Sent prompts list").map((row) => row.textContent)).toEqual([
      expect.stringContaining("confirmed earlier, no longer in the queue sample"),
    ]);
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = fixture.load.mock.calls.length;
    await advance(54_999);
    expect(fixture.load).toHaveBeenCalledTimes(reads);
    await advance(1);
    return { reads, release: () => act(async () => release()) };
  }
  const rememberedText = "confirmed earlier, no longer in the queue sample";

  it("keeps a remembered Sent row steady while the refresh before expiry is in flight", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    const { reads, release } = await rememberedRowWithHeldRefresh();
    // The read started 5s before the sample expires and has not returned.
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    const steady = () => {
      expect(tabCount("queued")).toBe(0);
      expect(rowsIn("Sent prompts list").map((row) => row.textContent)).toEqual([
        expect.stringContaining(rememberedText),
      ]);
    };
    steady();
    await advance(4_999);
    steady();
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    await release();
    steady();
    // The sample it returned is fresh, so nothing is read again until shortly before it expires.
    await advance(1_000);
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    steady();
  });

  it("drops a remembered row to Queued when the refresh is still pending at expiry", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    const { reads, release } = await rememberedRowWithHeldRefresh();
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    await advance(4_999);
    expect(tabCount("queued")).toBe(0);
    // The sample goes stale at its real expiry: the trust rule is unchanged.
    await advance(1);
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    expect(tabCount("queued")).toBe(1);
    expect(rowsIn("Sent prompts list")).toHaveLength(0);
    await click("Queued");
    expect(rowsIn("Queued prompts").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Linked prompt text"),
    ]);
    await click("Sent");
    await release();
    expect(tabCount("queued")).toBe(0);
    expect(rowsIn("Sent prompts list").map((row) => row.textContent)).toEqual([
      expect.stringContaining(rememberedText),
    ]);
  });

  it("never bounces a remembered Sent row to Queued across scheduled refreshes", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    fixture.recent = recentList([releasedEntry()]);
    // Reads in the first second return the handed-off request at once; every later read takes
    // 3s and then reports the request gone.
    const mockedNow = () => vi.getMockedSystemTime()!.getTime();
    const start = mockedNow();
    const slowReads: { startedAt: number; finish: () => void }[] = [];
    fixture.load.mockImplementation(async () => {
      if (mockedNow() - start < 1_000) return queueSample("confirmed");
      await new Promise<void>((finish) => slowReads.push({ startedAt: mockedNow(), finish }));
      return queueSample("absent");
    });
    await render();
    await click("Sent");
    const reads = fixture.load.mock.calls.length;
    for (let second = 1; second <= 200; second += 1) {
      await advance(1_000);
      await act(async () => {
        for (const read of slowReads.splice(0)) {
          if (mockedNow() - read.startedAt >= 3_000) read.finish();
          else slowReads.push(read);
        }
      });
      expect(tabCount("queued"), `queued count after ${second}s`).toBe(0);
      expect(rowsIn("Sent prompts list"), `Sent rows after ${second}s`).toHaveLength(1);
    }
    // The row became remembered and stayed, over several reads, each started before expiry.
    expect(fixture.load.mock.calls.length - reads).toBeGreaterThanOrEqual(3);
    expect(rowsIn("Sent prompts list")[0]!.textContent).toContain(rememberedText);
  });

  it("shows Sent as loading until the first queue read settles", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _timers = fakeTimers();
    fixture.recent = recentList([]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.load.mockImplementation(async () => {
      await gate;
      return queueSample("confirmed");
    });
    await render();
    await click("Sent");
    expect(container.textContent).toContain("Loading sent prompts…");
    expect(container.textContent).not.toContain("Sent history is unavailable");
    await act(async () => release());
    expect(container.textContent).not.toContain("Loading sent prompts…");
    expect(container.textContent).not.toContain("Sent history is unavailable");
    expect(container.textContent).toContain("Confirmed handoffs in this sample");
  });

  it("shows visible loading text on Queued for a voice-only source", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    let fail!: () => void;
    fixture.recentRead.mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error("Recent prompts unavailable"));
        }),
    );
    await render();
    await click("Queued");
    const loading = [...container.querySelectorAll('[role="status"]')].find(
      (element) => element.textContent === "Loading recent voice prompts…",
    );
    expect(loading).toBeDefined();
    expect(loading!.closest("[hidden]")).toBeNull();
    // A failed first read has nothing earlier to call stale.
    await act(async () => fail());
    expect(container.textContent).toContain("Recent voice prompts are unavailable.");
    expect(container.textContent).not.toContain("Previously observed");
    expect(container.textContent).not.toContain("Loading recent voice prompts…");
  });

  it.each([
    {
      error: { _tag: "VoiceReviewNotConfiguredError" },
      flagged: false,
      copy: "Prompt review isn't set up",
      detail: "AlphaPrompt reviewNot set up",
    },
    {
      error: { _tag: "VoiceReviewUnavailableError" },
      flagged: false,
      copy: "Prompt review on Alpha is not responding.",
      detail: "AlphaPrompt reviewNot responding",
    },
    {
      error: { _tag: "RemoteEnvironmentAuthTimeoutError" },
      flagged: true,
      copy: "Prompt review on Alpha is not responding.",
      detail: "AlphaPrompt reviewNot responding",
    },
    {
      error: { _tag: "VoiceReviewNotFoundError" },
      flagged: false,
      copy: "Prompt review isn't set up",
      detail: "AlphaPrompt reviewNot available on this server version",
    },
    {
      error: { _tag: "VoiceReviewNotFoundError" },
      flagged: true,
      copy: "Prompt review on Alpha could not be checked.",
      detail: "AlphaPrompt reviewCould not check",
    },
  ])(
    "distinguishes not set up, not responding and possibly unsupported ($error._tag, flag $flagged)",
    async ({ error, flagged, copy, detail }) => {
      await using _fixture = await setupFixture1();
      alphaOnly();
      if (flagged)
        fixture.environments[0] = {
          ...fixture.environments[0]!,
          serverConfig: {
            environment: {
              environmentId: "alpha",
              capabilities: { workQueueMetadata: true, voiceReview: { version: 1 } },
            },
          },
        } as (typeof fixture.environments)[number];
      fixture.voiceList.mockRejectedValue(error);
      await render();
      expect(container.textContent).toContain(copy);
      expect(await sourceDetails()).toContain(detail);
      expect(container.textContent).not.toMatch(/not supported/i);
      expect(container.textContent).not.toContain("Retry sources");
    },
  );

  function withVoiceReviewVersion(version: number) {
    fixture.environments[0] = {
      ...fixture.environments[0]!,
      serverConfig: {
        environment: {
          environmentId: "alpha",
          capabilities: { workQueueMetadata: true, voiceReview: { version } },
        },
      },
    } as (typeof fixture.environments)[number];
  }
  async function openReviewTime() {
    const trigger = await vi.waitFor(() => {
      const element = container.querySelector<HTMLButtonElement>('[aria-label^="Review time"]');
      expect(element).not.toBeNull();
      return element!;
    });
    await act(async () => trigger.click());
    return await vi.waitFor(() => {
      const popup = document.querySelector<HTMLElement>(
        '[aria-label="Review time"][role="dialog"]',
      );
      expect(popup).not.toBeNull();
      return popup!;
    });
  }
  async function press(popup: HTMLElement, text: string) {
    const button = [...popup.querySelectorAll("button")].find((item) => item.textContent === text);
    if (!button) throw new Error(`Missing button: ${text}`);
    await act(async () => button.click());
  }

  it("changes review time against the revision shown, from an empty Pending list", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    withVoiceReviewVersion(2);
    const view = (hold_seconds: number, revision: number) => ({
      source_id: "fixture-voice",
      hold_seconds,
      revision,
    });
    fixture.holdRead.mockResolvedValue(view(30, 1));
    fixture.holdUpdate.mockImplementation(
      async (payload: { hold_seconds: number; expected_revision: number }) =>
        view(payload.hold_seconds, payload.expected_revision + 1),
    );
    await render();
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label="Review time: 30s"]')).not.toBeNull(),
    );
    const popup = await openReviewTime();
    expect(popup.textContent).toContain("Prompts never send by themselves");
    expect(popup.textContent).toContain(
      "New prompts count down from 30 seconds, then wait for you.",
    );
    // Nothing to save until something changes.
    expect([...popup.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Save");
    await act(async () => popup.querySelector<HTMLElement>('[role="switch"]')!.click());
    expect(popup.textContent).toContain("New prompts wait for you with no countdown.");
    await press(popup, "Save");
    expect(fixture.holdUpdate).toHaveBeenCalledWith({ hold_seconds: 0, expected_revision: 1 });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Saved. New prompts wait for you with no countdown.",
      ),
    );
    expect(container.querySelector('[aria-label="Review time: Off"]')).not.toBeNull();

    // A change made elsewhere is reported with the value now in effect; nothing is claimed saved.
    fixture.holdUpdate.mockRejectedValueOnce({ _tag: "VoiceReviewConflictError" });
    fixture.holdRead.mockResolvedValue(view(10, 3));
    const again = document.querySelector<HTMLElement>('[aria-label="Review time"][role="dialog"]')!;
    await act(async () => again.querySelector<HTMLElement>('[role="switch"]')!.click());
    await press(again, "Save");
    expect(fixture.holdUpdate).toHaveBeenLastCalledWith({ hold_seconds: 30, expected_revision: 2 });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Review time was changed somewhere else to 10 seconds. Not saved.",
      ),
    );
    expect(container.querySelector('[aria-label="Review time: 10s"]')).not.toBeNull();
  });

  it("explains that an older server keeps its own countdown without asking it", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    withVoiceReviewVersion(1);
    await render();
    const popup = await openReviewTime();
    expect(popup.textContent).toContain(
      "Review time can't be changed on Alpha yet. Its prompt source keeps its own countdown.",
    );
    // An older source may still release when its countdown ends, so nothing promises otherwise.
    expect(popup.textContent).not.toContain("never send");
    expect(fixture.holdRead).not.toHaveBeenCalled();
  });

  it("offers Refresh queue on the Sent pane", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _timers = fakeTimers();
    fixture.load.mockImplementation(async () => queueSample("confirmed"));
    await render();
    const refresh = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Refresh queue",
      );
    expect(refresh()?.closest("[hidden]")).not.toBeNull();
    await click("Sent");
    expect(refresh()?.closest("[hidden]")).toBeNull();
    const status = refresh()!.closest('section[aria-label="Queue metadata"]')!;
    expect(status.textContent).toContain("Ready sample");
    const reads = fixture.load.mock.calls.length;
    await act(() => refresh()!.click());
    expect(fixture.load).toHaveBeenCalledTimes(reads + 1);
    await click("Queued");
    expect(refresh()?.closest("[hidden]")).toBeNull();
  });

  it("commits a recent read that takes longer than the poll interval", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    let finishRead!: () => void;
    fixture.recentRead.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRead = () => resolve(recentList([releasedEntry()]));
        }),
    );
    await render();
    await click("Queued");
    expect(rowsIn("Queued prompts")).toHaveLength(0);
    await advance(10_000);
    // The poll tick does not start a second read or discard the first.
    expect(fixture.recentRead).toHaveBeenCalledTimes(1);
    await advance(2_000);
    await act(() => finishRead());
    expect(fixture.recentRead).toHaveBeenCalledTimes(1);
    expect(rowsIn("Queued prompts").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Linked prompt text"),
    ]);
    expect(tabCount("queued")).toBe(1);
  });

  it("keeps Queued titles and grouping through one failed registry read", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    const thread = threadRegistrySnapshotFixture.threads[0]!;
    fixture.recent = recentList([releasedEntry({ thread_key: thread.thread_key })]);
    fixture.registryRead.mockResolvedValue(threadRegistrySnapshotFixture);
    fixture.workstreamsRead.mockResolvedValue(threadRegistryWorkstreamsFixture);
    await render();
    await click("Queued");
    const groupsShown = () =>
      [...container.querySelectorAll('ul[aria-label^="Queued prompts:"]')].map((list) =>
        list.getAttribute("aria-label"),
      );
    const before = groupsShown();
    expect(rowsIn("Queued prompts")[0]!.textContent).toContain("Voice review bridge");
    fixture.registryRead.mockRejectedValueOnce(new Error("Registry offline"));
    fixture.workstreamsRead.mockRejectedValueOnce(new Error("Labels offline"));
    await advance(10_000);
    expect(fixture.registryRead).toHaveBeenCalledTimes(2);
    expect(rowsIn("Queued prompts")[0]!.textContent).toContain("Voice review bridge");
    expect(groupsShown()).toEqual(before);
  });

  it("a released prompt appears under Queued without waiting a full recent interval", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    fixture.recent = recentList([]);
    await render();
    expect(tabCount("queued")).toBe(0);
    fixture.recent = recentList([releasedEntry()]);
    await advance(1_000);
    expect(tabCount("queued")).toBe(0);
    await click("Release alpha");
    expect(fixture.recentRead).toHaveBeenCalledTimes(2);
    expect(tabCount("queued")).toBe(1);
  });

  it("a queued deep link offers Sent after its last delivery is confirmed", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    using _timers = fakeTimers();
    fixture.recent = recentList([releasedEntry()]);
    fixture.load.mockImplementation(async () => queueSample("confirmed"));
    const replace = vi.fn();
    await act(() =>
      root.rerender(
        <UnifiedQueuePage
          navigation={{
            search: { source: "alpha", stage: "queued", prompt: "voice:released-1" },
            replace,
          }}
        />,
      ),
    );
    expect(container.textContent).toContain("Now under Sent.");
    expect(container.textContent).not.toContain("This prompt is not in the current sample.");
    await click("Open in Sent");
    expect(replace).toHaveBeenLastCalledWith({
      source: "alpha",
      stage: "sent",
      prompt: "voice:released-1",
      filter: undefined,
      group: undefined,
    });
  });

  it("moves a sent prompt Pending → Queued → Sent with one count and no click after Send", async () => {
    await using _fixture = await setupFixture1();
    alphaOnly();
    fixture.realPending = true;
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    const held: VoiceReviewDraft = {
      ...voiceReviewRecentFixture.entries[1]!.draft,
      id: "sequence-1",
      state: "held",
      remaining_ms: 180_000,
      routing_target: "Sequence fixture",
      command_id: null,
    };
    const released: VoiceReviewDraft = {
      ...held,
      state: "released",
      revision: held.revision + 1,
      command_id: "sequence-command",
    };
    fixture.voiceList.mockResolvedValue({ drafts: [held] });
    fixture.voiceMutation.mockResolvedValue({ draft: released, edit_handle: null });
    fixture.recent = recentList([]);
    let request: "absent" | "waiting" | "confirmed" = "absent";
    fixture.load.mockImplementation(async () => queueSample(request));
    await render();

    /** Visits each tab without refreshing anything and reports where the prompt is shown. */
    const observe = async () => {
      const reads = [
        fixture.voiceList.mock.calls.length,
        fixture.recentRead.mock.calls.length,
        fixture.load.mock.calls.length,
      ];
      const shown: string[] = [];
      const lists = {
        Pending: "Pending prompts",
        Queued: "Queued prompts",
        Sent: "Sent prompts list",
      } as const;
      for (const [tab, list] of Object.entries(lists)) {
        await click(tab);
        if (rowsIn(list).some((row) => row.textContent?.includes("Sequence fixture")))
          shown.push(tab);
      }
      await click("Pending");
      expect([
        fixture.voiceList.mock.calls.length,
        fixture.recentRead.mock.calls.length,
        fixture.load.mock.calls.length,
      ]).toEqual(reads);
      const counted = (tabCount("pending") ?? 0) + (tabCount("queued") ?? 0);
      return { shown, counted };
    };

    expect(await observe()).toEqual({ shown: ["Pending"], counted: 1 });
    await act(() => rowsIn("Pending prompts")[0]!.querySelector("button")!.click());
    const send = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send now to Sequence fixture"]',
    );
    expect(send).not.toBeNull();
    await act(() => send!.click());
    expect(fixture.voiceMutation).toHaveBeenCalledExactlyOnceWith(held.id, "send-now", {
      expected_revision: held.revision,
    });
    // Focus inside the list pins a departing row as "Moved"; the owner moves on instead.
    await act(() => (document.activeElement as HTMLElement | null)?.blur());
    // Released, but neither read has caught up: it stays visible in Pending, uncounted.
    expect(await observe()).toEqual({ shown: ["Pending"], counted: 0 });
    expect(rowsIn("Pending prompts")[0]!.textContent).toContain(
      "Released · waiting for the Queued read",
    );

    // The next Pending read no longer lists it.
    fixture.voiceList.mockResolvedValue({ drafts: [] });
    await advance(3_000);
    expect(await observe()).toEqual({ shown: ["Pending"], counted: 0 });

    // The recent read lists it with its queue link; the queue sample does not have it yet.
    fixture.recent = recentList([
      releasedEntry({
        draft: { ...released, routing_target: "Sequence fixture" },
        text: "Sequence prompt text",
        command_id: "sequence-command",
      }),
    ]);
    request = "waiting";
    await advance(10_000);
    expect(await observe()).toEqual({ shown: ["Queued"], counted: 1 });

    // The automatic queue read at sample expiry proves the handoff.
    request = "confirmed";
    await advance(50_000);
    expect(await observe()).toEqual({ shown: ["Sent"], counted: 0 });
    expect(fixture.voiceMutation).toHaveBeenCalledOnce();
  });
});
