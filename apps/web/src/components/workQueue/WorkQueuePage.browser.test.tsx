/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, fakeTimers, render as renderScreen, type Screen } from "../../../test/render";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { voiceReviewRecentFixture } from "@t3tools/client-runtime/voice-review/fixtures";
import type { WorkQueueMetadataLoader } from "../../jones/workQueue/WorkQueueMetadataPanel";
import { WorkQueuePanel } from "./WorkQueuePanel";
import { WorkQueuePreview } from "./WorkQueuePreview";
import {
  createMockWorkQueueSource,
  type WorkQueueItem,
  type WorkQueueSaveResult,
  type WorkQueueSource,
} from "./mockWorkQueue";

const integration = vi.hoisted(() => ({
  useClientSettings: vi.fn(),
  useClientSettingsHydrationStatus: vi.fn(),
  ensureClientSettingsHydrated: vi.fn(),
  useEnvironments: vi.fn(),
  usePrimaryEnvironmentId: vi.fn(),
  useWorkQueueMetadata: vi.fn(),
  useVoiceReview: vi.fn(),
}));

vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useClientSettings: integration.useClientSettings,
  useClientSettingsHydrationStatus: integration.useClientSettingsHydrationStatus,
  ensureClientSettingsHydrated: integration.ensureClientSettingsHydrated,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: integration.useEnvironments,
  usePrimaryEnvironmentId: integration.usePrimaryEnvironmentId,
}));
vi.mock("../../jones/workQueue/useWorkQueueMetadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../jones/workQueue/useWorkQueueMetadata")>()),
  useWorkQueueMetadata: integration.useWorkQueueMetadata,
}));
vi.mock("../voiceReview/useVoiceReview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../voiceReview/useVoiceReview")>()),
  useVoiceReview: integration.useVoiceReview,
}));
vi.mock("../WorkspacePageHeader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../WorkspacePageHeader")>()),
  WorkspacePageHeader: ({ children }: { children: import("react").ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("../WorkspacePageContainer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../WorkspacePageContainer")>()),
  WorkspacePageContainer: ({ children }: { children: import("react").ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("../ui/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/sidebar")>()),
  SidebarInset: ({ children }: { children: import("react").ReactNode }) => <div>{children}</div>,
}));

const first: WorkQueueItem = {
  id: "one",
  snapshotToken: "v1",
  text: "Original text",
  statusLabel: "Pending",
  submittedAt: null,
  targetLabel: "Example target",
  editability: "editable",
};
const second: WorkQueueItem = { ...first, id: "two", text: "Second text" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function makeSource(items: readonly WorkQueueItem[] = [first, second]) {
  return {
    mode: "mock" as const,
    load: vi.fn(async () => items),
    beginEdit: vi.fn((id: string) => items.find((item) => item.id === id)),
    finishEdit: vi.fn((id: string) => items.find((item) => item.id === id)),
    setManualPause: vi.fn((id: string) => items.find((item) => item.id === id)),
    tick: vi.fn(() => items),
    sendNow: vi.fn((): WorkQueueSaveResult => ({
      kind: "error",
      message: "Disabled test send",
      effect: "none",
    })),
    save: vi.fn(async (): Promise<WorkQueueSaveResult> => ({
      kind: "saved",
      item: { ...first, text: "Edited text", snapshotToken: "v2" },
    })),
  };
}

describe("submitted work preview", () => {
  let root: Screen;
  let renderDisposables: AsyncDisposableStack;
  let container: HTMLDivElement;
  async function setupFixture1() {
    const stack = new AsyncDisposableStack();
    renderDisposables = stack;
    stack.defer(async () => {
      await act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    try {
      container = document.createElement("div");
      document.body.append(container);
      root = renderDisposables.use(await renderScreen(null, { container, router: false }));

      return stack;
    } catch (error) {
      await stack.disposeAsync();
      throw error;
    }
  }

  async function render(source: WorkQueueSource) {
    await act(() => root.rerender(<WorkQueuePanel source={source} />));
  }
  function button(text: string) {
    const found = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === text || item.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  }
  async function click(text: string) {
    await act(() => button(text).click());
  }
  function draft() {
    return container.querySelector("textarea")!;
  }
  async function edit(value = "Edited text") {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        draft(),
        value,
      );
      draft().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function key(options: KeyboardEventInit = {}) {
    await act(() =>
      draft().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }),
      ),
    );
  }
  it("toggles the row pause icon to resume and back without sending", async () => {
    await using _fixture = await setupFixture1();
    const source = createMockWorkQueueSource();
    const send = vi.spyOn(source, "sendNow");
    await render(source);
    const pause = container.querySelector<HTMLButtonElement>('[aria-label="Pause pending"]')!;
    expect(pause.querySelector("svg")).not.toBeNull();
    await act(() => pause.click());
    expect((await source.load())[0]!.pause).toBe("manual");
    const resume = container.querySelector<HTMLButtonElement>('[aria-label="Resume pending"]')!;
    expect(resume.querySelector("svg")).not.toBeNull();
    await act(() => resume.click());
    expect((await source.load())[0]!.pause).toBeUndefined();
    expect(container.querySelector('[aria-label="Pause pending"]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it("guards device navigation and unload while preserving a dirty preview draft", async () => {
    await using _fixture = await setupFixture1();
    await act(() => root.rerender(<WorkQueuePreview />));
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
    await edit("Preserve this preview draft");
    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
    await click("Connect a device");
    expect(container.textContent).toContain("Leave this preview?");
    expect(draft().value).toBe("Preserve this preview draft");
    await click("Keep editing");
    expect(container.textContent).not.toContain("Leave this preview?");
    expect(draft().value).toBe("Preserve this preview draft");
    await click("Discard changes");
    const discardedUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(discardedUnload);
    expect(discardedUnload.defaultPrevented).toBe(false);
  });
  it("updates once with Enter while Shift+Enter, IME and repeated Enter do not save", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    await render(source);
    await edit();
    await key({ shiftKey: true });
    await key({ isComposing: true });
    await key({ repeat: true });
    expect(source.save).not.toHaveBeenCalled();
    await key();
    expect(source.save).toHaveBeenCalledTimes(1);
    expect(source.sendNow).not.toHaveBeenCalled();
    await edit("   ");
    await key();
    expect(source.save).toHaveBeenCalledTimes(1);
  });
  it("pauses on first edit, resets grace on updates, and expires without submitting", async () => {
    await using _fixture = await setupFixture1();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-10-04T12:00:00Z"));
    const source = createMockWorkQueueSource();
    await render(source);
    expect((await source.load())[0]!.pause).toBeUndefined();
    await edit();
    expect((await source.load())[0]!.pause).toBe("editing");
    await act(() => vi.advanceTimersByTime(180_000));
    expect((await source.load())[0]!.pause).toBe("editing");
    await key();
    expect((await source.load())[0]!.pause).toBe("grace");
    await act(() => vi.advanceTimersByTime(119_000));
    await edit("Second edit");
    await act(() => vi.advanceTimersByTime(5_000));
    expect((await source.load())[0]!.pause).toBe("editing");
    await key();
    await act(() => vi.advanceTimersByTime(119_000));
    expect((await source.load())[0]!.pause).toBe("grace");
    await act(() => vi.advanceTimersByTime(1_000));
    expect((await source.load())[0]!.pause).toBeUndefined();
    expect((await source.load())[0]!.statusLabel).toBe("Pending");
    expect(container.querySelector('[aria-label="Recently submitted"]')!.textContent).not.toContain(
      "Second edit",
    );
  });
  it("does not lose a pending save acknowledgment when another row's grace expires", async () => {
    await using _fixture = await setupFixture1();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-10-04T12:00:00Z"));
    const source = createMockWorkQueueSource();
    const other = (await source.load())[1]!;
    source.finishEdit(other.id);
    const pending = deferred<WorkQueueSaveResult>();
    const originalSave = source.save.bind(source);
    source.save = vi.fn(() => pending.promise);
    await render(source);
    await edit();
    await key();
    await act(() => vi.advanceTimersByTime(125_000));
    expect(draft().disabled).toBe(true);
    const result = await originalSave({
      id: "pending",
      baseToken: "sample-pending-1",
      text: "Edited text",
    });
    await act(() => pending.resolve(result));
    expect(draft().disabled).toBe(false);
    expect(container.textContent).toContain("No unsaved changes");
    await act(() => vi.advanceTimersByTime(1));
    expect((await source.load()).find((item) => item.id === other.id)!.pause).toBeUndefined();
  });
  it("lets a dirty automatic edit pause become an indefinite manual pause", async () => {
    await using _fixture = await setupFixture1();
    const source = createMockWorkQueueSource();
    await render(source);
    await edit();
    await act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Pause pending"]')!.click(),
    );
    expect((await source.load())[0]!.pause).toBe("manual");
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Resume pending"]')!.disabled,
    ).toBe(true);
    await key();
    expect((await source.load())[0]!.pause).toBe("manual");
  });
  it.each(["conflict", "unknown"] as const)(
    "keeps %s edits protected beyond the grace interval",
    async (outcome) => {
      await using _fixture = await setupFixture1();
      using _timers = fakeTimers();
      const source = createMockWorkQueueSource();
      const original = (await source.load())[0]!;
      source.save = vi.fn(async (): Promise<WorkQueueSaveResult> =>
        outcome === "conflict"
          ? {
              kind: "conflict",
              current: { ...original, text: "Concurrent edit", snapshotToken: "concurrent" },
            }
          : { kind: "error", message: "Unknown effect", effect: "unknown" },
      );
      await render(source);
      await edit();
      await key();
      await act(() => vi.advanceTimersByTime(180_000));
      expect(draft().value).toBe("Edited text");
      expect(button("Send now (mock)").disabled).toBe(true);
      expect(source.tick([])[0]!.pause).toBe("editing");
    },
  );
  it("keeps manual pause through save, discard and clock advancement", async () => {
    await using _fixture = await setupFixture1();
    using _timers = fakeTimers();
    const source = createMockWorkQueueSource();
    await render(source);
    await act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Pause pending"]')!.click(),
    );
    await edit();
    await key();
    await edit("Discard this");
    await click("Discard changes");
    await act(() => vi.advanceTimersByTime(300_000));
    expect((await source.load())[0]!.pause).toBe("manual");
    expect((await source.load())[0]!.text).toBe("Edited text");
    expect(button("Send now (mock)").disabled).toBe(false);
  });
  it("sends the latest acknowledged text once into visible read-only history", async () => {
    await using _fixture = await setupFixture1();
    const source = createMockWorkQueueSource();
    await render(source);
    await edit("Latest acknowledged text");
    expect(button("Send now (mock)").disabled).toBe(true);
    await key();
    await click("Send now (mock)");
    const history = container.querySelector('[aria-label="Recently submitted"]')!;
    expect(history.textContent).toContain("Latest acknowledged text");
    expect(history.querySelectorAll("article")).toHaveLength(2);
    expect(history.querySelector("button, textarea")).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    expect(
      (await source.load()).filter(
        (item) => item.id === "pending" && item.statusLabel === "Submitted (mock)",
      ),
    ).toHaveLength(1);
  });
  it("clears dirty only after a matching save acknowledgment and freezes selection while saving", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    const pending = deferred<WorkQueueSaveResult>();
    source.save.mockImplementation(() => pending.promise);
    await render(source);
    await edit();
    await click("Save mock edit");
    expect(draft().disabled).toBe(true);
    expect(button("Second text").disabled).toBe(true);
    expect(source.save).toHaveBeenCalledWith({ id: "one", baseToken: "v1", text: "Edited text" });
    await act(() =>
      pending.resolve({
        kind: "saved",
        item: { ...first, text: "Edited text", snapshotToken: "v2" },
      }),
    );
    expect(container.textContent).toContain("No unsaved changes");
    expect(button("Save mock edit").disabled).toBe(true);
    expect(button("Edited text").textContent).toContain("Edited text");
  });
  it("requires explicit discard when selecting another submission", async () => {
    await using _fixture = await setupFixture1();
    await render(makeSource());
    await edit();
    await click("Second text");
    await click("Keep editing");
    expect(draft().value).toBe("Edited text");
    await click("Second text");
    await click("Discard changes and switch");
    expect(draft().value).toBe("Second text");
  });
  it("keeps the draft and base token through refresh and shows current text on conflict", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    await render(source);
    await edit();
    source.load.mockResolvedValue([
      { ...first, text: "Current text", snapshotToken: "v2" },
      second,
    ]);
    await click("Refresh sample data");
    expect(draft().value).toBe("Edited text");
    expect(container.textContent).toContain("Current text");
    expect(button("Save mock edit").disabled).toBe(true);
    await click("Reload current text and discard draft");
    expect(draft().value).toBe("Current text");
    await edit();
    source.save.mockResolvedValue({
      kind: "conflict",
      current: { ...first, text: "Newest text", snapshotToken: "v3" },
    });
    await click("Save mock edit");
    expect(source.save).toHaveBeenCalledWith({ id: "one", baseToken: "v2", text: "Edited text" });
    expect(draft().value).toBe("Edited text");
    expect(container.textContent).toContain("Newest text");
  });
  it("never offers saves for reserved, delivered, or UNKNOWN submissions and renders literal text safely", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource(
      ["Reserved", "UNKNOWN", "Held"].map((statusLabel, index) => ({
        ...first,
        id: String(index),
        statusLabel,
        text: `<script>${statusLabel}</script>`,
        editability: "readonly" as const,
        reason: `${statusLabel} cannot be edited.`,
      })),
    );
    await render(source);
    for (const status of ["Reserved", "UNKNOWN", "Held"]) {
      await click(`<script>${status}</script>`);
      expect(container.querySelector("textarea")).toBeNull();
      expect(container.textContent).toContain(`${status} cannot be edited.`);
      expect(container.querySelector("script")).toBeNull();
    }
    expect(source.save).not.toHaveBeenCalled();
  });
  it.each(["held", "none", "unknown"] as const)(
    "preserves drafts for %s outcomes without retrying",
    async (outcome) => {
      await using _fixture = await setupFixture1();
      const source = makeSource();
      source.save.mockResolvedValue(
        outcome === "held"
          ? { kind: "held", current: first, reason: "Target held" }
          : { kind: "error", message: "Save unavailable", effect: outcome },
      );
      await render(source);
      await edit();
      await click("Save mock edit");
      expect(draft().value).toBe("Edited text");
      expect(source.save).toHaveBeenCalledTimes(1);
      if (outcome === "unknown") {
        expect(button("Save mock edit").disabled).toBe(true);
        expect(button("Second text").disabled).toBe(true);
        await click("Read back sample data");
        expect(draft().value).toBe("Edited text");
        expect(button("Save mock edit").disabled).toBe(false);
        expect(source.save).toHaveBeenCalledTimes(1);
      }
    },
  );
  it("keeps a thrown save effect unknown until an explicit successful readback", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    source.save.mockRejectedValue(new Error("Lost response"));
    await render(source);
    await edit();
    await click("Save mock edit");
    expect(draft().value).toBe("Edited text");
    expect(button("Save mock edit").disabled).toBe(true);
    source.load.mockRejectedValueOnce(new Error("Readback failed"));
    await click("Read back sample data");
    expect(button("Save mock edit").disabled).toBe(true);
    await click("Read back sample data");
    expect(button("Save mock edit").disabled).toBe(false);
    expect(source.save).toHaveBeenCalledTimes(1);
  });
  it("ignores a read begun before a save so it cannot overwrite the acknowledged text", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    await render(source);
    await edit();
    const read = deferred<readonly WorkQueueItem[]>();
    source.load.mockImplementationOnce(() => read.promise);
    await click("Refresh sample data");
    await click("Save mock edit");
    await act(() => read.resolve([first, second]));
    expect(draft().value).toBe("Edited text");
    expect(container.textContent).toContain("No unsaved changes");
  });
  it("ignores a save completion from a replaced source", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    const pending = deferred<WorkQueueSaveResult>();
    source.save.mockImplementation(() => pending.promise);
    await render(source);
    await edit();
    await click("Save mock edit");
    await render(makeSource([{ ...first, text: "Replacement text" }]));
    await act(() =>
      pending.resolve({
        kind: "saved",
        item: { ...first, text: "Edited text", snapshotToken: "v2" },
      }),
    );
    expect(draft().value).toBe("Replacement text");
  });
  it("blocks further saves on mismatched acknowledgments", async () => {
    await using _fixture = await setupFixture1();
    const source = makeSource();
    source.save.mockResolvedValue({ kind: "saved", item: { ...first, text: "Different text" } });
    await render(source);
    await edit();
    await click("Save mock edit");
    expect(draft().value).toBe("Edited text");
    expect(button("Save mock edit").disabled).toBe(true);
    expect(container.textContent).toContain("did not match");
  });
});

describe("mock adapter isolation", () => {
  it("compares opaque tokens and changes only its own in-memory instance", async () => {
    const source = createMockWorkQueueSource();
    const item = (await source.load())[0]!;
    expect((await source.save({ id: item.id, baseToken: "wrong", text: "Edit" })).kind).toBe(
      "conflict",
    );
    expect(
      (await source.save({ id: item.id, baseToken: item.snapshotToken, text: "Edit" })).kind,
    ).toBe("saved");
    expect((await source.load())[0]!.text).toBe("Edit");
    expect((await createMockWorkQueueSource().load())[0]!.text).toBe(item.text);
    expect(
      (await source.save({ id: item.id, baseToken: item.snapshotToken, text: "Stale" })).kind,
    ).toBe("conflict");
  });
  it("rejects edits to read-only sample rows", async () => {
    const source = createMockWorkQueueSource();
    for (const item of (await source.load()).filter((row) => row.editability === "readonly")) {
      expect(
        (await source.save({ id: item.id, baseToken: item.snapshotToken, text: "Changed" })).kind,
      ).toBe("held");
      expect((await source.load()).find((row) => row.id === item.id)!.text).toBe(item.text);
    }
  });
});

describe("mock pause clock", () => {
  it("protects deadlines, resets discarded grace, and never dispatches on expiry", async () => {
    let clock = 0;
    const source = createMockWorkQueueSource(() => clock);
    const item = (await source.load())[0]!;
    source.beginEdit(item.id);
    const saved = await source.save({ id: item.id, baseToken: item.snapshotToken, text: "Latest" });
    expect(saved.kind).toBe("saved");
    clock = 120_000;
    expect(source.tick([item.id])[0]!.pause).toBe("grace");
    source.finishEdit(item.id);
    clock = 239_999;
    expect(source.tick([])[0]!.pause).toBe("grace");
    clock++;
    const ready = source.tick([])[0]!;
    expect(ready.pause).toBeUndefined();
    expect(ready.statusLabel).toBe("Pending");
    expect(source.sendNow({ id: ready.id, baseToken: ready.snapshotToken }).kind).toBe("saved");
    expect(source.sendNow({ id: ready.id, baseToken: ready.snapshotToken }).kind).toBe("held");
  });
  it("manual pauses survive indefinite time and updates until explicitly resumed", async () => {
    let clock = 0;
    const source = createMockWorkQueueSource(() => clock);
    const item = (await source.load())[0]!;
    source.setManualPause(item.id, true);
    source.beginEdit(item.id);
    await source.save({ id: item.id, baseToken: item.snapshotToken, text: "Changed" });
    source.finishEdit(item.id);
    clock = 900_000;
    expect(source.tick([])[0]!.pause).toBe("manual");
    const ready = source.setManualPause(item.id, false)!;
    expect(source.sendNow({ id: ready.id, baseToken: ready.snapshotToken })).toMatchObject({
      kind: "saved",
      item: { text: "Changed" },
    });
  });
});

describe("submitted work page integration", () => {
  let root: Screen;
  let renderDisposables: AsyncDisposableStack;
  let container: HTMLDivElement;
  async function setupFixture2() {
    const stack = new AsyncDisposableStack();
    renderDisposables = stack;
    stack.defer(async () => {
      await act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    });
    try {
      for (const mock of Object.values(integration)) mock.mockReset();
      container = document.createElement("div");
      document.body.append(container);
      root = renderDisposables.use(await renderScreen(null, { container }));

      return stack;
    } catch (error) {
      await stack.disposeAsync();
      throw error;
    }
  }

  it.each([
    [false, "pending"],
    [true, "pending"],
    [true, "queued"],
    [true, "sent"],
  ] as const)(
    "negotiates metadata capability=%s and hydrates initial stage=%s without synthetic controls",
    async (supported, initialStage) => {
      await using _fixture = await setupFixture2();
      const load = vi.fn<WorkQueueMetadataLoader>(async () => ({
        status: "unconfigured",
        reason: "not_configured",
      }));
      const environment = {
        environmentId: "fixture-environment",
        label: "Fixture environment",
        entry: { enabled: true },
        connection: { phase: "connected" },
        serverConfig: {
          environment: { capabilities: supported ? { workQueueMetadata: true } : {} },
        },
      };
      let environmentSnapshot = { environments: [environment] };
      const environmentListeners = new Set<() => void>();
      let hydrationStatus = "pending";
      const retryPreferences = vi.fn(async () => undefined);
      integration.useClientSettings.mockImplementation(() => ({
        promptsDefaultStage: initialStage,
      }));
      integration.useClientSettingsHydrationStatus.mockImplementation(() => hydrationStatus);
      integration.ensureClientSettingsHydrated.mockImplementation(retryPreferences);
      integration.useEnvironments.mockImplementation(function useFixtureEnvironments() {
        return useSyncExternalStore(
          (listener) => {
            environmentListeners.add(listener);
            return () => {
              environmentListeners.delete(listener);
            };
          },
          () => environmentSnapshot,
        );
      });
      integration.usePrimaryEnvironmentId.mockImplementation(() => environment.environmentId);
      integration.useWorkQueueMetadata.mockImplementation(() => load);
      const draft = voiceReviewRecentFixture.entries[1]!.draft;
      const mutate = vi.fn(async () => ({
        draft: { ...draft, state: "editing", revision: draft.revision + 1 },
        edit_handle: "fixture-edit-handle",
      }));
      const voiceReview = {
        fetchList: async () => ({ drafts: [draft] }),
        transport: { get: vi.fn(), mutate, sendOptions: async () => null, sendReviewed: vi.fn() },
        review: {
          recent: async () => ({
            ...voiceReviewRecentFixture,
            entries: [voiceReviewRecentFixture.entries[0]!],
          }),
          registry: async () => ({ threads: [], partial: false, unavailable: [] }),
          workstreams: async () => ({ workstreams: [] }),
          diagnostics: vi.fn(async () => ({
            routing_state: "proposed",
            draft_revision: draft.revision,
            unavailable: [],
            jobs: [],
          })),
          correctAssociation: vi.fn(),
        },
      };
      integration.useVoiceReview.mockImplementation(() => voiceReview);
      const { WorkQueuePage } = await import("./WorkQueuePage");
      await act(() => root.rerender(<WorkQueuePage />));
      expect(container.textContent).toContain("Loading Prompts preferences");
      expect(container.querySelector('[role="tablist"]')).toBeNull();
      expect(load).not.toHaveBeenCalled();
      hydrationStatus = "failed";
      await act(() => root.rerender(<WorkQueuePage />));
      expect(container.textContent).toContain("Prompts preferences could not be loaded");
      await act(() => container.querySelector<HTMLButtonElement>("button")!.click());
      expect(retryPreferences).toHaveBeenCalledTimes(1);
      hydrationStatus = "ready";
      await act(() => root.rerender(<WorkQueuePage />));
      expect(container.querySelector('[aria-label="Mock queue preview"]')).toBeNull();
      expect(container.textContent).not.toContain("sample data only");
      const pending = container.querySelector<HTMLButtonElement>("#queue-pending-tab")!;
      const queued = container.querySelector<HTMLButtonElement>("#queue-queued-tab")!;
      const sent = container.querySelector<HTMLButtonElement>("#queue-sent-tab")!;
      expect(
        container.querySelector(`#queue-${initialStage}-tab`)?.getAttribute("aria-selected"),
      ).toBe("true");
      await act(() => pending.click());
      expect(pending.getAttribute("aria-selected")).toBe("true");
      // Counts appear once each source has reported: one pending draft, one released prompt.
      expect(pending.getAttribute("aria-label")).toBe("Pending, 1 prompt");
      expect(queued.getAttribute("aria-label")).toBe("Queued, 1 prompt");
      expect(sent.getAttribute("aria-label")).toBeNull();
      if (supported)
        expect(
          container.querySelector('[aria-label="Queue metadata"]')?.closest("[hidden]"),
        ).not.toBeNull();
      expect(container.querySelector('[aria-label="Queued prompts"]')).toBeNull();
      const row = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Pending prompts"] li > div > button',
        ),
      ][0]!;
      expect(row.textContent).toContain("fixture-thread");
      expect(row.textContent).toContain("Paused");
      await act(() => row.click());
      expect(row.getAttribute("aria-current")).toBe("true");
      const routing = [...container.querySelectorAll<HTMLDetailsElement>("details")].find(
        (details) => details.querySelector("summary")?.textContent === "Routing details",
      )!;
      await act(() => {
        routing.open = true;
        routing.dispatchEvent(new Event("toggle"));
      });
      expect(container.querySelector('[aria-label="Routing diagnostics"]')).not.toBeNull();
      expect(container.textContent).toContain("No routing jobs observed.");
      expect(voiceReview.review.diagnostics).toHaveBeenCalledWith(draft.id);
      const editor = container.querySelector<HTMLTextAreaElement>(
        '[aria-label="Prompt text to fixture-thread"]',
      )!;
      const instructionsField = root.getByRole("textbox", {
        name: "Additional instructions (optional)",
      });
      const instructions = instructionsField.element() as HTMLTextAreaElement;
      expect(editor.value).toBe(draft.text);
      expect(instructions.value).toBe("");
      expect(mutate).not.toHaveBeenCalled();
      await act(() => instructionsField.fill("Keep the captured wording."));
      expect(mutate).toHaveBeenCalledExactlyOnceWith(draft.id, "edit-begin", {
        expected_revision: draft.revision,
      });
      await act(() => {
        pending.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(queued.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(queued);
      expect(container.querySelector('[aria-label="Queued prompts"]')).not.toBeNull();
      expect(
        container.querySelector('[aria-label="Pending prompts"]')?.closest("[hidden]"),
      ).not.toBeNull();
      expect(container.querySelector('[aria-label="Prompt text to fixture-thread"]')).toBe(editor);
      await act(() =>
        queued.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
      );
      expect(sent.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(sent);
      expect(
        container.querySelector('[aria-label="Pending prompts"]')?.closest("[hidden]"),
      ).not.toBeNull();
      expect(container.querySelector('[aria-label="Queued prompts"]')).toBeNull();
      expect(container.querySelector('[aria-label="Prompt text to fixture-thread"]')).toBe(editor);
      expect(container.textContent).toContain("Sent history is unavailable from this connection");
      await act(() =>
        sent.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
      );
      expect(pending.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(pending);
      await act(() =>
        pending.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
      );
      expect(sent.getAttribute("aria-selected")).toBe("true");
      await act(() =>
        sent.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })),
      );
      expect(pending.getAttribute("aria-selected")).toBe("true");
      await act(() =>
        pending.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
      );
      expect(sent.getAttribute("aria-selected")).toBe("true");
      await act(() => pending.click());
      expect(container.querySelector('[aria-label="Prompt text to fixture-thread"]')).toBe(editor);
      expect(editor.value).toBe(draft.text);
      expect(instructionsField.element()).toBe(instructions);
      expect(instructions.value).toBe("Keep the captured wording.");
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(supported ? 1 : 0);
      expect(container.querySelector('[aria-label="Queue metadata"]')).toBeNull();
      expect(container.textContent).not.toContain("Queue metadata unsupported");
      expect(container.querySelector('[aria-label="Prompts environment"]')).toBeNull();
      await act(() => {
        environmentSnapshot = {
          environments: [
            ...environmentSnapshot.environments,
            {
              ...environment,
              environmentId: "fixture-second",
              label: "Second environment",
            },
          ],
        };
        for (const listener of environmentListeners) listener();
      });
      const sections = container.querySelectorAll('section[aria-label$=" prompts"]');
      expect([...sections].map((section) => section.getAttribute("aria-label"))).toEqual([
        "Fixture environment prompts",
        "Second environment prompts",
      ]);
      expect(pending.getAttribute("aria-label")).toBe("Pending, 2 prompts");
      expect(container.querySelector('[aria-label="Prompts environment"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="Prompt text to fixture-thread"]')).toBe(editor);
      expect(instructions.value).toBe("Keep the captured wording.");
      expect(mutate).toHaveBeenCalledTimes(1);
    },
  );
});
